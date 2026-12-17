import {
	buildNoisePrologue,
	createNoiseInitiator,
	type NoiseInitiatorPending,
	type NoiseStaticKey,
	type NoiseTransportSession,
} from "@hudson/protocol/noise";
import {
	encodeNoiseCarrierPreface,
	lanSspAddress,
	NOISE_CARRIER_PLAINTEXT_BYTES,
	rtcLimits,
} from "@hudson/protocol/noise-carrier";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { TransportError } from "./errors.ts";
import type { SspByteChannel, SspByteDialer, SspSession } from "./ssp-session.ts";

export interface NoiseCarrierDevice {
	readonly account: string;
	readonly principalId: string;
	readonly noise: NoiseStaticKey;
}

interface RtcIceServer {
	readonly urls: string | readonly string[];
	readonly username?: string;
	readonly credential?: string;
}

export interface RtcPeerDataChannel {
	readonly readyState: string;
	binaryType?: string;
	onopen?: ((event?: unknown) => void) | null;
	onmessage?: ((event: { readonly data: unknown }) => void) | null;
	onclose?: ((event?: unknown) => void) | null;
	onerror?: ((event?: unknown) => void) | null;
	send: (data: Uint8Array<ArrayBuffer>) => void;
	close: () => void;
}

export interface RtcPeerConnectionPort {
	readonly localDescription?: { readonly sdp?: string } | null;
	readonly connectionState: string;
	onicecandidate?:
		| ((event: {
				readonly candidate?: { readonly candidate: string; readonly sdpMid?: string | null } | null;
		  }) => void)
		| null;
	onconnectionstatechange?: ((event?: unknown) => void) | null;
	createDataChannel: (label: string, init?: { readonly ordered?: boolean }) => RtcPeerDataChannel;
	createOffer: () => Promise<{ readonly type?: string; readonly sdp?: string }>;
	setLocalDescription: (description: {
		readonly type?: string;
		readonly sdp?: string;
	}) => Promise<unknown>;
	setRemoteDescription: (description: {
		readonly type: "answer";
		readonly sdp: string;
	}) => Promise<unknown>;
	close: () => void | Promise<void>;
}

export type RtcPeerConnectionFactory = (config: {
	readonly iceServers: readonly RtcIceServer[];
	readonly bundlePolicy: "max-bundle";
}) => RtcPeerConnectionPort;

interface RtcSignallingPort {
	readonly offer: (params: {
		readonly attempt: string;
		readonly sdp: string;
	}) => Effect.Effect<{ readonly sdp: string }, TransportError>;
	readonly candidate: (params: {
		readonly attempt: string;
		readonly candidate: string | null;
		readonly mid: string | null;
	}) => Effect.Effect<unknown, TransportError>;
	readonly cancel: (params: { readonly attempt: string }) => Effect.Effect<unknown, TransportError>;
}

interface RtcDialOptions {
	readonly device: NoiseCarrierDevice;
	readonly hostNoiseKey: (hostId: string) => Effect.Effect<Uint8Array, TransportError>;
	readonly signalling: (hostId: string) => Effect.Effect<RtcSignallingPort, TransportError>;
	readonly createPeerConnection: RtcPeerConnectionFactory;
	readonly iceServers?: readonly RtcIceServer[];
	readonly deadlineMs?: number;
}

interface LanWebSocketPort {
	readonly readyState: number;
	binaryType: string;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { readonly data: unknown }) => void) | null;
	onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null;
	onerror: ((event: unknown) => void) | null;
	send: (data: Uint8Array<ArrayBuffer>) => void;
	close: (code?: number, reason?: string) => void;
}

interface LanDialOptions {
	readonly device: NoiseCarrierDevice;
	readonly hostNoiseKey: (hostId: string) => Effect.Effect<Uint8Array, TransportError>;
	readonly webSocket?: (url: string) => LanWebSocketPort;
	readonly deadlineMs?: number;
}

interface RawBinaryCarrier {
	readonly send: (bytes: Uint8Array<ArrayBuffer>) => void;
	readonly listen: (
		onBytes: (bytes: Uint8Array<ArrayBuffer>) => void,
		onClose: (reason: string) => void,
	) => void;
	readonly close: () => void;
}

function asBytes(data: unknown): Uint8Array<ArrayBuffer> | undefined {
	if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
	if (ArrayBuffer.isView(data)) {
		const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
		copy.set(view);
		return copy;
	}
	return undefined;
}

function dialError(
	carrier: "rtc" | "lan",
	hostId: string,
	message: string,
	retryable = true,
	code = "dial_failed",
) {
	return new TransportError({ code, message, retryable, carrier, hostId });
}

function bridgeNoiseCarrier(options: {
	readonly carrier: "rtc" | "lan";
	readonly hostId: string;
	readonly device: NoiseCarrierDevice;
	readonly hostNoiseKey: Uint8Array;
	readonly raw: RawBinaryCarrier;
	readonly signal: AbortSignal;
}): Effect.Effect<SspByteChannel, TransportError> {
	return Effect.gen(function* () {
		const initial = yield* createNoiseInitiator({
			staticKey: options.device.noise,
			responderStaticPublicKey: options.hostNoiseKey,
			prologue: buildNoisePrologue(
				options.device.account,
				options.device.principalId,
				options.hostId,
			),
		}).pipe(
			Effect.mapError((error) =>
				dialError(options.carrier, options.hostId, error.message, false, "noise_failed"),
			),
		);
		return yield* Effect.callback<SspByteChannel, TransportError>((resume) => {
			let pending: NoiseInitiatorPending | undefined = initial;
			let session: NoiseTransportSession | undefined;
			let settled = false;
			let closedReason: string | undefined;
			let onBytes: ((bytes: Uint8Array<ArrayBuffer>) => void) | undefined;
			let onClose: ((reason: string) => void) | undefined;
			const buffered: Uint8Array<ArrayBuffer>[] = [];
			let outbound: Promise<void> = Promise.resolve();
			let inbound: Promise<void> = Promise.resolve();

			const finish = (reason: string) => {
				if (closedReason !== undefined) return;
				closedReason = reason;
				signal.removeEventListener("abort", abort);
				pending?.discard();
				pending = undefined;
				session?.destroy();
				session = undefined;
				if (!settled) {
					settled = true;
					resume(Effect.fail(dialError(options.carrier, options.hostId, reason)));
				}
				onClose?.(reason);
				try {
					options.raw.close();
				} catch {}
			};

			const signal = options.signal;
			const abort = () => finish(`${options.carrier.toUpperCase()} dial aborted`);
			if (signal.aborted) {
				finish(`${options.carrier.toUpperCase()} dial aborted`);
				return;
			}
			signal.addEventListener("abort", abort, { once: true });

			const channel: SspByteChannel = {
				send: (bytes) => {
					const copy = Uint8Array.from(bytes);
					outbound = outbound
						.then(async () => {
							const active = session;
							if (!active || closedReason !== undefined) return;
							for (
								let offset = 0;
								offset < copy.byteLength;
								offset += NOISE_CARRIER_PLAINTEXT_BYTES
							) {
								if (closedReason !== undefined) return;
								const record = await Effect.runPromise(
									active.seal(copy.subarray(offset, offset + NOISE_CARRIER_PLAINTEXT_BYTES)),
								);
								options.raw.send(Uint8Array.from(record));
							}
						})
						.catch(() => finish(`${options.carrier.toUpperCase()} encryption failed`));
				},
				listen: (bytes, closed) => {
					onBytes = bytes;
					onClose = closed;
					while (buffered.length > 0) {
						const chunk = buffered.shift();
						if (chunk) bytes(chunk);
					}
					if (closedReason !== undefined) closed(closedReason);
				},
				close: () => finish(`${options.carrier.toUpperCase()} carrier closed`),
			};

			options.raw.listen(
				(frame) => {
					inbound = inbound
						.then(async () => {
							if (closedReason !== undefined) return;
							if (!session) {
								const initiator = pending;
								pending = undefined;
								if (!initiator) return finish("Unexpected Noise handshake record");
								const finished = await Effect.runPromise(initiator.finish(frame));
								session = finished.session;
								settled = true;
								signal.removeEventListener("abort", abort);
								resume(Effect.succeed(channel));
								return;
							}
							const plaintext = await Effect.runPromise(session.open(frame));
							const copy = Uint8Array.from(plaintext);
							if (onBytes) onBytes(copy);
							else buffered.push(copy);
						})
						.catch(() => finish(`${options.carrier.toUpperCase()} Noise session failed`));
				},
				(reason) => finish(reason),
			);

			try {
				options.raw.send(
					Uint8Array.from(
						encodeNoiseCarrierPreface(options.device.account, options.device.principalId),
					),
				);
				options.raw.send(Uint8Array.from(initial.message1));
			} catch {
				finish(`${options.carrier.toUpperCase()} carrier write failed`);
			}

			return Effect.sync(() => {
				if (!settled) finish(`${options.carrier.toUpperCase()} dial cancelled`);
			});
		});
	});
}

export function rtcSignallingFromSession(session: SspSession): RtcSignallingPort {
	const requireRtc = Effect.gen(function* () {
		const features = yield* session.negotiatedFeatures();
		if (!features.includes("rtc"))
			return yield* new TransportError({
				code: "rtc_not_negotiated",
				message: "SSP session did not negotiate rtc feature",
				retryable: false,
				carrier: "rtc",
				hostId: session.hostId,
			});
	});
	return {
		offer: (params) =>
			requireRtc.pipe(
				Effect.andThen(
					session.mutate<{ readonly sdp: string }>("rtc.offer", params, crypto.randomUUID()),
				),
			),
		candidate: (params) =>
			requireRtc.pipe(Effect.andThen(session.mutate("rtc.candidate", params, crypto.randomUUID()))),
		cancel: (params) =>
			requireRtc.pipe(Effect.andThen(session.mutate("rtc.cancel", params, crypto.randomUUID()))),
	};
}

export function dialRtcSsp(options: RtcDialOptions): SspByteDialer {
	return (candidate, signal) =>
		Effect.gen(function* () {
			if (candidate.carrier !== "rtc")
				return yield* dialError(
					"rtc",
					candidate.hostId,
					"Expected an rtc carrier candidate",
					false,
				);
			if (signal.aborted) return yield* dialError("rtc", candidate.hostId, "RTC dial aborted");
			const hostKey = yield* options.hostNoiseKey(candidate.hostId);
			const signalling = yield* options.signalling(candidate.hostId);
			const attempt = crypto.randomUUID();
			const deadlineMs = options.deadlineMs ?? rtcLimits.deadlineMs;
			const peer = options.createPeerConnection({
				iceServers: options.iceServers ?? [{ urls: rtcLimits.stun }],
				bundlePolicy: "max-bundle",
			});
			const dc = peer.createDataChannel(rtcLimits.channelLabel, { ordered: true });
			try {
				dc.binaryType = "arraybuffer";
			} catch {}

			const dcOpen = yield* Deferred.make<void, TransportError>();
			let offerStarted = false;
			let offerAnswered = false;
			let bound = false;
			let closed = false;
			let onBytes: ((bytes: Uint8Array<ArrayBuffer>) => void) | undefined;
			let onClose: ((reason: string) => void) | undefined;
			const buffered: Uint8Array<ArrayBuffer>[] = [];
			const queuedCandidates: {
				readonly candidate: string | null;
				readonly mid: string | null;
			}[] = [];

			const closePeer = (reason: string, notifyCancel: boolean) => {
				if (closed) return;
				closed = true;
				Deferred.doneUnsafe(dcOpen, Exit.fail(dialError("rtc", candidate.hostId, reason)));
				onClose?.(reason);
				try {
					dc.close();
				} catch {}
				try {
					const result = peer.close();
					if (result && typeof result.catch === "function") void result.catch(() => {});
				} catch {}
				if (notifyCancel && offerStarted && !bound)
					Effect.runFork(signalling.cancel({ attempt }).pipe(Effect.ignore));
			};

			const onAbort = () => closePeer("RTC dial aborted", true);
			signal.addEventListener("abort", onAbort, { once: true });

			peer.onicecandidate = (event) => {
				if (closed || bound) return;
				const item = event.candidate
					? { candidate: event.candidate.candidate, mid: event.candidate.sdpMid ?? null }
					: { candidate: null, mid: null };
				if (!offerAnswered) {
					queuedCandidates.push(item);
					return;
				}
				Effect.runFork(
					signalling
						.candidate({ attempt, candidate: item.candidate, mid: item.mid })
						.pipe(Effect.ignore),
				);
			};

			peer.onconnectionstatechange = () => {
				if (["failed", "closed", "disconnected"].includes(peer.connectionState))
					closePeer(`RTC peer ${peer.connectionState}`, !bound);
			};

			dc.onopen = () => {
				Deferred.doneUnsafe(dcOpen, Exit.void);
			};
			dc.onmessage = ({ data }) => {
				const bytes = asBytes(data);
				if (!bytes) {
					closePeer("RTC data channel received non-binary message", !bound);
					return;
				}
				if (onBytes) onBytes(bytes);
				else buffered.push(bytes);
			};
			dc.onclose = () => closePeer("RTC data channel closed", !bound);
			dc.onerror = () => closePeer("RTC data channel failed", !bound);

			const negotiate = Effect.gen(function* () {
				const sdp = yield* Effect.tryPromise({
					try: async () => {
						const offer = await peer.createOffer();
						await peer.setLocalDescription(offer);
						const local = peer.localDescription?.sdp ?? offer.sdp;
						if (!local) throw new Error("RTC offer SDP was empty");
						return local;
					},
					catch: (error) =>
						dialError(
							"rtc",
							candidate.hostId,
							`Failed creating RTC offer: ${error instanceof Error ? error.message : String(error)}`,
						),
				});
				if (closed) return yield* dialError("rtc", candidate.hostId, "RTC dial closed");
				offerStarted = true;
				const answer = yield* signalling.offer({ attempt, sdp });
				if (closed) return yield* dialError("rtc", candidate.hostId, "RTC dial closed");
				offerAnswered = true;
				const pending = queuedCandidates.splice(0);
				for (const item of pending) {
					if (closed) break;
					yield* signalling
						.candidate({ attempt, candidate: item.candidate, mid: item.mid })
						.pipe(Effect.ignore);
				}
				yield* Effect.tryPromise({
					try: () => peer.setRemoteDescription({ type: "answer", sdp: answer.sdp }),
					catch: (error) =>
						dialError(
							"rtc",
							candidate.hostId,
							`Failed applying RTC answer: ${error instanceof Error ? error.message : String(error)}`,
						),
				});
				if (dc.readyState !== "open") yield* Deferred.await(dcOpen);
				const raw: RawBinaryCarrier = {
					send: (bytes) => {
						if (dc.readyState !== "open") throw new Error("RTC data channel is not open");
						dc.send(bytes);
					},
					listen: (bytes, closeHandler) => {
						onBytes = bytes;
						onClose = closeHandler;
						while (buffered.length > 0) {
							const next = buffered.shift();
							if (next) bytes(next);
						}
						if (closed) closeHandler("RTC data channel closed");
					},
					close: () => closePeer("RTC channel closed", !bound),
				};
				const channel = yield* bridgeNoiseCarrier({
					carrier: "rtc",
					hostId: candidate.hostId,
					device: options.device,
					hostNoiseKey: hostKey,
					raw,
					signal,
				});
				bound = true;
				signal.removeEventListener("abort", onAbort);
				return channel;
			});

			return yield* negotiate.pipe(
				Effect.timeoutOption(Duration.millis(deadlineMs)),
				Effect.flatMap((result) =>
					Option.isSome(result)
						? Effect.succeed(result.value)
						: Effect.fail(dialError("rtc", candidate.hostId, "RTC dial timed out")),
				),
				Effect.tapError(() =>
					Effect.sync(() => {
						signal.removeEventListener("abort", onAbort);
						closePeer("RTC dial failed", true);
					}),
				),
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						signal.removeEventListener("abort", onAbort);
						closePeer("RTC dial interrupted", true);
					}),
				),
			);
		});
}

export function dialLanSsp(options: LanDialOptions): SspByteDialer {
	const createSocket =
		options.webSocket ?? ((url: string) => new WebSocket(url) as LanWebSocketPort);
	return (candidate, signal) =>
		Effect.gen(function* () {
			if (candidate.carrier !== "lan")
				return yield* dialError("lan", candidate.hostId, "Expected a lan carrier candidate", false);
			if (!lanSspAddress(candidate.address))
				return yield* dialError(
					"lan",
					candidate.hostId,
					`Invalid LAN SSP address: ${candidate.address}`,
					false,
					"invalid_lan_address",
				);
			if (signal.aborted) return yield* dialError("lan", candidate.hostId, "LAN dial aborted");
			const hostKey = yield* options.hostNoiseKey(candidate.hostId);
			const deadlineMs = options.deadlineMs ?? rtcLimits.deadlineMs;
			const socket = createSocket(candidate.address);
			socket.binaryType = "arraybuffer";

			const opened = yield* Deferred.make<void, TransportError>();
			let closed = false;
			let onBytes: ((bytes: Uint8Array<ArrayBuffer>) => void) | undefined;
			let onClose: ((reason: string) => void) | undefined;
			const buffered: Uint8Array<ArrayBuffer>[] = [];

			const closeSocket = (reason: string) => {
				if (closed) return;
				closed = true;
				Deferred.doneUnsafe(opened, Exit.fail(dialError("lan", candidate.hostId, reason)));
				onClose?.(reason);
				try {
					socket.close(1000, reason);
				} catch {}
			};

			const onAbort = () => closeSocket("LAN dial aborted");
			signal.addEventListener("abort", onAbort, { once: true });

			socket.onopen = () => Deferred.doneUnsafe(opened, Exit.void);
			socket.onmessage = ({ data }) => {
				const bytes = asBytes(data);
				if (!bytes) {
					closeSocket("LAN socket received non-binary message");
					return;
				}
				if (onBytes) onBytes(bytes);
				else buffered.push(bytes);
			};
			socket.onclose = (event) =>
				closeSocket(event.reason || `LAN socket closed (${event.code ?? 1006})`);
			socket.onerror = () => closeSocket("LAN socket failed");

			const connect = Effect.gen(function* () {
				if (socket.readyState !== 1) yield* Deferred.await(opened);
				const raw: RawBinaryCarrier = {
					send: (bytes) => {
						if (socket.readyState !== 1) throw new Error("LAN socket is not open");
						socket.send(bytes);
					},
					listen: (bytes, closeHandler) => {
						onBytes = bytes;
						onClose = closeHandler;
						while (buffered.length > 0) {
							const next = buffered.shift();
							if (next) bytes(next);
						}
						if (closed) closeHandler("LAN socket closed");
					},
					close: () => closeSocket("LAN channel closed"),
				};
				const channel = yield* bridgeNoiseCarrier({
					carrier: "lan",
					hostId: candidate.hostId,
					device: options.device,
					hostNoiseKey: hostKey,
					raw,
					signal,
				});
				signal.removeEventListener("abort", onAbort);
				return channel;
			});

			return yield* connect.pipe(
				Effect.timeoutOption(Duration.millis(deadlineMs)),
				Effect.flatMap((result) =>
					Option.isSome(result)
						? Effect.succeed(result.value)
						: Effect.fail(dialError("lan", candidate.hostId, "LAN dial timed out")),
				),
				Effect.tapError(() =>
					Effect.sync(() => {
						signal.removeEventListener("abort", onAbort);
						closeSocket("LAN dial failed");
					}),
				),
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						signal.removeEventListener("abort", onAbort);
						closeSocket("LAN dial interrupted");
					}),
				),
			);
		});
}

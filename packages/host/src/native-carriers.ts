import { isIP } from "node:net";
import {
	decodeNoiseCarrierPreface,
	lanPeerAddress,
	NOISE_CARRIER_PLAINTEXT_BYTES,
	NOISE_CARRIER_RECORD_BYTES,
	rtcLimits,
} from "@hudson/protocol/noise-carrier";
import type { VerifiedPrincipal } from "@hudson/protocol/trust";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import type { RTCDataChannel, RTCPeerConnection } from "werift";
import {
	type CarrierAdmissionPermit,
	type CarrierAdmissionService,
	makeCarrierAdmission,
} from "./carrier-admission.ts";
import { HostCallError } from "./errors.ts";
import {
	isLiveDevice,
	makeNoiseBridge,
	type NoiseBridge,
	type NoiseBridgeHost,
	noiseRouteClose,
} from "./noise-bridge.ts";

const MAX_PENDING_BYTES = 4 * NOISE_CARRIER_RECORD_BYTES;

export interface NativeNoiseTrust {
	readonly principal: (principalId: string) => Effect.Effect<VerifiedPrincipal | undefined>;
}

interface CarrierWire {
	readonly send: (bytes: Uint8Array) => void;
	readonly close: () => void;
	readonly onBound?: () => void;
}

interface CarrierInput {
	readonly push: (bytes: Uint8Array) => void;
	readonly close: () => void;
}

interface NativeRtcResponder {
	readonly offer: (params: {
		readonly attempt: string;
		readonly sdp: string;
	}) => Effect.Effect<{ readonly sdp: string }, HostCallError>;
	readonly candidate: (params: {
		readonly attempt: string;
		readonly candidate: string | null;
		readonly mid: string | null;
	}) => Effect.Effect<Record<string, never>, HostCallError>;
	readonly cancel: (params: { readonly attempt: string }) => Effect.Effect<Record<string, never>>;
}

export interface NativeCarriers {
	readonly lanAddresses: readonly string[];
	readonly rtc: NativeRtcResponder;
}

interface NativeCarriersOptions {
	readonly host: NoiseBridgeHost;
	readonly trust: NativeNoiseTrust;
	readonly admission?: CarrierAdmissionService;
	readonly lanBind?: string;
	readonly iceServers?: readonly { readonly urls: string }[];
}

interface NativeLanOptions {
	readonly bind: string;
	readonly host: NoiseBridgeHost;
	readonly trust: NativeNoiseTrust;
	readonly admission?: CarrierAdmissionService;
}

export function nativeNoiseTrust(
	accountId: string,
	resolve: NativeNoiseTrust["principal"],
): NativeNoiseTrust {
	return {
		principal: (principalId) =>
			Effect.gen(function* () {
				const principal = yield* resolve(principalId);
				if (!isLiveDevice(principal)) return undefined;
				if (principal.record.principalId !== principalId) return undefined;
				if (typeof principal.record.nx !== "string" || principal.record.nx.length === 0)
					return undefined;
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				if (principal.record.notAfter !== null && nowSeconds >= principal.record.notAfter)
					return undefined;
				return principal;
			}).pipe(Effect.annotateLogs({ accountId })),
	};
}

function makeAttach(options: Pick<NativeCarriersOptions, "host" | "trust" | "admission">) {
	return Effect.gen(function* () {
		const parent = yield* Scope.Scope;
		const runFork = yield* FiberSet.makeRuntime<never, void, never>();
		const admission = options.admission ?? (yield* makeCarrierAdmission());
		const attach = (wire: CarrierWire, sourceAddress?: string) =>
			Effect.gen(function* () {
				const scope = yield* Scope.fork(parent);
				let permit: CarrierAdmissionPermit | undefined = yield* admission.acquireAdmission(
					sourceAddress,
					"stranger",
				);
				if (!permit) {
					wire.close();
					yield* Scope.close(scope, Exit.void);
					return { push: () => {}, close: () => {} } satisfies CarrierInput;
				}
				const inbox = yield* Queue.unbounded<Uint8Array>();
				let bridge: NoiseBridge | undefined;
				let bound = false;
				let struck = false;
				let pending = 0;
				let ended = false;
				const strikeOnce = () => {
					if (struck) return Effect.void;
					struck = true;
					return admission.recordStrike(sourceAddress).pipe(Effect.asVoid);
				};
				const close = () => {
					if (ended) return;
					ended = true;
					wire.close();
					runFork(Scope.close(scope, Exit.void));
				};
				const deadlineFiber = yield* Effect.forkIn(
					Effect.sleep(Duration.millis(admission.handshakeDeadlineMs)).pipe(
						Effect.andThen(
							Effect.gen(function* () {
								if (!bound && !ended) {
									yield* strikeOnce();
									close();
								}
							}),
						),
					),
					scope,
				);
				const handle = (bytes: Uint8Array) =>
					Effect.gen(function* () {
						if (bridge) return yield* bridge.receive(bytes);
						const claim = decodeNoiseCarrierPreface(bytes);
						const principal =
							claim && claim.account === options.host.accountId
								? yield* options.trust.principal(claim.principal)
								: undefined;
						if (!principal) {
							yield* strikeOnce();
							return close();
						}
						const tier = principal.record.kind === "host" ? "team" : "paired";
						const upgraded = permit ? yield* admission.upgradePermit(permit, tier) : undefined;
						if (!upgraded) {
							return close();
						}
						permit = upgraded;
						bridge = makeNoiseBridge(options.host, {
							principal,
							plaintextLimit: () => NOISE_CARRIER_PLAINTEXT_BYTES,
							send: (record) =>
								Effect.sync(() => {
									if (ended) return;
									try {
										wire.send(record);
									} catch {
										close();
									}
								}),
							closed: (reason) =>
								(!bound || reason !== noiseRouteClose.normal ? strikeOnce() : Effect.void).pipe(
									Effect.ensuring(Effect.sync(close)),
								),
							onBound: () => {
								bound = true;
								deadlineFiber.interruptUnsafe();
								runFork(admission.clearStrikes(sourceAddress));
								wire.onBound?.();
							},
							runFork: (effect) => {
								runFork(effect);
							},
						});
					}).pipe(
						Effect.ensuring(
							Effect.sync(() => {
								pending -= bytes.byteLength;
							}),
						),
					);
				yield* Effect.forkIn(Effect.forever(Queue.take(inbox).pipe(Effect.flatMap(handle))), scope);
				yield* Scope.addFinalizer(
					scope,
					Effect.gen(function* () {
						deadlineFiber.interruptUnsafe();
						if (bridge) yield* bridge.close(noiseRouteClose.normal, false);
						if (permit) {
							const held = permit;
							permit = undefined;
							yield* held.release;
						}
					}),
				);
				return {
					push: (bytes) => {
						if (ended) return;
						pending += bytes.byteLength;
						if (bytes.byteLength > NOISE_CARRIER_RECORD_BYTES || pending > MAX_PENDING_BYTES) {
							if (!bound) {
								runFork(strikeOnce().pipe(Effect.ensuring(Effect.sync(close))));
								return;
							}
							return close();
						}
						Queue.offerUnsafe(inbox, bytes);
					},
					close: () => {
						if (!bound && !ended && bridge !== undefined) {
							runFork(strikeOnce().pipe(Effect.ensuring(Effect.sync(close))));
							return;
						}
						close();
					},
				} satisfies CarrierInput;
			});
		return { attach, runFork, admission };
	});
}

type Attach = Effect.Success<ReturnType<typeof makeAttach>>;

function listenNativeLanWithAttach(
	bind: string,
	{ attach, admission }: Attach,
): Effect.Effect<readonly string[], HostCallError, Scope.Scope> {
	return Effect.gen(function* () {
		const locator = URL.parse(`ws://${bind}`);
		const hostname = locator?.hostname.replace(/^\[|\]$/gu, "") ?? "";
		if (
			locator?.pathname !== "/" ||
			locator.username ||
			locator.password ||
			locator.search ||
			locator.hash ||
			!lanPeerAddress(hostname)
		)
			return yield* new HostCallError({
				code: "invalid",
				message: `HUDSON_LAN_LISTEN must be a loopback, private or tailnet address and port, not ${bind}`,
			});
		const server = yield* Effect.acquireRelease(
			Effect.try({
				try: () =>
					Bun.serve<{ input?: CarrierInput; peerAddress?: string }, never>({
						hostname,
						port: locator.port ? Number(locator.port) : 0,
						fetch(request, server) {
							const peer = server.requestIP(request);
							if (
								!peer ||
								!lanPeerAddress(peer.address) ||
								request.method !== "GET" ||
								new URL(request.url).pathname !== "/ssp"
							)
								return new Response(null, { status: 403 });
							if (Effect.runSync(admission.isBlocked(peer.address))) {
								return new Response(null, { status: 429 });
							}
							return server.upgrade(request, { data: { peerAddress: peer.address } })
								? undefined
								: new Response(null, { status: 426 });
						},
						websocket: {
							perMessageDeflate: false,
							maxPayloadLength: NOISE_CARRIER_RECORD_BYTES,
							backpressureLimit: MAX_PENDING_BYTES,
							closeOnBackpressureLimit: true,
							open(ws) {
								ws.data.input = Effect.runSync(
									attach(
										{
											send: (bytes) => {
												ws.sendBinary(bytes);
											},
											close: () => ws.close(),
										},
										ws.data.peerAddress,
									),
								);
							},
							message(ws, message) {
								if (typeof message === "string") return ws.data.input?.close();
								ws.data.input?.push(new Uint8Array(message));
							},
							close(ws) {
								ws.data.input?.close();
							},
						},
					}),
				catch: (error) =>
					new HostCallError({
						code: "unavailable",
						message: `The LAN listener could not bind ${bind}: ${error instanceof Error ? error.message : String(error)}`,
					}),
			}),
			(server) => Effect.promise(() => server.stop(true)),
		);
		const host = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
		return [`ws://${host}:${server.port}/ssp`];
	});
}

export function listenNativeLan(
	options: NativeLanOptions,
): Effect.Effect<readonly string[], HostCallError, Scope.Scope> {
	return Effect.gen(function* () {
		const carriers = yield* makeAttach({
			host: options.host,
			trust: options.trust,
			...(options.admission !== undefined ? { admission: options.admission } : {}),
		});
		return yield* listenNativeLanWithAttach(options.bind, carriers);
	});
}

interface Attempt {
	readonly peer: RTCPeerConnection;
	bound: boolean;
	readonly close: () => void;
}

interface IceProtocol {
	readonly transport?: { readonly socket?: { on(event: "error", listener: () => void): unknown } };
}

const rtcFailure = (message: string) => new HostCallError({ code: "unavailable", message });

function makeNativeRtcResponder(
	{ attach, runFork, admission }: Attach,
	iceServers: readonly { readonly urls: string }[],
): Effect.Effect<NativeRtcResponder, never, Scope.Scope> {
	return Effect.gen(function* () {
		const attempts = new Map<string, Attempt>();
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				for (const attempt of [...attempts.values()]) attempt.close();
			}),
		);

		const accept = (
			id: string,
			attempt: Attempt,
			channel: RTCDataChannel,
			inputs: CarrierInput[],
			onBound: () => void,
		) => {
			if (
				inputs.length > 0 ||
				channel.label !== rtcLimits.channelLabel ||
				!channel.ordered ||
				channel.maxRetransmits != null ||
				channel.maxPacketLifeTime != null
			)
				return attempt.close();
			const input = Effect.runSync(
				attach(
					{
						send: (bytes) => {
							if (channel.readyState === "open") channel.send(Buffer.from(bytes));
						},
						close: attempt.close,
						onBound,
					},
					`rtc:${id}`,
				),
			);
			inputs.push(input);
			channel.onmessage = ({ data }) => {
				if (typeof data === "string") return attempt.close();
				input.push(new Uint8Array(data));
			};
			channel.onclose = attempt.close;
			channel.onerror = attempt.close;
		};

		const offer: NativeRtcResponder["offer"] = ({ attempt: id, sdp }) =>
			Effect.gen(function* () {
				if (yield* admission.isBlocked(`rtc:${id}`)) {
					return yield* new HostCallError({
						code: "busy",
						message: "Too many failed RTC handshake attempts",
						retryAfterMs: admission.handshakeDeadlineMs,
					});
				}
				if (attempts.has(id))
					return yield* new HostCallError({
						code: "conflict",
						message: `RTC attempt ${id} is already open`,
					});
				if (
					[...attempts.values()].filter((attempt) => !attempt.bound).length >=
					rtcLimits.pendingAttempts
				)
					return yield* new HostCallError({
						code: "busy",
						message: "Too many RTC attempts are waiting to connect",
						retryAfterMs: rtcLimits.deadlineMs,
					});
				const { RTCPeerConnection } = yield* Effect.tryPromise({
					try: () => import("werift"),
					catch: () => rtcFailure("WebRTC is unavailable on this host"),
				});
				const peer = new RTCPeerConnection({
					iceServers: iceServers.map((server) => ({ urls: server.urls })),
					bundlePolicy: "max-bundle",
				});
				const inputs: CarrierInput[] = [];
				let closed = false;
				let deadlineFiber: ReturnType<typeof runFork> | undefined;
				const attempt: Attempt = {
					peer,
					bound: false,
					close: () => {
						if (closed) return;
						closed = true;
						deadlineFiber?.interruptUnsafe();
						deadlineFiber = undefined;
						if (attempts.get(id) === attempt) attempts.delete(id);
						for (const input of inputs) input.close();
						void peer.close().catch(() => {});
					},
				};
				attempts.set(id, attempt);
				deadlineFiber = runFork(
					Effect.sleep(Duration.millis(rtcLimits.deadlineMs)).pipe(
						Effect.andThen(
							Effect.sync(() => {
								if (!attempt.bound) attempt.close();
							}),
						),
					),
				);
				peer.onconnectionstatechange = () => {
					if (["failed", "closed", "disconnected"].includes(peer.connectionState)) attempt.close();
				};
				peer.ondatachannel = ({ channel }) =>
					accept(id, attempt, channel, inputs, () => {
						attempt.bound = true;
						deadlineFiber?.interruptUnsafe();
						deadlineFiber = undefined;
					});
				const answer = yield* Effect.tryPromise({
					try: async () => {
						await peer.setRemoteDescription({ type: "offer", sdp });
						await peer.setLocalDescription(await peer.createAnswer());
						// workaround(https://github.com/shinyoshiaki/werift-webrtc/blob/develop/packages/common/src/transport.ts): werift's UDP sockets have no error listener, so an ICMP-unreachable ECONNREFUSED after the peer leaves is thrown uncaught and stops the daemon; remove when UdpTransport handles socket errors.
						for (const transport of peer.iceTransports)
							for (const protocol of (
								transport.connection as unknown as { protocols: IceProtocol[] }
							).protocols)
								protocol.transport?.socket?.on("error", () => {});
						return peer.localDescription?.sdp;
					},
					catch: () => rtcFailure("The RTC offer could not be answered"),
				}).pipe(
					Effect.timeoutOrElse({
						duration: Duration.millis(rtcLimits.deadlineMs),
						orElse: () => Effect.fail(rtcFailure("The RTC answer timed out")),
					}),
					Effect.tapError(() => Effect.sync(attempt.close)),
				);
				if (!answer || closed) {
					attempt.close();
					return yield* rtcFailure("The RTC attempt closed before it was answered");
				}
				return { sdp: answer };
			});

		const candidate: NativeRtcResponder["candidate"] = ({ attempt: id, candidate, mid }) =>
			Effect.gen(function* () {
				const attempt = attempts.get(id);
				if (!attempt)
					return yield* new HostCallError({
						code: "not_found",
						message: `RTC attempt ${id} is not open`,
					});
				if (candidate !== null && candidate.length > 0)
					yield* Effect.tryPromise({
						try: () => attempt.peer.addIceCandidate({ candidate, sdpMid: mid, sdpMLineIndex: 0 }),
						catch: () =>
							new HostCallError({ code: "invalid", message: "The ICE candidate was rejected" }),
					});
				return {};
			});

		const cancel: NativeRtcResponder["cancel"] = ({ attempt: id }) =>
			Effect.sync(() => {
				attempts.get(id)?.close();
				return {};
			});

		return { offer, candidate, cancel };
	});
}

export function startNativeCarriers(
	options: NativeCarriersOptions,
): Effect.Effect<NativeCarriers, HostCallError, Scope.Scope> {
	return Effect.gen(function* () {
		const carriers = yield* makeAttach(options);
		const lanAddresses =
			options.lanBind === undefined
				? []
				: yield* listenNativeLanWithAttach(options.lanBind, carriers);
		const rtc = yield* makeNativeRtcResponder(
			carriers,
			options.iceServers ?? [{ urls: rtcLimits.stun }],
		);
		return { lanAddresses, rtc };
	});
}

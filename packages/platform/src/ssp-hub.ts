import {
	type CarrierCandidate,
	type SspByteChannel,
	type SspByteDialer,
	TransportError,
} from "@hudson/client";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlEncode,
	type P256PublicJwk,
	p256Sign,
	type X25519KeyPair,
} from "@hudson/protocol/crypto";
import {
	decodeHubBinaryFrame,
	encodeHubBinaryFrame,
	HUB_SUBPROTOCOL,
	type HubBinaryFrame,
	type hubMailMethods,
} from "@hudson/protocol/hub";
import {
	isHubHelloRefusal,
	type NegotiatedHubHello,
	negotiateHubHello,
} from "@hudson/protocol/hub-hello";
import { sealMailCommand, signMailCommand } from "@hudson/protocol/mail-command";
import {
	buildNoisePrologue,
	createNoiseInitiator,
	NOISE_MAX_PLAINTEXT_BYTES,
	NOISE_TAG_BYTES,
	type NoiseInitiatorPending,
	type NoiseStaticKey,
	type NoiseTransportSession,
} from "@hudson/protocol/noise";
import * as Effect from "effect/Effect";

const HUB_AUTH_DOMAIN = "hudson/hub-auth/v1";
const ROUTE_ID = 1;

interface HubDevice {
	readonly account: string;
	readonly principalId: string;
	readonly sigPrivateKey: Uint8Array;
	readonly noise: X25519KeyPair;
}

type HubDeviceSigner = (bytes: Uint8Array) => Promise<Uint8Array>;

interface HubRelayDevice {
	readonly account: string;
	readonly principalId: string;
	readonly sigPrivateKey: Uint8Array | HubDeviceSigner;
	readonly noise: NoiseStaticKey;
}

interface HubRelayOptions {
	readonly origin: string;
	readonly device: HubRelayDevice;
	readonly ticket: () => Effect.Effect<string, TransportError>;
	readonly hostNoiseKey: (hostId: string) => Effect.Effect<Uint8Array, TransportError>;
	readonly webSocket?: (url: string, protocols: readonly string[]) => WebSocket;
}

function hubSocketUrl(origin: string, ticket: string): string {
	const url = new URL("/v1/hub", origin);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("t", ticket);
	return url.href;
}

function transportError(candidate: CarrierCandidate, message: string, retryable = true) {
	return new TransportError({
		code: "dial_failed",
		message,
		retryable,
		carrier: "hub",
		hostId: candidate.hostId,
	});
}

export function dialHubSsp(options: HubRelayOptions): SspByteDialer {
	const factory =
		options.webSocket ??
		((url: string, protocols: readonly string[]) => new WebSocket(url, [...protocols]));
	return (candidate, signal) =>
		Effect.gen(function* () {
			const ticket = yield* options.ticket();
			const hostKey = yield* options.hostNoiseKey(candidate.hostId);
			return yield* Effect.callback<SspByteChannel, TransportError>((resume) => {
				const socket = factory(hubSocketUrl(options.origin, ticket), [HUB_SUBPROTOCOL]);
				socket.binaryType = "arraybuffer";
				let hello: NegotiatedHubHello | undefined;
				let pending: NoiseInitiatorPending | undefined;
				let session: NoiseTransportSession | undefined;
				let settled = false;
				let closedReason: string | undefined;
				let onBytes: ((bytes: Uint8Array<ArrayBuffer>) => void) | undefined;
				let onClose: ((reason: string) => void) | undefined;
				let outbound: Promise<void> = Promise.resolve();
				let inbound: Promise<void> = Promise.resolve();

				const send = (frame: HubBinaryFrame) => {
					if (socket.readyState === WebSocket.OPEN) socket.send(encodeHubBinaryFrame(frame));
				};
				const finish = (reason: string) => {
					if (closedReason !== undefined) return;
					closedReason = reason;
					pending?.discard();
					session?.destroy();
					if (!settled) {
						settled = true;
						resume(Effect.fail(transportError(candidate, reason)));
					}
					onClose?.(reason);
					try {
						socket.close(1000);
					} catch {}
				};
				const abort = () => finish("Hub dial aborted");
				signal.addEventListener("abort", abort, { once: true });

				const channel: SspByteChannel = {
					send: (bytes) => {
						const copy = Uint8Array.from(bytes);
						outbound = outbound
							.then(async () => {
								const active = session;
								if (!active || !hello || closedReason !== undefined) return;
								const limit = Math.min(
									NOISE_MAX_PLAINTEXT_BYTES,
									hello.limits.maxRecord - NOISE_TAG_BYTES,
								);
								if (limit <= 0) {
									finish("Hub record limit too small");
									return;
								}
								for (let offset = 0; offset < copy.byteLength; offset += limit) {
									const record = await Effect.runPromise(
										active.seal(copy.subarray(offset, offset + limit)),
									);
									send({ kind: "DATA", rid: ROUTE_ID, record });
								}
							})
							.catch(() => finish("Hub relay encryption failed"));
					},
					listen: (bytes, closed) => {
						onBytes = bytes;
						onClose = closed;
						if (closedReason !== undefined) closed(closedReason);
					},
					close: () => {
						send({ kind: "CLOSE", rid: ROUTE_ID, reason: 0 });
						finish("Hub relay closed");
					},
				};

				const handle = async (frame: HubBinaryFrame) => {
					if (!hello) {
						if (frame.kind !== "HELLO") return finish("Hub did not greet the device");
						const negotiated = negotiateHubHello(frame.header, options.device.account);
						if (isHubHelloRefusal(negotiated)) return finish(`Hub refused: ${negotiated.reason}`);
						hello = negotiated;
						const challenge = canonicalBytes({
							domain: HUB_AUTH_DOMAIN,
							account: options.device.account,
							principal: options.device.principalId,
							nonce: negotiated.nonce,
						});
						const signer = options.device.sigPrivateKey;
						send({
							kind: "AUTH",
							signature:
								typeof signer === "function"
									? await signer(challenge)
									: p256Sign(signer, challenge),
						});
						return;
					}
					switch (frame.kind) {
						case "READY":
							send({ kind: "OPEN", rid: ROUTE_ID, target: candidate.hostId });
							return;
						case "REFUSED":
							if (frame.rid === ROUTE_ID)
								finish(`Host is not reachable through the hub (${frame.reason})`);
							return;
						case "OPENED": {
							if (frame.rid !== ROUTE_ID) return;
							pending = await Effect.runPromise(
								createNoiseInitiator({
									staticKey: options.device.noise,
									responderStaticPublicKey: hostKey,
									prologue: buildNoisePrologue(
										options.device.account,
										options.device.principalId,
										candidate.hostId,
									),
								}),
							);
							send({ kind: "DATA", rid: ROUTE_ID, record: pending.message1 });
							return;
						}
						case "DATA": {
							if (frame.rid !== ROUTE_ID) return;
							if (!session) {
								const initiator = pending;
								pending = undefined;
								if (!initiator) return finish("Unexpected relay record");
								const finished = await Effect.runPromise(initiator.finish(frame.record));
								session = finished.session;
								settled = true;
								signal.removeEventListener("abort", abort);
								resume(Effect.succeed(channel));
								return;
							}
							const plaintext = await Effect.runPromise(session.open(frame.record));
							onBytes?.(Uint8Array.from(plaintext));
							return;
						}
						case "CLOSE":
							if (frame.rid === ROUTE_ID) finish("Host closed the relay");
							return;
						default:
							return;
					}
				};

				socket.onmessage = (event) => {
					if (typeof event.data === "string") return;
					const bytes = new Uint8Array(event.data as ArrayBuffer);
					inbound = inbound
						.then(() => handle(decodeHubBinaryFrame(bytes, "toPeer")))
						.catch(() => finish("Hub relay failed"));
				};
				socket.onclose = (event) => finish(event.reason || `Hub socket closed (${event.code})`);
				socket.onerror = () => finish("Hub socket failed");
				return Effect.sync(() => {
					if (!settled) finish("Hub dial cancelled");
				});
			});
		});
}

interface HubMailboxOptions {
	readonly device: HubDevice;
	readonly hostKx: (hostId: string) => Effect.Effect<P256PublicJwk | undefined>;
	readonly post: (body: {
		readonly host: string;
		readonly requestId: string;
		readonly thread?: string;
		readonly sealed: string;
	}) => Effect.Effect<number>;
	readonly now?: () => number;
}

const mailMethodForOperation: Readonly<Record<string, (typeof hubMailMethods)[number]>> = {
	"thread.message": "thread.submit",
	"interaction.answer": "interaction.answer",
	"thread.interrupt": "thread.interrupt",
	"thread.visit": "thread.visit",
	"control.halt": "control.halt",
};

export function makeHubMailbox(options: HubMailboxOptions) {
	return (
		hostId: string,
		requestId: string,
		payloadJson: string,
		operationKind: string,
	): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			const method = mailMethodForOperation[operationKind];
			const hostKx = yield* options.hostKx(hostId);
			if (!method || !hostKx) return false;
			let params: unknown;
			try {
				params = JSON.parse(payloadJson);
			} catch {
				return false;
			}
			const thread =
				params !== null &&
				typeof params === "object" &&
				typeof (params as { readonly threadId?: unknown }).threadId === "string"
					? (params as { readonly threadId: string }).threadId
					: undefined;
			const command = signMailCommand(
				options.device.account,
				hostId,
				{
					v: 1,
					method,
					params: params as never,
					requestId,
					...(thread !== undefined ? { thread } : {}),
					device: options.device.principalId,
					issuedAt: (options.now ?? Date.now)(),
				},
				options.device.sigPrivateKey,
			);
			const sealed = yield* sealMailCommand(hostKx, command).pipe(Effect.option);
			if (sealed._tag === "None") return false;
			const status = yield* options.post({
				host: hostId,
				requestId,
				...(thread !== undefined ? { thread } : {}),
				sealed: base64UrlEncode(sealed.value),
			});
			return status === 200 || status === 202;
		});
}

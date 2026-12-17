import { connect, type Socket } from "node:net";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { base64UrlEncode, constantTimeEqual } from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import {
	acceptNoiseResponder,
	buildNoisePrologue,
	NoiseError,
	type NoiseTransportSession,
} from "@hudson/protocol/noise";
import type { VerifiedPrincipal } from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";
import { hostNoiseStaticKey } from "./enrollment.ts";
import type { HostIdentityRecord } from "./identity.ts";

export const noiseRouteClose = { normal: 0, forbidden: 2, failed: 3 } as const;

export interface LocalSspTarget {
	readonly path: string;
	readonly token: string;
}

export interface NoiseBridgeHost {
	readonly accountId: string;
	readonly identity: HostIdentityRecord;
	readonly sockets: { readonly owner: LocalSspTarget; readonly daemon: LocalSspTarget };
}

interface NoiseBridgeCarrier {
	readonly principal: VerifiedPrincipal;
	readonly plaintextLimit: () => number;
	readonly send: (record: Uint8Array) => Effect.Effect<void>;
	readonly closed: (reason: number) => Effect.Effect<void>;
	readonly onBound?: () => void;
	readonly runFork: (effect: Effect.Effect<void>) => void;
}

export interface NoiseBridge {
	readonly receive: (record: Uint8Array) => Effect.Effect<void>;
	readonly close: (reason: number, notify: boolean) => Effect.Effect<void>;
}

const encoder = new TextEncoder();

export function isLiveDevice(
	principal: VerifiedPrincipal | undefined,
): principal is VerifiedPrincipal {
	return principal !== undefined && !principal.revoked && principal.record.kind === "device";
}

export function makeNoiseBridge(host: NoiseBridgeHost, carrier: NoiseBridgeCarrier): NoiseBridge {
	const target =
		carrier.principal.record.role === "admin" ? host.sockets.owner : host.sockets.daemon;
	let session: NoiseTransportSession | undefined;
	let socket: Socket | undefined;
	let helloDecoder: FrameDecoder | undefined = new FrameDecoder();
	let closed = false;

	const close = (reason: number, notify: boolean) =>
		Effect.suspend(() => {
			if (closed) return Effect.void;
			closed = true;
			socket?.destroy();
			session?.destroy();
			return notify ? carrier.closed(reason) : Effect.void;
		});

	const seal = (chunk: Uint8Array) =>
		Effect.gen(function* () {
			const active = session;
			if (!active) return;
			const limit = carrier.plaintextLimit();
			for (let offset = 0; offset < chunk.byteLength; offset += limit) {
				if (closed) return;
				yield* carrier.send(yield* active.seal(chunk.subarray(offset, offset + limit)));
			}
		}).pipe(Effect.catch(() => close(noiseRouteClose.failed, true)));

	const bridge = () => {
		const local = connect(target.path);
		socket = local;
		local.on("data", (chunk: Buffer) => {
			local.pause();
			carrier.runFork(
				seal(new Uint8Array(chunk)).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							if (!closed) local.resume();
						}),
					),
				),
			);
		});
		const end = () => carrier.runFork(close(noiseRouteClose.normal, true));
		local.on("close", end);
		local.on("error", end);
	};

	const writeToLocal = (plaintext: Uint8Array) =>
		Effect.sync(() => {
			if (!socket) return;
			const decoder = helloDecoder;
			if (!decoder) {
				socket.write(plaintext);
				return;
			}
			let first: Uint8Array<ArrayBuffer> | undefined;
			const consumed = decoder.pushFirst(Uint8Array.from(plaintext), (frame) => {
				first = frame;
			});
			if (first === undefined) return;
			helloDecoder = undefined;
			const envelope = decodeEnvelope(first);
			if (envelope.header.t !== "hello") throw new Error("SSP hello required");
			socket.write(
				encodeFramedEnvelope(
					{ ...envelope.header, auth: target.token },
					envelope.body.byteLength > 0 ? envelope.body : undefined,
					envelope.encoding,
				),
			);
			if (consumed < plaintext.byteLength) socket.write(plaintext.subarray(consumed));
		});

	const handshake = (message1: Uint8Array) =>
		Effect.scoped(
			Effect.gen(function* () {
				const pending = yield* Effect.acquireRelease(
					acceptNoiseResponder({
						staticKey: hostNoiseStaticKey(host.identity),
						message1,
						prologue: buildNoisePrologue(
							host.accountId,
							carrier.principal.record.principalId,
							host.identity.hostId,
						),
					}),
					(handle) => Effect.sync(() => handle.discard()),
				);
				const presented = base64UrlEncode(pending.remoteStaticPublicKey);
				const expected = carrier.principal.record.nx;
				if (
					typeof expected !== "string" ||
					!constantTimeEqual(encoder.encode(presented), encoder.encode(expected))
				)
					return yield* new NoiseError({
						code: "handshake_failed",
						message: "The peer's Noise key does not match its membership record",
					});
				const responded = yield* pending.respond(new Uint8Array(0));
				session = responded.session;
				bridge();
				yield* carrier.send(responded.message2);
				carrier.onBound?.();
			}),
		);

	const receive = (record: Uint8Array) =>
		Effect.suspend(() => {
			if (closed) return Effect.void;
			const active = session;
			if (!active)
				return handshake(record).pipe(
					Effect.catch(() => close(noiseRouteClose.forbidden, true)),
					Effect.catchDefect(() => close(noiseRouteClose.forbidden, true)),
				);
			return active.open(record).pipe(
				Effect.flatMap(writeToLocal),
				Effect.catch(() => close(noiseRouteClose.failed, true)),
				Effect.catchDefect(() => close(noiseRouteClose.failed, true)),
			);
		});

	return { receive, close };
}

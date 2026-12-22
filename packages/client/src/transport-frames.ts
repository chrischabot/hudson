import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import {
	BROWSER_FRAME_BYTES_CODEC,
	BrowserFrameInlineFallback,
	type BrowserFramePacket,
	decodeNormalizedBrowserFramePacket,
	negotiateBrowserFrameCodec,
	normalizeBrowserFrameHeader,
	SSP_FEATURE_BROWSER_FRAME_BYTES,
	SspProtocolError,
	sspCloseCodes,
	sspFlowLimits,
} from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

export { BROWSER_FRAME_BYTES_CODEC, negotiateBrowserFrameCodec };

export type SspSubFrame =
	| {
			readonly kind: "SNAP";
			readonly sid: number;
			readonly seq: number;
			readonly state: unknown;
			readonly stale?: boolean;
			readonly cursor?: string;
	  }
	| {
			readonly kind: "UPDATE";
			readonly sid: number;
			readonly seq: number;
			readonly delta: unknown;
			readonly cursor?: string;
	  }
	| {
			readonly kind: "CONTINUED";
			readonly sid: number;
			readonly seq: number;
	  }
	| {
			readonly kind: "END";
			readonly sid: number;
			readonly seq: number;
			readonly reason?: string;
	  };

interface LosslessChannelMessage<T> {
	readonly seq: number;
	readonly bytes: number;
	readonly payload: T;
}

export interface LosslessChannel<T> {
	readonly offer: (payload: T, byteSize: number) => Effect.Effect<boolean>;
	readonly take: () => Effect.Effect<LosslessChannelMessage<T>>;
	readonly pendingBytes: () => Effect.Effect<number>;
	readonly overflowed: () => Effect.Effect<boolean>;
	readonly resetAfterCatchup: () => Effect.Effect<void>;
}

export function createLosslessChannel<T>(
	maxBufferedBytes: number = sspFlowLimits.maxBufferedBytes,
): Effect.Effect<LosslessChannel<T>> {
	return Effect.gen(function* () {
		const queue = yield* Queue.unbounded<LosslessChannelMessage<T>>();
		const bytesRef = yield* Ref.make(0);
		const seqRef = yield* Ref.make(0);
		const overflowRef = yield* Ref.make(false);

		return {
			offer: (payload, byteSize) =>
				Effect.gen(function* () {
					const currentBytes = yield* Ref.get(bytesRef);
					// invariant(ADR-E09): bounded per-peer byte cap with explicit overflow signal for catch-up
					if (currentBytes + byteSize > maxBufferedBytes) {
						yield* Ref.set(overflowRef, true);
						return false;
					}
					const seq = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
					yield* Ref.update(bytesRef, (b) => b + byteSize);
					yield* Queue.offer(queue, { seq, bytes: byteSize, payload });
					return true;
				}),
			take: () =>
				Effect.gen(function* () {
					const item = yield* Queue.take(queue);
					yield* Ref.update(bytesRef, (b) => Math.max(0, b - item.bytes));
					return item;
				}),
			pendingBytes: () => Ref.get(bytesRef),
			overflowed: () => Ref.get(overflowRef),
			resetAfterCatchup: () =>
				Effect.gen(function* () {
					yield* Queue.clear(queue);
					yield* Ref.set(bytesRef, 0);
					yield* Ref.set(overflowRef, false);
				}),
		};
	});
}

export type BrowserInputEventPayload =
	| { readonly type: "takeover" }
	| { readonly type: "handback" }
	| {
			readonly type: "mouse";
			readonly action: "move" | "down" | "up";
			readonly x: number;
			readonly y: number;
			readonly button?: "left" | "right" | "middle";
			readonly clickCount?: number;
			readonly modifiers?: {
				readonly alt?: boolean;
				readonly ctrl?: boolean;
				readonly meta?: boolean;
				readonly shift?: boolean;
			};
	  }
	| {
			readonly type: "wheel";
			readonly x: number;
			readonly y: number;
			readonly deltaX?: number;
			readonly deltaY?: number;
			readonly modifiers?: {
				readonly alt?: boolean;
				readonly ctrl?: boolean;
				readonly meta?: boolean;
				readonly shift?: boolean;
			};
	  }
	| {
			readonly type: "key";
			readonly action?: "press" | "down" | "up";
			readonly down?: boolean;
			readonly key: string;
			readonly code?: string;
			readonly text?: string;
			readonly modifiers?: {
				readonly alt?: boolean;
				readonly ctrl?: boolean;
				readonly meta?: boolean;
				readonly shift?: boolean;
			};
			readonly mac?: boolean;
	  }
	| { readonly type: "text"; readonly text: string }
	| {
			readonly type: "navigate";
			readonly action?: "goto" | "back" | "forward" | "reload";
			readonly url?: string;
	  };

function decodeBase64Bytes(raw: string): Uint8Array<ArrayBuffer> {
	const bin = atob(raw);
	const out = new Uint8Array(new ArrayBuffer(bin.length));
	for (let i = 0; i < bin.length; i++) {
		out[i] = bin.charCodeAt(i);
	}
	return out;
}

export function decodeLiveViewWireFrame(payload: Uint8Array | unknown): {
	readonly codec: typeof SSP_FEATURE_BROWSER_FRAME_BYTES | "inline-base64";
	readonly packet: BrowserFramePacket;
} {
	if (payload instanceof Uint8Array) {
		return {
			codec: SSP_FEATURE_BROWSER_FRAME_BYTES,
			packet: decodeNormalizedBrowserFramePacket(payload),
		};
	}
	const fallback = Schema.decodeUnknownSync(BrowserFrameInlineFallback)(payload);
	const body = decodeBase64Bytes(fallback.dataBase64);
	if (hexEncode(sha256(body)) !== fallback.sha256) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Inline base64 browser frame sha256 mismatch",
		});
	}
	return {
		codec: "inline-base64",
		packet: {
			header: normalizeBrowserFrameHeader(fallback.header, body.byteLength),
			body,
		},
	};
}

export function buildBrowserInputCall(
	tabId: string | number,
	event: BrowserInputEventPayload,
	hostId?: string,
): {
	readonly method: "browser.input";
	readonly params: {
		readonly tabId: string | number;
		readonly event: BrowserInputEventPayload;
		readonly hostId?: string;
	};
} {
	return {
		method: "browser.input",
		params: {
			tabId,
			event,
			...(hostId !== undefined ? { hostId } : {}),
		},
	};
}

export function buildBrowserFrameAckMessage(seq: number): string {
	return JSON.stringify({ type: "ack", seq });
}

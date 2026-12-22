import { Buffer } from "node:buffer";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { negotiateBrowserFrameCodec, SSP_FEATURE_BROWSER_FRAME_BYTES } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import type { BrokerFault } from "./errors.ts";

export const BROWSER_FRAME_FEATURE = SSP_FEATURE_BROWSER_FRAME_BYTES;
const MAX_LIVE_VIEW_FRAME_BYTES = 4 * 1024 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export interface LiveViewFrameHeader {
	readonly seq: number;
	readonly tabId: string;
	readonly width: number;
	readonly height: number;
	readonly timestampMs: number;
	readonly mimeType: "image/jpeg";
	readonly byteLength: number;
	readonly url?: string;
	readonly title?: string;
	readonly controlState?: "agent" | "owner" | "handoff";
	readonly streamSource?: "browser" | "simulator";
	readonly generation?: number;
	readonly foldAngle?: number;
}

interface LiveViewControlEvent {
	readonly seq: number;
	readonly tabId: string;
	readonly kind: "owner_control" | "agent_control" | "handoff_begin" | "handoff_end" | "tab_closed";
	readonly reason?: string;
	readonly timestampMs: number;
}

interface LegacyLiveViewFrame {
	readonly mode: "legacy";
	readonly header: LiveViewFrameHeader;
	readonly sha256: string;
	readonly dataBase64: string;
}

interface BinaryLiveViewFrame {
	readonly mode: "binary";
	readonly header: LiveViewFrameHeader;
	readonly payload: Uint8Array<ArrayBuffer>;
}

type DeliveredLiveViewMessage =
	| { readonly kind: "frame"; readonly frame: BinaryLiveViewFrame | LegacyLiveViewFrame }
	| { readonly kind: "control"; readonly event: LiveViewControlEvent };

class SharedFrameBuffer {
	#refCount = 1;
	readonly #bytes: Uint8Array<ArrayBuffer>;
	readonly header: LiveViewFrameHeader;

	constructor(header: LiveViewFrameHeader, bytes: Uint8Array<ArrayBuffer>) {
		this.header = header;
		this.#bytes = bytes;
	}

	get refCount(): number {
		return this.#refCount;
	}

	get bytes(): Uint8Array<ArrayBuffer> {
		return this.#bytes;
	}

	retain(): Uint8Array<ArrayBuffer> {
		if (this.#refCount <= 0) {
			throw new Error("Cannot retain released SharedFrameBuffer");
		}
		this.#refCount += 1;
		return this.#bytes;
	}

	release(): number {
		if (this.#refCount > 0) {
			this.#refCount -= 1;
		}
		return this.#refCount;
	}
}

export function encodeBrowserFrameBytesV1(
	header: LiveViewFrameHeader,
	jpegBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
	if (jpegBytes.byteLength > MAX_LIVE_VIEW_FRAME_BYTES) {
		throw new RangeError(`Live view JPEG frame exceeds ${MAX_LIVE_VIEW_FRAME_BYTES} bytes`);
	}
	const {
		streamSource: _streamSource,
		generation: _generation,
		foldAngle: _foldAngle,
		...baseHeader
	} = header;
	const wireHeader = {
		...baseHeader,
		byteLength: jpegBytes.byteLength,
	};
	const headerJson = textEncoder.encode(JSON.stringify(wireHeader));
	const total = 4 + headerJson.byteLength + jpegBytes.byteLength;
	const out = new Uint8Array(new ArrayBuffer(total));
	const view = new DataView(out.buffer);
	view.setUint32(0, headerJson.byteLength >>> 0, false);
	out.set(headerJson, 4);
	out.set(jpegBytes, 4 + headerJson.byteLength);
	return out;
}

export function decodeBrowserFrameBytesV1(frame: Uint8Array): {
	readonly header: LiveViewFrameHeader;
	readonly jpegBytes: Uint8Array<ArrayBuffer>;
} {
	if (frame.byteLength < 4) {
		throw new RangeError("Truncated browser-frame-bytes.v1 prefix");
	}
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	const headerLen = view.getUint32(0, false);
	const bodyOffset = 4 + headerLen;
	if (headerLen === 0 || bodyOffset > frame.byteLength) {
		throw new RangeError("Invalid browser-frame-bytes.v1 header length");
	}
	const bodyLen = frame.byteLength - bodyOffset;
	const raw = JSON.parse(textDecoder.decode(frame.subarray(4, bodyOffset))) as Record<
		string,
		unknown
	>;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new RangeError("Invalid browser-frame-bytes.v1 header object");
	}
	const rawTab = raw.tabId ?? raw.tab;
	const tabId =
		typeof rawTab === "string"
			? rawTab
			: typeof rawTab === "number" && Number.isSafeInteger(rawTab)
				? String(rawTab)
				: "";
	const seq = raw.seq ?? raw.frameSeq;
	const timestampMs = raw.timestampMs ?? raw.capturedAtMs;
	const width = raw.width;
	const height = raw.height;
	const mime = raw.mimeType ?? raw.mime ?? "image/jpeg";
	if (
		tabId.length === 0 ||
		typeof seq !== "number" ||
		!Number.isSafeInteger(seq) ||
		seq < 0 ||
		typeof timestampMs !== "number" ||
		!Number.isSafeInteger(timestampMs) ||
		timestampMs < 0 ||
		typeof width !== "number" ||
		!Number.isSafeInteger(width) ||
		width <= 0 ||
		typeof height !== "number" ||
		!Number.isSafeInteger(height) ||
		height <= 0 ||
		mime !== "image/jpeg"
	) {
		throw new RangeError("Invalid browser-frame-bytes.v1 header fields");
	}
	const declaredByteLength = typeof raw.byteLength === "number" ? raw.byteLength : undefined;
	if (declaredByteLength !== undefined && declaredByteLength !== bodyLen) {
		throw new RangeError(
			`browser-frame-bytes.v1 body length mismatch: declared ${declaredByteLength}, actual ${bodyLen}`,
		);
	}
	const jpegBytes =
		frame.buffer instanceof ArrayBuffer
			? new Uint8Array(frame.buffer, frame.byteOffset + bodyOffset, bodyLen)
			: new Uint8Array(frame.subarray(bodyOffset));
	const controlState = raw.controlState;
	const header: LiveViewFrameHeader = {
		seq,
		tabId,
		width,
		height,
		timestampMs,
		mimeType: "image/jpeg",
		byteLength: bodyLen,
		...(typeof raw.url === "string" ? { url: raw.url } : {}),
		...(typeof raw.title === "string" ? { title: raw.title } : {}),
		...(controlState === "agent" || controlState === "handoff" || controlState === "owner"
			? { controlState }
			: {}),
	};
	return { header, jpegBytes };
}

function encodeLegacyLiveViewFrame(
	header: LiveViewFrameHeader,
	jpegBytes: Uint8Array,
): LegacyLiveViewFrame {
	return {
		mode: "legacy",
		header,
		sha256: hexEncode(sha256(jpegBytes)),
		dataBase64: Buffer.from(jpegBytes).toString("base64"),
	};
}

interface LiveViewViewerHandle {
	readonly viewerId: string;
	readonly tabId: string;
	readonly supportsBinary: boolean;
	readonly ackFrame: (seq: number) => Effect.Effect<void>;
	readonly disconnect: () => Effect.Effect<void>;
}

interface ViewerSlotState {
	readonly viewerId: string;
	readonly tabId: string;
	readonly supportsBinary: boolean;
	readonly onMessage: (msg: DeliveredLiveViewMessage) => void;
	inFlightSeq: number | undefined;
	inFlightBuffer: SharedFrameBuffer | undefined;
	pendingFrame: SharedFrameBuffer | undefined;
	coalescedCount: number;
	deliveredFrames: number;
	deliveredControls: number;
	readonly controlQueue: LiveViewControlEvent[];
	disconnected: boolean;
}

interface LiveViewStats {
	readonly activeCaptures: number;
	readonly activeViewers: number;
	readonly liveFrameBuffers: number;
	readonly coalescedFrames: number;
	readonly deliveredFrames: number;
	readonly deliveredControls: number;
	readonly captureStarts: number;
	readonly captureStops: number;
}

type LiveViewInputEvent =
	| { readonly type: "takeover" }
	| { readonly type: "handback" }
	| {
			readonly type: "mouse";
			readonly action: "move" | "down" | "up";
			readonly x: number;
			readonly y: number;
			readonly button?: "left" | "right" | "middle";
			readonly clickCount?: number;
			readonly modifiers?: Readonly<Record<string, boolean>>;
	  }
	| {
			readonly type: "wheel";
			readonly x: number;
			readonly y: number;
			readonly deltaX?: number;
			readonly deltaY?: number;
			readonly modifiers?: Readonly<Record<string, boolean>>;
	  }
	| {
			readonly type: "key";
			readonly action?: "press" | "down" | "up";
			readonly down?: boolean;
			readonly key: string;
			readonly code?: string;
			readonly text?: string;
			readonly modifiers?: Readonly<Record<string, boolean>>;
			readonly mac?: boolean;
	  }
	| { readonly type: "text"; readonly text: string }
	| {
			readonly type: "navigate";
			readonly action?: "goto" | "back" | "forward" | "reload";
			readonly url?: string;
	  };

export interface LiveViewHub {
	readonly attachViewer: (options: {
		readonly viewerId: string;
		readonly tabId: string;
		readonly peerFeatures: readonly string[];
		readonly onMessage: (msg: DeliveredLiveViewMessage) => void;
	}) => Effect.Effect<LiveViewViewerHandle>;
	readonly attachViewerScoped: (options: {
		readonly viewerId: string;
		readonly tabId: string;
		readonly peerFeatures: readonly string[];
		readonly onMessage: (msg: DeliveredLiveViewMessage) => void;
	}) => Effect.Effect<LiveViewViewerHandle, never, Scope.Scope>;
	readonly publishFrame: (
		header: LiveViewFrameHeader,
		jpegBytes: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<{ readonly delivered: number; readonly coalesced: number }>;
	readonly publishControl: (event: LiveViewControlEvent) => Effect.Effect<number>;
	readonly sendInput?: (
		tabId: string,
		event: LiveViewInputEvent,
	) => Effect.Effect<void, BrokerFault>;
	readonly stats: () => Effect.Effect<LiveViewStats>;
	readonly isCapturing: (tabId: string) => Effect.Effect<boolean>;
}

export function makeLiveViewHub(hooks?: {
	readonly onStartCapture?: (tabId: string) => void;
	readonly onStopCapture?: (tabId: string) => void;
	readonly onInput?: (tabId: string, event: LiveViewInputEvent) => Effect.Effect<void, BrokerFault>;
}): Effect.Effect<LiveViewHub> {
	return Effect.gen(function* () {
		const viewersByTabRef = yield* Ref.make(new Map<string, Map<string, ViewerSlotState>>());
		const trackedBuffers = new Set<SharedFrameBuffer>();
		let captureStarts = 0;
		let captureStops = 0;
		let totalCoalesced = 0;
		let totalDeliveredFrames = 0;
		let totalDeliveredControls = 0;

		const releaseBuffer = (buf: SharedFrameBuffer | undefined): void => {
			if (!buf) return;
			const remaining = buf.release();
			if (remaining <= 0) {
				trackedBuffers.delete(buf);
			}
		};

		const flushViewerControls = (slot: ViewerSlotState): void => {
			if (slot.disconnected) return;
			while (slot.controlQueue.length > 0) {
				const ev = slot.controlQueue.shift();
				if (!ev) break;
				slot.deliveredControls += 1;
				totalDeliveredControls += 1;
				slot.onMessage({ kind: "control", event: ev });
			}
		};

		const dispatchFrameToViewer = (slot: ViewerSlotState, buf: SharedFrameBuffer): void => {
			if (slot.disconnected) {
				releaseBuffer(buf);
				return;
			}
			slot.inFlightSeq = buf.header.seq;
			slot.inFlightBuffer = buf;
			slot.deliveredFrames += 1;
			totalDeliveredFrames += 1;
			if (slot.supportsBinary) {
				const payload = encodeBrowserFrameBytesV1(buf.header, buf.bytes);
				slot.onMessage({
					kind: "frame",
					frame: { mode: "binary", header: buf.header, payload },
				});
			} else {
				slot.onMessage({
					kind: "frame",
					frame: encodeLegacyLiveViewFrame(buf.header, buf.bytes),
				});
			}
		};

		const disconnectViewer = (tabId: string, viewerId: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				let shouldStopCapture = false;
				yield* Ref.update(viewersByTabRef, (byTab) => {
					const tabViewers = byTab.get(tabId);
					if (!tabViewers) return byTab;
					const slot = tabViewers.get(viewerId);
					if (!slot || slot.disconnected) return byTab;
					slot.disconnected = true;
					releaseBuffer(slot.inFlightBuffer);
					slot.inFlightBuffer = undefined;
					slot.inFlightSeq = undefined;
					releaseBuffer(slot.pendingFrame);
					slot.pendingFrame = undefined;
					slot.controlQueue.length = 0;
					const nextTabViewers = new Map(tabViewers);
					nextTabViewers.delete(viewerId);
					const nextByTab = new Map(byTab);
					if (nextTabViewers.size === 0) {
						nextByTab.delete(tabId);
						shouldStopCapture = true;
					} else {
						nextByTab.set(tabId, nextTabViewers);
					}
					return nextByTab;
				});
				if (shouldStopCapture) {
					captureStops += 1;
					hooks?.onStopCapture?.(tabId);
				}
			});

		const attachViewer: LiveViewHub["attachViewer"] = (opts) =>
			Effect.gen(function* () {
				const supportsBinary =
					negotiateBrowserFrameCodec(opts.peerFeatures) === BROWSER_FRAME_FEATURE;
				const slot: ViewerSlotState = {
					viewerId: opts.viewerId,
					tabId: opts.tabId,
					supportsBinary,
					onMessage: opts.onMessage,
					inFlightSeq: undefined,
					inFlightBuffer: undefined,
					pendingFrame: undefined,
					coalescedCount: 0,
					deliveredFrames: 0,
					deliveredControls: 0,
					controlQueue: [],
					disconnected: false,
				};
				let shouldStartCapture = false;
				yield* Ref.update(viewersByTabRef, (byTab) => {
					const nextByTab = new Map(byTab);
					const existing = nextByTab.get(opts.tabId);
					const nextTab = new Map(existing ?? []);
					if (nextTab.size === 0) shouldStartCapture = true;
					nextTab.set(opts.viewerId, slot);
					nextByTab.set(opts.tabId, nextTab);
					return nextByTab;
				});
				if (shouldStartCapture) {
					captureStarts += 1;
					hooks?.onStartCapture?.(opts.tabId);
				}

				return {
					viewerId: opts.viewerId,
					tabId: opts.tabId,
					supportsBinary,
					ackFrame: (seq) =>
						Effect.sync(() => {
							if (slot.disconnected) return;
							if (slot.inFlightSeq !== seq) return;
							releaseBuffer(slot.inFlightBuffer);
							slot.inFlightBuffer = undefined;
							slot.inFlightSeq = undefined;
							flushViewerControls(slot);
							if (slot.pendingFrame) {
								const nextBuf = slot.pendingFrame;
								slot.pendingFrame = undefined;
								dispatchFrameToViewer(slot, nextBuf);
							}
						}),
					disconnect: () => disconnectViewer(opts.tabId, opts.viewerId),
				} satisfies LiveViewViewerHandle;
			});

		const attachViewerScoped: LiveViewHub["attachViewerScoped"] = (opts) =>
			Effect.acquireRelease(attachViewer(opts), (handle) => handle.disconnect());

		const publishFrame: LiveViewHub["publishFrame"] = (header, jpegBytes) =>
			Effect.gen(function* () {
				const byTab = yield* Ref.get(viewersByTabRef);
				const tabViewers = byTab.get(header.tabId);
				if (!tabViewers || tabViewers.size === 0) {
					return { delivered: 0, coalesced: 0 };
				}
				const shared = new SharedFrameBuffer(header, jpegBytes);
				trackedBuffers.add(shared);
				let delivered = 0;
				let coalesced = 0;
				for (const slot of tabViewers.values()) {
					if (slot.disconnected) continue;
					flushViewerControls(slot);
					shared.retain();
					if (slot.inFlightSeq === undefined) {
						dispatchFrameToViewer(slot, shared);
						delivered += 1;
					} else {
						// invariant(03-host-broker §173): 1-slot latest-frame coalescing replaces unconsumed visual frame
						if (slot.pendingFrame) {
							releaseBuffer(slot.pendingFrame);
							slot.coalescedCount += 1;
							totalCoalesced += 1;
							coalesced += 1;
						}
						slot.pendingFrame = shared;
					}
				}
				releaseBuffer(shared);
				return { delivered, coalesced };
			});

		const publishControl: LiveViewHub["publishControl"] = (event) =>
			Effect.gen(function* () {
				const byTab = yield* Ref.get(viewersByTabRef);
				const tabViewers = byTab.get(event.tabId);
				if (!tabViewers || tabViewers.size === 0) return 0;
				let count = 0;
				for (const slot of tabViewers.values()) {
					if (slot.disconnected) continue;
					slot.controlQueue.push(event);
					flushViewerControls(slot);
					count += 1;
				}
				return count;
			});

		const stats: LiveViewHub["stats"] = () =>
			Ref.get(viewersByTabRef).pipe(
				Effect.map((byTab) => {
					let activeViewers = 0;
					for (const set of byTab.values()) activeViewers += set.size;
					let liveFrameBuffers = 0;
					for (const buf of trackedBuffers) {
						if (buf.refCount > 0) liveFrameBuffers += 1;
					}
					return {
						activeCaptures: byTab.size,
						activeViewers,
						liveFrameBuffers,
						coalescedFrames: totalCoalesced,
						deliveredFrames: totalDeliveredFrames,
						deliveredControls: totalDeliveredControls,
						captureStarts,
						captureStops,
					};
				}),
			);

		const isCapturing: LiveViewHub["isCapturing"] = (tabId) =>
			Ref.get(viewersByTabRef).pipe(Effect.map((byTab) => (byTab.get(tabId)?.size ?? 0) > 0));

		return {
			attachViewer,
			attachViewerScoped,
			publishFrame,
			publishControl,
			...(hooks?.onInput ? { sendInput: hooks.onInput } : {}),
			stats,
			isCapturing,
		} satisfies LiveViewHub;
	});
}

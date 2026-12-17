import { Buffer } from "node:buffer";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { SSP_FEATURE_BROWSER_FRAME_BYTES } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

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
	const headerJson = textEncoder.encode(JSON.stringify(header));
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
	if (headerLen === 0 || 4 + headerLen > frame.byteLength) {
		throw new RangeError("Invalid browser-frame-bytes.v1 header length");
	}
	const header = JSON.parse(
		textDecoder.decode(frame.subarray(4, 4 + headerLen)),
	) as LiveViewFrameHeader;
	const bodySlice = frame.subarray(4 + headerLen);
	if (bodySlice.byteLength !== header.byteLength) {
		throw new RangeError(
			`browser-frame-bytes.v1 body length mismatch: declared ${header.byteLength}, actual ${bodySlice.byteLength}`,
		);
	}
	const jpegBytes = new Uint8Array(new ArrayBuffer(bodySlice.byteLength));
	jpegBytes.set(bodySlice);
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
	readonly stats: () => Effect.Effect<LiveViewStats>;
	readonly isCapturing: (tabId: string) => Effect.Effect<boolean>;
}

export function makeLiveViewHub(hooks?: {
	readonly onStartCapture?: (tabId: string) => void;
	readonly onStopCapture?: (tabId: string) => void;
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
				const supportsBinary = opts.peerFeatures.includes(BROWSER_FRAME_FEATURE);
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
			stats,
			isCapturing,
		} satisfies LiveViewHub;
	});
}

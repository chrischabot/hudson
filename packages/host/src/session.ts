import { dlopen, FFIType, ptr } from "bun:ffi";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	readFileSync,
	readSync,
	unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	decodeEnvelope,
	type Envelope,
	utf8ByteLength,
	varintSize,
	type WireHeader,
	writeUtf8Into,
	writeVarint,
} from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import type { WireLimits } from "@hudson/protocol/limits";
import {
	negotiateSspHello,
	SSP_MIN_MINOR,
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	type SspCompressionCodec,
	SspHeader,
	SspHello,
	type SspKnownFeature,
	type SspSnapMode,
	type SspSubscriptionCursor,
	sspCloseCodes,
	sspConversationReplayLimits,
	sspFlowLimits,
	sspKnownFeatures,
	sspSessionDefaults,
	sspWireLimits,
} from "@hudson/protocol/ssp";
import { RingQueue } from "@hudson/shared/ring";
import {
	assertPrivateDirectorySync,
	atomicPublishSync,
	ensurePrivateDirectorySync,
	openPrivateFileSync,
	publishContentAddressedSync,
} from "@hudson/store/fs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { HostCallError, HostStoreError } from "./errors.ts";
import { flushSocketWrites, type SocketWriteState, writeControlFrame } from "./socket-write.ts";

const utf8Encoder = new TextEncoder();
const EMPTY_BYTES: Uint8Array<ArrayBuffer> = new Uint8Array(0);
const MAX_BLOB_RANGE_CHUNK = sspFlowLimits.localPartBytes;
const VALID_BLOB_DIGEST_RE = /^(?:sha256:)?[a-f0-9]{64}$/u;

const PRE_AUTH_MAX_BUFFER_BYTES = 64 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;

function encodeUpdHeaderPrefix(
	sharedHeaderHead: string,
	sid: number,
	bodyByteLength: number,
): Uint8Array<ArrayBuffer> {
	const jsonText = `${sharedHeaderHead}${sid}}`;
	const jsonLen = utf8ByteLength(jsonText);
	const varintLen = varintSize(jsonLen);
	const envelopeLen = 1 + varintLen + jsonLen + bodyByteLength;
	const prefix = new Uint8Array(4 + 1 + varintLen + jsonLen);
	prefix[0] = (envelopeLen >>> 24) & 0xff;
	prefix[1] = (envelopeLen >>> 16) & 0xff;
	prefix[2] = (envelopeLen >>> 8) & 0xff;
	prefix[3] = envelopeLen & 0xff;
	prefix[4] = 0;
	const afterVarint = writeVarint(prefix, 5, jsonLen);
	writeUtf8Into(jsonText, prefix, afterVarint, jsonLen);
	return prefix;
}

function encodeFramedHeaderPrefix(
	header: WireHeader,
	bodyByteLength: number,
): Uint8Array<ArrayBuffer> {
	const jsonText = JSON.stringify(header);
	const jsonLen = utf8ByteLength(jsonText);
	const varintLen = varintSize(jsonLen);
	const envelopeLen = 1 + varintLen + jsonLen + bodyByteLength;
	const prefix = new Uint8Array(4 + 1 + varintLen + jsonLen);
	prefix[0] = (envelopeLen >>> 24) & 0xff;
	prefix[1] = (envelopeLen >>> 16) & 0xff;
	prefix[2] = (envelopeLen >>> 8) & 0xff;
	prefix[3] = envelopeLen & 0xff;
	prefix[4] = 0;
	const afterVarint = writeVarint(prefix, 5, jsonLen);
	writeUtf8Into(jsonText, prefix, afterVarint, jsonLen);
	return prefix;
}

function concatFrameParts(
	headerPrefix: Uint8Array<ArrayBuffer>,
	bodyBytes: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
	if (bodyBytes.byteLength === 0) return headerPrefix;
	if (headerPrefix.byteLength === 0) return bodyBytes;
	const out = new Uint8Array(headerPrefix.byteLength + bodyBytes.byteLength);
	out.set(headerPrefix, 0);
	out.set(bodyBytes, headerPrefix.byteLength);
	return out;
}

interface PeerCredentials {
	readonly uid: number;
	readonly pid: number | null;
}

export interface PeerUidInspector {
	readonly inspectPeerUid: (fd: number | undefined) => number | null;
	readonly inspectPeerCredentials?: (fd: number | undefined) => PeerCredentials | null;
}

function readProc(pid: number, file: string): string | null {
	try {
		return readFileSync(`/proc/${pid}/${file}`, "utf8");
	} catch {
		return null;
	}
}

export function verifyLocalPeerPid(
	pid: number | null,
	readParentPid?: (pid: number) => number | null,
): boolean {
	if (pid === null) return process.platform !== "darwin" && process.platform !== "linux";
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	const seen = new Set<number>();
	for (let hop = 0, current = pid; hop <= 128; hop++) {
		if (seen.has(current)) return false;
		seen.add(current);
		if (process.platform === "linux") {
			const cgroup = readProc(current, "cgroup");
			if (cgroup !== null && /(?:hudson-tool-|river-pilot-tool-)/u.test(cgroup)) return false;
			if (
				readProc(current, "environ")
					?.split("\0")
					.some((e) => e === "HUDSON_TOOL_PARENT=1" || e.startsWith("HUDSON_SANDBOX_EXTERNAL="))
			) {
				return false;
			}
		}
		if (current === process.pid || current <= 1) return true;
		let next: number | null = null;
		if (readParentPid !== undefined) next = readParentPid(current);
		else if (process.platform === "darwin") {
			createPeerInspector();
			next = cachedNativePeerInspector?.parentPid?.(current) ?? null;
		} else if (process.platform === "linux") {
			const stat = readProc(current, "stat");
			const rparen = stat?.lastIndexOf(")") ?? -1;
			if (stat !== null && rparen !== -1) {
				const ppid = Number(
					stat
						.slice(rparen + 2)
						.trimStart()
						.split(/\s+/u)[1],
				);
				next = Number.isSafeInteger(ppid) && ppid >= 0 ? ppid : null;
			}
		}
		if (next === null || next < 0) return false;
		current = next;
	}
	return false;
}

let cachedNativePeerInspector:
	| (PeerUidInspector & { readonly parentPid?: (pid: number) => number | null })
	| undefined;

export function createPeerInspector(): PeerUidInspector {
	if (cachedNativePeerInspector !== undefined) return cachedNativePeerInspector;
	if (process.platform === "darwin") {
		const libc = dlopen("libSystem.B.dylib", {
			getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
			getsockopt: {
				args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
			proc_pidinfo: {
				args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
				returns: FFIType.i32,
			},
		});
		const inspectPeerCredentials = (fd: number | undefined): PeerCredentials | null => {
			if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return null;
			const euid = new Uint32Array(1);
			const egid = new Uint32Array(1);
			if (libc.symbols.getpeereid(fd, ptr(euid), ptr(egid)) !== 0 || euid[0] === undefined)
				return null;
			const pidBuf = new Int32Array(1);
			const lenBuf = new Uint32Array([4]);
			const ok =
				libc.symbols.getsockopt(fd, 0, 2, ptr(pidBuf), ptr(lenBuf)) === 0 && lenBuf[0] === 4;
			return { uid: euid[0], pid: ok && (pidBuf[0] ?? 0) > 0 ? (pidBuf[0] ?? null) : null };
		};
		cachedNativePeerInspector = {
			inspectPeerCredentials,
			inspectPeerUid: (fd) => inspectPeerCredentials(fd)?.uid ?? null,
			parentPid: (pid) => {
				const buf = new Uint8Array(136);
				return libc.symbols.proc_pidinfo(pid, 3, 0n, ptr(buf), 136) < 20
					? null
					: new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(16, true);
			},
		};
		return cachedNativePeerInspector;
	}
	if (process.platform === "linux") {
		const libc = dlopen("libc.so.6", {
			getsockopt: {
				args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
				returns: FFIType.i32,
			},
		});
		// external(linux-ucred): SOL_SOCKET = 1, SO_PEERCRED = 17, struct ucred { pid_t pid; uid_t uid; gid_t gid; }.
		const inspectPeerCredentials = (fd: number | undefined): PeerCredentials | null => {
			if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return null;
			const ucred = new Int32Array(3);
			const optlen = new Uint32Array([12]);
			if (libc.symbols.getsockopt(fd, 1, 17, ptr(ucred), ptr(optlen)) !== 0 || optlen[0] !== 12)
				return null;
			return { uid: (ucred[1] ?? 0) >>> 0, pid: (ucred[0] ?? 0) > 0 ? (ucred[0] ?? null) : null };
		};
		cachedNativePeerInspector = {
			inspectPeerCredentials,
			inspectPeerUid: (fd) => inspectPeerCredentials(fd)?.uid ?? null,
		};
		return cachedNativePeerInspector;
	}
	cachedNativePeerInspector = { inspectPeerCredentials: () => null, inspectPeerUid: () => null };
	return cachedNativePeerInspector;
}

interface ChannelRevision {
	readonly seq: number;
	readonly epoch: string;
	readonly cursor: SspSubscriptionCursor;
	readonly bodyBytes: Uint8Array<ArrayBuffer>;
	readonly createdAtMs: number;
	readonly replaceable: boolean;
	readonly equivalenceKey: string;
}

interface SnapshotResult {
	readonly mode: SspSnapMode;
	readonly seq: number;
	readonly epoch: string;
	readonly cursor: SspSubscriptionCursor;
	readonly bodyBytes: Uint8Array<ArrayBuffer>;
	readonly reason?: string;
}

type ChannelSnapshotProvider = (request: {
	readonly channel: string;
	readonly fromSeq: number | undefined;
	readonly fromEpoch: string | undefined;
	readonly freshFromHead: number | undefined;
}) => SnapshotResult;

interface SubscriberSink {
	readonly write: (frame: Uint8Array<ArrayBuffer>, logicalBytes: number) => number;
	readonly writeParts?: (
		headerPrefix: Uint8Array<ArrayBuffer>,
		bodyBytes: Uint8Array<ArrayBuffer>,
		logicalBytes: number,
	) => number;
	readonly onClose?: (reason: string) => void;
}

interface SubscriberOptions {
	readonly sid: number;
	readonly channel: string;
	readonly fromSeq?: number;
	readonly fromEpoch?: string;
	readonly freshFromHead?: number;
	readonly equivalenceKey?: string;
	readonly maxBufferedBytes?: number;
	readonly staleBufferedBytes?: number;
	readonly maxInFlight?: number;
	readonly sink: SubscriberSink;
}

interface SubscriberSnapshotState {
	readonly id: number;
	readonly sid: number;
	readonly channel: string;
	readonly generation: number;
	readonly lastSentSeq: number;
	readonly lastAckedSeq: number;
	readonly inFlight: number;
	readonly queuedBytes: number;
	readonly paused: boolean;
	readonly closed: boolean;
}

interface OutboundFrameRef {
	readonly headerPrefix: Uint8Array<ArrayBuffer>;
	readonly bodyBytes: Uint8Array<ArrayBuffer>;
	readonly totalBytes: number;
	offset: number;
	materialized?: Uint8Array<ArrayBuffer>;
	readonly seq: number;
	readonly generation: number;
	readonly isStateUpdate: boolean;
}

export class Subscriber {
	readonly id: number;
	readonly sid: number;
	readonly channel: string;
	readonly equivalenceKey: string;
	readonly maxBufferedBytes: number;
	readonly staleBufferedBytes: number;
	readonly maxInFlight: number;

	generation = 1;
	lastSentSeq = 0;
	lastAckedSeq = 0;
	inFlight = 0;
	queuedBytes = 0;
	paused = false;
	closed = false;

	#sink: SubscriberSink | undefined;
	#outbound: RingQueue<OutboundFrameRef> | undefined;

	constructor(id: number, options: SubscriberOptions) {
		this.id = id;
		this.sid = options.sid;
		this.channel = options.channel;
		this.equivalenceKey = options.equivalenceKey ?? "default";
		this.maxBufferedBytes = options.maxBufferedBytes ?? sspFlowLimits.maxBufferedBytes;
		this.staleBufferedBytes = options.staleBufferedBytes ?? sspFlowLimits.staleBufferedBytes;
		this.maxInFlight = options.maxInFlight ?? sspFlowLimits.stateUpdatesInFlight;
		this.#sink = options.sink;
	}

	deliverFrame(
		frame: Uint8Array<ArrayBuffer>,
		seq: number,
		isStateUpdate: boolean,
		onDropSlow: () => void,
	): boolean {
		return this.deliverFrameParts(frame, EMPTY_BYTES, seq, isStateUpdate, onDropSlow);
	}

	deliverFrameParts(
		headerPrefix: Uint8Array<ArrayBuffer>,
		bodyBytes: Uint8Array<ArrayBuffer>,
		seq: number,
		isStateUpdate: boolean,
		onDropSlow: () => void,
	): boolean {
		if (this.closed || this.#sink === undefined) return false;
		const totalBytes = headerPrefix.byteLength + bodyBytes.byteLength;
		const item: OutboundFrameRef = {
			headerPrefix,
			bodyBytes,
			totalBytes,
			offset: 0,
			seq,
			generation: this.generation,
			isStateUpdate,
		};

		if (
			this.queuedBytes === 0 &&
			(this.#outbound === undefined || this.#outbound.empty) &&
			(!isStateUpdate || this.inFlight < this.maxInFlight)
		) {
			const accepted = this.#writeItem(item);
			item.offset += accepted;
			if (item.offset >= totalBytes) {
				if (isStateUpdate) {
					this.lastSentSeq = Math.max(this.lastSentSeq, seq);
					this.inFlight += 1;
				}
				return true;
			}
			const remaining = totalBytes - item.offset;
			if (this.queuedBytes + remaining > this.maxBufferedBytes) {
				this.close("slow_peer_backpressure");
				onDropSlow();
				return false;
			}
			this.#enqueue(item, remaining);
			return true;
		}

		if (this.queuedBytes + totalBytes > this.maxBufferedBytes) {
			this.close("slow_peer_backpressure");
			onDropSlow();
			return false;
		}

		this.#enqueue(item, totalBytes);
		return true;
	}

	ack(seq: number, generation?: number): void {
		if (this.closed) return;
		if (generation !== undefined && generation !== this.generation) {
			return;
		}
		if (!Number.isSafeInteger(seq) || seq < this.lastAckedSeq || seq > this.lastSentSeq) {
			throw new HostCallError({
				code: "invalid",
				message: `Invalid ACK sequence ${seq} (sent=${this.lastSentSeq}, acked=${this.lastAckedSeq})`,
			});
		}
		const ackedDelta = seq - this.lastAckedSeq;
		this.lastAckedSeq = seq;
		this.inFlight = Math.max(0, this.inFlight - ackedDelta);
		this.pump();
	}

	drain(): void {
		if (this.closed) return;
		this.pump();
	}

	pump(): void {
		if (this.closed || this.#sink === undefined || this.#outbound === undefined) return;
		while (!this.#outbound.empty) {
			const head = this.#outbound.peek();
			if (!head) break;
			if (head.isStateUpdate && head.offset === 0 && this.inFlight >= this.maxInFlight) {
				break;
			}
			const accepted = this.#writeItem(head);
			if (accepted <= 0) {
				break;
			}
			head.offset += accepted;
			this.queuedBytes = Math.max(0, this.queuedBytes - accepted);
			if (head.offset < head.totalBytes) {
				break;
			}
			this.#outbound.shift();
			if (head.isStateUpdate) {
				this.lastSentSeq = Math.max(this.lastSentSeq, head.seq);
				this.inFlight += 1;
			}
		}
		if (this.queuedBytes < this.staleBufferedBytes) {
			this.paused = false;
		}
		if (this.#outbound.empty) {
			this.#outbound = undefined;
		}
	}

	close(reason: string): void {
		if (this.closed) return;
		this.closed = true;
		this.paused = false;
		this.queuedBytes = 0;
		this.inFlight = 0;
		this.#outbound?.clear();
		this.#outbound = undefined;
		const sink = this.#sink;
		this.#sink = undefined;
		sink?.onClose?.(reason);
	}

	state(): SubscriberSnapshotState {
		return {
			id: this.id,
			sid: this.sid,
			channel: this.channel,
			generation: this.generation,
			lastSentSeq: this.lastSentSeq,
			lastAckedSeq: this.lastAckedSeq,
			inFlight: this.inFlight,
			queuedBytes: this.queuedBytes,
			paused: this.paused,
			closed: this.closed,
		};
	}

	#writeItem(item: OutboundFrameRef): number {
		const sink = this.#sink;
		if (sink === undefined) return 0;
		const remaining = item.totalBytes - item.offset;
		if (remaining <= 0) return 0;
		if (sink.writeParts !== undefined) {
			const headerLen = item.headerPrefix.byteLength;
			const rawAccepted =
				item.offset < headerLen
					? sink.writeParts(
							item.offset === 0 ? item.headerPrefix : item.headerPrefix.subarray(item.offset),
							item.bodyBytes,
							remaining,
						)
					: sink.writeParts(
							EMPTY_BYTES,
							item.bodyBytes.subarray(item.offset - headerLen),
							remaining,
						);
			return Math.max(0, Math.min(remaining, rawAccepted));
		}
		item.materialized ??= concatFrameParts(item.headerPrefix, item.bodyBytes);
		return Math.max(
			0,
			Math.min(
				remaining,
				sink.write(
					item.offset === 0 ? item.materialized : item.materialized.subarray(item.offset),
					remaining,
				),
			),
		);
	}

	#enqueue(item: OutboundFrameRef, remainingBytes: number): void {
		this.#outbound ??= new RingQueue<OutboundFrameRef>(4);
		this.#outbound.push(item);
		this.queuedBytes += remainingBytes;
		if (this.queuedBytes >= this.staleBufferedBytes) {
			this.paused = true;
		}
	}
}

interface ChannelStreamOptions {
	readonly initialSeq?: number;
	readonly channel: string;
	readonly epoch: string;
	readonly maxHistoryEntries?: number;
	readonly maxHistoryBytes?: number;
	readonly snapshotProvider?: ChannelSnapshotProvider;
}

class ChannelStream {
	readonly channel: string;
	#epoch: string;
	readonly #maxHistoryEntries: number;
	readonly #maxHistoryBytes: number;
	readonly #history: RingQueue<ChannelRevision>;
	readonly #subscribers = new Set<Subscriber>();
	readonly #snapshotProvider: ChannelSnapshotProvider | undefined;

	#headSeq = 0;
	#historyBytes = 0;
	#slowPeerDrops = 0;

	constructor(options: ChannelStreamOptions) {
		this.channel = options.channel;
		this.#epoch = options.epoch;
		this.#headSeq = options.initialSeq ?? 0;
		this.#maxHistoryEntries = options.maxHistoryEntries ?? sspConversationReplayLimits.updates;
		this.#maxHistoryBytes = options.maxHistoryBytes ?? sspConversationReplayLimits.bytes;
		this.#history = new RingQueue<ChannelRevision>(
			Math.min(32, this.#maxHistoryEntries),
			this.#maxHistoryEntries,
		);
		this.#snapshotProvider = options.snapshotProvider;
	}

	get epoch(): string {
		return this.#epoch;
	}

	get headSeq(): number {
		return this.#headSeq;
	}

	get subscriberCount(): number {
		return this.#subscribers.size;
	}

	get historyCount(): number {
		return this.#history.size;
	}

	get historyBytes(): number {
		return this.#historyBytes;
	}

	get slowPeerDrops(): number {
		return this.#slowPeerDrops;
	}

	resetEpoch(newEpoch: string): void {
		this.#epoch = newEpoch;
		this.#history.clear();
		this.#historyBytes = 0;
	}

	publish(
		payload: Uint8Array<ArrayBuffer> | unknown,
		options?: {
			readonly nowMs?: number;
			readonly replaceable?: boolean;
			readonly equivalenceKey?: string;
			readonly cursor?: SspSubscriptionCursor;
		},
	): ChannelRevision {
		const seq = this.#headSeq + 1;
		this.#headSeq = seq;
		// invariant(W2/ADR-E09): encode each channel revision payload ONCE and share the single Uint8Array reference across all subscribers while stamping each subscriber's real sid in its lightweight header prefix.
		const bodyBytes =
			payload instanceof Uint8Array
				? (payload as Uint8Array<ArrayBuffer>)
				: utf8Encoder.encode(JSON.stringify(payload));
		const cursor: SspSubscriptionCursor = options?.cursor ?? { epoch: this.#epoch, seq };
		const equivalenceKey = options?.equivalenceKey ?? "default";

		const revision: ChannelRevision = {
			seq,
			epoch: this.#epoch,
			cursor,
			bodyBytes,
			createdAtMs: options?.nowMs ?? 0,
			replaceable: options?.replaceable ?? false,
			equivalenceKey,
		};

		this.#appendHistory(revision);

		if (this.#subscribers.size > 0) {
			const sharedHeaderHead = `${JSON.stringify({ t: "upd", n: seq, cursor }).slice(0, -1)},"sid":`;
			const toDrop: Subscriber[] = [];
			for (const sub of this.#subscribers) {
				if (sub.closed) {
					toDrop.push(sub);
					continue;
				}
				const headerPrefix = encodeUpdHeaderPrefix(sharedHeaderHead, sub.sid, bodyBytes.byteLength);
				if (
					!sub.deliverFrameParts(headerPrefix, bodyBytes, seq, true, () => {
						this.#slowPeerDrops += 1;
						toDrop.push(sub);
					}) &&
					sub.closed
				)
					toDrop.push(sub);
			}
			for (const dead of toDrop) this.#subscribers.delete(dead);
		}
		return revision;
	}

	#dropSlow = (sub: Subscriber) => () => {
		this.#slowPeerDrops += 1;
		this.#subscribers.delete(sub);
	};

	subscribe(
		sub: Subscriber,
		options?: {
			readonly fromSeq?: number;
			readonly fromEpoch?: string;
			readonly freshFromHead?: number;
		},
	): { readonly mode: SspSnapMode; readonly replayedCount: number } {
		this.#subscribers.add(sub);
		const fromSeq = options?.fromSeq;
		const fromEpoch = options?.fromEpoch;
		if (fromSeq !== undefined && (fromEpoch === undefined || fromEpoch === this.#epoch)) {
			const oldest = this.#history.peek();
			const minCovered = oldest !== undefined ? oldest.seq - 1 : this.#headSeq;
			if (fromSeq >= minCovered && fromSeq <= this.#headSeq) {
				sub.lastSentSeq = fromSeq;
				sub.lastAckedSeq = fromSeq;
				sub.deliverFrame(
					encodeFramedEnvelope({
						t: "snap",
						sid: sub.sid,
						mode: "continue",
						cursor: { epoch: this.#epoch, seq: fromSeq },
					}),
					fromSeq,
					false,
					this.#dropSlow(sub),
				);
				let replayedCount = 0;
				for (const rev of this.#history) {
					if (rev.seq <= fromSeq) continue;
					if (sub.closed) break;
					sub.deliverFrameParts(
						encodeFramedHeaderPrefix(
							{ t: "upd", sid: sub.sid, n: rev.seq, cursor: rev.cursor },
							rev.bodyBytes.byteLength,
						),
						rev.bodyBytes,
						rev.seq,
						true,
						this.#dropSlow(sub),
					);
					replayedCount += 1;
				}
				return { mode: "continue", replayedCount };
			}
		}
		sub.generation += 1;
		const snapshot: SnapshotResult = this.#snapshotProvider
			? this.#snapshotProvider({
					channel: this.channel,
					fromSeq,
					fromEpoch,
					freshFromHead: sub.generation === 2 ? options?.freshFromHead : undefined,
				})
			: {
					mode: fromSeq !== undefined ? "reset" : "fresh",
					seq: this.#headSeq,
					epoch: this.#epoch,
					cursor: { epoch: this.#epoch, seq: this.#headSeq },
					bodyBytes: utf8Encoder.encode(
						JSON.stringify({ channel: this.channel, seq: this.#headSeq }),
					),
					...(fromSeq !== undefined ? { reason: "cursor_evicted" } : {}),
				};
		const snapFrame = encodeFramedEnvelope(
			{
				t: "snap",
				sid: sub.sid,
				mode: snapshot.mode,
				cursor: snapshot.cursor,
				...(snapshot.reason !== undefined ? { reason: snapshot.reason } : {}),
			},
			snapshot.bodyBytes,
		);
		sub.lastSentSeq = snapshot.seq;
		sub.lastAckedSeq = snapshot.seq;
		sub.deliverFrame(snapFrame, snapshot.seq, false, this.#dropSlow(sub));
		return { mode: snapshot.mode, replayedCount: 0 };
	}

	unsubscribe(sub: Subscriber, reason = "unsubscribed"): void {
		this.#subscribers.delete(sub);
		sub.close(reason);
	}

	closeAll(reason: string): void {
		const subs = [...this.#subscribers];
		this.#subscribers.clear();
		for (const sub of subs) {
			sub.close(reason);
		}
		this.#history.clear();
		this.#historyBytes = 0;
	}

	#appendHistory(revision: ChannelRevision): void {
		const cost = revision.bodyBytes.byteLength;
		if (cost > this.#maxHistoryBytes) {
			this.#history.clear();
			this.#historyBytes = 0;
			return;
		}
		while (
			this.#history.size >= this.#maxHistoryEntries ||
			this.#historyBytes + cost > this.#maxHistoryBytes
		) {
			const evicted = this.#history.shift();
			if (!evicted) break;
			this.#historyBytes = Math.max(0, this.#historyBytes - evicted.bodyBytes.byteLength);
		}
		this.#history.push(revision);
		this.#historyBytes += cost;
	}
}

interface ChannelPublisherStats {
	readonly channels: number;
	readonly subscribers: number;
	readonly slowPeerDrops: number;
	readonly historyBytes: number;
}

export interface ChannelPublisherService {
	readonly epoch: string;
	readonly getOrCreateChannel: (
		channel: string,
		options?: Omit<ChannelStreamOptions, "channel" | "epoch"> & { readonly epoch?: string },
	) => ChannelStream;
	readonly watching: (channel: string) => number;
	readonly publish: (
		channel: string,
		payload: Uint8Array<ArrayBuffer> | unknown,
		options?: {
			readonly nowMs?: number;
			readonly replaceable?: boolean;
			readonly equivalenceKey?: string;
			readonly cursor?: SspSubscriptionCursor;
		},
	) => ChannelRevision;
	readonly subscribe: (options: SubscriberOptions) => {
		readonly subscriber: Subscriber;
		readonly mode: SspSnapMode;
		readonly replayedCount: number;
	};
	readonly ack: (subscriberId: number, seq: number, generation?: number) => void;
	readonly unsubscribe: (subscriberId: number, reason?: string) => void;
	readonly stats: () => ChannelPublisherStats;
	readonly closeAll: (reason: string) => void;
}

export function makeChannelPublisher(epoch: string): ChannelPublisherService {
	const channels = new Map<string, ChannelStream>();
	const subscribersById = new Map<
		number,
		{ readonly stream: ChannelStream; readonly sub: Subscriber }
	>();
	let nextSubscriberId = 1;

	const getOrCreateChannel: ChannelPublisherService["getOrCreateChannel"] = (channel, options) => {
		let stream = channels.get(channel);
		if (!stream) {
			stream = new ChannelStream({
				channel,
				epoch,
				...options,
			});
			channels.set(channel, stream);
		}
		return stream;
	};

	return {
		epoch,
		getOrCreateChannel,
		watching: (channel) => channels.get(channel)?.subscriberCount ?? 0,
		publish: (channel, payload, options) => getOrCreateChannel(channel).publish(payload, options),
		subscribe: (options) => {
			const stream = getOrCreateChannel(options.channel);
			const id = nextSubscriberId++;
			const originalOnClose = options.sink.onClose;
			const sub = new Subscriber(id, {
				...options,
				sink: {
					write: options.sink.write,
					...(options.sink.writeParts !== undefined ? { writeParts: options.sink.writeParts } : {}),
					onClose: (reason) => {
						subscribersById.delete(id);
						originalOnClose?.(reason);
					},
				},
			});
			subscribersById.set(id, { stream, sub });
			const res = stream.subscribe(sub, {
				...(options.fromSeq !== undefined ? { fromSeq: options.fromSeq } : {}),
				...(options.fromEpoch !== undefined ? { fromEpoch: options.fromEpoch } : {}),
				...(options.freshFromHead !== undefined ? { freshFromHead: options.freshFromHead } : {}),
			});
			return { subscriber: sub, mode: res.mode, replayedCount: res.replayedCount };
		},
		ack: (subscriberId, seq, generation) => {
			const entry = subscribersById.get(subscriberId);
			if (!entry) return;
			entry.sub.ack(seq, generation);
		},
		unsubscribe: (subscriberId, reason) => {
			const entry = subscribersById.get(subscriberId);
			if (!entry) return;
			subscribersById.delete(subscriberId);
			entry.stream.unsubscribe(entry.sub, reason);
		},
		stats: () => {
			let subscribers = 0;
			let slowPeerDrops = 0;
			let historyBytes = 0;
			for (const stream of channels.values()) {
				subscribers += stream.subscriberCount;
				slowPeerDrops += stream.slowPeerDrops;
				historyBytes += stream.historyBytes;
			}
			return {
				channels: channels.size,
				subscribers,
				slowPeerDrops,
				historyBytes,
			};
		},
		closeAll: (reason) => {
			subscribersById.clear();
			for (const stream of channels.values()) {
				stream.closeAll(reason);
			}
			channels.clear();
		},
	};
}

interface StoredLocalBlob {
	readonly sha256: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly path: string;
	readonly createdAtMs: number;
	readonly expiresAtMs: number | null;
}

export interface LocalBlobStoreService {
	readonly rootDir: string;
	readonly publish: (
		data: Uint8Array,
		mediaType: string,
		options?: { readonly expiresAtMs?: number | null },
	) => Effect.Effect<StoredLocalBlob, HostStoreError>;
	readonly stage: (
		uploadId: string,
		data: Uint8Array,
		mediaType: string,
		options?: { readonly expiresAtMs?: number | null },
	) => Effect.Effect<StoredLocalBlob & { readonly uploadId: string }, HostStoreError>;
	readonly stat: (digest: string) => StoredLocalBlob | undefined;
	readonly readRange: (
		digest: string,
		offset: number,
		length: number,
		signal?: AbortSignal,
	) => Effect.Effect<Uint8Array<ArrayBuffer>, HostCallError>;
	readonly forget: (digest: string) => Effect.Effect<boolean, HostStoreError>;
	readonly sweep: (nowMs?: number) => Effect.Effect<readonly string[], HostStoreError>;
}

export function makeLocalBlobStore(rootDir: string): LocalBlobStoreService {
	const rootIdentity = ensurePrivateDirectorySync(rootDir, { recursive: true });
	const canonicalRoot = rootIdentity.canonicalPath;
	const records = new Map<string, StoredLocalBlob>();
	const stagedUploads = new Map<string, string>();

	const publish: LocalBlobStoreService["publish"] = (data, mediaType, options) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			return yield* Effect.try({
				try: () => {
					const published = publishContentAddressedSync(canonicalRoot, data);
					const entry: StoredLocalBlob = {
						sha256: published.sha256,
						bytes: published.size,
						mediaType,
						path: published.path,
						createdAtMs: nowMs,
						expiresAtMs: options?.expiresAtMs ?? null,
					};
					atomicPublishSync(
						`${published.path}.meta`,
						JSON.stringify({
							mediaType,
							createdAtMs: entry.createdAtMs,
							expiresAtMs: entry.expiresAtMs,
						}),
						canonicalRoot,
					);
					records.set(entry.sha256, entry);
					return entry;
				},
				catch: (error) =>
					new HostStoreError({
						code: "io",
						message: `Failed publishing local blob: ${error instanceof Error ? error.message : String(error)}`,
						cause: error,
					}),
			});
		});

	const stat: LocalBlobStoreService["stat"] = (digest) => {
		const known = records.get(digest);
		if (known !== undefined || !/^[a-f0-9]{64}$/u.test(digest)) return known;
		const path = join(canonicalRoot, digest.slice(0, 2), digest);
		const file = lstatSync(path, { throwIfNoEntry: false });
		if (!file?.isFile()) return undefined;
		let meta: { mediaType?: unknown; createdAtMs?: unknown; expiresAtMs?: unknown } = {};
		try {
			meta = JSON.parse(readFileSync(`${path}.meta`, "utf8"));
		} catch {}
		const entry: StoredLocalBlob = {
			sha256: digest,
			bytes: file.size,
			mediaType: typeof meta.mediaType === "string" ? meta.mediaType : "application/octet-stream",
			path,
			createdAtMs: typeof meta.createdAtMs === "number" ? meta.createdAtMs : file.mtimeMs,
			expiresAtMs: typeof meta.expiresAtMs === "number" ? meta.expiresAtMs : null,
		};
		records.set(digest, entry);
		return entry;
	};

	const stage: LocalBlobStoreService["stage"] = (uploadId, data, mediaType, options) =>
		publish(data, mediaType, options).pipe(
			Effect.map((blob) => {
				stagedUploads.set(uploadId, blob.sha256);
				return { ...blob, uploadId };
			}),
		);

	const failIo = (msg: string, cause: unknown) =>
		cause instanceof HostStoreError
			? cause
			: new HostStoreError({ code: "io", message: msg, cause });

	const readRange: LocalBlobStoreService["readRange"] = (digest, offset, length, signal) =>
		Effect.try({
			try: () => {
				if (signal?.aborted)
					throw new HostCallError({ code: "aborted", message: "Blob range read aborted" });
				if (!/^[a-f0-9]{64}$/u.test(digest))
					throw new HostCallError({ code: "invalid", message: `Invalid blob digest: ${digest}` });
				if (
					!Number.isSafeInteger(offset) ||
					offset < 0 ||
					!Number.isSafeInteger(length) ||
					length < 0
				) {
					throw new HostCallError({
						code: "invalid",
						message: "Invalid blob range offset or length",
					});
				}
				const boundedLen = Math.min(length, MAX_BLOB_RANGE_CHUNK);
				const path = records.get(digest)?.path ?? join(canonicalRoot, digest.slice(0, 2), digest);
				if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
					throw new HostCallError({ code: "not_found", message: `Blob not found: ${digest}` });
				const fd = openPrivateFileSync(path, constants.O_RDONLY, canonicalRoot);
				try {
					const actualSize = fstatSync(fd).size;
					if (offset >= actualSize || boundedLen === 0) return new Uint8Array(0);
					const toRead = Math.min(boundedLen, actualSize - offset);
					const out = new Uint8Array(new ArrayBuffer(toRead));
					let filled = 0;
					while (filled < toRead) {
						if (signal?.aborted)
							throw new HostCallError({ code: "aborted", message: "Blob range read aborted" });
						const n = readSync(fd, out, filled, toRead - filled, offset + filled);
						if (n <= 0) break;
						filled += n;
					}
					return filled === toRead ? out : out.slice(0, filled);
				} finally {
					closeSync(fd);
				}
			},
			catch: (error) =>
				error instanceof HostCallError
					? error
					: new HostCallError({
							code: "unavailable",
							message: `Failed reading blob ${digest}: ${error instanceof Error ? error.message : String(error)}`,
						}),
		});

	const forget: LocalBlobStoreService["forget"] = (digest) =>
		Effect.try({
			try: () => {
				if (!VALID_BLOB_DIGEST_RE.test(digest))
					throw new HostStoreError({ code: "invalid", message: `Invalid blob digest: ${digest}` });
				const normalized = digest.startsWith("sha256:") ? digest.slice(7) : digest;
				const entry = records.get(normalized);
				records.delete(normalized);
				for (const [uploadId, sha] of stagedUploads.entries())
					if (sha === normalized) stagedUploads.delete(uploadId);
				const path = entry?.path ?? join(canonicalRoot, normalized.slice(0, 2), normalized);
				if (!lstatSync(path, { throwIfNoEntry: false })) return false;
				unlinkSync(path);
				if (lstatSync(`${path}.meta`, { throwIfNoEntry: false })) unlinkSync(`${path}.meta`);
				return true;
			},
			catch: (error) =>
				failIo(
					`Failed forgetting blob ${digest}: ${error instanceof Error ? error.message : String(error)}`,
					error,
				),
		});

	const sweep: LocalBlobStoreService["sweep"] = (explicitNowMs) =>
		Effect.gen(function* () {
			const nowMs = explicitNowMs ?? (yield* Clock.currentTimeMillis);
			const expired: string[] = [];
			for (const [digest, entry] of records.entries()) {
				if (entry.expiresAtMs !== null && entry.expiresAtMs <= nowMs) {
					yield* forget(digest);
					expired.push(digest);
				}
			}
			return expired;
		});

	return { rootDir: canonicalRoot, publish, stage, stat, readRange, forget, sweep };
}

export type LocalSspCallHandler = (request: {
	readonly id: number;
	readonly method: string;
	readonly params: unknown;
	readonly body?: Uint8Array<ArrayBuffer>;
	readonly requestId?: string;
	readonly isOwnerSocket: boolean;
	readonly peerUid: number;
	readonly signal: AbortSignal;
}) => Effect.Effect<unknown, HostCallError>;

interface LocalSspServerOptions {
	readonly socketPath: string;
	readonly isOwnerSocket?: boolean;
	readonly authToken: string;
	readonly daemonEpoch: string;
	readonly daemonPrincipal?: string;
	readonly publisher: ChannelPublisherService;
	readonly blobs?: LocalBlobStoreService;
	readonly onCall: LocalSspCallHandler;
	readonly peerInspector?: PeerUidInspector;
	readonly verifyPeerUid?: (observedUid: number, expectedUid: number) => boolean;
	readonly verifyPeerPid?: (pid: number | null) => boolean;
	readonly handshakeTimeoutMs?: number;
	readonly preAuthMaxBufferBytes?: number;
	readonly features?: () => readonly SspKnownFeature[];
}

export interface LocalSspServerHandle {
	readonly socketPath: string;
	readonly isOwnerSocket: boolean;
	readonly inode: bigint;
	readonly activeConnections: () => number;
	readonly close: Effect.Effect<void>;
}

interface ActiveCallEntry {
	readonly id: number;
	readonly controller: AbortController;
	fiber: Fiber.Fiber<void, never> | undefined;
	cancelled: boolean;
}

interface SspConnData extends SocketWriteState {
	decoder: FrameDecoder;
	wireLimits: WireLimits | undefined;
	authenticated: boolean;
	preAuthBytesReceived: number;
	handshakeTimeoutFiber: Fiber.Fiber<void, never> | undefined;
	readonly peerUid: number;
	maxConcurrentCalls: number;
	readonly subscriptions: Map<number, Subscriber>;
	readonly activeCalls: Map<number, ActiveCallEntry>;
	closed: boolean;
}

function asArrayBufferView(chunk: Buffer | Uint8Array): Uint8Array<ArrayBuffer> {
	return new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength);
}

function writeSocketParts(
	socket: Bun.Socket<SspConnData>,
	headerPrefix: Uint8Array<ArrayBuffer>,
	bodyBytes: Uint8Array<ArrayBuffer>,
): number {
	const data = socket.data;
	if (data.closed) return 0;
	const totalBytes = headerPrefix.byteLength + bodyBytes.byteLength;
	if (totalBytes === 0) return 0;
	// invariant(P0-2/W2): never interleave a new subscriber frame while a previous frame tail is draining on the socket; return 0 so Subscriber holds the frame once in its own backpressure queue.
	if (!data.pendingWrites.empty) {
		return 0;
	}
	if (headerPrefix.byteLength > 0) {
		const writtenHeader = socket.write(headerPrefix);
		if (writtenHeader === 0) {
			return 0;
		}
		if (writtenHeader < headerPrefix.byteLength) {
			const remainingHeader = headerPrefix.subarray(writtenHeader);
			data.pendingWrites.push(remainingHeader);
			data.queuedBytes += remainingHeader.byteLength;
			if (bodyBytes.byteLength > 0) {
				data.pendingWrites.push(bodyBytes);
				data.queuedBytes += bodyBytes.byteLength;
			}
			// invariant(P0-2): ownership of the started frame's tail transferred to socket pendingWrites so Subscriber will not re-queue or duplicate it.
			return totalBytes;
		}
	}
	if (bodyBytes.byteLength > 0) {
		const writtenBody = socket.write(bodyBytes);
		if (writtenBody < bodyBytes.byteLength) {
			const remainingBody = writtenBody === 0 ? bodyBytes : bodyBytes.subarray(writtenBody);
			data.pendingWrites.push(remainingBody);
			data.queuedBytes += remainingBody.byteLength;
		}
	}
	return totalBytes;
}

export function startLocalSspServer(
	options: LocalSspServerOptions,
): Effect.Effect<LocalSspServerHandle, HostStoreError, Scope.Scope> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const runFork = yield* FiberSet.makeRuntime();
			const isOwnerSocket = options.isOwnerSocket ?? false;
			const expectedUid = process.getuid?.() ?? 0;
			const peerInspector = options.peerInspector ?? createPeerInspector();
			const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
			const preAuthMaxBufferBytes = options.preAuthMaxBufferBytes ?? PRE_AUTH_MAX_BUFFER_BYTES;
			const parentDir = dirname(options.socketPath);
			yield* Effect.try({
				try: () => {
					assertPrivateDirectorySync(parentDir);
					const existing = lstatSync(options.socketPath, { throwIfNoEntry: false });
					if (existing !== undefined) {
						unlinkSync(options.socketPath);
					}
				},
				catch: (error) =>
					new HostStoreError({
						code: "io",
						message: `Failed preparing Unix socket path ${options.socketPath}: ${error instanceof Error ? error.message : String(error)}`,
						cause: error,
					}),
			});

			const connections = new Set<Bun.Socket<SspConnData>>();

			const cleanupConn = (socket: Bun.Socket<SspConnData>, reason: string): void => {
				const data = socket.data;
				if (data.closed) return;
				data.closed = true;
				connections.delete(socket);
				if (data.handshakeTimeoutFiber !== undefined) {
					data.handshakeTimeoutFiber.interruptUnsafe();
					data.handshakeTimeoutFiber = undefined;
				}
				for (const sub of data.subscriptions.values()) {
					options.publisher.unsubscribe(sub.id, reason);
				}
				data.subscriptions.clear();
				for (const entry of data.activeCalls.values()) {
					entry.cancelled = true;
					entry.controller.abort(new Error(reason));
					if (entry.fiber !== undefined) {
						entry.fiber.interruptUnsafe();
					}
				}
				data.activeCalls.clear();
				data.pendingWrites.clear();
				data.queuedBytes = 0;
			};

			const checkUid = (uid: number | null) =>
				uid !== null &&
				uid >= 0 &&
				(options.verifyPeerUid ? options.verifyPeerUid(uid, expectedUid) : uid === expectedUid);
			const sendWire = (socket: Bun.Socket<SspConnData>, frame: WireHeader) =>
				writeControlFrame(socket, encodeFramedEnvelope(frame));

			const failAndClose = (socket: Bun.Socket<SspConnData>, reason: string): void => {
				if (socket.data.closed) return;
				sendWire(socket, { t: "bye", reason });
				socket.end();
				cleanupConn(socket, reason);
			};

			const handleEnvelope = (socket: Bun.Socket<SspConnData>, env: Envelope) => {
				if (socket.data.closed) return;
				const header = env.header as Record<string, unknown>;

				if (!socket.data.authenticated) {
					if (header.t !== "hello") return failAndClose(socket, "Expected hello frame");
					if (!checkUid(socket.data.peerUid))
						return failAndClose(socket, `Peer UID rejected (${sspCloseCodes.authentication})`);
					const localHello: SspHello = {
						t: "hello",
						protocol: SSP_PROTOCOL_MAJOR,
						minor: SSP_PROTOCOL_MINOR,
						role: "daemon",
						epoch: options.daemonEpoch,
						...(options.daemonPrincipal !== undefined
							? { principal: options.daemonPrincipal }
							: {}),
						features: options.features ? options.features() : sspKnownFeatures,
						compression: ["zstd", "deflate-raw"] satisfies readonly SspCompressionCodec[],
						calls: sspSessionDefaults.calls,
						limits: sspSessionDefaults.limits,
						time: clock.currentTimeMillisUnsafe(),
					};
					if (header.protocol !== SSP_PROTOCOL_MAJOR)
						return failAndClose(
							socket,
							`SSP/${SSP_PROTOCOL_MAJOR} minors ${SSP_MIN_MINOR}–${SSP_PROTOCOL_MINOR}`,
						);
					const peerHello = Schema.decodeUnknownOption(SspHello)(header);
					if (Option.isNone(peerHello))
						return failAndClose(socket, `Malformed hello (${sspCloseCodes.protocol})`);
					const negotiation = negotiateSspHello(localHello, peerHello.value, {
						kind: "unix",
						token: options.authToken,
					});
					if (!negotiation.ok) return failAndClose(socket, negotiation.reason);
					socket.data.authenticated = true;
					socket.data.maxConcurrentCalls = Math.min(
						sspSessionDefaults.calls,
						negotiation.ack.calls,
					);
					if (socket.data.handshakeTimeoutFiber !== undefined) {
						socket.data.handshakeTimeoutFiber.interruptUnsafe();
						socket.data.handshakeTimeoutFiber = undefined;
					}
					socket.data.decoder = new FrameDecoder(negotiation.ack.limits.message);
					socket.data.wireLimits = sspWireLimits(negotiation.ack.limits);
					sendWire(socket, negotiation.ack);
					return;
				}

				const parsed = Schema.decodeUnknownOption(SspHeader)(header);
				if (Option.isNone(parsed)) return;
				const frame = parsed.value;

				if (frame.t === "ping") return void sendWire(socket, { t: "pong", n: frame.n });
				if (frame.t === "sub") {
					if (frame.channel.startsWith("terminal:") && !isOwnerSocket)
						return void sendWire(socket, { t: "end", sid: frame.sid, reason: "forbidden" });
					const sid = frame.sid;
					const existingSub = socket.data.subscriptions.get(sid);
					if (existingSub !== undefined) {
						options.publisher.unsubscribe(existingSub.id, "replaced");
						socket.data.subscriptions.delete(sid);
					}
					const from: Readonly<Record<string, unknown>> = frame.from ?? {};
					const { subscriber } = options.publisher.subscribe({
						sid,
						channel: frame.channel,
						...(typeof from.seq === "number" ? { fromSeq: from.seq } : {}),
						...(typeof from.epoch === "string" ? { fromEpoch: from.epoch } : {}),
						...(frame.freshFromHead !== undefined ? { freshFromHead: frame.freshFromHead } : {}),
						sink: {
							write: (bytes) => writeSocketParts(socket, bytes, EMPTY_BYTES),
							writeParts: (headerPrefix, bodyBytes) =>
								writeSocketParts(socket, headerPrefix, bodyBytes),
							onClose: (reason) => {
								socket.data.subscriptions.delete(sid);
								if (!socket.data.closed) sendWire(socket, { t: "end", sid, reason });
							},
						},
					});
					socket.data.subscriptions.set(sid, subscriber);
					return;
				}
				if (frame.t === "unsub") {
					const sub = socket.data.subscriptions.get(frame.sid);
					if (sub !== undefined) {
						socket.data.subscriptions.delete(frame.sid);
						options.publisher.unsubscribe(sub.id, "unsubscribed");
					}
					return;
				}
				if (frame.t === "ack") {
					const sub = socket.data.subscriptions.get(frame.sid);
					if (sub !== undefined) {
						try {
							options.publisher.ack(
								sub.id,
								frame.n,
								typeof frame.generation === "number" ? frame.generation : undefined,
							);
						} catch (error) {
							failAndClose(socket, error instanceof Error ? error.message : String(error));
						}
					}
					return;
				}
				if (frame.t === "cancel") {
					const entry = socket.data.activeCalls.get(frame.id);
					if (entry !== undefined) {
						entry.cancelled = true;
						entry.controller.abort(new Error("Cancelled by client"));
						entry.fiber?.interruptUnsafe();
					}
					return;
				}
				if (frame.t === "call") {
					const { id: callId, method, params, requestId } = frame;
					if (
						socket.data.activeCalls.has(callId) ||
						socket.data.activeCalls.size >= socket.data.maxConcurrentCalls
					) {
						return void sendWire(socket, {
							t: "res",
							id: callId,
							ok: false,
							error: {
								code: "busy",
								message: `Concurrent call limit (${socket.data.maxConcurrentCalls}) exceeded`,
							},
						});
					}
					const controller = new AbortController();
					const entry: ActiveCallEntry = {
						id: callId,
						controller,
						fiber: undefined,
						cancelled: false,
					};
					socket.data.activeCalls.set(callId, entry);
					const effect: Effect.Effect<unknown, HostCallError> = options.onCall({
						id: callId,
						method,
						params,
						...(env.body.byteLength > 0 ? { body: env.body } : {}),
						...(requestId !== undefined ? { requestId } : {}),
						isOwnerSocket,
						peerUid: socket.data.peerUid,
						signal: controller.signal,
					});
					// invariant(P1-B/SSP): retain activeCalls entry until fiber exits so cancel never bypasses the concurrent call cap or emits stale results on id reuse.
					const fiber = runFork(
						effect.pipe(
							Effect.onExit((exit) =>
								Effect.sync(() => {
									const isCurrent = socket.data.activeCalls.get(callId) === entry;
									if (isCurrent) socket.data.activeCalls.delete(callId);
									if (socket.data.closed || entry.cancelled || !isCurrent) return;
									if (exit._tag === "Success")
										return void sendWire(socket, {
											t: "res",
											id: callId,
											ok: true,
											result: exit.value,
										});
									const squashed = Cause.squash(exit.cause);
									const errPayload =
										squashed instanceof HostCallError
											? {
													code: squashed.code,
													message: squashed.message,
													...(squashed.retryAfterMs !== undefined
														? { retryAfterMs: squashed.retryAfterMs }
														: {}),
													...(squashed.details !== undefined ? { details: squashed.details } : {}),
												}
											: {
													code: "unavailable",
													message: squashed instanceof Error ? squashed.message : String(squashed),
												};
									sendWire(socket, { t: "res", id: callId, ok: false, error: errPayload });
								}),
							),
							Effect.ignore,
						),
					);
					if (socket.data.activeCalls.get(callId) === entry) entry.fiber = fiber;
				}
			};

			const listener = yield* Effect.try({
				try: () => {
					const server = Bun.listen<SspConnData>({
						unix: options.socketPath,
						socket: {
							open(socket) {
								const sockFd = (socket as { readonly fd?: number }).fd;
								const creds = peerInspector.inspectPeerCredentials?.(sockFd);
								const inspectedUid =
									creds !== undefined ? (creds?.uid ?? null) : peerInspector.inspectPeerUid(sockFd);
								socket.data = {
									decoder: new FrameDecoder(preAuthMaxBufferBytes),
									wireLimits: undefined,
									authenticated: false,
									preAuthBytesReceived: 0,
									handshakeTimeoutFiber: undefined,
									peerUid: inspectedUid ?? -1,
									maxConcurrentCalls: sspSessionDefaults.calls,
									pendingWrites: new RingQueue<Uint8Array<ArrayBuffer>>(8),
									pendingOffset: 0,
									queuedBytes: 0,
									subscriptions: new Map(),
									activeCalls: new Map(),
									closed: false,
								};
								connections.add(socket);
								const pidOk =
									creds === undefined
										? (options.verifyPeerPid?.(null) ?? true)
										: options.verifyPeerPid
											? options.verifyPeerPid(creds?.pid ?? null)
											: verifyLocalPeerPid(
													creds?.pid ?? null,
													cachedNativePeerInspector?.parentPid,
												);
								if (!checkUid(inspectedUid))
									return failAndClose(
										socket,
										`Peer UID rejected (${sspCloseCodes.authentication})`,
									);
								if (!pidOk)
									return failAndClose(
										socket,
										`Peer PID rejected (${sspCloseCodes.authentication})`,
									);
								socket.data.handshakeTimeoutFiber = runFork(
									Effect.sleep(Duration.millis(handshakeTimeoutMs)).pipe(
										Effect.andThen(
											Effect.sync(() => {
												if (!socket.data.closed && !socket.data.authenticated)
													failAndClose(socket, "Handshake timeout");
											}),
										),
									),
								);
							},
							data(socket, chunk) {
								if (socket.data.closed) return;
								try {
									let view = asArrayBufferView(chunk);
									if (!socket.data.authenticated) {
										// invariant(P2-1/SSP): decode only the first pre-auth HELLO frame via pushFirst so pipelined post-HELLO partial or >64 KiB frames in the same chunk flow into the negotiated post-auth decoder.
										let gotFirstFrame = false;
										const consumed = socket.data.decoder.pushFirst(view, (frame) => {
											gotFirstFrame = true;
											handleEnvelope(socket, decodeEnvelope(frame));
										});
										if (!gotFirstFrame) {
											socket.data.preAuthBytesReceived += consumed;
											if (socket.data.preAuthBytesReceived > preAuthMaxBufferBytes + 4)
												failAndClose(socket, "Pre-auth buffer limit exceeded");
											return;
										}
										if (socket.data.closed) return;
										if (!socket.data.authenticated)
											return failAndClose(socket, "Expected hello frame");
										if (consumed >= view.byteLength) return;
										view = view.subarray(consumed);
									}
									socket.data.decoder.push(view, (frame) => {
										if (!socket.data.closed)
											handleEnvelope(socket, decodeEnvelope(frame, socket.data.wireLimits));
									});
								} catch (error) {
									failAndClose(socket, error instanceof Error ? error.message : String(error));
								}
							},
							drain(socket) {
								flushSocketWrites(socket);
								if (socket.data.pendingWrites.empty && !socket.data.closed) {
									for (const sub of [...socket.data.subscriptions.values()]) {
										if (!socket.data.pendingWrites.empty || socket.data.closed) break;
										sub.drain();
									}
								}
							},
							close: (socket) => cleanupConn(socket, "disconnected"),
							error: (socket, error) => cleanupConn(socket, error.message),
						},
					});
					chmodSync(options.socketPath, 0o600);
					return server;
				},
				catch: (error) =>
					new HostStoreError({
						code: "io",
						message: `Failed binding local SSP Unix socket ${options.socketPath}: ${error instanceof Error ? error.message : String(error)}`,
						cause: error,
					}),
			});

			const st = lstatSync(options.socketPath, { bigint: true });
			let serverClosed = false;
			const close = Effect.sync(() => {
				if (serverClosed) return;
				serverClosed = true;
				for (const conn of [...connections]) {
					cleanupConn(conn, "shutting_down");
					try {
						conn.end();
					} catch {}
				}
				listener.stop(true);
				try {
					const cur = lstatSync(options.socketPath, { bigint: true, throwIfNoEntry: false });
					if (cur && cur.ino === st.ino && cur.dev === st.dev) unlinkSync(options.socketPath);
				} catch {}
			});
			return {
				socketPath: options.socketPath,
				isOwnerSocket,
				inode: st.ino,
				activeConnections: () => connections.size,
				close,
			} satisfies LocalSspServerHandle;
		}),
		(handle) => handle.close,
	);
}

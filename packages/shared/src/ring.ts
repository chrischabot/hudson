import { utf8ByteLength } from "./output.ts";

const MAX_RING_CAPACITY = 1 << 30;

function nextPowerOfTwo(target: number): number {
	let cap = 1;
	while (cap < target) {
		cap <<= 1;
	}
	return cap;
}

function clampDrainLimit(limit: number, size: number): number {
	if (size === 0 || Number.isNaN(limit) || limit <= 0) return 0;
	if (limit === Number.POSITIVE_INFINITY) return size;
	if (!Number.isFinite(limit)) return 0;
	return Math.min(Math.floor(limit), size);
}

export class RingQueue<T> {
	#items: (T | undefined)[];
	#head = 0;
	#tail = 0;
	#size = 0;
	readonly #maxCapacity: number;

	constructor(initialCapacity = 16, maxCapacity = MAX_RING_CAPACITY) {
		if (
			!Number.isSafeInteger(initialCapacity) ||
			initialCapacity < 1 ||
			initialCapacity > MAX_RING_CAPACITY
		) {
			throw new RangeError("invalid ring capacity");
		}
		const effectiveMax = maxCapacity === Number.POSITIVE_INFINITY ? MAX_RING_CAPACITY : maxCapacity;
		if (
			!Number.isSafeInteger(effectiveMax) ||
			effectiveMax < 1 ||
			effectiveMax > MAX_RING_CAPACITY
		) {
			throw new RangeError("invalid ring max capacity");
		}
		const target = Math.min(initialCapacity, effectiveMax);
		const cap = nextPowerOfTwo(target);
		this.#items = new Array<T | undefined>(cap);
		this.#maxCapacity = effectiveMax;
	}

	get size(): number {
		return this.#size;
	}

	get capacity(): number {
		return this.#items.length;
	}

	get maxCapacity(): number {
		return this.#maxCapacity;
	}

	get empty(): boolean {
		return this.#size === 0;
	}

	get full(): boolean {
		return this.#size >= this.#maxCapacity;
	}

	peek(): T | undefined {
		return this.#size === 0 ? undefined : this.#items[this.#head];
	}

	push(item: T): boolean {
		if (this.#size >= this.#maxCapacity) return false;
		if (this.#size === this.#items.length) this.#grow();
		this.#items[this.#tail] = item;
		this.#tail = (this.#tail + 1) & (this.#items.length - 1);
		this.#size += 1;
		return true;
	}

	shift(): T | undefined {
		if (this.#size === 0) return undefined;
		const item = this.#items[this.#head];
		this.#items[this.#head] = undefined;
		this.#head = (this.#head + 1) & (this.#items.length - 1);
		this.#size -= 1;
		if (this.#size === 0) {
			this.#head = 0;
			this.#tail = 0;
		}
		return item;
	}

	drain(limit: number, out: T[] = []): T[] {
		const count = clampDrainLimit(limit, this.#size);
		if (count === 0) return out;
		const mask = this.#items.length - 1;
		let head = this.#head;
		for (let i = 0; i < count; i++) {
			out.push(this.#items[head] as T);
			this.#items[head] = undefined;
			head = (head + 1) & mask;
		}
		this.#size -= count;
		if (this.#size === 0) {
			this.#head = 0;
			this.#tail = 0;
		} else {
			this.#head = head;
		}
		return out;
	}

	filterInPlace(keep: (item: T) => boolean): number {
		if (this.#size === 0) return 0;
		const mask = this.#items.length - 1;
		const count = this.#size;
		const decisions = new Uint8Array(count);
		let scan = this.#head;
		for (let i = 0; i < count; i++) {
			if (keep(this.#items[scan] as T)) {
				decisions[i] = 1;
			}
			scan = (scan + 1) & mask;
		}
		let read = this.#head;
		let write = this.#head;
		let kept = 0;
		for (let i = 0; i < count; i++) {
			const item = this.#items[read] as T;
			this.#items[read] = undefined;
			read = (read + 1) & mask;
			if (decisions[i] === 1) {
				this.#items[write] = item;
				write = (write + 1) & mask;
				kept += 1;
			}
		}
		const removed = count - kept;
		this.#size = kept;
		if (kept === 0) {
			this.#head = 0;
			this.#tail = 0;
		} else {
			this.#tail = write;
		}
		return removed;
	}

	clear(): void {
		if (this.#size === 0) return;
		const mask = this.#items.length - 1;
		let head = this.#head;
		for (let i = 0; i < this.#size; i++) {
			this.#items[head] = undefined;
			head = (head + 1) & mask;
		}
		this.#head = 0;
		this.#tail = 0;
		this.#size = 0;
	}

	*[Symbol.iterator](): IterableIterator<T> {
		const mask = this.#items.length - 1;
		let head = this.#head;
		for (let i = 0; i < this.#size; i++) {
			yield this.#items[head] as T;
			head = (head + 1) & mask;
		}
	}

	#grow(): void {
		const old = this.#items;
		const oldCap = old.length;
		const nextCap = Math.min(MAX_RING_CAPACITY, oldCap << 1);
		if (nextCap <= oldCap) {
			throw new RangeError("ring capacity limit reached");
		}
		const next = new Array<T | undefined>(nextCap);
		const first = oldCap - this.#head;
		for (let i = 0; i < first; i++) next[i] = old[this.#head + i];
		for (let i = 0; i < this.#head; i++) next[first + i] = old[i];
		this.#items = next;
		this.#head = 0;
		this.#tail = oldCap;
	}
}

type RingOverflowPolicy = "reject" | "dropOldest";
type SlabRetentionMode = "uniqueBacking" | "copyCompact";
export type RingFramePriority = "data" | "control";

export interface ByteAccounting {
	readonly overheadBytes?: number;
	readonly buffers?: readonly ArrayBufferLike[];
	readonly logicalBytes?: number;
}

interface ByteBoundedRingOptions<T> {
	readonly maxSlots: number;
	readonly maxBytes: number;
	readonly controlReserveSlots?: number;
	readonly controlReserveBytes?: number;
	readonly overflow?: RingOverflowPolicy;
	readonly slabMode?: SlabRetentionMode;
	readonly compactThresholdRatio?: number;
	readonly measure?: (item: T) => number | ByteAccounting;
	readonly compact?: (item: T) => T;
}

interface ByteRingPushResult {
	readonly accepted: boolean;
	readonly dropped: number;
	readonly reason?: "full" | "oversize";
}

interface RetainedEntry<T> {
	readonly item: T;
	readonly priority: RingFramePriority;
	readonly overheadBytes: number;
	readonly logicalBytes: number;
	readonly buffers: readonly ArrayBufferLike[];
	readonly bufferSizes: readonly number[];
}

interface BackingRefCount {
	total: number;
	data: number;
	totalBytes: number;
	dataBytes: number;
}

const EMPTY_BUFFERS: readonly ArrayBufferLike[] = Object.freeze([]);
const EMPTY_SIZES: readonly number[] = Object.freeze([]);

const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
const abResizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get;
const abMaxByteLength = Object.getOwnPropertyDescriptor(
	ArrayBuffer.prototype,
	"maxByteLength",
)?.get;
const sabByteLength =
	typeof SharedArrayBuffer !== "undefined"
		? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")?.get
		: undefined;
const sabGrowable =
	typeof SharedArrayBuffer !== "undefined"
		? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "growable")?.get
		: undefined;
const sabMaxByteLength =
	typeof SharedArrayBuffer !== "undefined"
		? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "maxByteLength")?.get
		: undefined;

function isArrayBuffer(value: unknown): value is ArrayBuffer {
	if (typeof value !== "object" || value === null) return false;
	if (value instanceof ArrayBuffer) return true;
	if (!abByteLength) return false;
	try {
		abByteLength.call(value);
		return true;
	} catch {
		return false;
	}
}

function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
	if (typeof value !== "object" || value === null || !sabByteLength) return false;
	if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) return true;
	try {
		sabByteLength.call(value);
		return true;
	} catch {
		return false;
	}
}

function isResizableBuffer(buf: ArrayBufferLike): boolean {
	if (isArrayBuffer(buf)) {
		return Boolean(abResizable?.call(buf));
	}
	if (isSharedArrayBuffer(buf)) {
		return Boolean(sabGrowable?.call(buf));
	}
	return false;
}

function chargedBufferByteLength(buf: ArrayBufferLike): number {
	if (isArrayBuffer(buf)) {
		if (abResizable?.call(buf)) {
			const max = abMaxByteLength?.call(buf);
			if (typeof max === "number") return max;
		}
		return buf.byteLength;
	}
	if (isSharedArrayBuffer(buf)) {
		if (sabGrowable?.call(buf)) {
			const max = sabMaxByteLength?.call(buf);
			if (typeof max === "number") return max;
		}
		return buf.byteLength;
	}
	return (buf as { readonly byteLength: number }).byteLength;
}

function deduplicateBuffers(buffers: readonly ArrayBufferLike[]): readonly ArrayBufferLike[] {
	if (buffers.length === 0) return EMPTY_BUFFERS;
	const unique: ArrayBufferLike[] = [];
	for (const buf of buffers) {
		if (!unique.includes(buf)) unique.push(buf);
	}
	return unique;
}

function compactArrayBufferView<T>(item: T, thresholdRatio: number): T {
	if (!ArrayBuffer.isView(item)) return item;
	const needsCopy =
		isResizableBuffer(item.buffer) || item.buffer.byteLength > item.byteLength * thresholdRatio;
	if (!needsCopy) return item;
	const rawCopy = new Uint8Array(new ArrayBuffer(item.byteLength));
	rawCopy.set(new Uint8Array(item.buffer, item.byteOffset, item.byteLength));
	if (
		item instanceof Uint8Array ||
		Object.prototype.toString.call(item) === "[object Uint8Array]"
	) {
		return rawCopy as T;
	}
	if (item instanceof DataView || Object.prototype.toString.call(item) === "[object DataView]") {
		return new DataView(rawCopy.buffer) as T;
	}
	const Ctor = item.constructor as new (buffer: ArrayBuffer) => ArrayBufferView;
	return new Ctor(rawCopy.buffer) as T;
}

function defaultMeasure(item: unknown): ByteAccounting {
	if (isArrayBuffer(item) || isSharedArrayBuffer(item)) {
		return { overheadBytes: 0, logicalBytes: item.byteLength, buffers: [item] };
	}
	if (ArrayBuffer.isView(item)) {
		return { overheadBytes: 0, logicalBytes: item.byteLength, buffers: [item.buffer] };
	}
	if (typeof item === "string") {
		const bytes = utf8ByteLength(item);
		return { overheadBytes: bytes, logicalBytes: bytes, buffers: EMPTY_BUFFERS };
	}
	throw new TypeError("ByteBoundedRing requires a measure function for non-binary items");
}

function normalizeAccounting(raw: number | ByteAccounting): {
	readonly overheadBytes: number;
	readonly logicalBytes: number;
	readonly buffers: readonly ArrayBufferLike[];
	readonly bufferSizes: readonly number[];
} {
	if (typeof raw === "number") {
		if (!Number.isFinite(raw) || raw < 0) {
			throw new RangeError("invalid measured byte size");
		}
		const rounded = Math.ceil(raw);
		return {
			overheadBytes: rounded,
			logicalBytes: rounded,
			buffers: EMPTY_BUFFERS,
			bufferSizes: EMPTY_SIZES,
		};
	}
	const overhead = raw.overheadBytes ?? 0;
	if (!Number.isFinite(overhead) || overhead < 0) {
		throw new RangeError("invalid overhead byte size");
	}
	const buffers = raw.buffers ? deduplicateBuffers(raw.buffers) : EMPTY_BUFFERS;
	const bufferSizes: number[] = [];
	let backingTotal = 0;
	for (const buf of buffers) {
		const charged = chargedBufferByteLength(buf);
		bufferSizes.push(charged);
		backingTotal += charged;
	}
	const logical = raw.logicalBytes ?? overhead + backingTotal;
	if (!Number.isFinite(logical) || logical < 0) {
		throw new RangeError("invalid logical byte size");
	}
	return {
		overheadBytes: Math.ceil(overhead),
		logicalBytes: Math.ceil(logical),
		buffers,
		bufferSizes: bufferSizes.length === 0 ? EMPTY_SIZES : bufferSizes,
	};
}

export class ByteBoundedRing<T> {
	readonly #queue: RingQueue<RetainedEntry<T>>;
	readonly #backingRefs = new Map<ArrayBufferLike, BackingRefCount>();
	readonly #maxSlots: number;
	readonly #maxBytes: number;
	readonly #controlReserveSlots: number;
	readonly #controlReserveBytes: number;
	readonly #overflow: RingOverflowPolicy;
	readonly #slabMode: SlabRetentionMode;
	readonly #compactThresholdRatio: number;
	readonly #measure: ((item: T) => number | ByteAccounting) | undefined;
	readonly #compact: ((item: T) => T) | undefined;

	#dataSlots = 0;
	#controlSlots = 0;
	#totalOverheadBytes = 0;
	#dataOverheadBytes = 0;
	#totalBackingBytes = 0;
	#dataBackingBytes = 0;
	#logicalBytes = 0;
	#droppedCount = 0;
	#droppedBytes = 0;

	constructor(options: ByteBoundedRingOptions<T>) {
		if (
			!Number.isSafeInteger(options.maxSlots) ||
			options.maxSlots < 1 ||
			options.maxSlots > MAX_RING_CAPACITY
		) {
			throw new RangeError("invalid ring maxSlots");
		}
		if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
			throw new RangeError("invalid ring maxBytes");
		}
		const reserveSlots = options.controlReserveSlots ?? 0;
		const reserveBytes = options.controlReserveBytes ?? 0;
		if (
			!Number.isSafeInteger(reserveSlots) ||
			reserveSlots < 0 ||
			reserveSlots > options.maxSlots
		) {
			throw new RangeError("invalid controlReserveSlots");
		}
		if (
			!Number.isSafeInteger(reserveBytes) ||
			reserveBytes < 0 ||
			reserveBytes > options.maxBytes
		) {
			throw new RangeError("invalid controlReserveBytes");
		}
		const ratio = options.compactThresholdRatio ?? 1;
		if (!Number.isFinite(ratio) || ratio < 1) {
			throw new RangeError("invalid compactThresholdRatio");
		}
		this.#maxSlots = options.maxSlots;
		this.#maxBytes = options.maxBytes;
		this.#controlReserveSlots = reserveSlots;
		this.#controlReserveBytes = reserveBytes;
		this.#overflow = options.overflow ?? "reject";
		this.#slabMode = options.slabMode ?? "copyCompact";
		this.#compactThresholdRatio = ratio;
		this.#measure = options.measure;
		this.#compact = options.compact;
		// invariant(CR3a §2.1): pre-allocate at maxSlots so steady-state hot paths never trigger growth doubling
		this.#queue = new RingQueue<RetainedEntry<T>>(options.maxSlots, options.maxSlots);
	}

	get size(): number {
		return this.#queue.size;
	}

	get dataSize(): number {
		return this.#dataSlots;
	}

	get controlSize(): number {
		return this.#controlSlots;
	}

	get empty(): boolean {
		return this.#queue.empty;
	}

	get maxSlots(): number {
		return this.#maxSlots;
	}

	get maxBytes(): number {
		return this.#maxBytes;
	}

	get controlReserveSlots(): number {
		return this.#controlReserveSlots;
	}

	get controlReserveBytes(): number {
		return this.#controlReserveBytes;
	}

	get usedBytes(): number {
		return this.#totalBackingBytes + this.#totalOverheadBytes;
	}

	get dataBytes(): number {
		return this.#dataBackingBytes + this.#dataOverheadBytes;
	}

	get backingBytes(): number {
		return this.#totalBackingBytes;
	}

	get logicalBytes(): number {
		return this.#logicalBytes;
	}

	get uniqueBackingCount(): number {
		return this.#backingRefs.size;
	}

	get droppedCount(): number {
		return this.#droppedCount;
	}

	get droppedBytes(): number {
		return this.#droppedBytes;
	}

	peek(): T | undefined {
		return this.#queue.peek()?.item;
	}

	pushControl(item: T): ByteRingPushResult {
		return this.push(item, "control");
	}

	push(item: T, priority: RingFramePriority = "data"): ByteRingPushResult {
		const prepared = this.#prepareEntry(item, priority);
		const slotLimit =
			priority === "control" ? this.#maxSlots : this.#maxSlots - this.#controlReserveSlots;
		const byteLimit =
			priority === "control" ? this.#maxBytes : this.#maxBytes - this.#controlReserveBytes;

		const soloCost = this.#soloByteCost(prepared);
		if (slotLimit < 1 || soloCost > byteLimit) {
			return { accepted: false, dropped: 0, reason: "oversize" };
		}

		if (this.#fits(prepared)) {
			this.#commitEntry(prepared);
			return { accepted: true, dropped: 0 };
		}

		if (this.#overflow === "reject") {
			return { accepted: false, dropped: 0, reason: "full" };
		}

		// invariant(CR3a §2.1): verify feasibility before evicting any queued data so rejected pushes never discard existing items
		if (!this.#canFitAfterEvictingAllData(prepared)) {
			return {
				accepted: false,
				dropped: 0,
				reason: this.#controlSlots > 0 ? "full" : "oversize",
			};
		}

		let dropped = 0;
		while (!this.#fits(prepared)) {
			const evicted = this.#evictOldestData();
			if (!evicted) {
				return { accepted: false, dropped, reason: "full" };
			}
			dropped += 1;
		}
		this.#commitEntry(prepared);
		return { accepted: true, dropped };
	}

	shift(): T | undefined {
		const entry = this.#queue.shift();
		if (!entry) return undefined;
		this.#releaseEntry(entry);
		return entry.item;
	}

	drain(limit: number, out: T[] = []): T[] {
		const count = clampDrainLimit(limit, this.#queue.size);
		if (count === 0) return out;
		for (let i = 0; i < count; i++) {
			const entry = this.#queue.shift();
			if (!entry) break;
			this.#releaseEntry(entry);
			out.push(entry.item);
		}
		return out;
	}

	filterInPlace(keep: (item: T) => boolean): number {
		const total = this.#queue.size;
		if (total === 0) return 0;
		const decisions = new Uint8Array(total);
		let idx = 0;
		for (const entry of this.#queue) {
			if (keep(entry.item)) {
				decisions[idx] = 1;
			}
			idx += 1;
		}
		let checkIdx = 0;
		return this.#queue.filterInPlace((entry) => {
			const keepEntry = decisions[checkIdx] === 1;
			checkIdx += 1;
			if (!keepEntry) {
				this.#releaseEntry(entry);
			}
			return keepEntry;
		});
	}

	cancel(predicate: (item: T) => boolean): number {
		return this.filterInPlace((item) => !predicate(item));
	}

	clear(): void {
		this.#queue.clear();
		this.#backingRefs.clear();
		this.#dataSlots = 0;
		this.#controlSlots = 0;
		this.#totalOverheadBytes = 0;
		this.#dataOverheadBytes = 0;
		this.#totalBackingBytes = 0;
		this.#dataBackingBytes = 0;
		this.#logicalBytes = 0;
	}

	*[Symbol.iterator](): IterableIterator<T> {
		for (const entry of this.#queue) {
			yield entry.item;
		}
	}

	#prepareEntry(item: T, priority: RingFramePriority): RetainedEntry<T> {
		let candidate = item;
		if (this.#slabMode === "copyCompact") {
			if (this.#compact) {
				const initial = normalizeAccounting(
					this.#measure ? this.#measure(candidate) : defaultMeasure(candidate),
				);
				let backingTotal = 0;
				let hasResizable = false;
				for (let i = 0; i < initial.buffers.length; i++) {
					const buf = initial.buffers[i];
					if (buf && isResizableBuffer(buf)) hasResizable = true;
					backingTotal += initial.bufferSizes[i] ?? 0;
				}
				if (hasResizable || backingTotal > initial.logicalBytes * this.#compactThresholdRatio) {
					candidate = this.#compact(candidate);
				}
			} else {
				candidate = compactArrayBufferView(candidate, this.#compactThresholdRatio);
			}
		}
		const measured = normalizeAccounting(
			this.#measure ? this.#measure(candidate) : defaultMeasure(candidate),
		);
		return {
			item: candidate,
			priority,
			overheadBytes: measured.overheadBytes,
			logicalBytes: measured.logicalBytes,
			buffers: measured.buffers,
			bufferSizes: measured.bufferSizes,
		};
	}

	#soloByteCost(entry: RetainedEntry<T>): number {
		let total = entry.overheadBytes;
		for (let i = 0; i < entry.bufferSizes.length; i++) {
			total += entry.bufferSizes[i] ?? 0;
		}
		return total;
	}

	#incrementalTotalBytes(entry: RetainedEntry<T>): number {
		let delta = entry.overheadBytes;
		for (let i = 0; i < entry.buffers.length; i++) {
			const buf = entry.buffers[i];
			if (!buf) continue;
			const existing = this.#backingRefs.get(buf);
			if (!existing || existing.total === 0) {
				delta += entry.bufferSizes[i] ?? 0;
			}
		}
		return delta;
	}

	#incrementalDataBytes(entry: RetainedEntry<T>): number {
		let delta = entry.overheadBytes;
		for (let i = 0; i < entry.buffers.length; i++) {
			const buf = entry.buffers[i];
			if (!buf) continue;
			const existing = this.#backingRefs.get(buf);
			if (!existing || existing.data === 0) {
				delta += entry.bufferSizes[i] ?? 0;
			}
		}
		return delta;
	}

	#fits(entry: RetainedEntry<T>): boolean {
		const nextTotalSlots = this.#queue.size + 1;
		if (nextTotalSlots > this.#maxSlots) return false;
		const nextTotalBytes = this.usedBytes + this.#incrementalTotalBytes(entry);
		if (nextTotalBytes > this.#maxBytes) return false;
		if (entry.priority === "data") {
			const maxDataSlots = this.#maxSlots - this.#controlReserveSlots;
			const maxDataBytes = this.#maxBytes - this.#controlReserveBytes;
			if (this.#dataSlots + 1 > maxDataSlots) return false;
			const nextDataBytes = this.dataBytes + this.#incrementalDataBytes(entry);
			if (nextDataBytes > maxDataBytes) return false;
		}
		return true;
	}

	#canFitAfterEvictingAllData(entry: RetainedEntry<T>): boolean {
		if (this.#controlSlots + 1 > this.#maxSlots) return false;
		let controlBackingBytes = 0;
		for (const counts of this.#backingRefs.values()) {
			if (counts.total > counts.data) {
				controlBackingBytes += counts.totalBytes;
			}
		}
		const controlOverheadBytes = this.#totalOverheadBytes - this.#dataOverheadBytes;
		let addedTotalBacking = 0;
		for (let i = 0; i < entry.buffers.length; i++) {
			const buf = entry.buffers[i];
			if (!buf) continue;
			const counts = this.#backingRefs.get(buf);
			const heldByControl = counts !== undefined && counts.total > counts.data;
			if (!heldByControl) {
				addedTotalBacking += entry.bufferSizes[i] ?? 0;
			}
		}
		const projectedTotal =
			controlBackingBytes + controlOverheadBytes + entry.overheadBytes + addedTotalBacking;
		return projectedTotal <= this.#maxBytes;
	}

	#evictOldestData(): boolean {
		if (this.#dataSlots === 0) return false;
		let removed = false;
		this.#queue.filterInPlace((entry) => {
			if (!removed && entry.priority === "data") {
				removed = true;
				this.#releaseEntry(entry);
				this.#droppedCount += 1;
				this.#droppedBytes += entry.logicalBytes;
				return false;
			}
			return true;
		});
		return removed;
	}

	#commitEntry(entry: RetainedEntry<T>): void {
		const pushed = this.#queue.push(entry);
		if (!pushed) {
			throw new RangeError("ring storage capacity exceeded");
		}
		const isData = entry.priority === "data";
		if (isData) {
			this.#dataSlots += 1;
			this.#dataOverheadBytes += entry.overheadBytes;
		} else {
			this.#controlSlots += 1;
		}
		this.#totalOverheadBytes += entry.overheadBytes;
		this.#logicalBytes += entry.logicalBytes;
		for (let i = 0; i < entry.buffers.length; i++) {
			const buf = entry.buffers[i];
			if (!buf) continue;
			const charged = entry.bufferSizes[i] ?? 0;
			let counts = this.#backingRefs.get(buf);
			if (!counts) {
				counts = { total: 0, data: 0, totalBytes: 0, dataBytes: 0 };
				this.#backingRefs.set(buf, counts);
			}
			if (counts.total === 0) {
				// invariant(CR3a §2.1): snapshot charged buffer bytes on admission so external resize or detach cannot drift byte counters
				counts.totalBytes = charged;
				this.#totalBackingBytes += charged;
			}
			counts.total += 1;
			if (isData) {
				if (counts.data === 0) {
					counts.dataBytes = charged;
					this.#dataBackingBytes += charged;
				}
				counts.data += 1;
			}
		}
	}

	#releaseEntry(entry: RetainedEntry<T>): void {
		const isData = entry.priority === "data";
		if (isData) {
			this.#dataSlots -= 1;
			this.#dataOverheadBytes -= entry.overheadBytes;
		} else {
			this.#controlSlots -= 1;
		}
		this.#totalOverheadBytes -= entry.overheadBytes;
		this.#logicalBytes -= entry.logicalBytes;
		for (const buf of entry.buffers) {
			const counts = this.#backingRefs.get(buf);
			if (!counts) continue;
			counts.total -= 1;
			if (isData) {
				counts.data -= 1;
				if (counts.data === 0) {
					this.#dataBackingBytes -= counts.dataBytes;
					counts.dataBytes = 0;
				}
			}
			if (counts.total === 0) {
				this.#totalBackingBytes -= counts.totalBytes;
				counts.totalBytes = 0;
				this.#backingRefs.delete(buf);
			}
		}
	}
}

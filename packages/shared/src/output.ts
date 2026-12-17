export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 8_192;

export type OutputRetain = "head" | "tail";

interface OutputLimits {
	readonly maxBytes?: number;
	readonly maxLines?: number;
	readonly retain?: OutputRetain;
}

interface BoundOutputResult {
	readonly text: string;
	readonly bytes: number;
	readonly lines: number;
	readonly totalBytes: number;
	readonly totalLines: number;
	readonly truncated: boolean;
	readonly truncatedBytes: number;
	readonly truncatedLines: number;
}

interface Utf8SliceResult {
	readonly text: string;
	readonly bytes: number;
	readonly truncated: boolean;
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

function utf8LengthOfCodeUnitAt(
	text: string,
	index: number,
): { readonly bytes: number; readonly units: number } {
	const code = text.charCodeAt(index);
	if (code <= 0x7f) return { bytes: 1, units: 1 };
	if (code <= 0x7ff) return { bytes: 2, units: 1 };
	if (
		isHighSurrogate(code) &&
		index + 1 < text.length &&
		isLowSurrogate(text.charCodeAt(index + 1))
	) {
		return { bytes: 4, units: 2 };
	}
	return { bytes: 3, units: 1 };
}

export function utf8ByteLength(text: string): number {
	let total = 0;
	let i = 0;
	const len = text.length;
	while (i < len) {
		const code = text.charCodeAt(i);
		if (code <= 0x7f) {
			total += 1;
			i += 1;
		} else if (code <= 0x7ff) {
			total += 2;
			i += 1;
		} else if (isHighSurrogate(code) && i + 1 < len && isLowSurrogate(text.charCodeAt(i + 1))) {
			total += 4;
			i += 2;
		} else {
			total += 3;
			i += 1;
		}
	}
	return total;
}

export function characterEnd(text: string, index: number): number {
	if (index <= 0) return 0;
	if (index >= text.length) return text.length;
	if (isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))) {
		return index - 1;
	}
	return index;
}

export function sliceUtf8Head(text: string, maxBytes: number): Utf8SliceResult {
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		throw new RangeError("invalid maxBytes");
	}
	const limit = Math.floor(maxBytes);
	if (limit === 0 || text.length === 0) {
		return { text: "", bytes: 0, truncated: text.length > 0 };
	}
	let bytes = 0;
	let i = 0;
	const len = text.length;
	while (i < len) {
		const step = utf8LengthOfCodeUnitAt(text, i);
		if (bytes + step.bytes > limit) {
			return { text: text.slice(0, i), bytes, truncated: true };
		}
		bytes += step.bytes;
		i += step.units;
	}
	return { text, bytes, truncated: false };
}

export function sliceUtf8Tail(text: string, maxBytes: number): Utf8SliceResult {
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		throw new RangeError("invalid maxBytes");
	}
	const limit = Math.floor(maxBytes);
	if (limit === 0 || text.length === 0) {
		return { text: "", bytes: 0, truncated: text.length > 0 };
	}
	let bytes = 0;
	let i = text.length;
	while (i > 0) {
		const prevCode = text.charCodeAt(i - 1);
		let unitBytes: number;
		let unitLen: number;
		if (prevCode <= 0x7f) {
			unitBytes = 1;
			unitLen = 1;
		} else if (prevCode <= 0x7ff) {
			unitBytes = 2;
			unitLen = 1;
		} else if (isLowSurrogate(prevCode) && i >= 2 && isHighSurrogate(text.charCodeAt(i - 2))) {
			unitBytes = 4;
			unitLen = 2;
		} else {
			unitBytes = 3;
			unitLen = 1;
		}
		if (bytes + unitBytes > limit) {
			return { text: text.slice(i), bytes, truncated: true };
		}
		bytes += unitBytes;
		i -= unitLen;
	}
	return { text, bytes, truncated: false };
}

function countLines(text: string): number {
	if (text.length === 0) return 0;
	let count = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) count += 1;
	}
	return count;
}

function sliceLinesHead(text: string, maxLines: number): string {
	if (maxLines <= 0 || text.length === 0) return "";
	let newlines = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) {
			newlines += 1;
			if (newlines === maxLines) {
				return text.slice(0, i);
			}
		}
	}
	return text;
}

function sliceLinesTail(text: string, maxLines: number): string {
	if (maxLines <= 0 || text.length === 0) return "";
	let newlines = 0;
	for (let i = text.length - 1; i >= 0; i--) {
		if (text.charCodeAt(i) === 10) {
			newlines += 1;
			if (newlines === maxLines) {
				return text.slice(i + 1);
			}
		}
	}
	return text;
}

function resolveLimits(limits?: OutputLimits): {
	readonly maxBytes: number;
	readonly maxLines: number;
	readonly retain: OutputRetain;
} {
	const maxBytes = limits?.maxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES;
	const maxLines = limits?.maxLines ?? Number.MAX_SAFE_INTEGER;
	const retain = limits?.retain ?? "head";
	if (!Number.isFinite(maxBytes) || maxBytes < 0) {
		throw new RangeError("invalid output maxBytes");
	}
	if (!Number.isFinite(maxLines) || maxLines < 0) {
		throw new RangeError("invalid output maxLines");
	}
	return {
		maxBytes: Math.floor(maxBytes),
		maxLines: Math.floor(maxLines),
		retain,
	};
}

export function boundOutput(text: string, limits?: OutputLimits): BoundOutputResult {
	const { maxBytes, maxLines, retain } = resolveLimits(limits);
	const totalBytes = utf8ByteLength(text);
	const totalLines = countLines(text);
	if (totalBytes <= maxBytes && totalLines <= maxLines) {
		return {
			text,
			bytes: totalBytes,
			lines: totalLines,
			totalBytes,
			totalLines,
			truncated: false,
			truncatedBytes: 0,
			truncatedLines: 0,
		};
	}
	const lineBounded =
		totalLines > maxLines
			? retain === "head"
				? sliceLinesHead(text, maxLines)
				: sliceLinesTail(text, maxLines)
			: text;
	const byteBounded =
		retain === "head" ? sliceUtf8Head(lineBounded, maxBytes) : sliceUtf8Tail(lineBounded, maxBytes);
	const keptLines = countLines(byteBounded.text);
	return {
		text: byteBounded.text,
		bytes: byteBounded.bytes,
		lines: keptLines,
		totalBytes,
		totalLines,
		truncated: true,
		truncatedBytes: Math.max(0, totalBytes - byteBounded.bytes),
		truncatedLines: Math.max(0, totalLines - keptLines),
	};
}

export class OutputBuffer {
	readonly #maxBytes: number;
	readonly #maxLines: number;
	readonly #retain: OutputRetain;
	#chunks: string[] = [];
	#retainedBytes = 0;
	#retainedNewlines = 0;
	#totalBytes = 0;
	#totalNewlines = 0;
	#hasData = false;
	#truncated = false;
	#pendingHighSurrogate = "";
	#decoder: TextDecoder | undefined;

	constructor(limits?: OutputLimits) {
		const resolved = resolveLimits(limits);
		this.#maxBytes = resolved.maxBytes;
		this.#maxLines = resolved.maxLines;
		this.#retain = resolved.retain;
	}

	get bytes(): number {
		return this.#retainedBytes;
	}

	get totalBytes(): number {
		return this.#totalBytes;
	}

	get lines(): number {
		if (this.#retainedBytes === 0) return 0;
		return this.#retainedNewlines + 1;
	}

	get totalLines(): number {
		if (!this.#hasData) return 0;
		return this.#totalNewlines + 1;
	}

	get truncated(): boolean {
		return this.#truncated;
	}

	push(chunk: string): void {
		if (chunk.length === 0) return;
		const combined =
			this.#pendingHighSurrogate.length > 0 ? this.#pendingHighSurrogate + chunk : chunk;
		this.#pendingHighSurrogate = "";
		if (isHighSurrogate(combined.charCodeAt(combined.length - 1))) {
			this.#pendingHighSurrogate = combined.charAt(combined.length - 1);
			const prefix = combined.slice(0, -1);
			if (prefix.length > 0) {
				this.#pushComplete(prefix);
			}
			return;
		}
		this.#pushComplete(combined);
	}

	#pushComplete(chunk: string): void {
		if (chunk.length === 0) return;
		this.#hasData = true;
		const chunkBytes = utf8ByteLength(chunk);
		const chunkNewlines = countNewlines(chunk);
		this.#totalBytes += chunkBytes;
		this.#totalNewlines += chunkNewlines;

		if (this.#maxBytes === 0 || this.#maxLines === 0) {
			this.#truncated = true;
			return;
		}

		if (this.#retain === "head") {
			if (this.#truncated) return;
			const remainingBytes = this.#maxBytes - this.#retainedBytes;
			const remainingLines = this.#maxLines - this.#retainedNewlines;
			if (chunkBytes <= remainingBytes && chunkNewlines < remainingLines) {
				this.#chunks.push(chunk);
				this.#retainedBytes += chunkBytes;
				this.#retainedNewlines += chunkNewlines;
				return;
			}
			this.#truncated = true;
			let candidate = chunk;
			if (chunkNewlines >= remainingLines) {
				candidate = sliceLinesHead(candidate, remainingLines);
			}
			const sliced = sliceUtf8Head(candidate, remainingBytes);
			if (sliced.text.length > 0) {
				this.#chunks.push(sliced.text);
				this.#retainedBytes += sliced.bytes;
				this.#retainedNewlines += countNewlines(sliced.text);
			}
			return;
		}

		const nextBytes = this.#retainedBytes + chunkBytes;
		const nextLines = this.#retainedNewlines + chunkNewlines + 1;
		if (nextBytes <= this.#maxBytes && nextLines <= this.#maxLines) {
			this.#chunks.push(chunk);
			this.#retainedBytes = nextBytes;
			this.#retainedNewlines += chunkNewlines;
			return;
		}

		this.#truncated = true;
		if (chunkBytes >= this.#maxBytes || chunkNewlines >= this.#maxLines) {
			const bounded = boundOutput(chunk, {
				maxBytes: this.#maxBytes,
				maxLines: this.#maxLines,
				retain: "tail",
			});
			this.#chunks = bounded.text.length > 0 ? [bounded.text] : [];
			this.#retainedBytes = bounded.bytes;
			this.#retainedNewlines = countNewlines(bounded.text);
			return;
		}

		this.#chunks.push(chunk);
		const joined = this.#chunks.join("");
		const bounded = boundOutput(joined, {
			maxBytes: this.#maxBytes,
			maxLines: this.#maxLines,
			retain: "tail",
		});
		this.#chunks = bounded.text.length > 0 ? [bounded.text] : [];
		this.#retainedBytes = bounded.bytes;
		this.#retainedNewlines = countNewlines(bounded.text);
	}

	pushBytes(chunk: Uint8Array): void {
		if (chunk.byteLength === 0) return;
		this.#decoder ??= new TextDecoder("utf-8", { ignoreBOM: true });
		const decoded = this.#decoder.decode(chunk, { stream: true });
		if (decoded.length > 0) {
			this.push(decoded);
		}
	}

	finish(): BoundOutputResult {
		if (this.#decoder) {
			const tail = this.#decoder.decode();
			this.#decoder = undefined;
			if (tail.length > 0) {
				this.push(tail);
			}
		}
		if (this.#pendingHighSurrogate.length > 0) {
			const lone = this.#pendingHighSurrogate;
			this.#pendingHighSurrogate = "";
			this.#pushComplete(lone);
		}
		return this.snapshot();
	}

	snapshot(): BoundOutputResult {
		const text = this.#chunks.length <= 1 ? (this.#chunks[0] ?? "") : this.#chunks.join("");
		if (this.#chunks.length > 1) {
			this.#chunks = [text];
		}
		const keptLines = countLines(text);
		const totalLines = this.totalLines;
		return {
			text,
			bytes: this.#retainedBytes,
			lines: keptLines,
			totalBytes: this.#totalBytes,
			totalLines,
			truncated: this.#truncated,
			truncatedBytes: Math.max(0, this.#totalBytes - this.#retainedBytes),
			truncatedLines: Math.max(0, totalLines - keptLines),
		};
	}

	clear(): void {
		this.#chunks = [];
		this.#retainedBytes = 0;
		this.#retainedNewlines = 0;
		this.#totalBytes = 0;
		this.#totalNewlines = 0;
		this.#hasData = false;
		this.#truncated = false;
		this.#pendingHighSurrogate = "";
		this.#decoder = undefined;
	}
}

function countNewlines(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) count += 1;
	}
	return count;
}

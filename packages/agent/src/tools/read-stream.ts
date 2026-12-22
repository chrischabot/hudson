import { readSync } from "node:fs";
import { sliceUtf8Head } from "@hudson/shared/output";
import { ToolExecutionError } from "../types.ts";

export const READ_PAGE_BYTES = 19_488;
export const READ_MAX_LINES = 2_000;
const STREAM_CHUNK_BYTES = 65_536;

export function startingColumn(text: string, column: number): string {
	if (column <= 1) return text;
	let codeUnits = 0;
	let index = 1;
	for (const character of text) {
		codeUnits += character.length;
		if (++index === column) break;
	}
	return text.slice(codeUnits);
}

export function readTextByByteOffset(
	fd: number,
	size: number,
	path: string,
	byteOffset: number,
	limit: number | undefined,
	byteBudget: number,
) {
	if (byteOffset > size) {
		throw new ToolExecutionError({
			code: "invalid_arguments",
			toolName: "read",
			message: `byte_offset ${byteOffset} exceeds file size (${size} bytes).`,
		});
	}
	const maxRead = Math.min(size - byteOffset, byteBudget);
	const rawBuf = Buffer.allocUnsafe(maxRead);
	let totalRead = 0;
	while (totalRead < maxRead) {
		const n = readSync(fd, rawBuf, totalRead, maxRead - totalRead, byteOffset + totalRead);
		if (n === 0) break;
		totalRead += n;
	}
	const sliceBytes = rawBuf.subarray(0, totalRead);
	if (byteOffset > 0 && sliceBytes.byteLength > 0 && ((sliceBytes[0] ?? 0) & 0xc0) === 0x80) {
		throw new ToolExecutionError({
			code: "invalid_arguments",
			toolName: "read",
			message: `byte_offset ${byteOffset} does not fall on a UTF-8 character boundary.`,
		});
	}
	let validLen = sliceBytes.byteLength;
	if (validLen > 0) {
		let back = 0;
		while (
			back < 3 &&
			validLen - 1 - back >= 0 &&
			((sliceBytes[validLen - 1 - back] ?? 0) & 0xc0) === 0x80
		) {
			back += 1;
		}
		if (validLen - 1 - back >= 0) {
			const lead = sliceBytes[validLen - 1 - back] ?? 0;
			const expectedLen =
				(lead & 0x80) === 0
					? 1
					: (lead & 0xe0) === 0xc0
						? 2
						: (lead & 0xf0) === 0xe0
							? 3
							: (lead & 0xf8) === 0xf0
								? 4
								: 1;
			if (back + 1 < expectedLen) {
				validLen -= back + 1;
			}
		}
	}
	const validBytes = sliceBytes.subarray(0, validLen);
	let text = validBytes.toString("utf8").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
	let consumedBytes = validBytes.byteLength;
	if (limit !== undefined && limit < READ_MAX_LINES) {
		const lines = text.split("\n");
		if (lines.length > limit) {
			const kept = lines.slice(0, limit).join("\n");
			text = kept;
			consumedBytes = Buffer.byteLength(kept, "utf8");
		}
	}
	const nextByteOffset = byteOffset + consumedBytes;
	const truncated = nextByteOffset < size;
	const rendered = [text];
	if (truncated) {
		rendered.push(
			`[Showing bytes ${byteOffset}-${nextByteOffset} of ${size}. Continue with byte_offset=${nextByteOffset}.]`,
		);
	}
	return {
		ok: true,
		blocks: [{ type: "text" as const, text: rendered.join("\n") }],
		structured: {
			kind: "text",
			path,
			byteOffset,
			nextByteOffset,
			totalBytes: size,
			truncated,
		},
	};
}

export function readAllFdBytes(
	fd: number,
	size: number,
	maxFileBytes: number,
	displayPath: string,
): Buffer {
	const chunks: Buffer[] = [];
	let totalRead = 0;
	const chunkSize = Math.min(STREAM_CHUNK_BYTES, Math.max(4_096, size || STREAM_CHUNK_BYTES));
	for (;;) {
		const remaining = maxFileBytes - totalRead + 1;
		const toRead = Math.min(chunkSize, remaining);
		const chunk = Buffer.allocUnsafe(toRead);
		const n = readSync(fd, chunk, 0, toRead, totalRead);
		if (n === 0) break;
		totalRead += n;
		if (totalRead > maxFileBytes) {
			throw new ToolExecutionError({
				code: "failed",
				toolName: "read",
				message: `File ${displayPath} exceeds maximum readable size of ${maxFileBytes} bytes.`,
			});
		}
		chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
	}
	return chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks, totalRead);
}

export function streamLineOffsetsFromFd(
	fd: number,
	size: number,
	path: string,
	offset: number | undefined,
	limit: number | undefined,
	column: number,
	byteBudget: number,
) {
	const countTotalLinesAndStartOffset = (
		targetStartLine?: number,
	): { readonly totalLines: number; readonly startByte: number } => {
		const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
		let pos = 0;
		let lineCount = 0;
		let lastEndedWithNewline = false;
		let prevWasCr = false;
		let startByte = 0;
		let foundStart = targetStartLine === undefined || targetStartLine === 0;
		while (pos < size) {
			const n = readSync(fd, buf, 0, Math.min(STREAM_CHUNK_BYTES, size - pos), pos);
			if (n === 0) break;
			for (let i = 0; i < n; i++) {
				const b = buf[i] ?? 0;
				if (prevWasCr && b === 0x0a) {
					prevWasCr = false;
					if (targetStartLine !== undefined && lineCount === targetStartLine)
						startByte = pos + i + 1;
					continue;
				}
				prevWasCr = false;
				if (b === 0x0a || b === 0x0d) {
					lineCount += 1;
					lastEndedWithNewline = true;
					if (b === 0x0d) prevWasCr = true;
					if (!foundStart && lineCount === targetStartLine) {
						startByte = pos + i + 1;
						foundStart = true;
					}
				} else {
					lastEndedWithNewline = false;
				}
			}
			pos += n;
		}
		const totalLines = size === 0 ? 0 : lastEndedWithNewline ? lineCount : lineCount + 1;
		return { totalLines, startByte: foundStart ? startByte : size };
	};

	const totalPass =
		offset !== undefined && offset < 0 ? countTotalLinesAndStartOffset() : undefined;
	const startLineZero =
		offset === undefined
			? 0
			: offset < 0
				? Math.max(0, (totalPass?.totalLines ?? 0) + offset)
				: offset - 1;
	const maxLines = Math.min(limit ?? READ_MAX_LINES, READ_MAX_LINES);
	const captureCapBytes = byteBudget + 4;

	const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
	let pos = 0;
	let lineIndex = 0;
	let prevCr = false;
	let currentLineChunks: Buffer[] = [];
	let currentLineBytes = 0;
	let currentLineClipped = false;
	let lineCaptureInit = false;
	let targetSkipScalars = 0;
	let skippedScalars = 0;
	let capturingLine = true;
	let totalLines = 0;
	let sawAnyByte = false;
	let lastEndedNewline = false;
	const rendered: string[] = [];
	let remainingBudget = Number.MAX_SAFE_INTEGER;
	let budgetInitialized = false;
	let nextColumn = 1;
	let doneCollecting = false;
	let pageHasLongLine = false;

	if (startLineZero > 0) {
		const scan = countTotalLinesAndStartOffset(startLineZero);
		pos = scan.startByte;
		lineIndex = startLineZero;
		totalLines = startLineZero;
		if (startLineZero >= scan.totalLines) {
			totalLines = scan.totalLines;
			doneCollecting = true;
		}
	}

	const pushLineSlice = (buf: Buffer, start: number, end: number) => {
		if (!lineCaptureInit) {
			lineCaptureInit = true;
			targetSkipScalars = lineIndex === startLineZero ? Math.max(0, column - 1) : 0;
			skippedScalars = 0;
			capturingLine = targetSkipScalars === 0;
		}
		let k = start;
		if (!capturingLine) {
			while (k < end) {
				const b = buf[k] ?? 0;
				if ((b & 0xc0) !== 0x80) {
					if (skippedScalars >= targetSkipScalars) {
						capturingLine = true;
						break;
					}
					skippedScalars++;
				}
				k++;
			}
		}
		if (!capturingLine || k >= end) return;
		if (currentLineBytes < captureCapBytes) {
			const take = Math.min(end - k, captureCapBytes - currentLineBytes);
			currentLineChunks.push(Buffer.from(buf.subarray(k, k + take)));
			currentLineBytes += take;
			if (k + take < end) currentLineClipped = true;
		} else {
			currentLineClipped = true;
		}
	};

	const trimUtf8Tail = (buf: Buffer, clipped: boolean): Buffer => {
		let validLen = buf.byteLength;
		if (!clipped || validLen === 0) return buf;
		let back = 0;
		while (
			back < 3 &&
			validLen - 1 - back >= 0 &&
			((buf[validLen - 1 - back] ?? 0) & 0xc0) === 0x80
		) {
			back += 1;
		}
		if (validLen - 1 - back >= 0) {
			const lead = buf[validLen - 1 - back] ?? 0;
			const need =
				(lead & 0x80) === 0
					? 1
					: (lead & 0xe0) === 0xc0
						? 2
						: (lead & 0xf0) === 0xe0
							? 3
							: (lead & 0xf8) === 0xf0
								? 4
								: 1;
			if (back + 1 < need) validLen -= back + 1;
		}
		return buf.subarray(0, validLen);
	};

	const flushLine = () => {
		const idx = lineIndex++;
		totalLines = idx + 1;
		lineCaptureInit = false;
		if (doneCollecting || idx < startLineZero || idx >= startLineZero + maxLines) {
			currentLineChunks = [];
			currentLineBytes = 0;
			currentLineClipped = false;
			return;
		}
		const joined =
			currentLineChunks.length === 1 && currentLineChunks[0]
				? currentLineChunks[0]
				: Buffer.concat(currentLineChunks, currentLineBytes);
		const wasClipped = currentLineClipped;
		const text = trimUtf8Tail(joined, wasClipped).toString("utf8");
		currentLineChunks = [];
		currentLineBytes = 0;
		currentLineClipped = false;
		if (!budgetInitialized) {
			budgetInitialized = true;
			const paginate =
				column > 1 ||
				byteBudget < READ_PAGE_BYTES ||
				wasClipped ||
				(text.length > byteBudget / 3 && Buffer.byteLength(text) > byteBudget - 16);
			if (paginate) {
				pageHasLongLine = true;
				remainingBudget = byteBudget;
			}
		} else if (
			!pageHasLongLine &&
			(wasClipped || (text.length > byteBudget / 3 && Buffer.byteLength(text) > byteBudget - 16))
		) {
			pageHasLongLine = true;
			const alreadyUsed = rendered.reduce((sum, l) => sum + Buffer.byteLength(l) + 1, 0);
			remainingBudget = Math.max(0, byteBudget - alreadyUsed);
		}
		const prefix = `${String(idx + 1).padStart(6)}\t`;
		if (remainingBudget < prefix.length + 5) {
			doneCollecting = true;
			return;
		}
		const from = idx === startLineZero ? column : 1;
		const slice = sliceUtf8Head(text, remainingBudget - prefix.length - 1);
		rendered.push(prefix + slice.text);
		remainingBudget -= prefix.length + slice.bytes + 1;
		if (slice.truncated || wasClipped) {
			nextColumn = from + Array.from(slice.text).length;
			doneCollecting = true;
		} else if (rendered.length >= maxLines) {
			doneCollecting = true;
		}
	};

	while (pos < size) {
		const n = readSync(fd, chunk, 0, Math.min(STREAM_CHUNK_BYTES, size - pos), pos);
		if (n === 0) break;
		sawAnyByte = true;
		let segStart = 0;
		for (let i = 0; i < n; i++) {
			const b = chunk[i] ?? 0;
			if (prevCr && b === 0x0a) {
				prevCr = false;
				segStart = i + 1;
				continue;
			}
			prevCr = false;
			if (b === 0x0a || b === 0x0d) {
				if (b === 0x0d) prevCr = true;
				if (!doneCollecting && lineIndex >= startLineZero && lineIndex < startLineZero + maxLines) {
					if (i > segStart) pushLineSlice(chunk, segStart, i);
				}
				flushLine();
				lastEndedNewline = true;
				segStart = i + 1;
				if (doneCollecting) {
					const tail = countTotalLinesAndStartOffset();
					totalLines = tail.totalLines;
					pos = size;
					segStart = n;
					break;
				}
			} else {
				lastEndedNewline = false;
			}
		}
		if (
			!doneCollecting &&
			segStart < n &&
			lineIndex >= startLineZero &&
			lineIndex < startLineZero + maxLines
		) {
			pushLineSlice(chunk, segStart, n);
		}
		pos += n;
	}
	if (!doneCollecting && sawAnyByte && !lastEndedNewline) {
		flushLine();
	}
	if (totalPass) {
		totalLines = totalPass.totalLines;
	} else if (startLineZero === 0 && !sawAnyByte) {
		totalLines = 0;
	}
	const startLine = rendered.length === 0 ? 0 : startLineZero + 1;
	const endLine = startLineZero + rendered.length;
	const truncated = nextColumn > 1 || endLine < totalLines;
	const nextOffset = nextColumn > 1 ? endLine : endLine + 1;
	if (truncated) {
		const columnArg = nextColumn > 1 ? ` column=${nextColumn}` : "";
		rendered.push(
			`[Showing lines ${startLine}-${endLine} of ${totalLines}. Continue with offset=${nextOffset}${columnArg}.]`,
		);
	}
	return {
		ok: true,
		blocks: [{ type: "text" as const, text: rendered.join("\n") }],
		structured: {
			kind: "text",
			path,
			startLine,
			endLine,
			totalLines,
			truncated,
			...(truncated ? { nextOffset, nextColumn } : {}),
		},
	};
}

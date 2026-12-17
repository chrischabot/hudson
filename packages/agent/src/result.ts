import { sha256Hex, textRepresentsJson } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import { OutputBuffer, sliceUtf8Head, sliceUtf8Tail, utf8ByteLength } from "@hudson/shared/output";
import * as Effect from "effect/Effect";
import {
	INLINE_DEFAULT_TOKENS,
	MAX_INLINE_IMAGES,
	ROUND_INLINE_BUDGET_TOKENS,
	TOOL_OUTPUT_MAX_BYTES,
	TOOL_OUTPUT_MAX_LINES,
	ToolExecutionError,
	type ToolExecutionResult,
	type ToolOutputBlock,
	type ToolReplayClass,
} from "./types.ts";

const BYTES_PER_ESTIMATED_TOKEN = 4;
const DEFAULT_HEAD_FRACTION = 0.35;
const PAGE_INLINE_DEFAULT_TOKENS = 4_000;
const HELPER_INLINE_DEFAULT_TOKENS = 4_000;

type ResultBoundShape = "head" | "tail" | "head_tail" | "matches" | "page" | "helper" | "none";

interface UntrustedSourceLabel {
	readonly kind: string;
	readonly origin: string;
	readonly boundary?: string;
}

interface ResultBudgetPolicy {
	readonly requested?: number;
	readonly inlineLimit?: number;
	readonly modelLimit: number;
	readonly roundSize: number;
	readonly shape?: ResultBoundShape;
}

interface FormatBoundedTextOptions {
	readonly maxBytes: number;
	readonly maxLines?: number;
	readonly shape?: ResultBoundShape;
	readonly headFraction?: number;
	readonly source?: UntrustedSourceLabel;
	readonly notice?: string;
	readonly requireNotice?: boolean;
	readonly path?: string;
	readonly offset?: number;
	readonly maxCount?: number;
}

interface FormattedBoundedText {
	readonly text: string;
	readonly bytes: number;
	readonly lines: number;
	readonly totalBytes: number;
	readonly totalLines: number;
	readonly truncated: boolean;
	readonly omittedBytes: number;
	readonly omittedLines: number;
}

interface ToolResultSpillReceipt {
	readonly ref: string;
	readonly sha256?: string;
}

export type ToolResultSpillCallback = (
	bytes: Uint8Array,
	mediaType: string,
) => Effect.Effect<
	ToolResultSpillReceipt | { readonly sha256: string } | string,
	ToolExecutionError
>;

export type ToolResultRedactor = (text: string) => string | Effect.Effect<string>;

interface BoundToolResultOptions {
	readonly modelLimit: number;
	readonly roundSize: number;
	readonly requested?: number;
	readonly inlineLimit?: number;
	readonly calibration?: number;
	readonly shape?: ResultBoundShape;
	readonly headFraction?: number;
	readonly source?: UntrustedSourceLabel;
	readonly redact?: ToolResultRedactor;
	readonly spill?: ToolResultSpillCallback;
	readonly commandRef?: string;
	readonly path?: string;
	readonly offset?: number;
	readonly maxCount?: number;
	readonly maxInlineImages?: number;
}

interface InterruptedToolGuidanceOptions {
	readonly toolName: string;
	readonly replay: ToolReplayClass;
	readonly reason?: string;
	readonly partialOutput?: string;
	readonly sessionRef?: string;
	readonly restarted?: boolean;
}

const SOURCE_BOUNDARY_RE = /^[a-f0-9]{8,64}$/u;
const SAVED_REF_RE = /^(?:blob:[a-f0-9]{64}|cmd:[a-zA-Z0-9._-]+)$/u;
const RESERVED_TAG_RE =
	/<(\/?)(hudson_[a-zA-Z0-9_.-]*|(?:source|harness|skill_content|skills_reloaded|capabilities_update|capabilities))(?=[\s>/]|$)/giu;

export function estimateTokens(text: string, calibration = 1): number {
	if (text.length === 0) return 0;
	const factor = Number.isFinite(calibration) && calibration > 0 ? calibration : 1;
	return Math.ceil((utf8ByteLength(text) * factor) / BYTES_PER_ESTIMATED_TOKEN);
}

export function toolRoundLimits(modelLimit: number, roundSize = 1) {
	const limits = { modelLimit, roundSize: Math.max(1, roundSize) };
	const inlineLimit = calculateInlineTokenBudget({ ...limits, inlineLimit: modelLimit });
	return { ...limits, inlineLimit };
}

function calculateInlineTokenBudget(policy: ResultBudgetPolicy): number {
	const { requested, inlineLimit, modelLimit, roundSize, shape } = policy;
	for (const value of [requested, inlineLimit, modelLimit, roundSize]) {
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
			throw new RangeError("Tool result limits must be positive safe integers");
		}
	}
	const perCall = requested ?? inlineLimit ?? INLINE_DEFAULT_TOKENS;
	const roundShare = Math.max(1, Math.floor(ROUND_INLINE_BUDGET_TOKENS / roundSize));
	const shapeLimit =
		shape === "page"
			? PAGE_INLINE_DEFAULT_TOKENS
			: shape === "helper"
				? HELPER_INLINE_DEFAULT_TOKENS
				: Number.POSITIVE_INFINITY;
	return Math.max(
		1,
		Math.min(
			perCall,
			modelLimit,
			roundShare,
			roundSize > 1 ? INLINE_DEFAULT_TOKENS : Number.POSITIVE_INFINITY,
			shapeLimit,
		),
	);
}

function escapeXmlAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function escapeReservedSourceTags(text: string): string {
	return text.replace(RESERVED_TAG_RE, "&lt;$1$2");
}

function resolveBoundary(boundary: string | undefined): string {
	if (boundary !== undefined && SOURCE_BOUNDARY_RE.test(boundary)) {
		return boundary;
	}
	return hexEncode(randomBytes(8));
}

export function wrapUntrustedSource(text: string, source: UntrustedSourceLabel): string {
	const safeKind = escapeXmlAttr(source.kind);
	const safeOrigin = escapeXmlAttr(source.origin);
	const boundary = resolveBoundary(source.boundary);
	const safeBody = escapeReservedSourceTags(text);
	return `<source kind="${safeKind}" origin="${safeOrigin}" id="s_${boundary}">\n${safeBody}\n</source id="s_${boundary}">`;
}

function countLines(text: string): number {
	if (text.length === 0) return 0;
	let count = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) count += 1;
	}
	return count;
}

function sliceLineBoundaryHead(
	text: string,
	maxBytes: number,
): {
	readonly text: string;
	readonly bytes: number;
} {
	const sliced = sliceUtf8Head(text, maxBytes);
	if (!sliced.truncated) return { text: sliced.text, bytes: sliced.bytes };
	const lastNl = sliced.text.lastIndexOf("\n");
	if (lastNl > 0) {
		const trimmed = sliced.text.slice(0, lastNl);
		return { text: trimmed, bytes: utf8ByteLength(trimmed) };
	}
	return { text: sliced.text, bytes: sliced.bytes };
}

function sliceLineBoundaryTail(
	text: string,
	maxBytes: number,
): {
	readonly text: string;
	readonly bytes: number;
} {
	const sliced = sliceUtf8Tail(text, maxBytes);
	if (!sliced.truncated) return { text: sliced.text, bytes: sliced.bytes };
	const firstNl = sliced.text.indexOf("\n");
	if (firstNl >= 0 && firstNl + 1 < sliced.text.length) {
		const trimmed = sliced.text.slice(firstNl + 1);
		return { text: trimmed, bytes: utf8ByteLength(trimmed) };
	}
	return { text: sliced.text, bytes: sliced.bytes };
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

function formatBoundedText(text: string, options: FormatBoundedTextOptions): FormattedBoundedText {
	const maxBytes = Math.max(0, Math.min(Math.floor(options.maxBytes), TOOL_OUTPUT_MAX_BYTES));
	const maxLines = Math.max(
		0,
		Math.min(Math.floor(options.maxLines ?? TOOL_OUTPUT_MAX_LINES), TOOL_OUTPUT_MAX_LINES),
	);
	const shape: ResultBoundShape = options.shape ?? "head_tail";
	const totalBytes = utf8ByteLength(text);
	const totalLines = countLines(text);

	if (
		shape === "none" &&
		totalBytes <= TOOL_OUTPUT_MAX_BYTES &&
		totalLines <= TOOL_OUTPUT_MAX_LINES
	) {
		const rendered = options.notice ? [text, options.notice].filter(Boolean).join("\n") : text;
		return {
			text: rendered,
			bytes: utf8ByteLength(rendered),
			lines: countLines(rendered),
			totalBytes,
			totalLines,
			truncated: false,
			omittedBytes: 0,
			omittedLines: 0,
		};
	}

	const display =
		options.requireNotice && options.notice
			? [text, options.notice].filter(Boolean).join("\n")
			: text;
	const bytes = display === text ? totalBytes : utf8ByteLength(display);
	const lines = display === text ? totalLines : countLines(display);
	if (bytes <= maxBytes && lines <= maxLines) {
		return {
			text: display,
			bytes,
			lines,
			totalBytes,
			totalLines,
			truncated: false,
			omittedBytes: 0,
			omittedLines: 0,
		};
	}

	const notice = options.notice ?? "";
	const noticeBytes = notice.length > 0 ? utf8ByteLength(notice) + 1 : 0;
	const availableBytes = Math.max(0, maxBytes - noticeBytes);
	const availableLines = Math.max(0, maxLines - (notice.length > 0 ? countLines(notice) : 0));

	if (availableBytes === 0 || availableLines === 0) {
		const fallback = notice.length > 0 ? sliceUtf8Head(notice, maxBytes).text : "";
		return {
			text: fallback,
			bytes: utf8ByteLength(fallback),
			lines: countLines(fallback),
			totalBytes,
			totalLines,
			truncated: true,
			omittedBytes: totalBytes,
			omittedLines: totalLines,
		};
	}

	if (shape === "head" || shape === "matches" || shape === "page" || shape === "helper") {
		let trailer = "";
		if (shape === "page") {
			trailer = `Next page starts at byte ${(options.offset ?? 0) + availableBytes}.`;
		} else if (shape === "head" && options.path) {
			trailer = `[Continue with read path=${JSON.stringify(options.path)} offset=${(options.offset ?? 1) + availableLines}.]`;
		}
		const trailerReserve = trailer.length > 0 ? utf8ByteLength(trailer) + 1 : 0;
		const markerReserve =
			utf8ByteLength(`[... omitted ${totalBytes} bytes, ${totalLines} lines ...]`) + 1;
		const bodyRoom = Math.max(0, availableBytes - trailerReserve - markerReserve);
		const lineCap =
			shape === "matches" && options.maxCount !== undefined
				? Math.min(availableLines, Math.max(1, options.maxCount))
				: availableLines;

		const buffer = new OutputBuffer({
			maxBytes: bodyRoom,
			maxLines: lineCap,
			retain: "head",
		});
		buffer.push(text);
		const snap = buffer.finish();
		const kept = sliceLineBoundaryHead(snap.text, bodyRoom);
		const keptLines = countLines(kept.text);
		const omittedBytes = Math.max(0, totalBytes - kept.bytes);
		const omittedLines = Math.max(0, totalLines - keptLines);

		if (shape === "page") {
			trailer = `Next page starts at byte ${(options.offset ?? 0) + kept.bytes}.`;
		} else if (shape === "head" && options.path) {
			const matches = [...kept.text.matchAll(/^\s*(\d+)\t/gmu)];
			const lastLineMatch = matches.at(-1)?.[1];
			const nextOffset = lastLineMatch
				? Number(lastLineMatch) + 1
				: (options.offset ?? 1) + keptLines;
			trailer = `[Continue with read path=${JSON.stringify(options.path)} offset=${nextOffset}.]`;
		}

		const marker =
			omittedBytes > 0 || omittedLines > 0
				? `[... omitted ${omittedBytes} bytes, ${omittedLines} lines ...]`
				: "";
		const parts = [kept.text, marker, trailer, notice].filter((part) => part.length > 0);
		const joined = parts.join("\n");
		return {
			text: joined,
			bytes: utf8ByteLength(joined),
			lines: countLines(joined),
			totalBytes,
			totalLines,
			truncated: true,
			omittedBytes,
			omittedLines,
		};
	}

	if (shape === "tail") {
		const buffer = new OutputBuffer({
			maxBytes: availableBytes,
			maxLines: availableLines,
			retain: "tail",
		});
		buffer.push(text);
		const snap = buffer.finish();
		const kept = sliceLineBoundaryTail(snap.text, availableBytes);
		const keptLines = countLines(kept.text);
		const omittedBytes = Math.max(0, totalBytes - kept.bytes);
		const omittedLines = Math.max(0, totalLines - keptLines);
		const marker = `[... omitted ${omittedBytes} bytes, ${omittedLines} lines ...]`;
		const parts = [marker, kept.text, notice].filter((part) => part.length > 0);
		const joined = parts.join("\n");
		return {
			text: joined,
			bytes: utf8ByteLength(joined),
			lines: countLines(joined),
			totalBytes,
			totalLines,
			truncated: true,
			omittedBytes,
			omittedLines,
		};
	}

	const rawHeadFraction = options.headFraction ?? DEFAULT_HEAD_FRACTION;
	const headFraction =
		Number.isFinite(rawHeadFraction) && rawHeadFraction > 0 && rawHeadFraction < 1
			? rawHeadFraction
			: DEFAULT_HEAD_FRACTION;

	const worstMarker = `[... omitted ${totalBytes} bytes, ${totalLines} lines ...]`;
	const markerReserve = utf8ByteLength(worstMarker) + 2;
	const splitBytes = Math.max(0, availableBytes - markerReserve);
	const splitLines = Math.max(0, availableLines - 1);

	const headBudgetBytes = Math.floor(splitBytes * headFraction);
	const tailBudgetBytes = Math.max(0, splitBytes - headBudgetBytes);
	const headBudgetLines = Math.max(1, Math.floor(splitLines * headFraction));
	const tailBudgetLines = Math.max(1, splitLines - headBudgetLines);

	const headLineCapped =
		totalLines > headBudgetLines ? sliceLinesHead(text, headBudgetLines) : text;
	const headSlice = sliceLineBoundaryHead(headLineCapped, headBudgetBytes);

	const tailLineCapped =
		totalLines > tailBudgetLines ? sliceLinesTail(text, tailBudgetLines) : text;
	const tailSlice = sliceLineBoundaryTail(tailLineCapped, tailBudgetBytes);

	const keptBytes = Math.min(totalBytes, headSlice.bytes + tailSlice.bytes);
	const keptLines = Math.min(totalLines, countLines(headSlice.text) + countLines(tailSlice.text));
	const omittedBytes = Math.max(0, totalBytes - keptBytes);
	const omittedLines = Math.max(0, totalLines - keptLines);
	const marker = `[... omitted ${omittedBytes} bytes, ${omittedLines} lines ...]`;

	const parts = [headSlice.text, marker, tailSlice.text, notice].filter((part) => part.length > 0);
	const joined = parts.join("\n");
	return {
		text: joined,
		bytes: utf8ByteLength(joined),
		lines: countLines(joined),
		totalBytes,
		totalLines,
		truncated: true,
		omittedBytes,
		omittedLines,
	};
}

function applyRedaction(
	text: string,
	redact: ToolResultRedactor | undefined,
): Effect.Effect<string> {
	if (!redact) return Effect.succeed(text);
	const res = redact(text);
	if (typeof res === "string") return Effect.succeed(res);
	return res;
}

function redactJsonValue(
	value: unknown,
	redact: ToolResultRedactor | undefined,
	seen: WeakSet<object> = new WeakSet(),
): Effect.Effect<unknown> {
	if (!redact) return Effect.succeed(value);
	if (typeof value === "string") {
		return applyRedaction(value, redact);
	}
	if (value === null || typeof value !== "object") {
		return Effect.succeed(value);
	}
	if (value instanceof Date) {
		return Effect.succeed(new Date(value.getTime()));
	}
	if (value instanceof Uint8Array) {
		return Effect.succeed(value);
	}
	if (seen.has(value)) {
		return Effect.succeed("[Circular]");
	}
	return Effect.gen(function* () {
		seen.add(value);
		if (value instanceof Error) {
			const cleanMessage = yield* applyRedaction(value.message, redact);
			seen.delete(value);
			return { name: value.name, message: cleanMessage };
		}
		if (Array.isArray(value)) {
			const out: unknown[] = [];
			for (const item of value) {
				out.push(yield* redactJsonValue(item, redact, seen));
			}
			seen.delete(value);
			return out;
		}
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			const rawEntry = (value as Record<string, unknown>)[key];
			const cleanKey = yield* applyRedaction(key, redact);
			const cleanVal = yield* redactJsonValue(rawEntry, redact, seen);
			Object.defineProperty(out, cleanKey, {
				value: cleanVal,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
		seen.delete(value);
		return out;
	});
}

function normalizeSpillRef(
	outcome: ToolResultSpillReceipt | { readonly sha256: string } | string,
): Effect.Effect<string, ToolExecutionError> {
	const raw =
		typeof outcome === "string"
			? outcome
			: "ref" in outcome
				? outcome.ref
				: `blob:${outcome.sha256}`;
	if (!SAVED_REF_RE.test(raw)) {
		return Effect.fail(
			new ToolExecutionError({
				code: "failed",
				toolName: "result",
				message: `Spill store returned an invalid reference: ${raw}`,
			}),
		);
	}
	return Effect.succeed(raw);
}

const utf8Encoder = new TextEncoder();

export function boundToolResult(
	result: ToolExecutionResult,
	options: BoundToolResultOptions,
): Effect.Effect<ToolExecutionResult, ToolExecutionError> {
	return Effect.gen(function* () {
		const inlineTokens = calculateInlineTokenBudget({
			modelLimit: options.modelLimit,
			roundSize: options.roundSize,
			...(options.requested !== undefined ? { requested: options.requested } : {}),
			...(options.inlineLimit !== undefined ? { inlineLimit: options.inlineLimit } : {}),
			...(options.shape !== undefined ? { shape: options.shape } : {}),
		});
		const calibration =
			options.calibration !== undefined &&
			Number.isFinite(options.calibration) &&
			options.calibration > 0
				? options.calibration
				: 1;
		const maxInlineBytes = Math.min(
			TOOL_OUTPUT_MAX_BYTES,
			Math.max(1, Math.floor((inlineTokens * BYTES_PER_ESTIMATED_TOKEN) / calibration)),
		);
		const maxImages = Math.min(
			MAX_INLINE_IMAGES,
			Math.max(0, options.maxInlineImages ?? MAX_INLINE_IMAGES),
		);

		// invariant(07 §4): redact secrets before bounding, labelling, or spilling output so raw credentials never persist
		const redactedBlocks: ToolOutputBlock[] = [];
		for (const block of result.content) {
			if (block.type === "text" && block.text !== undefined) {
				const cleanText = yield* applyRedaction(block.text, options.redact);
				redactedBlocks.push({ ...block, text: cleanText });
			} else if (block.type === "blob_ref") {
				const cleanText =
					block.text !== undefined ? yield* applyRedaction(block.text, options.redact) : undefined;
				const cleanName =
					block.name !== undefined ? yield* applyRedaction(block.name, options.redact) : undefined;
				redactedBlocks.push({
					...block,
					...(cleanText !== undefined ? { text: cleanText } : {}),
					...(cleanName !== undefined ? { name: cleanName } : {}),
				});
			} else {
				redactedBlocks.push(block);
			}
		}

		const imageBlocks = redactedBlocks.filter((block) => block.type === "image");
		const keptImages = imageBlocks.slice(0, maxImages);
		const droppedImages = imageBlocks.slice(maxImages);
		const nonImageBlocks = redactedBlocks.filter((block) => block.type !== "image");
		const blobBlocks = nonImageBlocks.filter((block) => block.type === "blob_ref");

		const spilledImageRefs: string[] = [];
		if (droppedImages.length > 0 && options.spill) {
			for (const img of droppedImages) {
				if (img.dataBase64) {
					const bytes = Buffer.from(img.dataBase64, "base64");
					const outcome = yield* options.spill(bytes, img.mediaType ?? "application/octet-stream");
					const ref = yield* normalizeSpillRef(outcome);
					spilledImageRefs.push(ref);
				}
			}
		}

		const rawTextSegments = nonImageBlocks.flatMap((block) =>
			block.type === "text" && block.text !== undefined ? [block.text] : [],
		);
		if (droppedImages.length > 0) {
			const refsSummary =
				spilledImageRefs.length > 0 ? ` Saved references: ${spilledImageRefs.join(", ")}.` : "";
			rawTextSegments.push(
				`[Showing ${keptImages.length} of ${imageBlocks.length} images (max ${maxImages} inline).${refsSummary}]`,
			);
		}
		let redactedStructured: Record<string, unknown> | undefined;
		let structuredText = "";
		if (result.structured !== undefined) {
			redactedStructured = (yield* redactJsonValue(result.structured, options.redact)) as Record<
				string,
				unknown
			>;
			const serialized = JSON.stringify(redactedStructured);
			structuredText = yield* applyRedaction(serialized, options.redact);
		}
		const redactedDetails =
			result.details !== undefined
				? ((yield* redactJsonValue(result.details, options.redact)) as Record<string, unknown>)
				: undefined;
		const structuredOverBudget =
			structuredText.length > 0 && estimateTokens(structuredText, calibration) > inlineTokens;

		const combinedRedactedText = rawTextSegments.join("\n");
		const complete =
			result.fullText === undefined
				? combinedRedactedText
				: yield* applyRedaction(result.fullText, options.redact);
		const fullPayload =
			structuredOverBudget &&
			!rawTextSegments.some(
				(text) => text === structuredText || textRepresentsJson(text, redactedStructured),
			)
				? [complete, structuredText].filter(Boolean).join("\n")
				: complete;
		const totalBytes = utf8ByteLength(fullPayload);
		const totalLines = countLines(fullPayload);
		const needsTextBounding =
			result.fullText !== undefined ||
			totalBytes > maxInlineBytes ||
			totalLines > TOOL_OUTPUT_MAX_LINES ||
			structuredOverBudget;

		let savedRef = options.commandRef ?? result.savedRef;
		if (needsTextBounding && savedRef === undefined && options.spill) {
			const fullBytes = utf8Encoder.encode(fullPayload);
			const outcome = yield* options.spill(fullBytes, "text/plain; charset=utf-8");
			savedRef = yield* normalizeSpillRef(outcome);
		}

		let finalText = combinedRedactedText;
		let truncated = Boolean(result.truncated) || droppedImages.length > 0 || needsTextBounding;
		let omittedBytes = result.omittedBytes ?? 0;
		let omittedLines = result.omittedLines ?? 0;

		if (needsTextBounding) {
			const notice = savedRef
				? `[Full output saved: ${savedRef} (${totalBytes} bytes, ${totalLines} lines). Read with read or search with grep.]`
				: `[Output truncated from ${totalBytes} bytes, ${totalLines} lines to fit ${inlineTokens} token budget.]`;

			const sourceOverhead = options.source
				? utf8ByteLength(wrapUntrustedSource("", options.source))
				: 0;
			const bodyMaxBytes = Math.max(0, maxInlineBytes - sourceOverhead);
			const bounded = formatBoundedText(
				combinedRedactedText || (result.fullText === undefined ? fullPayload : ""),
				{
					requireNotice: result.fullText !== undefined,
					maxBytes: bodyMaxBytes,
					maxLines: TOOL_OUTPUT_MAX_LINES,
					shape: options.shape ?? "head_tail",
					...(options.headFraction !== undefined ? { headFraction: options.headFraction } : {}),
					...(options.path !== undefined ? { path: options.path } : {}),
					...(options.offset !== undefined ? { offset: options.offset } : {}),
					...(options.maxCount !== undefined ? { maxCount: options.maxCount } : {}),
					notice,
				},
			);
			finalText = options.source ? wrapUntrustedSource(bounded.text, options.source) : bounded.text;
			truncated =
				Boolean(result.truncated) ||
				bounded.truncated ||
				droppedImages.length > 0 ||
				structuredOverBudget;
			omittedBytes = bounded.omittedBytes + Math.max(0, totalBytes - bounded.totalBytes);
			omittedLines = bounded.omittedLines + Math.max(0, totalLines - bounded.totalLines);
		} else if (options.source && finalText.length > 0) {
			finalText = wrapUntrustedSource(finalText, options.source);
		}

		const outputBlocks: ToolOutputBlock[] = [
			...(finalText.length > 0 ? [{ type: "text" as const, text: finalText }] : []),
			...keptImages,
			...blobBlocks,
		];

		const mergedDetails: Record<string, unknown> = {
			...(redactedDetails ?? {}),
			...(truncated
				? {
						truncation: {
							bytes: totalBytes,
							lines: totalLines,
							omittedBytes,
							omittedLines,
							budgetTokens: inlineTokens,
							...(savedRef !== undefined ? { savedRef } : {}),
							...(spilledImageRefs.length > 0 ? { spilledImages: spilledImageRefs } : {}),
						},
					}
				: {}),
			...(options.source
				? {
						source: {
							kind: options.source.kind,
							origin: options.source.origin,
						},
					}
				: {}),
		};

		return {
			content: outputBlocks,
			...(result.isError !== undefined ? { isError: result.isError } : {}),
			...(redactedStructured !== undefined && !structuredOverBudget
				? { structured: redactedStructured }
				: {}),
			truncated,
			...(omittedBytes > 0 ? { omittedBytes } : {}),
			...(omittedLines > 0 ? { omittedLines } : {}),
			...(savedRef !== undefined ? { savedRef } : {}),
			...(result.provenance !== undefined ? { provenance: result.provenance } : {}),
			...(Object.keys(mergedDetails).length > 0 ? { details: mergedDetails } : {}),
		};
	});
}

export function formatInterruptedToolGuidance(
	options: InterruptedToolGuidanceOptions,
): ToolExecutionResult {
	const header = options.restarted
		? `${options.toolName} interrupted by restart.`
		: `${options.toolName} interrupted${options.reason ? `: ${options.reason}` : ""}.`;

	let worldState: string;
	let nextStep: string;
	switch (options.replay) {
		case "read":
			worldState = "Nothing was changed.";
			nextStep = `Retry ${options.toolName}.`;
			break;
		case "idempotent":
			worldState = "Partial apply possible; idempotent.";
			nextStep = `Inspect or repeat ${options.toolName}.`;
			break;
		case "keyed":
			worldState = "State unknown; key prevents duplicates.";
			nextStep = `Check state before repeating ${options.toolName}.`;
			break;
		case "reattachable":
			worldState = options.sessionRef
				? `May still run in ${options.sessionRef}.`
				: "May still run in background.";
			nextStep = options.sessionRef
				? `Reattach (${options.sessionRef}) via write_stdin/await first.`
				: "Inspect running sessions first.";
			break;
		case "unrepeatable":
			worldState = "State unknown; side effects possible.";
			nextStep = `Do not repeat ${options.toolName}; check external state first.`;
			break;
	}

	const partialLines =
		options.partialOutput && options.partialOutput.trim().length > 0
			? [`Partial output:\n${options.partialOutput}`]
			: [];

	const rendered = [header, worldState, ...partialLines, nextStep].join("\n");
	return {
		content: [{ type: "text", text: rendered }],
		isError: true,
		details: {
			interrupted: true,
			replay: options.replay,
			...(options.sessionRef !== undefined ? { sessionRef: options.sessionRef } : {}),
		},
	};
}

export function computeOutputSpillDigest(bytes: Uint8Array): string {
	return `blob:${sha256Hex(bytes)}`;
}

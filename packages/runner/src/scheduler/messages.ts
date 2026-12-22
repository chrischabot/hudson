import { estimateCalibratedTokens } from "@hudson/agent/compaction";
import type { ImageFitRequest, ImageProcessorService } from "@hudson/agent/types";
import {
	estimateEncryptedReasoningTokens,
	estimatePastEncryptedReasoningTokens,
	HIGH_DETAIL_IMAGE_ESTIMATED_TOKENS,
} from "@hudson/inference/providers/token-estimator";
import type { InferenceContentPart, InferenceMessage } from "@hudson/inference/types";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { ThreadEntryRow } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import { extractToolResultText } from "../tool-runner.ts";
import { isRecord, parseJsonObject } from "./parsing.ts";
import type { TurnSchedulerDependencies } from "./types.ts";

export function discoveredForTurn(rows: readonly ThreadEntryRow[], turnId: number) {
	const names = new Set<string>();
	for (const row of rows) {
		if (row.turn_id !== turnId || row.kind !== "tool_result") continue;
		const payload = parseJsonObject(row.payload_json);
		if (
			payload.toolName !== "tool_search" ||
			payload.isError ||
			payload.interrupted ||
			payload.parentCallId
		)
			continue;
		const result = payload.result;
		if (
			!isRecord(result) ||
			!isRecord(result.structured) ||
			!Array.isArray(result.structured.pinned)
		)
			continue;
		for (const name of result.structured.pinned) if (typeof name === "string") names.add(name);
	}
	return [...names];
}

const MAX_INLINE_TEXT_ATTACHMENT_BYTES = 128 * 1024;
const MAX_INLINE_IMAGE_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const USER_IMAGE_MAX_WIDTH = 2_000;
const USER_IMAGE_MAX_HEIGHT = 2_000;
const USER_IMAGE_MAX_PATCHES = 30_000;
const USER_IMAGE_MAX_BYTES = 900_000;
const TEXT_ATTACHMENT_MIMES = new Set([
	"application/json",
	"application/xml",
	"application/javascript",
	"application/typescript",
	"application/x-javascript",
	"application/x-typescript",
	"application/yaml",
	"application/x-yaml",
	"application/csv",
	"image/svg+xml",
]);

function isTextAttachment(mediaType: string, bytes: Uint8Array): boolean {
	const base = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
	if (base.startsWith("text/") || TEXT_ATTACHMENT_MIMES.has(base)) return true;
	if (base.startsWith("image/") || base === "application/pdf") return false;
	const probe = bytes.subarray(0, Math.min(bytes.byteLength, 2048));
	for (let i = 0; i < probe.length; i++) {
		if (probe[i] === 0) return false;
	}
	return probe.length > 0;
}

export function hydrateUserAttachments(
	row: ThreadEntryRow,
	readAttachmentBlob: TurnSchedulerDependencies["readAttachmentBlob"],
	imageProcessor?: ImageProcessorService,
): Effect.Effect<InferenceMessage> {
	return Effect.gen(function* () {
		const payload = parseJsonObject(row.payload_json);
		const text = typeof payload.text === "string" ? payload.text : row.search_text;
		const rawList = Array.isArray(payload.attachments) ? payload.attachments : [];
		const parts: InferenceContentPart[] = [];
		let cachedProcessor = imageProcessor;
		for (const att of rawList) {
			if (!isRecord(att) || typeof att.sha256 !== "string") continue;
			const name = typeof att.name === "string" ? att.name : "attachment";
			const mediaType =
				typeof att.mediaType === "string" ? att.mediaType : "application/octet-stream";
			const declaredBytes = typeof att.bytes === "number" ? att.bytes : 0;
			const header = `[Attachment ${JSON.stringify(name)}: ${mediaType}, ${declaredBytes} bytes, sha256 ${att.sha256}]`;
			if (!readAttachmentBlob) {
				parts.push({ type: "text", text: header });
				continue;
			}
			const isImage =
				mediaType.toLowerCase().startsWith("image/") && mediaType.toLowerCase() !== "image/svg+xml";
			const maxBytes = isImage
				? MAX_INLINE_IMAGE_ATTACHMENT_BYTES
				: MAX_INLINE_TEXT_ATTACHMENT_BYTES;
			const blob = yield* readAttachmentBlob(att.sha256, maxBytes).pipe(
				Effect.catch(() => Effect.succeed(undefined)),
			);
			if (!blob) {
				parts.push({ type: "text", text: header });
				continue;
			}
			if (isImage) {
				parts.push({ type: "text", text: header });
				if (blob.bytes.byteLength > 0 && blob.totalBytes <= MAX_INLINE_IMAGE_ATTACHMENT_BYTES) {
					if (!cachedProcessor) {
						const mod = yield* Effect.promise(() => import("@hudson/agent/images"));
						cachedProcessor = yield* mod.makeImageProcessor();
					}
					const fitReq: ImageFitRequest & { readonly maxPatches?: number } = {
						bytes: blob.bytes,
						mediaType,
						maxWidth: USER_IMAGE_MAX_WIDTH,
						maxHeight: USER_IMAGE_MAX_HEIGHT,
						maxPatches: USER_IMAGE_MAX_PATCHES,
						maxBytes: USER_IMAGE_MAX_BYTES,
					};
					const fitted = yield* cachedProcessor
						.fit(fitReq)
						.pipe(Effect.catch(() => Effect.succeed(undefined)));
					if (fitted && fitted.bytes.byteLength <= USER_IMAGE_MAX_BYTES) {
						parts.push({
							type: "image",
							mediaType: fitted.mediaType,
							dataBase64: Buffer.from(fitted.bytes).toString("base64"),
						});
					} else {
						parts.push({
							type: "text",
							text: `[Image attachment ${JSON.stringify(name)} could not be fitted within provider size/dimension limits.]`,
						});
					}
				}
				continue;
			}
			if (isTextAttachment(mediaType, blob.bytes)) {
				const decoded = new TextDecoder("utf-8", { fatal: false }).decode(blob.bytes);
				const truncated =
					blob.totalBytes > blob.bytes.byteLength
						? `\n[Truncated attachment: showing ${blob.bytes.byteLength} of ${blob.totalBytes} bytes]`
						: "";
				parts.push({ type: "text", text: `${header}\n${decoded}${truncated}` });
				continue;
			}
			parts.push({ type: "text", text: header });
		}
		return parts.length > 0
			? { role: "user", content: [{ type: "text", text }, ...parts] }
			: { role: "user", content: text };
	});
}

interface EntryHydrationContext {
	readonly currentPrefixEpoch?: number;
	readonly currentProvider?: string;
}

function readThoughtSignature(
	payload: Record<string, unknown>,
	item: Record<string, unknown>,
	callId: string,
	index: number,
): string | undefined {
	if (typeof item.thoughtSignature === "string" && item.thoughtSignature.length > 0) {
		return item.thoughtSignature;
	}
	const sigs = payload.thoughtSignatures;
	if (Array.isArray(sigs)) {
		const candidate = sigs[index];
		return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
	}
	if (isRecord(sigs)) {
		const candidate = sigs[callId];
		return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
	}
	return undefined;
}

export function entryRowToInferenceMessage(
	row: ThreadEntryRow,
	includeToolImages = true,
	context?: EntryHydrationContext,
): InferenceMessage | undefined {
	const payload = parseJsonObject(row.payload_json);
	switch (row.kind) {
		case "system": {
			const text = typeof payload.text === "string" ? payload.text : row.search_text;
			const rawCache = isRecord(payload.cacheControl) ? payload.cacheControl : undefined;
			const cacheTtl =
				rawCache && (rawCache.ttl === "30m" || rawCache.ttl === "12h") ? rawCache.ttl : undefined;
			const cacheControl: InferenceMessage["cacheControl"] =
				rawCache &&
				rawCache.type === "ephemeral" &&
				(cacheTtl !== undefined || rawCache.ttl === undefined)
					? {
							type: "ephemeral",
							...(cacheTtl !== undefined ? { ttl: cacheTtl } : {}),
						}
					: undefined;
			return {
				role:
					payload.role === "developer" ? "developer" : payload.role === "user" ? "user" : "system",
				content: text,
				...(cacheControl !== undefined ? { cacheControl } : {}),
			};
		}
		case "user": {
			const text = typeof payload.text === "string" ? payload.text : row.search_text;
			const attached = (Array.isArray(payload.attachments) ? payload.attachments : []).flatMap(
				(att) =>
					isRecord(att) && typeof att.sha256 === "string"
						? [
								{
									type: "text" as const,
									text: `[Attachment ${JSON.stringify(typeof att.name === "string" ? att.name : "attachment")}: ${typeof att.mediaType === "string" ? att.mediaType : "application/octet-stream"}, ${typeof att.bytes === "number" ? att.bytes : 0} bytes, sha256 ${att.sha256}]`,
								},
							]
						: [],
			);
			return attached.length > 0
				? { role: "user", content: [{ type: "text", text }, ...attached] }
				: { role: "user", content: text };
		}
		case "assistant": {
			const parts: InferenceContentPart[] = [];
			const entryEpoch = typeof payload.prefixEpoch === "number" ? payload.prefixEpoch : undefined;
			const entryProvider = typeof payload.provider === "string" ? payload.provider : undefined;
			const sameProvider =
				context?.currentProvider === undefined ||
				entryProvider === undefined ||
				context.currentProvider === entryProvider;
			const sameEpoch =
				context?.currentPrefixEpoch === undefined ||
				entryEpoch === undefined ||
				context.currentPrefixEpoch === entryEpoch;
			const preserveEncrypted = sameProvider && sameEpoch;

			const encryptedList: string[] = [];
			if (Array.isArray(payload.encryptedReasoning)) {
				for (const item of payload.encryptedReasoning) {
					if (typeof item === "string" && item.length > 0) encryptedList.push(item);
				}
			} else if (
				typeof payload.encryptedReasoning === "string" &&
				payload.encryptedReasoning.length > 0
			) {
				encryptedList.push(payload.encryptedReasoning);
			}

			const reasoningSummary =
				typeof payload.reasoningSummary === "string" && payload.reasoningSummary.length > 0
					? payload.reasoningSummary
					: undefined;

			if (preserveEncrypted && encryptedList.length > 0) {
				for (let idx = 0; idx < encryptedList.length; idx++) {
					const encryptedContent = encryptedList[idx];
					if (!encryptedContent) continue;
					parts.push({
						type: "reasoning",
						...(idx === 0 && reasoningSummary !== undefined ? { summary: reasoningSummary } : {}),
						encryptedContent,
						...(entryEpoch !== undefined ? { epoch: entryEpoch } : {}),
					});
				}
			} else if (reasoningSummary !== undefined) {
				parts.push({ type: "reasoning", summary: reasoningSummary });
			}

			if (typeof payload.text === "string" && payload.text.length > 0) {
				parts.push({ type: "text", text: payload.text });
			}
			if (Array.isArray(payload.toolCalls)) {
				for (let idx = 0; idx < payload.toolCalls.length; idx++) {
					const item = payload.toolCalls[idx];
					if (
						isRecord(item) &&
						typeof item.callId === "string" &&
						typeof item.name === "string" &&
						typeof item.argumentsJson === "string"
					) {
						const thoughtSignature = preserveEncrypted
							? readThoughtSignature(payload, item, item.callId, idx)
							: undefined;
						const toolCallPart: InferenceContentPart & { readonly thoughtSignature?: string } = {
							type: "tool_call",
							callId: item.callId,
							name: item.name,
							argumentsJson: item.argumentsJson,
							...(item.toolKind === "custom" || item.toolKind === "function"
								? { toolKind: item.toolKind }
								: {}),
							...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
						};
						parts.push(toolCallPart);
					}
				}
			}
			if (parts.length === 0) {
				return { role: "assistant", content: "" };
			}
			return { role: "assistant", content: parts };
		}
		case "tool_result": {
			// invariant(01-inference-and-credentials): a nested Code Mode call has no function call of its own in the model history; its result already reaches the model inside the outer exec output, and the provider rejects an output without its call.
			if (typeof payload.parentCallId === "string") return undefined;
			const callId = typeof payload.callId === "string" ? payload.callId : "";
			const toolName = typeof payload.toolName === "string" ? payload.toolName : "";
			const isError = payload.isError === true;
			const toolKind =
				payload.toolKind === "custom" || payload.toolKind === "function"
					? payload.toolKind
					: undefined;
			const output =
				isRecord(payload.result) && Array.isArray(payload.result.content)
					? extractToolResultText(
							payload.result as {
								content: readonly { type: "text" | "image" | "blob_ref"; text?: string }[];
							},
						)
					: row.search_text;
			const images: InferenceContentPart[] = [];
			if (includeToolImages && isRecord(payload.result) && Array.isArray(payload.result.content)) {
				const detail = isRecord(payload.result.structured)
					? payload.result.structured.detail
					: undefined;
				for (const block of payload.result.content) {
					if (
						!isRecord(block) ||
						block.type !== "image" ||
						typeof block.dataBase64 !== "string" ||
						!block.dataBase64 ||
						typeof block.mediaType !== "string" ||
						!/^image\/(?:png|jpeg|gif|webp)$/u.test(block.mediaType)
					)
						continue;
					images.push({
						type: "image",
						mediaType: block.mediaType,
						dataBase64: block.dataBase64,
						...(detail === "original" || detail === "high" ? { detail } : {}),
					});
				}
			}
			return {
				role: "tool",
				callId,
				name: toolName,
				content: [
					{
						type: "tool_result",
						callId,
						name: toolName,
						output,
						isError,
						...(toolKind !== undefined ? { toolKind } : {}),
					},
					...images,
				],
			};
		}
		case "compaction": {
			const summary = typeof payload.summary === "string" ? payload.summary : row.search_text;
			return { role: "developer", content: summary };
		}
		default:
			return undefined;
	}
}

export function unsourcedInvestigationOutput(
	row: ThreadEntryRow,
	part: { readonly name: string; readonly isError?: boolean },
): string {
	if (part.name !== "memory_write") return "[]";
	const result = parseJsonObject(row.payload_json).result;
	const structured = isRecord(result) && isRecord(result.structured) ? result.structured : {};
	const reason = structured.reason;
	if (
		structured.disposition === "refused" &&
		typeof reason === "string" &&
		/^[a-z_]{1,64}$/u.test(reason)
	)
		return canonicalJson({ disposition: "refused", reason });
	return part.isError
		? canonicalJson({ disposition: "refused", reason: "source_or_grant_unavailable" })
		: "Proposal processed.";
}

export function estimateInferenceMessageTokens(
	message: InferenceMessage,
	options?: { readonly includeEncryptedReasoning?: boolean },
): number {
	if (typeof message.content === "string") {
		return estimateCalibratedTokens(message.content);
	}
	let total = 0;
	for (const part of message.content) {
		if (part.type === "text") {
			total += estimateCalibratedTokens(part.text);
		} else if (part.type === "reasoning") {
			if (part.summary !== undefined) {
				total += estimateCalibratedTokens(part.summary);
			}
			if (options?.includeEncryptedReasoning === true && part.encryptedContent !== undefined) {
				total += estimateEncryptedReasoningTokens(part.encryptedContent.length);
			}
		} else if (part.type === "tool_call") {
			total += estimateCalibratedTokens(part.name) + estimateCalibratedTokens(part.argumentsJson);
		} else if (part.type === "tool_result") {
			total += estimateCalibratedTokens(part.output);
		} else if (part.type === "image") {
			total += HIGH_DETAIL_IMAGE_ESTIMATED_TOKENS;
		}
	}
	return total;
}

export function estimateMessageListTokens(
	messages: readonly InferenceMessage[],
	options?: { readonly reasoningIncluded?: boolean },
): number {
	let base = 0;
	for (const message of messages) {
		base += estimateInferenceMessageTokens(message, { includeEncryptedReasoning: false });
	}
	return (
		base +
		estimatePastEncryptedReasoningTokens(messages, {
			...(options?.reasoningIncluded !== undefined
				? { reasoningIncluded: options.reasoningIncluded }
				: {}),
		})
	);
}

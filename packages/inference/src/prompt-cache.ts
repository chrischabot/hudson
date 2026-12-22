import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type {
	InferenceContentPart,
	InferenceMessage,
	InferenceRequest,
	ModelCapabilities,
} from "./types.ts";

type LeftOutReason = "image_exceeded" | "image_dropped" | "image_upload_stalled";

export interface LeftOutMemo {
	readonly throughIndex: number;
	readonly prefixFingerprint: string;
	readonly reason: LeftOutReason;
	readonly omittedImages: number;
}

type Retention = NonNullable<InferenceRequest["promptCacheTtl"]>;

function qualifiedRetention(
	requested: Retention | undefined,
	capabilities: Partial<ModelCapabilities>,
): Retention | undefined {
	if (requested === undefined) return undefined;
	if (requested === "12h" && capabilities.promptCacheOptionsTtl12h === "yes") return "12h";
	return capabilities.promptCacheOptionsTtl === "yes" ? "30m" : undefined;
}

export function explicitCacheBreakpoint(
	requested: Retention | undefined,
	capabilities: Partial<ModelCapabilities>,
) {
	if (capabilities.promptCacheOptionsExplicit !== "yes") return undefined;
	const ttl = qualifiedRetention(requested, capabilities);
	return { mode: "explicit" as const, ...(ttl !== undefined ? { ttl } : {}) };
}

export function promptCacheRetention(
	requested: Retention | undefined,
	capabilities: Partial<ModelCapabilities>,
) {
	const ttl = qualifiedRetention(requested, capabilities);
	if (requested === "12h" && ttl !== "12h" && capabilities.promptCacheNestedTtl12h === "yes")
		return { prompt_cache_options: { ttl: "12h" as const } };
	if (ttl !== undefined) return { prompt_cache_retention: ttl };
	return requested !== undefined && capabilities.promptCacheNestedTtl === "yes"
		? { prompt_cache_options: { ttl: "30m" as const } }
		: {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function attachContentBreakpoint(
	item: Record<string, unknown>,
	breakpoint: NonNullable<ReturnType<typeof explicitCacheBreakpoint>>,
): Record<string, unknown> {
	if (typeof item.content === "string") {
		return {
			...item,
			content: [{ type: "input_text", text: item.content, prompt_cache_breakpoint: breakpoint }],
		};
	}
	if (Array.isArray(item.content) && item.content.length > 0) {
		const content = [...item.content];
		const lastIndex = content.length - 1;
		const lastPart = content[lastIndex];
		if (!isRecord(lastPart)) return item;
		content[lastIndex] = { ...lastPart, prompt_cache_breakpoint: breakpoint };
		return { ...item, content };
	}

	return item;
}

export function markDeveloperBreakpoints<T>(
	input: readonly T[],
	caps: Partial<ModelCapabilities>,
	ttl: Retention,
	mode: "implicit" | "explicit" = "explicit",
): readonly (T | Record<string, unknown>)[] {
	const leadBreakpoint = explicitCacheBreakpoint(ttl, caps);
	const midBreakpoint = explicitCacheBreakpoint(undefined, caps);
	if (mode === "implicit" || !leadBreakpoint || !midBreakpoint) return input;
	const isDeveloper = (item: unknown): item is Record<string, unknown> =>
		isRecord(item) && item.role === "developer" && item.type !== "additional_tools";
	const firstOther = input.findIndex((item) => !isDeveloper(item));
	const prefixEnd = (firstOther === -1 ? input.length : firstOther) - 1;
	return input.map((item, index) => {
		if (index < prefixEnd || !isDeveloper(item)) return item;
		return attachContentBreakpoint(item, index === prefixEnd ? leadBreakpoint : midBreakpoint);
	});
}

function messageHasImage(message: InferenceMessage): boolean {
	if (!Array.isArray(message.content)) return false;
	return message.content.some((part) => part.type === "image");
}

function countImagesInMessages(messages: readonly InferenceMessage[], maxIndex: number): number {
	let count = 0;
	for (let i = 0; i <= maxIndex && i < messages.length; i++) {
		const msg = messages[i];
		if (!msg || !Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (part.type === "image") count++;
		}
	}
	return count;
}

function fingerprintLeftOutPrefix(
	messages: readonly InferenceMessage[],
	throughIndex: number,
): string {
	const slice = messages.slice(0, Math.min(messages.length, throughIndex + 1)).map((msg) => ({
		role: msg.role,
		name: msg.name ?? null,
		callId: msg.callId ?? null,
		content:
			typeof msg.content === "string"
				? msg.content
				: msg.content.map((part) =>
						part.type === "image"
							? { type: "image", mediaType: part.mediaType }
							: part.type === "text"
								? { type: "text", text: part.text }
								: part,
					),
	}));
	return sha256Hex(canonicalJson(slice));
}

export function recordLeftOutMemo(
	messages: readonly InferenceMessage[],
	reason: LeftOutReason,
): LeftOutMemo | undefined {
	let lastImageIdx = -1;
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg && messageHasImage(msg)) lastImageIdx = i;
	}
	if (lastImageIdx < 0) return undefined;
	return {
		throughIndex: lastImageIdx,
		prefixFingerprint: fingerprintLeftOutPrefix(messages, lastImageIdx),
		reason,
		omittedImages: countImagesInMessages(messages, lastImageIdx),
	};
}

export function applyLeftOutToMessages(request: InferenceRequest): {
	readonly messages: readonly InferenceMessage[];
	readonly memo: LeftOutMemo | undefined;
	readonly omittedImages: number;
} {
	const memo = request.omitImages
		? recordLeftOutMemo(request.messages, "image_dropped")
		: request.leftOut &&
				request.leftOut.throughIndex >= 0 &&
				request.leftOut.throughIndex < request.messages.length &&
				fingerprintLeftOutPrefix(request.messages, request.leftOut.throughIndex) ===
					request.leftOut.prefixFingerprint
			? request.leftOut
			: undefined;

	if (!memo) {
		return { messages: request.messages, memo: undefined, omittedImages: 0 };
	}

	let omittedImages = 0;
	const reason = memo.reason;
	const rewritten: InferenceMessage[] = request.messages.map((msg, index) => {
		if (index > memo.throughIndex || !Array.isArray(msg.content) || !messageHasImage(msg)) {
			return msg;
		}
		const nextParts: InferenceContentPart[] = [];
		for (const part of msg.content) {
			if (part.type === "image") {
				omittedImages++;
				nextParts.push({
					type: "text",
					text: `[Left out image (${part.mediaType}) due to ${reason}]`,
				});
			} else {
				nextParts.push(part);
			}
		}
		return {
			...msg,
			content: nextParts,
		};
	});

	return {
		messages: rewritten,
		memo: {
			...memo,
			omittedImages,
		},
		omittedImages,
	};
}

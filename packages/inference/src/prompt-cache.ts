import type { InferenceRequest, ModelCapabilities } from "./types.ts";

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

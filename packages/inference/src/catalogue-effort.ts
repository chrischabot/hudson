import {
	findModelDescriptor,
	parseModelVersion,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "@hudson/protocol/harness-models";
import type { HudsonModelDescriptor } from "./types.ts";

const DEFAULT_REASONING_LEVELS: readonly ThinkingLevel[] = ["low", "medium", "high"];
const MODERN_REASONING_LEVELS: readonly ThinkingLevel[] = ["low", "medium", "high", "xhigh"];
const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);

function isModernReasoningSlug(slug: string): boolean {
	const version = parseModelVersion(slug);
	return (
		version !== undefined && (version.major > 5n || (version.major === 5n && version.minor >= 2n))
	);
}

export function defaultReasoningLevelsForSlug(slug: string): readonly ThinkingLevel[] {
	return (
		findModelDescriptor(slug)?.thinkingLevels ??
		(isModernReasoningSlug(slug) ? MODERN_REASONING_LEVELS : DEFAULT_REASONING_LEVELS)
	);
}

export function defaultReasoningLevelForSlug(slug: string): ThinkingLevel {
	return findModelDescriptor(slug)?.defaultThinkingLevel ?? "high";
}

export function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
	return typeof value === "string" && THINKING_LEVEL_SET.has(value)
		? (value as ThinkingLevel)
		: undefined;
}

export function resolveEffort(
	model: Pick<HudsonModelDescriptor, "slug" | "reasoningLevels" | "defaultReasoningLevel">,
	requested: ThinkingLevel | "catalogue" | "lowest",
): ThinkingLevel {
	const modern = isModernReasoningSlug(model.slug);
	const rawOffered =
		model.reasoningLevels.length > 0
			? model.reasoningLevels
			: defaultReasoningLevelsForSlug(model.slug);
	const filtered = modern
		? rawOffered.filter((level) => level !== "none" && level !== "minimal")
		: rawOffered;
	const offered: readonly ThinkingLevel[] =
		filtered.length > 0 ? filtered : DEFAULT_REASONING_LEVELS;
	const target: ThinkingLevel | "lowest" =
		requested === "catalogue" ? model.defaultReasoningLevel : requested;
	if (target !== "lowest" && offered.includes(target)) return target;
	const targetIndex = target === "lowest" ? 0 : THINKING_LEVELS.indexOf(target);
	let best: ThinkingLevel | undefined;
	let distance = Number.POSITIVE_INFINITY;
	for (let i = 0; i < THINKING_LEVELS.length; i++) {
		const level = THINKING_LEVELS[i];
		if (!level || !offered.includes(level)) continue;
		const delta = Math.abs(i - targetIndex);
		if (delta < distance) {
			best = level;
			distance = delta;
		}
	}
	return best ?? offered[0] ?? "high";
}

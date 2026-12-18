import * as Schema from "effect/Schema";
import { openEnum, stored } from "./schema.ts";

export const HARNESS_KINDS = ["native", "codex", "claude", "antigravity"] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];
export const HarnessKindSchema = Schema.Literals(HARNESS_KINDS);

export const EXTERNAL_HARNESS_KINDS = ["codex", "claude", "antigravity"] as const;
export type ExternalHarnessKind = (typeof EXTERNAL_HARNESS_KINDS)[number];
export const ExternalHarnessKindSchema = Schema.Literals(EXTERNAL_HARNESS_KINDS);

const MODEL_PROVIDER_KINDS = ["openai", "anthropic", "google"] as const;
export type ModelProviderKind = (typeof MODEL_PROVIDER_KINDS)[number];
const ModelProviderKindSchema = Schema.Literals(MODEL_PROVIDER_KINDS);

export const THINKING_LEVELS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const ThinkingLevelSchema = Schema.Literals(THINKING_LEVELS);
export const MODEL_FAMILIES = ["pro", "codex", "vision", "mini"] as const;
const MODEL_COST_CLASSES = ["standard", "deep", "utility"] as const;
export const MODEL_CLASS_INPUTS = [...MODEL_COST_CLASSES, "default", "fast"] as const;
export const ModelSelectionSchema = Schema.Struct({
	family: Schema.optionalKey(Schema.Literals(MODEL_FAMILIES)),
	cost_class: Schema.Literals(MODEL_COST_CLASSES),
	allow_fallback: Schema.Boolean,
	reasoning_effort: Schema.optionalKey(ThinkingLevelSchema),
});
export type ModelSelection = typeof ModelSelectionSchema.Type;
export type ModelClass = ModelSelection["cost_class"];
export type CataloguePreferences = Partial<Record<ModelClass, readonly string[]>>;
export const ModelSelectionRequestSchema = Schema.Struct({
	model_family: Schema.optionalKey(Schema.Literals(MODEL_FAMILIES)),
	model_class: Schema.optionalKey(Schema.Literals(MODEL_CLASS_INPUTS)),
	allow_fallback: Schema.optionalKey(Schema.Boolean),
	reasoning_effort: Schema.optionalKey(ThinkingLevelSchema),
});
export type ModelSelectionRequest = typeof ModelSelectionRequestSchema.Type;

function costClassForFamily(family: string | undefined): ModelClass {
	return family === "pro" ? "deep" : family === "mini" ? "utility" : "standard";
}
export function normalizeModelSelection(request: ModelSelectionRequest): ModelSelection {
	const { model_family: family, model_class: mc, reasoning_effort } = request;
	const canonical = mc === "fast" ? "utility" : mc === "default" ? "standard" : mc;
	return {
		...(family ? { family } : {}),
		cost_class: canonical ?? costClassForFamily(family),
		allow_fallback: request.allow_fallback ?? family === undefined,
		...(reasoning_effort !== undefined ? { reasoning_effort } : {}),
	};
}

interface ParsedModelVersion {
	readonly family: string;
	readonly major: bigint;
	readonly minor: bigint;
}

const MODEL_CLASS_PREFERENCES: Readonly<Record<ModelClass, readonly string[]>> = Object.freeze({
	standard: ["gpt-5.2-codex", "gpt-5.1-codex", "gpt-5-codex"],
	deep: ["gpt-5.2-pro", "gpt-5.1-pro", "gpt-5-pro"],
	utility: ["gpt-5-mini", "gpt-4.1-mini"],
});

const MODEL_CLASS_FAMILIES: Readonly<Record<ModelClass, string>> = Object.freeze({
	standard: "codex",
	deep: "pro",
	utility: "mini",
});

const MODEL_CLASS_PRICE_TIER: Readonly<Record<ModelClass, number>> = Object.freeze({
	utility: 0,
	standard: 1,
	deep: 2,
});

export function parseModelVersion(slug: string): ParsedModelVersion | undefined {
	const match = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/u.exec(slug);
	if (!match?.[1] || !match[3]) return undefined;
	return { family: match[3], major: BigInt(match[1]), minor: BigInt(match[2] ?? "0") };
}

export function newestFamily<T>(
	models: readonly T[],
	family: string,
	id: (model: T) => string,
): T | undefined {
	let latest: { model: T; major: bigint; minor: bigint } | undefined;
	for (const model of models) {
		const version = parseModelVersion(id(model));
		if (!version || version.family !== family) continue;
		if (
			!latest ||
			version.major > latest.major ||
			(version.major === latest.major && version.minor > latest.minor)
		) {
			latest = { model, major: version.major, minor: version.minor };
		}
	}
	return latest?.model;
}

// invariant(mission-control-10): an account that offers only models released after this build still gets an answer. Providers list the most capable first. An account with any familiar model keeps the rule that nothing stands in for a missing one.
export function unfamiliarModel<T extends { readonly slug: string }>(
	available: readonly T[],
	cheapest = false,
): T | undefined {
	const known: readonly string[] = MODEL_FAMILIES;
	if (available.some(({ slug }) => known.includes(parseModelVersion(slug)?.family ?? "")))
		return undefined;
	return cheapest ? available.at(-1) : available[0];
}

export function modelFamilyClass(slug: string): ModelClass {
	return costClassForFamily(parseModelVersion(slug)?.family);
}

export function resolveSelectedModel<T extends { readonly slug: string }>(
	available: readonly T[],
	selection: ModelSelection,
	overrides?: CataloguePreferences,
): T | undefined {
	const { family, cost_class: wanted, allow_fallback } = selection;
	const candidates = available.filter(
		(item) => MODEL_CLASS_PRICE_TIER[modelFamilyClass(item.slug)] <= MODEL_CLASS_PRICE_TIER[wanted],
	);
	if (family !== undefined) {
		const exact = newestFamily(candidates, family, (item) => item.slug);
		if (exact || !allow_fallback) return exact;
	}
	const classes: readonly ModelClass[] =
		allow_fallback && wanted === "deep" ? ["deep", "standard"] : [wanted];
	for (const costClass of classes) {
		for (const slug of overrides?.[costClass] ?? MODEL_CLASS_PREFERENCES[costClass]) {
			const actual = modelFamilyClass(slug);
			if (
				allow_fallback
					? MODEL_CLASS_PRICE_TIER[actual] > MODEL_CLASS_PRICE_TIER[costClass]
					: actual !== costClass
			)
				continue;
			const candidate = candidates.find((item) => item.slug === slug);
			if (candidate) return candidate;
		}
		const latest = newestFamily(candidates, MODEL_CLASS_FAMILIES[costClass], (item) => item.slug);
		if (latest) return latest;
		if (costClass === "standard") {
			const vision = newestFamily(candidates, "vision", (item) => item.slug);
			if (vision) return vision;
		}
	}
	return allow_fallback ? unfamiliarModel(available, wanted === "utility") : undefined;
}

export function resolveClass<T extends { readonly slug: string }>(
	available: readonly T[],
	wanted: ModelClass,
	overrides?: CataloguePreferences,
): T | undefined {
	return resolveSelectedModel(available, { cost_class: wanted, allow_fallback: true }, overrides);
}

const REASONING_REPLAY_POLICIES = [
	"preserve_encrypted_in_epoch",
	"drop_on_edit",
	"drop_on_rebind",
	"opaque_none",
] as const;
export type ReasoningReplayPolicy = (typeof REASONING_REPLAY_POLICIES)[number];
const ReasoningReplayPolicySchema = Schema.Literals(REASONING_REPLAY_POLICIES);

export const COMPACTION_ROLES = [
	"staff",
	"reader",
	"manager",
	"chief",
	"errand",
	"ops",
	"mission",
] as const;
export type CompactionRole = (typeof COMPACTION_ROLES)[number];

const COMPACTION_REASONS = ["soft", "hard", "idle", "cold_wake", "manual", "overflow"] as const;
export type CompactionReason = (typeof COMPACTION_REASONS)[number];

const COMPACTION_METHODS = ["ride", "utility", "builtin", "reset", "handoff"] as const;
export type CompactionMethod = (typeof COMPACTION_METHODS)[number];

const COMPACTION_ADMISSIONS = ["below", "soft", "hard"] as const;
export type CompactionAdmission = (typeof COMPACTION_ADMISSIONS)[number];

export const UNCOMPRESSED_WORKING_WINDOW = 200_000;
export const COMPRESSED_WORKING_WINDOW = 272_000;
const UNCOMPRESSED_HARD_CEILING = 200_000;
const COMPRESSED_HARD_CEILING = 217_000;

export interface CompactionRoleBudget {
	readonly target: number;
	readonly soft: number;
	readonly hard: number;
	readonly tail: number;
}

export const COMPACTION_ROLE_BUDGETS: Readonly<Record<CompactionRole, CompactionRoleBudget>> = {
	staff: { target: 35_000, soft: 115_000, hard: 180_000, tail: 15_000 },
	reader: { target: 35_000, soft: 150_000, hard: 200_000, tail: 15_000 },
	ops: { target: 20_000, soft: 60_000, hard: 100_000, tail: 8_000 },
	mission: { target: 15_000, soft: 45_000, hard: 80_000, tail: 6_000 },
	manager: { target: 20_000, soft: 60_000, hard: 100_000, tail: 8_000 },
	chief: { target: 15_000, soft: 45_000, hard: 80_000, tail: 6_000 },
	errand: { target: 10_000, soft: 30_000, hard: 60_000, tail: 4_000 },
};

export function workingWindow(modelWindow: number | undefined, zstdConfirmed: boolean): number {
	const ceiling = zstdConfirmed ? COMPRESSED_WORKING_WINDOW : UNCOMPRESSED_WORKING_WINDOW;
	const resolved = modelWindow ?? COMPRESSED_WORKING_WINDOW;
	if (!Number.isSafeInteger(resolved) || resolved <= 0) {
		throw new RangeError(`Invalid model context window: ${String(modelWindow)}`);
	}
	// invariant(AD-10/N4): clamp both zstd-confirmed and uncompressed branches against modelWindow so smaller models never exceed their actual context window.
	return Math.min(resolved, ceiling);
}

export function calibratedHardCeiling(zstdConfirmed: boolean): number {
	return zstdConfirmed ? COMPRESSED_HARD_CEILING : UNCOMPRESSED_HARD_CEILING;
}

export function evaluateCompactionAdmission(
	role: CompactionRole,
	tokens: number,
	zstdConfirmed: boolean,
): CompactionAdmission {
	const profile = COMPACTION_ROLE_BUDGETS[role];
	const ceiling = calibratedHardCeiling(zstdConfirmed);
	if (tokens >= ceiling || tokens > profile.hard) return "hard";
	if (tokens > profile.soft) return "soft";
	return "below";
}

interface ComputedModelCompactionBounds {
	readonly role: CompactionRole;
	readonly workingWindowTokens: number;
	readonly hardCeilingTokens: number;
	readonly effectiveHardTokens: number;
	readonly targetTokens: number;
	readonly softTokens: number;
	readonly retainedTailTokens: number;
	readonly reserveTokens: number;
	readonly backgroundTokens: number;
}

export function computeModelCompactionBounds(
	role: CompactionRole,
	modelWindow: number | undefined,
	zstdConfirmed: boolean,
): ComputedModelCompactionBounds {
	const profile = COMPACTION_ROLE_BUDGETS[role];
	const windowTokens = workingWindow(modelWindow, zstdConfirmed);
	const ceiling = calibratedHardCeiling(zstdConfirmed);
	const effectiveHardTokens = Math.min(windowTokens, ceiling, profile.hard);
	return {
		role,
		workingWindowTokens: windowTokens,
		hardCeilingTokens: ceiling,
		effectiveHardTokens,
		targetTokens: profile.target,
		softTokens: profile.soft,
		retainedTailTokens: profile.tail,
		reserveTokens: Math.max(0, windowTokens - effectiveHardTokens),
		backgroundTokens: Math.max(0, effectiveHardTokens - profile.soft),
	};
}

const ModelCapabilitiesSchema = Schema.Struct({
	zstdConfirmed: Schema.Boolean,
	supportsStreaming: Schema.Boolean,
	supportsTools: Schema.Boolean,
	supportsVision: Schema.Boolean,
	supportsContinuationWs: Schema.Boolean,
	supportsPrefixMismatch: Schema.Boolean,
	preservesRetainedTailPrefix: Schema.Boolean,
	reasoningReplayPolicy: ReasoningReplayPolicySchema,
	maxOutputTokens: Schema.Int.check(Schema.isGreaterThan(0)),
});
type ModelCapabilities = typeof ModelCapabilitiesSchema.Type;

const ModelDescriptorSchema = Schema.Struct({
	slug: Schema.NonEmptyString,
	provider: ModelProviderKindSchema,
	displayName: Schema.NonEmptyString,
	description: Schema.optionalKey(Schema.String),
	family: Schema.optionalKey(Schema.NonEmptyString),
	contextWindow: Schema.Int.check(Schema.isGreaterThan(0)),
	thinkingLevels: Schema.Array(ThinkingLevelSchema),
	defaultThinkingLevel: ThinkingLevelSchema,
	agentEligible: Schema.Boolean,
	utilityEligible: Schema.optionalKey(Schema.Boolean),
	optionalApiKeyProvider: Schema.optionalKey(Schema.Boolean),
	capabilities: ModelCapabilitiesSchema,
});
export type ModelDescriptor = typeof ModelDescriptorSchema.Type;

const HarnessAuthModeSchema = Schema.Literals([
	"native_siwc",
	"hudson_broker",
	"local_login",
	"oauth_personal",
	"local_cli",
	"optional_api_key",
]);

const HarnessAutonomyClassSchema = Schema.Literals(["full_autonomous", "interactive_only"]);

const ExternalHarnessCapabilitiesSchema = Schema.Struct({
	supportsSteer: Schema.Boolean,
	supportsInterrupt: Schema.Boolean,
	supportsStopTool: Schema.Boolean,
	supportsInjectHistory: Schema.Boolean,
	supportsRevertTurn: Schema.Boolean,
	supportsNativeResume: Schema.Boolean,
	supportsNativeFork: Schema.Boolean,
	supportsNativeCompact: Schema.Boolean,
	supportsDynamicModelSwitch: Schema.Boolean,
	supportsDynamicModeSwitch: Schema.Boolean,
	supportsConfigure: Schema.Boolean,
	mcpExposure: Schema.Literal("static_startup_list"),
	crossModelReplayDefault: Schema.Boolean,
});

const ExternalHarnessDescriptorSchema = Schema.Struct({
	kind: ExternalHarnessKindSchema,
	displayName: Schema.NonEmptyString,
	binaryName: Schema.NonEmptyString,
	provider: ModelProviderKindSchema,
	autonomy: HarnessAutonomyClassSchema,
	autonomyByAuthMode: Schema.Record(Schema.String, HarnessAutonomyClassSchema),
	supportedAuthModes: Schema.NonEmptyArray(HarnessAuthModeSchema),
	defaultAuthMode: HarnessAuthModeSchema,
	requiresInferenceProfile: Schema.Boolean,
	sandboxSupport: Schema.Struct({
		workspace: Schema.Literals(["native", "advisory_only", "external", "none"]),
		sealed: Schema.Literals(["proxy_enforced", "external", "container_only"]),
	}),
	capabilities: ExternalHarnessCapabilitiesSchema,
	defaultModelSlug: Schema.NonEmptyString,
});
type ExternalHarnessDescriptor = typeof ExternalHarnessDescriptorSchema.Type;

export const HarnessErrorSummarySchema = stored({
	code: openEnum([
		"auth_expired",
		"overage_blocked",
		"quota_exhausted",
		"incompatible_version",
		"cli_crashed",
		"sandbox_denied",
		"unknown",
	]),
	recoverable: Schema.Boolean,
	ctaKind: openEnum([
		"reauthenticate",
		"switch_to_native",
		"resume",
		"terminal_login",
		"none",
		"unknown",
	]),
	message: Schema.NonEmptyString,
	at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const ThreadHarnessSummarySchema = stored({
	harness: openEnum([...HARNESS_KINDS, "unknown"]),
	harnessProfileId: Schema.optionalKey(Schema.NonEmptyString),
	model: Schema.optionalKey(Schema.NonEmptyString),
	mode: Schema.optionalKey(Schema.NonEmptyString),
	effort: Schema.optionalKey(openEnum(THINKING_LEVELS).check(Schema.isMinLength(1))),
	authMode: Schema.optionalKey(
		openEnum([
			"native_siwc",
			"hudson_broker",
			"local_login",
			"oauth_personal",
			"local_cli",
			"optional_api_key",
			"unknown",
		]),
	),
	autonomy: Schema.optionalKey(openEnum(["full_autonomous", "interactive_only", "unknown"])),
	pendingReviews: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	lastError: Schema.optionalKey(Schema.NullOr(HarnessErrorSummarySchema)),
});

const GPT_MODERN_CAPABILITIES: ModelCapabilities = {
	zstdConfirmed: false,
	supportsStreaming: true,
	supportsTools: true,
	supportsVision: true,
	supportsContinuationWs: true,
	supportsPrefixMismatch: true,
	preservesRetainedTailPrefix: true,
	reasoningReplayPolicy: "drop_on_edit",
	maxOutputTokens: 32_768,
};

const GPT_STANDARD_CAPABILITIES: ModelCapabilities = {
	zstdConfirmed: false,
	supportsStreaming: true,
	supportsTools: true,
	supportsVision: true,
	supportsContinuationWs: true,
	supportsPrefixMismatch: false,
	preservesRetainedTailPrefix: false,
	reasoningReplayPolicy: "preserve_encrypted_in_epoch",
	maxOutputTokens: 32_768,
};

const CLAUDE_MODERN_CAPABILITIES: ModelCapabilities = {
	zstdConfirmed: false,
	supportsStreaming: true,
	supportsTools: true,
	supportsVision: true,
	supportsContinuationWs: false,
	supportsPrefixMismatch: false,
	preservesRetainedTailPrefix: true,
	reasoningReplayPolicy: "preserve_encrypted_in_epoch",
	maxOutputTokens: 32_768,
};

const CLAUDE_LEGACY_CAPABILITIES: ModelCapabilities = {
	zstdConfirmed: false,
	supportsStreaming: true,
	supportsTools: true,
	supportsVision: true,
	supportsContinuationWs: false,
	supportsPrefixMismatch: false,
	preservesRetainedTailPrefix: false,
	reasoningReplayPolicy: "drop_on_rebind",
	maxOutputTokens: 16_384,
};

const GOOGLE_GEMINI_CAPABILITIES: ModelCapabilities = {
	zstdConfirmed: false,
	supportsStreaming: true,
	supportsTools: true,
	supportsVision: true,
	supportsContinuationWs: false,
	supportsPrefixMismatch: false,
	preservesRetainedTailPrefix: false,
	reasoningReplayPolicy: "opaque_none",
	maxOutputTokens: 32_768,
};

const flagship = (slug: string, displayName: string, family: "codex" | "pro"): ModelDescriptor => ({
	slug,
	provider: "openai",
	displayName,
	family,
	contextWindow: COMPRESSED_WORKING_WINDOW,
	thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
	defaultThinkingLevel: "high",
	agentEligible: true,
	capabilities: GPT_MODERN_CAPABILITIES,
});

export const NATIVE_OPENAI_MODELS: readonly ModelDescriptor[] = [
	flagship("gpt-5.2-pro", "GPT-5.2 Pro", "pro"),
	flagship("gpt-5.2-codex", "GPT-5.2 Codex", "codex"),
	flagship("gpt-5.1-pro", "GPT-5.1 Pro", "pro"),
	{
		slug: "gpt-5.1-vision",
		provider: "openai",
		displayName: "GPT-5.1 Vision",
		family: "vision",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-5.1-codex",
		provider: "openai",
		displayName: "GPT-5.1 Codex",
		family: "codex",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-5-pro",
		provider: "openai",
		displayName: "GPT-5 Pro",
		family: "pro",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-5-mini",
		provider: "openai",
		displayName: "GPT-5 Mini",
		family: "mini",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		utilityEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-5-codex",
		provider: "openai",
		displayName: "GPT-5 Codex",
		family: "codex",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-5-vision",
		provider: "openai",
		displayName: "GPT-5 Vision",
		family: "vision",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-4.1-mini",
		provider: "openai",
		displayName: "GPT-4.1 Mini",
		family: "mini",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		utilityEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-5.2",
		provider: "openai",
		displayName: "GPT-5.2",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_MODERN_CAPABILITIES,
	},
	{
		slug: "gpt-5.1",
		provider: "openai",
		displayName: "GPT-5.1",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-5",
		provider: "openai",
		displayName: "GPT-5",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
	{
		slug: "gpt-4.1",
		provider: "openai",
		displayName: "GPT-4.1",
		contextWindow: 272_000,
		thinkingLevels: ["low", "medium", "high"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		capabilities: GPT_STANDARD_CAPABILITIES,
	},
];

export const OPTIONAL_ANTHROPIC_MODELS: readonly ModelDescriptor[] = [
	{
		slug: "claude-opus-4-5",
		provider: "anthropic",
		displayName: "Claude Opus 4.5",
		family: "opus",
		contextWindow: 1_000_000,
		thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		optionalApiKeyProvider: true,
		capabilities: CLAUDE_MODERN_CAPABILITIES,
	},
	{
		slug: "claude-sonnet-4-5",
		provider: "anthropic",
		displayName: "Claude Sonnet 4.5",
		family: "sonnet",
		contextWindow: 1_000_000,
		thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		optionalApiKeyProvider: true,
		capabilities: CLAUDE_MODERN_CAPABILITIES,
	},
	{
		slug: "claude-haiku-4-5",
		provider: "anthropic",
		displayName: "Claude Haiku 4.5",
		family: "haiku",
		contextWindow: 200_000,
		thinkingLevels: ["low", "medium", "high"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		utilityEligible: true,
		optionalApiKeyProvider: true,
		capabilities: CLAUDE_LEGACY_CAPABILITIES,
	},
	{
		slug: "claude-opus-4-1",
		provider: "anthropic",
		displayName: "Claude Opus 4.1",
		family: "opus",
		contextWindow: 200_000,
		thinkingLevels: ["low", "medium", "high", "max"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		optionalApiKeyProvider: true,
		capabilities: CLAUDE_LEGACY_CAPABILITIES,
	},
	{
		slug: "claude-sonnet-4-0",
		provider: "anthropic",
		displayName: "Claude Sonnet 4",
		family: "sonnet",
		contextWindow: 200_000,
		thinkingLevels: ["low", "medium", "high"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		optionalApiKeyProvider: true,
		capabilities: CLAUDE_LEGACY_CAPABILITIES,
	},
];

export const OPTIONAL_GOOGLE_MODELS: readonly ModelDescriptor[] = [
	{
		slug: "gemini-2.5-pro",
		provider: "google",
		displayName: "Gemini 2.5 Pro",
		family: "pro",
		contextWindow: 1_000_000,
		thinkingLevels: ["low", "medium", "high", "xhigh"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		optionalApiKeyProvider: true,
		capabilities: GOOGLE_GEMINI_CAPABILITIES,
	},
	{
		slug: "gemini-2.5-flash",
		provider: "google",
		displayName: "Gemini 2.5 Flash",
		family: "flash",
		contextWindow: 1_000_000,
		thinkingLevels: ["low", "medium", "high"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		utilityEligible: true,
		optionalApiKeyProvider: true,
		capabilities: GOOGLE_GEMINI_CAPABILITIES,
	},
	{
		slug: "gemini-2.5-flash-lite",
		provider: "google",
		displayName: "Gemini 2.5 Flash-Lite",
		family: "flash",
		contextWindow: 1_000_000,
		thinkingLevels: ["low", "medium", "high"],
		defaultThinkingLevel: "high",
		agentEligible: true,
		utilityEligible: true,
		optionalApiKeyProvider: true,
		capabilities: GOOGLE_GEMINI_CAPABILITIES,
	},
];

export const EXTERNAL_HARNESS_DESCRIPTORS: Readonly<
	Record<ExternalHarnessKind, ExternalHarnessDescriptor>
> = {
	codex: {
		kind: "codex",
		displayName: "OpenAI Codex CLI",
		binaryName: "codex",
		provider: "openai",
		autonomy: "full_autonomous",
		autonomyByAuthMode: { hudson_broker: "full_autonomous", local_login: "interactive_only" },
		supportedAuthModes: ["hudson_broker", "local_login"],
		defaultAuthMode: "hudson_broker",
		requiresInferenceProfile: false,
		sandboxSupport: { workspace: "native", sealed: "proxy_enforced" },
		capabilities: {
			supportsSteer: true,
			supportsInterrupt: true,
			supportsStopTool: false,
			supportsInjectHistory: true,
			supportsRevertTurn: true,
			supportsNativeResume: true,
			supportsNativeFork: true,
			supportsNativeCompact: true,
			supportsDynamicModelSwitch: true,
			supportsDynamicModeSwitch: false,
			supportsConfigure: true,
			mcpExposure: "static_startup_list",
			crossModelReplayDefault: true,
		},
		defaultModelSlug: "gpt-5.2-codex",
	},
	claude: {
		kind: "claude",
		displayName: "Claude Code CLI",
		binaryName: "claude",
		provider: "anthropic",
		autonomy: "interactive_only",
		autonomyByAuthMode: { local_login: "interactive_only", local_cli: "interactive_only" },
		supportedAuthModes: ["local_login", "local_cli"],
		defaultAuthMode: "local_login",
		requiresInferenceProfile: false,
		sandboxSupport: { workspace: "native", sealed: "proxy_enforced" },
		capabilities: {
			supportsSteer: true,
			supportsInterrupt: true,
			supportsStopTool: false,
			supportsInjectHistory: false,
			supportsRevertTurn: false,
			supportsNativeResume: true,
			supportsNativeFork: true,
			supportsNativeCompact: false,
			supportsDynamicModelSwitch: true,
			supportsDynamicModeSwitch: true,
			supportsConfigure: true,
			mcpExposure: "static_startup_list",
			crossModelReplayDefault: true,
		},
		defaultModelSlug: "claude-opus-4-5",
	},
	antigravity: {
		kind: "antigravity",
		displayName: "Antigravity CLI",
		binaryName: "agy",
		provider: "google",
		autonomy: "interactive_only",
		autonomyByAuthMode: { oauth_personal: "interactive_only", local_cli: "interactive_only" },
		supportedAuthModes: ["oauth_personal", "local_cli"],
		defaultAuthMode: "oauth_personal",
		requiresInferenceProfile: false,
		sandboxSupport: { workspace: "advisory_only", sealed: "container_only" },
		capabilities: {
			supportsSteer: false,
			supportsInterrupt: true,
			supportsStopTool: false,
			supportsInjectHistory: false,
			supportsRevertTurn: false,
			supportsNativeResume: true,
			supportsNativeFork: false,
			supportsNativeCompact: false,
			supportsDynamicModelSwitch: true,
			supportsDynamicModeSwitch: false,
			supportsConfigure: true,
			mcpExposure: "static_startup_list",
			crossModelReplayDefault: false,
		},
		defaultModelSlug: "gemini-2.5-pro",
	},
};

const DEFAULT_MODELS_BY_HARNESS: Readonly<Record<HarnessKind, readonly ModelDescriptor[]>> = {
	native: NATIVE_OPENAI_MODELS,
	codex: NATIVE_OPENAI_MODELS,
	claude: OPTIONAL_ANTHROPIC_MODELS,
	antigravity: OPTIONAL_GOOGLE_MODELS,
};

const HARNESS_ALIASES: Readonly<Record<string, HarnessKind>> = {
	native: "native",
	hudson: "native",
	"hudson-native": "native",
	openai: "native",
	chatgpt: "native",
	codex: "codex",
	"openai-codex": "codex",
	claude: "claude",
	"claude-code": "claude",
	claudecode: "claude",
	anthropic: "claude",
	antigravity: "antigravity",
	agy: "antigravity",
	gemini: "antigravity",
	google: "antigravity",
	"google-gemini": "antigravity",
};

const FAMILY_TO_HARNESS: Readonly<Record<string, HarnessKind>> = {
	opus: "claude",
	sonnet: "claude",
	haiku: "claude",
	pro: "native",
	vision: "native",
	mini: "native",
	codex: "codex",
	flash: "antigravity",
};

const EFFORT_RANK: Readonly<Record<string, number>> = {
	max: 6,
	xhigh: 5,
	high: 4,
	medium: 3,
	low: 2,
	minimal: 1,
	none: 0,
};

export function defaultModelsForHarness(harness: HarnessKind): readonly ModelDescriptor[] {
	return DEFAULT_MODELS_BY_HARNESS[harness];
}

export function defaultModelSlugForHarness(harness: HarnessKind): string {
	if (harness !== "native") return EXTERNAL_HARNESS_DESCRIPTORS[harness].defaultModelSlug;
	const first = NATIVE_OPENAI_MODELS[0];
	if (!first) throw new RangeError(`No default model registered for harness ${harness}`);
	return first.slug;
}

export function normalizeHarnessAlias(raw: string | undefined): HarnessKind | undefined {
	if (!raw) return undefined;
	const normalized = raw
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/gu, "-");
	return HARNESS_ALIASES[normalized];
}

export function findModelDescriptor(slug: string): ModelDescriptor | undefined {
	const key = slug.trim().toLowerCase();
	for (const list of [NATIVE_OPENAI_MODELS, OPTIONAL_ANTHROPIC_MODELS, OPTIONAL_GOOGLE_MODELS]) {
		const found = list.find((model) => model.slug.toLowerCase() === key);
		if (found) return found;
	}
	return undefined;
}

export function parseModelVersionTuple(slug: string): readonly number[] {
	const cleaned = slug.trim().toLowerCase();
	const dotVersion = /(?:^|[-_\s/])(\d+)\.(\d+)(?:\.(\d+))?(?:$|[-_\s])/u.exec(cleaned);
	if (dotVersion) {
		const parts = [Number(dotVersion[1]), Number(dotVersion[2])];
		if (dotVersion[3] !== undefined) parts.push(Number(dotVersion[3]));
		return parts;
	}
	const hyphenVersion =
		/(?:opus|sonnet|haiku|claude)[-_](\d+)(?:[-_](\d+))?(?:[-_](\d+))?(?:$|[-_])/u.exec(cleaned);
	if (hyphenVersion) {
		const parts = [Number(hyphenVersion[1])];
		if (hyphenVersion[2] !== undefined) parts.push(Number(hyphenVersion[2]));
		if (hyphenVersion[3] !== undefined) parts.push(Number(hyphenVersion[3]));
		return parts;
	}
	const leadingNumber = /(?:^|[-_\s/])(\d+)(?:$|[-_\s])/u.exec(cleaned);
	if (leadingNumber) return [Number(leadingNumber[1])];
	return [];
}

function slugEffortRank(slug: string): number {
	const match = /-(none|minimal|low|medium|high|xhigh|max)$/u.exec(slug.trim().toLowerCase());
	if (!match?.[1]) return 7;
	return EFFORT_RANK[match[1]] ?? 0;
}

export function compareModelVersionsDesc(a: string, b: string): number {
	const va = parseModelVersionTuple(a);
	const vb = parseModelVersionTuple(b);
	const maxLen = Math.max(va.length, vb.length);
	for (let i = 0; i < maxLen; i++) {
		const diff = (vb[i] ?? 0) - (va[i] ?? 0);
		if (diff !== 0) return diff;
	}
	if (va.length !== vb.length) return vb.length - va.length;
	const effortDiff = slugEffortRank(b) - slugEffortRank(a);
	if (effortDiff !== 0) return effortDiff;
	return a.localeCompare(b);
}

export function inferHarnessForFamily(family: string): HarnessKind | undefined {
	return FAMILY_TO_HARNESS[family.trim().toLowerCase()];
}

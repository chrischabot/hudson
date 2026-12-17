import { zstdCompressSync } from "node:zlib";
import {
	type CataloguePreferences,
	COMPRESSED_WORKING_WINDOW,
	type ModelClass,
	type ModelProviderKind,
	type ModelSelectionRequest,
	ModelSelectionRequestSchema,
	ModelSelectionSchema,
	modelFamilyClass,
	normalizeModelSelection,
	parseModelVersion,
	resolveClass,
	resolveSelectedModel,
	type ThinkingLevel,
	workingWindow,
} from "@hudson/protocol/harness-models";
import type { InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import type { SqlError, SqlExecutor, SqlTransaction } from "@hudson/shared/sql";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { isPlainRecord } from "./providers/common.ts";
import { observationToRecords, type QualificationProbeObservation } from "./qualification.ts";
import {
	CAPABILITY_LEARNING_TTL_MS,
	CAPABILITY_NAMES,
	type CapabilityName,
	type CapabilitySetting,
	CONSECUTIVE_ABSENCE_THRESHOLD,
	DEFAULT_ROUTE_CACHE_LIFETIME_MS,
	EXTENDED_ROUTE_CACHE_LIFETIME_MS,
	HEADER_TIMEOUT_MS,
	type HudsonModelDescriptor,
	InferenceFailure,
	isSubscriptionToken,
	type ModelCapabilities,
	type ModelPin,
	OPENAI_API_RESOURCE,
	OPENAI_MODELS_PATH,
	OPENAI_RESPONSES_PATH,
	PERIODIC_CATALOGUE_REFRESH_MS,
	PICKER_FRESHNESS_MS,
	type PrefixEpochChange,
	TransportError,
} from "./types.ts";

export {
	newestFamily,
	parseModelVersion,
} from "@hudson/protocol/harness-models";

type CatalogueRoute = "siwc" | "replay";
type CatalogueStatus = "live" | "cached" | "snapshot";
type CapabilitySource = "owner" | "probe" | "admission" | "learned" | "replay";

export interface RejectedCapabilityContext {
	readonly customTool?: boolean;
	readonly hostedTool?: boolean;
	readonly configurationUpdate?: boolean;
	readonly toolChoiceAllowedTools?: boolean;
	readonly asyncTool?: boolean;
	readonly ttl12h?: boolean;
}

export type CatalogueHttpFetch = (
	url: string,
	init: RequestInit,
) => Effect.Effect<Response, TransportError>;

export function webFetchToCatalogueHttp(
	fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
): CatalogueHttpFetch {
	return (url, init) =>
		Effect.tryPromise({
			try: (effectSignal) => {
				const mergedSignal = init.signal
					? AbortSignal.any([init.signal, effectSignal])
					: effectSignal;
				return fetchFn(url, { ...init, signal: mergedSignal });
			},
			catch: (cause) =>
				new TransportError({
					code: "network_error",
					message: cause instanceof Error ? cause.message : String(cause),
				}),
		});
}

import {
	defaultReasoningLevelForSlug,
	defaultReasoningLevelsForSlug,
	parseThinkingLevel,
	resolveEffort,
} from "./catalogue-effort.ts";

const CAPABILITY_NAME_SET: ReadonlySet<string> = new Set(CAPABILITY_NAMES);

export const subscriptionCapabilities: ModelCapabilities = Object.freeze({
	additionalTools: "yes",
	topLevelFunctionTools: "no",
	hostedTools: "no",
	responsesToolSearch: "no",
	programmaticToolCalling: "no",
	configurationUpdate: "no",
	previousResponseId: "no",
	systemRoleItems: "no",
	serviceTier: "no",
	nativeCompaction: "no",
	background: "no",
	promptCacheKey: "yes",
	promptCacheOptionsTtl: "hold",
	promptCacheOptionsTtl12h: "hold",
	promptCacheNestedTtl: "hold",
	promptCacheNestedTtl12h: "hold",
	promptCacheOptionsExplicit: "hold",
	promptCacheOptionsPrewarm: "hold",
	promptCacheDiagnostics: "hold",
	reasoningEncryptedInclude: "yes",
	reasoningEffort: "yes",
	parallelToolCalls: "yes",
	reasoningSummary: "try",
	reasoningContext: "hold",
	textVerbosity: "try",
	textFormatStrict: "try",
	customGrammarTools: "try",
	toolChoiceNone: "hold",
	toolChoiceAllowedTools: "hold",
	asyncTools: "hold",
	imageInput: "yes",
	fileInput: "yes",
	audioInput: "no",
	videoInput: "no",
	filesApi: "no",
	zstd: "hold",
	webSocket: "no",
	webSocketSteer: "hold",
	typedDecisions: "no",
});

function makeShippedDescriptor(
	slug: string,
	displayName: string,
	position: number,
): HudsonModelDescriptor {
	return {
		slug,
		displayName,
		provider: "openai",
		visibility: "list",
		supportedInApi: true,
		contextWindow: COMPRESSED_WORKING_WINDOW,
		inputModalities: ["text", "image"],
		reasoningLevels: defaultReasoningLevelsForSlug(slug),
		defaultReasoningLevel: defaultReasoningLevelForSlug(slug),
		position,
		raw: { slug, display_name: displayName, visibility: "list" },
	};
}

const shippedNames = [
	["gpt-5.2-pro", "GPT-5.2 Pro"],
	["gpt-5.2-codex", "GPT-5.2 Codex"],
	["gpt-5.1-vision", "GPT-5.1 Vision"],
	["gpt-5.1-codex", "GPT-5.1 Codex"],
	["gpt-5-codex", "GPT-5 Codex"],
	["gpt-5.1-pro", "GPT-5.1 Pro"],
	["gpt-5-pro", "GPT-5 Pro"],
	["gpt-5-mini", "GPT-5 Mini"],
	["gpt-4.1-mini", "GPT-4.1 Mini"],
] as const;

export const SHIPPED_MODELS: readonly HudsonModelDescriptor[] = Object.freeze(
	shippedNames.map(([slug, name], position) => makeShippedDescriptor(slug, name, position)),
);

export function modelWindow(
	contextWindow: number | undefined,
	capabilities: ModelCapabilities,
): number {
	return workingWindow(contextWindow, capabilities.zstd === "yes");
}

export function rejectedCapability(
	param: string | undefined,
	customToolOrContext: boolean | RejectedCapabilityContext = false,
): CapabilityName | undefined {
	const context: RejectedCapabilityContext =
		typeof customToolOrContext === "boolean"
			? { customTool: customToolOrContext }
			: customToolOrContext;
	switch (param) {
		case "reasoning.summary":
			return "reasoningSummary";
		case "reasoning.context":
			return "reasoningContext";
		case "text.format":
		case "text.format.strict":
			return "textFormatStrict";
		case "parallel_tool_calls":
			return "parallelToolCalls";
		case "prompt_cache_options":
		case "prompt_cache_options.ttl":
			return context.ttl12h ? "promptCacheNestedTtl12h" : "promptCacheNestedTtl";
		case "prompt_cache_retention":
			return context.ttl12h ? "promptCacheOptionsTtl12h" : "promptCacheOptionsTtl";
		case "prompt_cache_breakpoint":
			return "promptCacheOptionsExplicit";
		case "prompt_cache_options.prewarm":
			return "promptCacheOptionsPrewarm";
		case "prompt_cache_options.comparison_response_id":
			return "promptCacheDiagnostics";
		case "context_management":
			return "nativeCompaction";
		case "configuration_update":
			return "configurationUpdate";
		case "tool_choice.allowed_tools":
			return "toolChoiceAllowedTools";
		case "tool_choice":
			return context.toolChoiceAllowedTools ? "toolChoiceAllowedTools" : undefined;
		case "web_search":
			return "hostedTools";
		case "async":
		case "tools[0].async":
			return "asyncTools";
		case "tools":
		case "tools[0]":
			return context.customTool
				? "customGrammarTools"
				: context.hostedTool
					? "hostedTools"
					: context.asyncTool
						? "asyncTools"
						: undefined;
		case "reasoning":
		case "reasoning.effort":
			return "reasoningEffort";
		case "include":
		case "include[0]":
			return "reasoningEncryptedInclude";
		case "text":
		case "text.verbosity":
			return "textVerbosity";
		case "prompt_cache_key":
			return "promptCacheKey";
		case "content_encoding":
		case "content-encoding":
		case "zstd":
			return "zstd";
		default:
			if (param && /^input\[\d+\]\.type$/u.test(param) && context.configurationUpdate) {
				return "configurationUpdate";
			}
			if (
				param &&
				/^input\[\d+\](?:\.(?:content|output)\[\d+\])?\.prompt_cache_breakpoint$/u.test(param)
			) {
				return "promptCacheOptionsExplicit";
			}
			if (param && /^input\[\d+\]\.tools$/u.test(param)) {
				return context.asyncTool
					? "asyncTools"
					: context.customTool
						? "customGrammarTools"
						: undefined;
			}
			return undefined;
	}
}

interface StoredCatalogueModel extends HudsonModelDescriptor {
	readonly missingFetches: number;
}

export function eligibleModel(
	model: Pick<HudsonModelDescriptor, "visibility" | "supportedInApi"> & {
		readonly missingFetches?: number;
	},
): boolean {
	return (
		model.visibility === "list" &&
		model.supportedInApi !== false &&
		(model.missingFetches ?? 0) < CONSECUTIVE_ABSENCE_THRESHOLD
	);
}

function optionalNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function stringList(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: string[] = [];
	for (const item of value) {
		const text = optionalNonEmptyString(item);
		if (!text) return undefined;
		out.push(text);
	}
	return out;
}

function parseVisibility(value: unknown): HudsonModelDescriptor["visibility"] {
	if (value === "list" || value === "hidden" || value === "deprecated") return value;
	return "hidden";
}

function parseCatalogue(body: unknown): readonly HudsonModelDescriptor[] | undefined {
	if (!isPlainRecord(body) || !Array.isArray(body.models)) return undefined;
	const entries: HudsonModelDescriptor[] = [];
	const slugs = new Set<string>();
	for (let position = 0; position < body.models.length; position++) {
		const value = body.models[position];
		if (!isPlainRecord(value)) continue;
		const slug = optionalNonEmptyString(value.slug);
		const displayName = optionalNonEmptyString(value.display_name);
		const rawVisibility = optionalNonEmptyString(value.visibility) ?? "";
		const listed = rawVisibility === "list" && value.supported_in_api !== false;
		if (!slug || slug.length > 200 || (listed && (!displayName || displayName.length > 200))) {
			if (listed) return undefined;
			continue;
		}
		if (slugs.has(slug)) return undefined;
		slugs.add(slug);
		const rawLevels = Array.isArray(value.supported_reasoning_levels)
			? value.supported_reasoning_levels
					.map((level) => (isPlainRecord(level) ? parseThinkingLevel(level.effort) : undefined))
					.filter((level): level is ThinkingLevel => level !== undefined)
			: [];
		const reasoningLevels = rawLevels.length > 0 ? rawLevels : defaultReasoningLevelsForSlug(slug);
		const defaultReasoningLevel =
			parseThinkingLevel(value.default_reasoning_level) ?? defaultReasoningLevelForSlug(slug);
		const contextWindow =
			typeof value.context_window === "number" &&
			Number.isSafeInteger(value.context_window) &&
			value.context_window > 0
				? value.context_window
				: COMPRESSED_WORKING_WINDOW;
		entries.push({
			slug,
			displayName: displayName ?? "",
			provider: "openai",
			visibility: parseVisibility(rawVisibility),
			supportedInApi: typeof value.supported_in_api === "boolean" ? value.supported_in_api : true,
			contextWindow,
			inputModalities: stringList(value.input_modalities) ?? ["text", "image"],
			reasoningLevels,
			defaultReasoningLevel,
			position,
			raw: value,
		});
	}
	return entries;
}

export function subscriptionHeaders(
	accessToken: string,
	userAgent: string,
): Readonly<Record<string, string>> | undefined {
	// invariant(AD-07): reject API-key prefixed tokens and invalid bearer syntax on the subscription route.
	if (!isSubscriptionToken(accessToken)) {
		return undefined;
	}
	return {
		authorization: `Bearer ${accessToken}`,
		"user-agent": userAgent,
	};
}

const KNOWN_PROVIDER_CODES = new Set([
	"access_denied",
	"authentication_error",
	"chatpass_invalid_authorization_context",
	"chatpass_scope_not_authorized",
	"context_length_exceeded",
	"expired_token",
	"insufficient_scope",
	"invalid_api_key",
	"invalid_client",
	"invalid_encrypted_content",
	"invalid_encrypted_reasoning",
	"encrypted_content_invalid",
	"invalid_grant",
	"invalid_issuer",
	"invalid_jwt",
	"invalid_refresh_token",
	"invalid_request",
	"invalid_request_error",
	"invalid_scope",
	"invalid_token",
	"model_not_found",
	"rate_limit_exceeded",
	"server_error",
	"server_is_overloaded",
	"slow_down",
	"subscription_sharing_client_not_enabled",
	"subscription_sharing_invalid_user",
	"subscription_sharing_route_not_supported",
	"subscription_sharing_unsupported_capability",
	"subscription_sharing_usage_limit_exceeded",
	"subscription_sharing_usage_unavailable",
	"subscription_sharing_user_not_eligible",
	"subscription_sharing_user_unavailable",
	"subscription_sharing_workplace_individual_usage_limit_exceeded",
	"temporarily_unavailable",
	"token_expired",
	"unauthorized_client",
]);

export function canonicalProviderCode(code: string): string {
	return code.replace(/^(subscription_sharing_|chatpass_)v2_/u, "$1");
}

export function parseProviderErrorPayload(body: unknown): {
	readonly code: string;
	readonly param?: string;
} {
	const visit = (
		value: unknown,
		depth: number,
		param?: string,
	): { readonly code: string; readonly param?: string } | undefined => {
		if (typeof value === "string") {
			return KNOWN_PROVIDER_CODES.has(canonicalProviderCode(value))
				? { code: value, ...(param !== undefined ? { param } : {}) }
				: undefined;
		}
		if (Array.isArray(value) && depth < 4) {
			for (const item of value.slice(0, 32)) {
				const found = visit(item, depth + 1, param);
				if (found) return found;
			}
			return undefined;
		}
		if (!isPlainRecord(value)) return undefined;
		const ownParam = typeof value.param === "string" ? value.param : param;
		if (
			typeof value.code === "string" &&
			KNOWN_PROVIDER_CODES.has(canonicalProviderCode(value.code))
		) {
			return { code: value.code, ...(ownParam !== undefined ? { param: ownParam } : {}) };
		}
		if (depth < 4) {
			const nested =
				visit(value.error, depth + 1, ownParam) ?? visit(value.detail, depth + 1, ownParam);
			if (nested) return nested;
		}
		if (
			typeof value.status === "string" &&
			KNOWN_PROVIDER_CODES.has(canonicalProviderCode(value.status))
		) {
			return { code: value.status, ...(ownParam !== undefined ? { param: ownParam } : {}) };
		}
		if (
			typeof value.type === "string" &&
			KNOWN_PROVIDER_CODES.has(canonicalProviderCode(value.type))
		) {
			return { code: value.type, ...(ownParam !== undefined ? { param: ownParam } : {}) };
		}
		return undefined;
	};
	let parsed: unknown = body;
	if (typeof body === "string") {
		try {
			parsed = JSON.parse(body);
		} catch {
			parsed = body;
		}
	}
	return visit(parsed, 0) ?? { code: "provider_error" };
}

type CatalogueFetchResult =
	| { readonly kind: "catalogue"; readonly entries: readonly HudsonModelDescriptor[] }
	| { readonly kind: "unavailable"; readonly code: string; readonly status?: number };

function fetchCatalogue(options: {
	readonly http: CatalogueHttpFetch;
	readonly accessToken: string;
	readonly userAgent: string;
	readonly baseUrl?: string;
}): Effect.Effect<CatalogueFetchResult> {
	return Effect.gen(function* () {
		const headers = subscriptionHeaders(options.accessToken, options.userAgent);
		if (!headers) {
			return { kind: "unavailable" as const, code: "invalid_subscription_token" };
		}
		const url = `${options.baseUrl ?? OPENAI_API_RESOURCE}${OPENAI_MODELS_PATH}`;
		const responseOption = yield* options
			.http(url, {
				method: "GET",
				headers: { ...headers, accept: "application/json" },
				redirect: "error",
			})
			.pipe(
				Effect.timeoutOption(Duration.millis(HEADER_TIMEOUT_MS)),
				Effect.catch(() => Effect.succeed(Option.none<Response>())),
			);
		if (Option.isNone(responseOption)) {
			return { kind: "unavailable" as const, code: "catalogue_unavailable" };
		}
		const response = responseOption.value;
		if (!response.ok) {
			const bodyText = yield* Effect.tryPromise({
				try: () => response.text(),
				catch: () => "",
			}).pipe(Effect.catch(() => Effect.succeed("")));
			const err = parseProviderErrorPayload(bodyText);
			return { kind: "unavailable" as const, code: err.code, status: response.status };
		}
		const body = yield* Effect.tryPromise({
			try: () => response.json(),
			catch: () => undefined,
		}).pipe(Effect.catch(() => Effect.succeed(undefined)));
		const entries = parseCatalogue(body);
		if (!entries) {
			return { kind: "unavailable" as const, code: "invalid_catalogue" };
		}
		return { kind: "catalogue" as const, entries };
	});
}

const CAPABILITY_OBSERVATIONS_DDL = `CREATE TABLE IF NOT EXISTS inference_capability_obs (
	route TEXT NOT NULL CHECK (route IN ('siwc', 'replay')),
	profile_id TEXT NOT NULL DEFAULT '',
 model TEXT NOT NULL,
	capability TEXT NOT NULL,
	source TEXT NOT NULL CHECK (source IN ('owner', 'probe', 'admission', 'learned', 'replay')),
	state TEXT NOT NULL CHECK (state IN ('yes', 'no', 'hold', 'try')),
	param TEXT,
	observed_at_ms INTEGER NOT NULL,
	expires_at_ms INTEGER,
	PRIMARY KEY (route, profile_id,model, capability, source)
) STRICT, WITHOUT ROWID`;
const CATALOGUE_SCHEMA_V1_STATEMENTS: readonly string[] = Object.freeze([
	`CREATE TABLE IF NOT EXISTS inference_catalogue_state (
	profile_id TEXT PRIMARY KEY,
	rev INTEGER NOT NULL DEFAULT 0 CHECK (rev >= 0),
	status TEXT NOT NULL CHECK (status IN ('live', 'cached', 'snapshot')),
	fetched_at_ms INTEGER,
	failure_reason TEXT,
	updated_at_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS inference_catalogue_models (
	profile_id TEXT NOT NULL,
	slug TEXT NOT NULL,
	position INTEGER NOT NULL CHECK (position >= 0),
	display_name TEXT NOT NULL,
	provider TEXT NOT NULL DEFAULT 'openai',
	visibility TEXT NOT NULL CHECK (visibility IN ('list', 'hidden', 'deprecated')),
	supported_in_api INTEGER NOT NULL CHECK (supported_in_api IN (0, 1)),
	context_window INTEGER NOT NULL CHECK (context_window > 0),
	input_modalities_json TEXT NOT NULL,
	reasoning_levels_json TEXT NOT NULL,
	default_reasoning_level TEXT NOT NULL,
	missing_fetches INTEGER NOT NULL DEFAULT 0 CHECK (missing_fetches >= 0),
	raw_json TEXT NOT NULL,
	updated_at_ms INTEGER NOT NULL,
	PRIMARY KEY (profile_id, slug)
) STRICT, WITHOUT ROWID`,
	`CREATE INDEX IF NOT EXISTS idx_inference_catalogue_models_order ON inference_catalogue_models(profile_id, position, slug)`,
	CAPABILITY_OBSERVATIONS_DDL,
	`CREATE INDEX IF NOT EXISTS idx_inference_capability_obs_lookup ON inference_capability_obs(route, model, capability)`,
	`CREATE TABLE IF NOT EXISTS inference_model_pins (
	thread_id TEXT PRIMARY KEY,
	profile_id TEXT NOT NULL,
	provider TEXT NOT NULL,
	model_slug TEXT NOT NULL,
	reasoning_effort TEXT NOT NULL,
	service_tier TEXT,
	release TEXT NOT NULL,
	cache_lineage TEXT NOT NULL,
	prefix_epoch INTEGER NOT NULL CHECK (prefix_epoch >= 0),
	capabilities_json TEXT NOT NULL,
	context_window INTEGER NOT NULL CHECK (context_window > 0),
	pinned_at_ms INTEGER NOT NULL,
	last_change_json TEXT,
	selection_json TEXT
) STRICT, WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS inference_prefix_epoch_history (
	thread_id TEXT NOT NULL,
	prefix_epoch INTEGER NOT NULL CHECK (prefix_epoch >= 0),
	previous_epoch INTEGER NOT NULL CHECK (previous_epoch >= 0),
	reason TEXT NOT NULL CHECK (reason IN ('reasoning_rejected', 'capability_learned', 'model_rebind', 'compaction', 'reset')),
	changed_at_ms INTEGER NOT NULL,
	PRIMARY KEY (thread_id, prefix_epoch)
) STRICT, WITHOUT ROWID`,
]);

export function ensureCatalogueSchema(tx: SqlTransaction): Effect.Effect<void, SqlError> {
	return Effect.gen(function* () {
		for (const statement of CATALOGUE_SCHEMA_V1_STATEMENTS) {
			yield* tx.run(statement);
		}
		const observationColumns = yield* tx.all<{ name: string }>(
			"PRAGMA table_info(inference_capability_obs)",
		);
		if (!observationColumns.some((column) => column.name === "profile_id")) {
			yield* tx.run(
				"ALTER TABLE inference_capability_obs RENAME TO inference_observations_unscoped",
			);
			yield* tx.run(CAPABILITY_OBSERVATIONS_DDL);
			yield* tx.run(
				"INSERT INTO inference_capability_obs(route,model,capability,source,state,param,observed_at_ms,expires_at_ms) SELECT route,model,capability,source,state,param,observed_at_ms,expires_at_ms FROM inference_observations_unscoped",
			);
			yield* tx.run("DROP TABLE inference_observations_unscoped");
			yield* tx.run(
				"CREATE INDEX idx_inference_capability_obs_lookup ON inference_capability_obs(route,model,capability)",
			);
		}
		const columns = yield* tx.all<{ readonly name: string }>(
			"PRAGMA table_info(inference_model_pins)",
		);
		if (!columns.some((column) => column.name === "selection_json")) {
			yield* tx.run("ALTER TABLE inference_model_pins ADD COLUMN selection_json TEXT");
		}
	});
}

interface StoredModelRow {
	readonly slug: string;
	readonly position: number;
	readonly display_name: string;
	readonly provider: string;
	readonly visibility: string;
	readonly supported_in_api: number;
	readonly context_window: number;
	readonly input_modalities_json: string;
	readonly reasoning_levels_json: string;
	readonly default_reasoning_level: string;
	readonly missing_fetches: number;
	readonly raw_json: string;
}

interface StoredCatalogueSnapshot {
	readonly rev: number;
	readonly status: CatalogueStatus;
	readonly fetchedAtMs: number | null;
	readonly models: readonly StoredCatalogueModel[];
}

function modelRowChanged(incoming: HudsonModelDescriptor, previous: StoredModelRow): boolean {
	return (
		incoming.position !== previous.position ||
		incoming.displayName !== previous.display_name ||
		incoming.provider !== previous.provider ||
		incoming.visibility !== previous.visibility ||
		Number(incoming.supportedInApi) !== previous.supported_in_api ||
		incoming.contextWindow !== previous.context_window ||
		JSON.stringify(incoming.inputModalities) !== previous.input_modalities_json ||
		JSON.stringify(incoming.reasoningLevels) !== previous.reasoning_levels_json ||
		incoming.defaultReasoningLevel !== previous.default_reasoning_level
	);
}

function saveCatalogueModels(
	tx: SqlTransaction,
	profileId: InferenceProfileId,
	entries: readonly HudsonModelDescriptor[] | undefined,
	nowMs: number,
	failureReason?: string,
): Effect.Effect<number | undefined, SqlError> {
	return Effect.gen(function* () {
		if (!entries) {
			const existing = yield* tx.get<{ readonly rev: number; readonly status: string }>(
				"SELECT rev, status FROM inference_catalogue_state WHERE profile_id = ?",
				profileId,
			);
			if (Option.isSome(existing)) {
				const nextStatus = existing.value.status === "live" ? "cached" : existing.value.status;
				yield* tx.run(
					"UPDATE inference_catalogue_state SET status = ?, failure_reason = ?, updated_at_ms = ? WHERE profile_id = ?",
					nextStatus,
					failureReason ?? null,
					nowMs,
					profileId,
				);
			} else {
				yield* tx.run(
					"INSERT INTO inference_catalogue_state(profile_id, rev, status, fetched_at_ms, failure_reason, updated_at_ms) VALUES(?, 0, 'snapshot', NULL, ?, ?)",
					profileId,
					failureReason ?? null,
					nowMs,
				);
			}
			return undefined;
		}

		const rows = yield* tx.all<StoredModelRow>(
			`SELECT slug, position, display_name, provider, visibility, supported_in_api, context_window,
			input_modalities_json, reasoning_levels_json, default_reasoning_level, missing_fetches, raw_json
			FROM inference_catalogue_models WHERE profile_id = ?`,
			profileId,
		);
		const missing = new Map<string, StoredModelRow>(rows.map((row) => [row.slug, row]));
		let changed = false;

		for (const entry of entries) {
			const previous = missing.get(entry.slug);
			missing.delete(entry.slug);
			const isListed = entry.visibility === "list" && entry.supportedInApi;
			if (
				previous === undefined ||
				modelRowChanged(entry, previous) ||
				(previous.missing_fetches >= CONSECUTIVE_ABSENCE_THRESHOLD && isListed)
			) {
				changed = true;
			}
			yield* tx.run(
				`INSERT INTO inference_catalogue_models(
					profile_id, slug, position, display_name, provider, visibility, supported_in_api,
					context_window, input_modalities_json, reasoning_levels_json, default_reasoning_level,
					missing_fetches, raw_json, updated_at_ms
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
				ON CONFLICT(profile_id, slug) DO UPDATE SET
					position = excluded.position,
					display_name = excluded.display_name,
					provider = excluded.provider,
					visibility = excluded.visibility,
					supported_in_api = excluded.supported_in_api,
					context_window = excluded.context_window,
					input_modalities_json = excluded.input_modalities_json,
					reasoning_levels_json = excluded.reasoning_levels_json,
					default_reasoning_level = excluded.default_reasoning_level,
					missing_fetches = 0,
					raw_json = excluded.raw_json,
					updated_at_ms = excluded.updated_at_ms`,
				profileId,
				entry.slug,
				entry.position,
				entry.displayName,
				entry.provider,
				entry.visibility,
				entry.supportedInApi ? 1 : 0,
				entry.contextWindow,
				JSON.stringify(entry.inputModalities),
				JSON.stringify(entry.reasoningLevels),
				entry.defaultReasoningLevel,
				JSON.stringify(
					entry.raw ?? {
						slug: entry.slug,
						display_name: entry.displayName,
						visibility: entry.visibility,
					},
				),
				nowMs,
			);
		}

		for (const previous of missing.values()) {
			if (previous.missing_fetches >= CONSECUTIVE_ABSENCE_THRESHOLD) continue;
			const nextMissing = previous.missing_fetches + 1;
			const wasListed = previous.visibility === "list" && previous.supported_in_api === 1;
			if (nextMissing >= CONSECUTIVE_ABSENCE_THRESHOLD && wasListed) {
				changed = true;
			}
			yield* tx.run(
				"UPDATE inference_catalogue_models SET missing_fetches = ?, updated_at_ms = ? WHERE profile_id = ? AND slug = ?",
				nextMissing,
				nowMs,
				profileId,
				previous.slug,
			);
		}

		const prevState = yield* tx.get<{ readonly rev: number }>(
			"SELECT rev FROM inference_catalogue_state WHERE profile_id = ?",
			profileId,
		);
		const prevRev = Option.isSome(prevState) ? prevState.value.rev : undefined;
		const rev = prevRev !== undefined ? prevRev + (changed ? 1 : 0) : 1;
		yield* tx.run(
			`INSERT INTO inference_catalogue_state(profile_id, rev, status, fetched_at_ms, failure_reason, updated_at_ms)
			VALUES(?, ?, 'live', ?, NULL, ?)
			ON CONFLICT(profile_id) DO UPDATE SET
				rev = excluded.rev,
				status = 'live',
				fetched_at_ms = excluded.fetched_at_ms,
				failure_reason = NULL,
				updated_at_ms = excluded.updated_at_ms`,
			profileId,
			rev,
			nowMs,
			nowMs,
		);
		return prevRev !== rev ? rev : undefined;
	});
}

function decodeStoredModelRow(row: StoredModelRow): StoredCatalogueModel {
	const rawModalities: unknown = JSON.parse(row.input_modalities_json);
	const rawLevels: unknown = JSON.parse(row.reasoning_levels_json);
	const rawObj: unknown = JSON.parse(row.raw_json);
	const inputModalities = stringList(rawModalities) ?? ["text", "image"];
	const reasoningLevels = Array.isArray(rawLevels)
		? rawLevels.filter((v): v is ThinkingLevel => parseThinkingLevel(v) !== undefined)
		: defaultReasoningLevelsForSlug(row.slug);
	const provider: ModelProviderKind =
		row.provider === "anthropic" || row.provider === "google" ? row.provider : "openai";
	return {
		slug: row.slug,
		displayName: row.display_name,
		provider,
		visibility: parseVisibility(row.visibility),
		supportedInApi: row.supported_in_api === 1,
		contextWindow: row.context_window,
		inputModalities,
		reasoningLevels:
			reasoningLevels.length > 0 ? reasoningLevels : defaultReasoningLevelsForSlug(row.slug),
		defaultReasoningLevel:
			parseThinkingLevel(row.default_reasoning_level) ?? defaultReasoningLevelForSlug(row.slug),
		position: row.position,
		missingFetches: row.missing_fetches,
		...(isPlainRecord(rawObj) ? { raw: rawObj } : {}),
	};
}

export function readCatalogueModels(
	tx: SqlTransaction,
	profileId: InferenceProfileId,
): Effect.Effect<StoredCatalogueSnapshot, SqlError> {
	return Effect.gen(function* () {
		const stateRow = yield* tx.get<{
			readonly rev: number;
			readonly status: CatalogueStatus;
			readonly fetched_at_ms: number | null;
		}>(
			"SELECT rev, status, fetched_at_ms FROM inference_catalogue_state WHERE profile_id = ?",
			profileId,
		);
		if (Option.isNone(stateRow) || stateRow.value.status === "snapshot") {
			return {
				rev: Option.isSome(stateRow) ? stateRow.value.rev : 0,
				status: "snapshot" as const,
				fetchedAtMs: null,
				models: SHIPPED_MODELS.map((entry) => ({ ...entry, missingFetches: 0 })),
			};
		}
		const storedRows = yield* tx.all<StoredModelRow>(
			`SELECT slug, position, display_name, provider, visibility, supported_in_api, context_window,
			input_modalities_json, reasoning_levels_json, default_reasoning_level, missing_fetches, raw_json
			FROM inference_catalogue_models WHERE profile_id = ? ORDER BY position ASC, slug ASC`,
			profileId,
		);
		return {
			rev: stateRow.value.rev,
			status: stateRow.value.status,
			fetchedAtMs: stateRow.value.fetched_at_ms,
			models: storedRows.map(decodeStoredModelRow),
		};
	});
}

export interface CapabilityObservation {
	readonly profileId?: InferenceProfileId;
	readonly route: CatalogueRoute;
	readonly model: string;
	readonly capability: CapabilityName | "cacheLifetimeMs";
	readonly source: CapabilitySource;
	readonly state: CapabilitySetting;
	readonly param?: string;
	readonly observedAtMs: number;
	readonly expiresAtMs?: number | null;
}

const CAPABILITY_SOURCE_PRECEDENCE: Readonly<Record<CapabilitySource, number>> = Object.freeze({
	owner: 4,
	probe: 3,
	admission: 2,
	learned: 1,
	replay: 0,
});

interface StoredCapabilityObsRow {
	readonly route: CatalogueRoute;
	readonly model: string;
	readonly capability: string;
	readonly source: CapabilitySource;
	readonly state: CapabilitySetting;
	readonly param: string | null;
	readonly observed_at_ms: number;
	readonly expires_at_ms: number | null;
}

function saveCapabilityObservation(
	tx: SqlTransaction,
	obs: CapabilityObservation,
): Effect.Effect<void, SqlError> {
	const route: CatalogueRoute = obs.source === "replay" ? "replay" : obs.route;
	const source: CapabilitySource = route === "replay" ? "replay" : obs.source;
	const expiresAtMs =
		obs.expiresAtMs !== undefined
			? obs.expiresAtMs
			: source === "learned" && obs.state === "no"
				? obs.observedAtMs + CAPABILITY_LEARNING_TTL_MS
				: null;
	return tx.run(
		`INSERT INTO inference_capability_obs(profile_id,route, model, capability, source, state, param, observed_at_ms, expires_at_ms)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(route, profile_id,model, capability, source) DO UPDATE SET
			state = excluded.state,
			param = excluded.param,
			observed_at_ms = excluded.observed_at_ms,
			expires_at_ms = excluded.expires_at_ms
		WHERE excluded.observed_at_ms >= inference_capability_obs.observed_at_ms`,
		obs.profileId ?? "",
		route,
		obs.model,
		obs.capability,
		source,
		obs.state,
		obs.param ?? null,
		obs.observedAtMs,
		expiresAtMs,
	);
}

function resolveCapabilitiesFromObservations(
	observations: readonly CapabilityObservation[],
	modelSlug: string | undefined,
	nowMs: number,
): ModelCapabilities {
	const result: Record<CapabilityName, CapabilitySetting> = { ...subscriptionCapabilities };
	const bestRank = new Map<
		CapabilityName,
		{ readonly tier: number; readonly exact: number; readonly at: number }
	>();

	for (const obs of observations) {
		// invariant(02-agent-runner-inference-and-harnesses §Subscription inference): replay observations never influence live capability resolution.
		if (obs.route !== "siwc" || obs.source === "replay") continue;
		if (obs.model !== "*" && obs.model !== modelSlug) continue;
		if (!CAPABILITY_NAME_SET.has(obs.capability)) continue;
		const cap = obs.capability as CapabilityName;
		if (cap === "typedDecisions" && obs.source !== "owner") continue;
		if (
			obs.source === "learned" &&
			obs.state === "no" &&
			(obs.observedAtMs <= nowMs - CAPABILITY_LEARNING_TTL_MS ||
				(obs.expiresAtMs !== null && obs.expiresAtMs !== undefined && obs.expiresAtMs <= nowMs))
		) {
			continue;
		}
		if (obs.expiresAtMs !== null && obs.expiresAtMs !== undefined && obs.expiresAtMs <= nowMs) {
			continue;
		}
		const tier = CAPABILITY_SOURCE_PRECEDENCE[obs.source];
		const exact = obs.model === modelSlug ? 1 : 0;
		const current = bestRank.get(cap);
		if (
			!current ||
			tier > current.tier ||
			(tier === current.tier && exact > current.exact) ||
			(tier === current.tier && exact === current.exact && obs.observedAtMs >= current.at)
		) {
			bestRank.set(cap, { tier, exact, at: obs.observedAtMs });
			result[cap] = obs.state;
		}
	}
	return result;
}

function readLiveCapabilityObservations(
	tx: SqlTransaction,
	nowMs: number,
	profileId?: InferenceProfileId,
	model?: string,
): Effect.Effect<readonly CapabilityObservation[], SqlError> {
	return tx
		.all<StoredCapabilityObsRow>(
			`SELECT route, model, capability, source, state, param, observed_at_ms, expires_at_ms
			FROM inference_capability_obs
			WHERE route = 'siwc' AND source <> 'replay'
			AND (profile_id=? OR (profile_id='' AND (capability NOT LIKE 'promptCache%' OR state='no')))
 AND (expires_at_ms IS NULL OR expires_at_ms > ?)
 AND (? IS NULL OR model IN ('*', ?))`,
			profileId ?? "",
			nowMs,
			model ?? null,
			model ?? null,
		)
		.pipe(
			Effect.map((rows) =>
				rows.map((row) => ({
					route: row.route,
					model: row.model,
					capability: row.capability as CapabilityName | "cacheLifetimeMs",
					source: row.source,
					state: row.state,
					...(row.param !== null ? { param: row.param } : {}),
					observedAtMs: row.observed_at_ms,
					expiresAtMs: row.expires_at_ms,
				})),
			),
		);
}

function qualifiedCacheLifetimeMs(
	tx: SqlTransaction,
	route: CatalogueRoute,
	model: string | null,
	nowMs: number,
	profileId?: InferenceProfileId,
): Effect.Effect<number, SqlError> {
	return Effect.gen(function* () {
		if (route === "replay") return DEFAULT_ROUTE_CACHE_LIFETIME_MS;
		const rows = yield* tx.all<{
			readonly model: string;
			readonly capability: string;
			readonly source: CapabilitySource;
			readonly state: CapabilitySetting;
			readonly param: string | null;
			readonly observed_at_ms: number;
			readonly expires_at_ms: number | null;
		}>(
			`SELECT model, capability, source, state, param, observed_at_ms, expires_at_ms
			FROM inference_capability_obs
			WHERE route = 'siwc' AND source IN ('owner', 'probe', 'admission', 'learned')
			AND profile_id=? AND model IN (?, '*')
			AND capability IN ('cacheLifetimeMs', 'promptCacheOptionsTtl12h')`,
			profileId ?? "",
			model ?? "*",
		);
		let bestExplicitMs:
			| { readonly tier: number; readonly exact: number; readonly value: number }
			| undefined;
		let ttl12hQualified:
			| { readonly tier: number; readonly exact: number; readonly enabled: boolean }
			| undefined;
		for (const row of rows) {
			if (row.expires_at_ms !== null && row.expires_at_ms <= nowMs) continue;
			if (
				row.source === "learned" &&
				row.state === "no" &&
				row.observed_at_ms <= nowMs - CAPABILITY_LEARNING_TTL_MS
			) {
				continue;
			}
			const tier = CAPABILITY_SOURCE_PRECEDENCE[row.source];
			const exact = model !== null && row.model === model ? 1 : 0;
			if (
				row.capability === "cacheLifetimeMs" &&
				row.state === "yes" &&
				row.param &&
				/^\d+$/u.test(row.param)
			) {
				const parsed = Number(row.param);
				if (Number.isSafeInteger(parsed) && parsed > 0) {
					if (
						!bestExplicitMs ||
						tier > bestExplicitMs.tier ||
						(tier === bestExplicitMs.tier && exact > bestExplicitMs.exact)
					) {
						bestExplicitMs = { tier, exact, value: parsed };
					}
				}
			}
			if (row.capability === "promptCacheOptionsTtl12h") {
				if (
					!ttl12hQualified ||
					tier > ttl12hQualified.tier ||
					(tier === ttl12hQualified.tier && exact > ttl12hQualified.exact)
				) {
					ttl12hQualified = { tier, exact, enabled: row.state === "yes" };
				}
			}
		}
		if (bestExplicitMs) return bestExplicitMs.value;
		if (ttl12hQualified?.enabled) return EXTENDED_ROUTE_CACHE_LIFETIME_MS;
		return DEFAULT_ROUTE_CACHE_LIFETIME_MS;
	});
}

function saveModelPin(
	tx: SqlTransaction,
	threadId: ThreadId,
	pin: ModelPin,
	lastChange?: PrefixEpochChange,
): Effect.Effect<void, SqlError> {
	return tx.run(
		`INSERT INTO inference_model_pins(
			thread_id, profile_id, provider, model_slug, reasoning_effort, service_tier,
			release, cache_lineage, prefix_epoch, capabilities_json, context_window, pinned_at_ms, last_change_json, selection_json
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(thread_id) DO UPDATE SET
			profile_id = excluded.profile_id,
			provider = excluded.provider,
			model_slug = excluded.model_slug,
			reasoning_effort = excluded.reasoning_effort,
			service_tier = excluded.service_tier,
			release = excluded.release,
			cache_lineage = excluded.cache_lineage,
			prefix_epoch = excluded.prefix_epoch,
			capabilities_json = excluded.capabilities_json,
			context_window = excluded.context_window,
			pinned_at_ms = excluded.pinned_at_ms,
			selection_json = excluded.selection_json,
			last_change_json = COALESCE(excluded.last_change_json, inference_model_pins.last_change_json)`,
		threadId,
		pin.profileId,
		pin.provider,
		pin.modelSlug,
		pin.reasoningEffort,
		pin.serviceTier ?? null,
		pin.release,
		pin.cacheLineage,
		pin.prefixEpoch,
		JSON.stringify(pin.capabilities),
		pin.contextWindow,
		pin.pinnedAtMs,
		lastChange ? JSON.stringify(lastChange) : null,
		pin.selection ? JSON.stringify(pin.selection) : null,
	);
}

function readModelPin(
	tx: SqlTransaction,
	threadId: ThreadId,
): Effect.Effect<Option.Option<ModelPin>, SqlError> {
	return tx
		.get<{
			readonly profile_id: string;
			readonly provider: string;
			readonly model_slug: string;
			readonly reasoning_effort: string;
			readonly service_tier: string | null;
			readonly release: string;
			readonly cache_lineage: string;
			readonly prefix_epoch: number;
			readonly selection_json: string | null;
			readonly capabilities_json: string;
			readonly context_window: number;
			readonly pinned_at_ms: number;
		}>(
			`SELECT profile_id, provider, model_slug, reasoning_effort, service_tier, release,
			cache_lineage, prefix_epoch, capabilities_json, context_window, pinned_at_ms, selection_json
			FROM inference_model_pins WHERE thread_id = ?`,
			threadId,
		)
		.pipe(
			Effect.map(
				Option.map((row): ModelPin => {
					const parsedCaps: unknown = JSON.parse(row.capabilities_json);
					const caps: Record<CapabilityName, CapabilitySetting> = { ...subscriptionCapabilities };
					if (isPlainRecord(parsedCaps)) {
						for (const key of CAPABILITY_NAMES) {
							const v = parsedCaps[key];
							if (v === "yes" || v === "no" || v === "hold" || v === "try") {
								caps[key] = v;
							}
						}
					}
					const provider: ModelProviderKind =
						row.provider === "anthropic" || row.provider === "google" ? row.provider : "openai";
					return {
						...(row.selection_json !== null
							? {
									selection: Schema.decodeUnknownSync(ModelSelectionSchema)(
										JSON.parse(row.selection_json),
									),
								}
							: {}),
						profileId: row.profile_id as InferenceProfileId,
						provider,
						modelSlug: row.model_slug,
						reasoningEffort: parseThinkingLevel(row.reasoning_effort) ?? "high",
						...(row.service_tier !== null ? { serviceTier: row.service_tier } : {}),
						release: row.release,
						cacheLineage: row.cache_lineage,
						prefixEpoch: row.prefix_epoch,
						capabilities: caps,
						contextWindow: row.context_window,
						pinnedAtMs: row.pinned_at_ms,
					};
				}),
			),
		);
}

function transitionModelPinEpoch(
	tx: SqlTransaction,
	threadId: ThreadId,
	current: ModelPin,
	reason: PrefixEpochChange["reason"],
	nowMs: number,
	patch?: Partial<Omit<ModelPin, "prefixEpoch" | "pinnedAtMs">>,
): Effect.Effect<{ readonly pin: ModelPin; readonly change: PrefixEpochChange }, SqlError> {
	return Effect.gen(function* () {
		const nextEpoch = current.prefixEpoch + 1;
		const change: PrefixEpochChange = {
			previousEpoch: current.prefixEpoch,
			nextEpoch,
			reason,
			changedAtMs: nowMs,
		};
		const nextPin: ModelPin = {
			...current,
			...patch,
			prefixEpoch: nextEpoch,
			pinnedAtMs: nowMs,
		};
		yield* saveModelPin(tx, threadId, nextPin, change);
		yield* tx.run(
			`INSERT INTO inference_prefix_epoch_history(thread_id, prefix_epoch, previous_epoch, reason, changed_at_ms)
			VALUES(?, ?, ?, ?, ?)
			ON CONFLICT(thread_id, prefix_epoch) DO UPDATE SET
				previous_epoch = excluded.previous_epoch,
				reason = excluded.reason,
				changed_at_ms = excluded.changed_at_ms`,
			threadId,
			nextEpoch,
			current.prefixEpoch,
			reason,
			nowMs,
		);
		return { pin: nextPin, change };
	});
}

interface AdmissionCapabilityObservation {
	readonly route: "siwc";
	readonly model: string;
	readonly capability: CapabilityName;
	readonly state: "yes" | "no";
	readonly source: "admission";
	readonly param?: string;
}

type AdmissionOutcome =
	| { readonly admission: "ok"; readonly limit: "ok" }
	| { readonly admission: "ok"; readonly limit: "limited"; readonly code: string }
	| { readonly admission: "region_blocked" | "not_eligible" | "app_not_enabled" }
	| { readonly admission: "failed"; readonly code: string };

type AdmissionResult = AdmissionOutcome & {
	readonly catalogue: readonly HudsonModelDescriptor[] | undefined;
	readonly capabilities: readonly AdmissionCapabilityObservation[];
	readonly responseId?: string;
};

interface AdmissionPayload {
	readonly model: string;
	readonly stream: true;
	readonly store: false;
	readonly input: readonly [
		{ readonly role: "developer"; readonly content: "Reply with one word." },
		{ readonly role: "user"; readonly content: "Ready?" },
	];
	readonly tool_choice: "auto";
	readonly include?: readonly ["reasoning.encrypted_content"];
	readonly reasoning?: { readonly effort: ThinkingLevel };
	readonly text?: { readonly verbosity: "low" };
	readonly prompt_cache_key?: string;
}

function buildAdmissionPayload(
	model: Pick<HudsonModelDescriptor, "slug">,
	effort: ThinkingLevel,
	omitted: ReadonlySet<CapabilityName>,
	promptCacheKey = "util:admission",
): AdmissionPayload {
	return {
		model: model.slug,
		stream: true,
		store: false,
		input: [
			{ role: "developer", content: "Reply with one word." },
			{ role: "user", content: "Ready?" },
		],
		tool_choice: "auto",
		...(omitted.has("reasoningEncryptedInclude")
			? {}
			: { include: ["reasoning.encrypted_content"] as const }),
		...(omitted.has("reasoningEffort") ? {} : { reasoning: { effort } }),
		...(omitted.has("textVerbosity") ? {} : { text: { verbosity: "low" as const } }),
		...(omitted.has("promptCacheKey") ? {} : { prompt_cache_key: promptCacheKey }),
	};
}

type AdmissionStreamOutcome =
	| { readonly kind: "completed"; readonly responseId?: string }
	| {
			readonly kind: "error";
			readonly code: string;
			readonly param?: string;
			readonly status?: number;
	  };

function parseAdmissionTerminalEvent(data: string): AdmissionStreamOutcome | undefined {
	let event: unknown;
	try {
		event = JSON.parse(data);
	} catch {
		return undefined;
	}
	if (!isPlainRecord(event)) return undefined;
	switch (event.type) {
		case "response.completed":
			return {
				kind: "completed",
				...(isPlainRecord(event.response) && typeof event.response.id === "string"
					? { responseId: event.response.id }
					: {}),
			};
		case "response.incomplete":
			return { kind: "error", code: "response_incomplete" };
		case "response.failed": {
			const parsed = parseProviderErrorPayload(event.response);
			return parsed.code === "provider_error"
				? { kind: "error", code: "response_failed" }
				: { kind: "error", ...parsed };
		}
		case "error":
			return { kind: "error", ...parseProviderErrorPayload(event) };
		default:
			return undefined;
	}
}

const MAX_ADMISSION_PENDING_BYTES = 1_048_576;

export function readAdmissionStream(response: Response): Effect.Effect<AdmissionStreamOutcome> {
	return Effect.tryPromise({
		try: async (effectSignal) => {
			if (!response.body || effectSignal.aborted) {
				return { kind: "error" as const, code: "stream_lost" };
			}
			const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
			const onAbort = () => {
				void reader.cancel().catch(() => undefined);
			};
			effectSignal.addEventListener("abort", onAbort, { once: true });
			let pending = "";
			let data: string[] = [];
			let dataSize = 0;
			try {
				while (true) {
					if (effectSignal.aborted) {
						return { kind: "error" as const, code: "stream_lost" };
					}
					const chunk = await reader.read();
					if (chunk.done) break;
					pending += chunk.value;
					if (pending.length > MAX_ADMISSION_PENDING_BYTES) {
						return { kind: "error" as const, code: "stream_lost" };
					}
					while (true) {
						const end = pending.search(/[\r\n]/u);
						if (end === -1 || (pending[end] === "\r" && end === pending.length - 1)) break;
						const line = pending.slice(0, end);
						pending = pending.slice(end + (pending.slice(end, end + 2) === "\r\n" ? 2 : 1));
						if (!line) {
							const outcome =
								data.length > 0 ? parseAdmissionTerminalEvent(data.join("\n")) : undefined;
							if (outcome) return outcome;
							data = [];
							dataSize = 0;
						} else if (line.startsWith("data:")) {
							const payloadLine = line.slice(5).replace(/^ /u, "");
							dataSize += payloadLine.length;
							if (dataSize > MAX_ADMISSION_PENDING_BYTES) {
								return { kind: "error" as const, code: "stream_lost" };
							}
							data.push(payloadLine);
						}
					}
				}
				if (data.length > 0) {
					const trailing = parseAdmissionTerminalEvent(data.join("\n"));
					if (trailing) return trailing;
				}
				return { kind: "error" as const, code: "stream_lost" };
			} finally {
				effectSignal.removeEventListener("abort", onAbort);
				await reader.cancel().catch(() => undefined);
				reader.releaseLock();
			}
		},
		catch: () => ({ kind: "error" as const, code: "stream_lost" }),
	}).pipe(Effect.catch((outcome) => Effect.succeed(outcome)));
}

function classifyRejectedAdmission(code: string, status?: number): AdmissionOutcome {
	switch (canonicalProviderCode(code)) {
		case "subscription_sharing_usage_limit_exceeded":
		case "subscription_sharing_workplace_individual_usage_limit_exceeded":
			return { admission: "ok", limit: "limited", code };
		case "subscription_sharing_user_not_eligible":
			return { admission: "not_eligible" };
		case "subscription_sharing_client_not_enabled":
			return { admission: "app_not_enabled" };
		case "chatpass_scope_not_authorized":
		case "chatpass_invalid_authorization_context":
		case "subscription_sharing_route_not_supported":
			return { admission: "failed", code };
		default:
			if (status === 403) return { admission: "region_blocked" };
			return {
				admission: "failed",
				code: code === "provider_error" && status !== undefined ? `http_${status}` : code,
			};
	}
}

interface RunAdmissionOptions {
	readonly http: CatalogueHttpFetch;
	readonly accessToken: string;
	readonly requestId: string;
	readonly userAgent: string;
	readonly baseUrl?: string;
	readonly utilityPreferences?: readonly string[];
	readonly exactModel?: string;
	readonly observeProviderError?: (code: string) => void;
}

const ADMISSION_OFFERED_CAPABILITIES: readonly CapabilityName[] = [
	"zstd",
	"reasoningEncryptedInclude",
	"reasoningEffort",
	"textVerbosity",
	"promptCacheKey",
];

export function runAdmission(options: RunAdmissionOptions): Effect.Effect<AdmissionResult> {
	return Effect.gen(function* () {
		let catalogue: readonly HudsonModelDescriptor[] | undefined;
		const capabilities: AdmissionCapabilityObservation[] = [];
		const makeResult = (outcome: AdmissionOutcome, responseId?: string): AdmissionResult => ({
			...outcome,
			catalogue,
			capabilities,
			...(responseId !== undefined ? { responseId } : {}),
		});

		const headers = subscriptionHeaders(options.accessToken, options.userAgent);
		if (!headers) {
			return makeResult({ admission: "failed", code: "invalid_subscription_token" });
		}

		const fetched = yield* fetchCatalogue({
			http: options.http,
			accessToken: options.accessToken,
			userAgent: options.userAgent,
			...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
		});
		if (fetched.kind === "unavailable") {
			options.observeProviderError?.(fetched.code);
			return makeResult(classifyRejectedAdmission(fetched.code, fetched.status));
		}
		catalogue = fetched.entries;

		const listed = catalogue.filter(eligibleModel);
		const preferences = options.utilityPreferences;
		const model =
			options.exactModel !== undefined
				? listed.find((entry) => entry.slug === options.exactModel)
				: resolveClass(listed, "utility", preferences ? { utility: preferences } : undefined);
		if (!model) {
			return makeResult({ admission: "failed", code: "model_unavailable" });
		}
		const effort = resolveEffort(model, "lowest");
		const omitted = new Set<CapabilityName>();
		const observation = (
			capability: CapabilityName,
			state: "yes" | "no",
			param?: string,
		): AdmissionCapabilityObservation => ({
			route: "siwc",
			model: capability === "zstd" ? "*" : model.slug,
			capability,
			state,
			source: "admission",
			...(param !== undefined ? { param } : {}),
		});

		const responsesUrl = `${options.baseUrl ?? OPENAI_API_RESOURCE}${OPENAI_RESPONSES_PATH}`;
		for (let attempt = 0; attempt <= 4; attempt++) {
			const compressed = !omitted.has("zstd");
			const serialized = JSON.stringify(buildAdmissionPayload(model, effort, omitted));
			const body: BodyInit = compressed
				? Uint8Array.from(zstdCompressSync(Buffer.from(serialized)))
				: serialized;

			const responseOutcome = yield* options
				.http(responsesUrl, {
					method: "POST",
					headers: {
						...headers,
						accept: "text/event-stream",
						"content-type": "application/json",
						"session-id": "util:admission",
						"x-client-request-id":
							attempt > 0 ? `${options.requestId}-${attempt}` : options.requestId,
						...(compressed ? { "content-encoding": "zstd" } : {}),
					},
					body,
					redirect: "error",
				})
				.pipe(
					Effect.timeoutOption(Duration.millis(HEADER_TIMEOUT_MS)),
					Effect.map((opt) =>
						Option.isSome(opt)
							? { ok: true as const, response: opt.value }
							: { ok: false as const, code: "timeout" },
					),
					Effect.catch(() => Effect.succeed({ ok: false as const, code: "network_error" })),
				);

			if (!responseOutcome.ok) {
				return makeResult({ admission: "failed", code: responseOutcome.code });
			}

			const response = responseOutcome.response;
			let outcome: AdmissionStreamOutcome;
			if (response.ok) {
				const streamOpt = yield* readAdmissionStream(response).pipe(
					Effect.timeoutOption(Duration.millis(HEADER_TIMEOUT_MS)),
				);
				outcome = Option.isSome(streamOpt) ? streamOpt.value : { kind: "error", code: "timeout" };
			} else {
				const errText = yield* Effect.tryPromise({
					try: () => response.text(),
					catch: () => "",
				}).pipe(Effect.catch(() => Effect.succeed("")));
				outcome = {
					kind: "error",
					...parseProviderErrorPayload(errText),
					status: response.status,
				};
			}

			if (outcome.kind === "completed") {
				for (const capability of ADMISSION_OFFERED_CAPABILITIES) {
					if (!omitted.has(capability)) {
						capabilities.push(observation(capability, "yes"));
					}
				}
				return makeResult({ admission: "ok", limit: "ok" }, outcome.responseId);
			}

			options.observeProviderError?.(outcome.code);
			if (canonicalProviderCode(outcome.code) !== "subscription_sharing_unsupported_capability") {
				return makeResult(classifyRejectedAdmission(outcome.code, outcome.status));
			}
			const rejected = rejectedCapability(outcome.param);
			if (
				!rejected ||
				!ADMISSION_OFFERED_CAPABILITIES.includes(rejected) ||
				omitted.has(rejected)
			) {
				return makeResult({ admission: "failed", code: "unsupported_capability" });
			}
			capabilities.push(observation(rejected, "no", outcome.param));
			if (attempt === 4) {
				return makeResult({ admission: "failed", code: outcome.code });
			}
			omitted.add(rejected);
		}
		return makeResult({ admission: "failed", code: "unsupported_capability" });
	});
}

export function persistAdmissionResult(
	tx: SqlTransaction,
	profileId: InferenceProfileId,
	result: AdmissionResult,
	nowMs: number,
): Effect.Effect<number | undefined, SqlError> {
	return Effect.gen(function* () {
		const rev = yield* saveCatalogueModels(tx, profileId, result.catalogue, nowMs);
		for (const cap of result.capabilities) {
			yield* saveCapabilityObservation(tx, {
				route: cap.route,
				model: cap.model,
				capability: cap.capability,
				source: "admission",
				state: cap.state,
				...(cap.param !== undefined ? { param: cap.param } : {}),
				observedAtMs: nowMs,
			});
		}
		return rev;
	});
}

interface CatalogueDescribedModel {
	readonly slug: string;
	readonly displayName: string;
	readonly provider: ModelProviderKind;
	readonly modelClass: ModelClass;
	readonly family?: string;
	readonly contextWindow: number;
	readonly efforts: readonly ThinkingLevel[];
	readonly defaultEffort: ThinkingLevel;
	readonly inputModalities: readonly string[];
}

interface CatalogueModelsResult {
	readonly catalogueRev: number;
	readonly status: CatalogueStatus;
	readonly fetchedAtMs: number | null;
	readonly defaultModel: string | null;
	readonly models: readonly CatalogueDescribedModel[];
}

interface CatalogueContextResult {
	readonly catalogueRev: number;
	readonly status: CatalogueStatus;
	readonly models: readonly StoredCatalogueModel[];
	readonly classes: Readonly<Record<ModelClass, string | null>>;
	readonly capabilities: ModelCapabilities;
	readonly modelCapabilities: Readonly<Record<string, ModelCapabilities>>;
	readonly maxInputTokens: number;
	readonly cacheLifetimeMs: number;
	readonly pin?: ModelPin;
}

interface LearnCapabilityInput {
	readonly profileId: InferenceProfileId;
	readonly model: string;
	readonly param: string;
	readonly context?: boolean | RejectedCapabilityContext;
	readonly replay?: boolean;
	readonly threadId?: ThreadId;
}

interface RebindPinInput {
	readonly profileId: InferenceProfileId;
	readonly current: ModelPin;
	readonly cause: "withdrawn" | "model_not_found";
	readonly threadId?: ThreadId;
	readonly modelClass?: ModelClass;
}

type RebindPinResult =
	| {
			readonly kind: "rebound";
			readonly pin: ModelPin;
			readonly change: PrefixEpochChange;
			readonly dropEncryptedReasoning: true;
			readonly notice: { readonly previousModel: string; readonly model: string };
	  }
	| {
			readonly kind: "suspended";
			readonly reason: "auth_required";
			readonly detail: "model_unavailable";
	  };

interface ResolvePinInput extends ModelSelectionRequest {
	readonly profileId: InferenceProfileId;
	readonly threadId: ThreadId;
	readonly cacheLineage: string;
	readonly release: string;
	readonly reasoningEffort?: ThinkingLevel;
}

export interface CatalogueServiceApi {
	readonly capabilitiesForModel: (
		model: string,
		profileId?: InferenceProfileId,
	) => Effect.Effect<ModelCapabilities, SqlError>;
	readonly resolvePin: (
		input: ResolvePinInput,
	) => Effect.Effect<ModelPin, SqlError | InferenceFailure>;
	readonly recordQualification: (
		model: string,
		observation: QualificationProbeObservation,
	) => Effect.Effect<void, SqlError | InferenceFailure>;
	readonly refresh: (profileId: InferenceProfileId) => Effect.Effect<void, SqlError>;
	readonly threadLoaded: (profileId: InferenceProfileId) => Effect.Effect<void, never, Scope.Scope>;
	readonly models: (
		profileId: InferenceProfileId,
	) => Effect.Effect<CatalogueModelsResult, SqlError>;
	readonly context: (
		profileId: InferenceProfileId,
		pin?: ModelPin,
	) => Effect.Effect<CatalogueContextResult, SqlError>;
	readonly learn: (
		input: LearnCapabilityInput,
	) => Effect.Effect<CapabilityName, SqlError | InferenceFailure>;
	readonly recordObservation: (obs: CapabilityObservation) => Effect.Effect<void, SqlError>;
	readonly rebind: (
		input: RebindPinInput,
	) => Effect.Effect<RebindPinResult, SqlError | InferenceFailure>;
	readonly savePin: (
		threadId: ThreadId,
		pin: ModelPin,
		lastChange?: PrefixEpochChange,
	) => Effect.Effect<void, SqlError>;
	readonly readPin: (threadId: ThreadId) => Effect.Effect<Option.Option<ModelPin>, SqlError>;
	readonly advancePinEpoch: (
		threadId: ThreadId,
		reason: PrefixEpochChange["reason"],
		patch?: Partial<Omit<ModelPin, "prefixEpoch" | "pinnedAtMs">>,
	) => Effect.Effect<
		{ readonly pin: ModelPin; readonly change: PrefixEpochChange },
		SqlError | InferenceFailure
	>;
}

export interface CatalogueServiceOptions {
	readonly db: SqlExecutor;
	readonly http: CatalogueHttpFetch;
	readonly userAgent: string;
	readonly baseUrl?: string;
	readonly credential: (
		profileId: InferenceProfileId,
	) => Effect.Effect<{ readonly accessToken: string; readonly baseUrl?: string } | undefined>;
	readonly preferences?: (
		profileId: InferenceProfileId,
	) => Effect.Effect<CataloguePreferences | undefined>;
	readonly onChanged?: (profileId: InferenceProfileId, rev: number) => void;
	readonly onDiagnostic?: (profileId: InferenceProfileId, code: string) => void;
}

interface LoadedTrackerEntry {
	count: number;
	readonly fiber: Fiber.Fiber<void, never>;
}

export function makeCatalogueService(
	options: CatalogueServiceOptions,
): Effect.Effect<CatalogueServiceApi, SqlError, Scope.Scope> {
	return Effect.gen(function* () {
		yield* options.db.transaction((tx) => ensureCatalogueSchema(tx));

		const flightsRef = yield* Ref.make(
			new Map<InferenceProfileId, Deferred.Deferred<void, SqlError>>(),
		);
		const loadedRef = yield* Ref.make(new Map<InferenceProfileId, LoadedTrackerEntry>());

		const fetchAndPersist = (profileId: InferenceProfileId): Effect.Effect<void, SqlError> =>
			Effect.gen(function* () {
				const cred = yield* options.credential(profileId).pipe(
					Effect.catch(() => {
						options.onDiagnostic?.(profileId, "catalogue_credential_unavailable");
						return Effect.succeed(undefined);
					}),
				);
				if (!cred) return;
				const resolvedBaseUrl = cred.baseUrl ?? options.baseUrl;
				const fetched = yield* fetchCatalogue({
					http: options.http,
					accessToken: cred.accessToken,
					userAgent: options.userAgent,
					...(resolvedBaseUrl !== undefined ? { baseUrl: resolvedBaseUrl } : {}),
				});
				const nowMs = yield* Clock.currentTimeMillis;
				const failureReason =
					fetched.kind === "unavailable"
						? fetched.code === "invalid_catalogue" || fetched.code === "catalogue_unavailable"
							? fetched.code
							: "provider_rejected"
						: undefined;
				const changedRev = yield* options.db.transaction((tx) =>
					saveCatalogueModels(
						tx,
						profileId,
						fetched.kind === "catalogue" ? fetched.entries : undefined,
						nowMs,
						failureReason,
					),
				);
				if (fetched.kind === "unavailable") {
					options.onDiagnostic?.(
						profileId,
						fetched.code === "provider_error" && fetched.status !== undefined
							? `http_${fetched.status}`
							: fetched.code,
					);
				}
				if (changedRev !== undefined) {
					options.onChanged?.(profileId, changedRev);
				}
			});

		const refresh = (profileId: InferenceProfileId): Effect.Effect<void, SqlError> =>
			Effect.gen(function* () {
				const freshDeferred = yield* Deferred.make<void, SqlError>();
				type FlightClaim = {
					readonly owner: boolean;
					readonly deferred: Deferred.Deferred<void, SqlError>;
				};
				const outcome: FlightClaim = yield* Ref.modify(
					flightsRef,
					(
						map,
					): readonly [FlightClaim, Map<InferenceProfileId, Deferred.Deferred<void, SqlError>>] => {
						const existing = map.get(profileId);
						if (existing) {
							return [{ owner: false, deferred: existing }, map];
						}
						const next = new Map(map);
						next.set(profileId, freshDeferred);
						return [{ owner: true, deferred: freshDeferred }, next];
					},
				);
				if (!outcome.owner) {
					return yield* Deferred.await(outcome.deferred);
				}
				const exit = yield* Effect.exit(fetchAndPersist(profileId)).pipe(
					Effect.ensuring(
						Ref.update(flightsRef, (map) => {
							const next = new Map(map);
							if (next.get(profileId) === freshDeferred) next.delete(profileId);
							return next;
						}),
					),
				);
				yield* Deferred.done(freshDeferred, exit);
				return yield* exit;
			});

		const threadLoaded = (profileId: InferenceProfileId): Effect.Effect<void, never, Scope.Scope> =>
			Effect.acquireRelease(
				Effect.gen(function* () {
					const existing = yield* Ref.get(loadedRef);
					const current = existing.get(profileId);
					if (current) {
						current.count += 1;
						return;
					}
					const loop = Effect.forever(
						Effect.sleep(Duration.millis(PERIODIC_CATALOGUE_REFRESH_MS)).pipe(
							Effect.flatMap(() =>
								refresh(profileId).pipe(
									Effect.catch(() =>
										Effect.sync(() => {
											options.onDiagnostic?.(profileId, "catalogue_unavailable");
										}),
									),
								),
							),
						),
					);
					const fiber = yield* Effect.forkScoped(loop);
					yield* Ref.update(loadedRef, (map) => {
						const next = new Map(map);
						next.set(profileId, { count: 1, fiber });
						return next;
					});
				}),
				() =>
					Effect.gen(function* () {
						const toInterrupt = yield* Ref.modify(loadedRef, (map) => {
							const entry = map.get(profileId);
							if (!entry) return [undefined, map] as const;
							entry.count -= 1;
							if (entry.count > 0) return [undefined, map] as const;
							const next = new Map(map);
							next.delete(profileId);
							return [entry.fiber, next] as const;
						});
						if (toInterrupt) {
							yield* Fiber.interrupt(toInterrupt);
						}
					}),
			);

		const models = (
			profileId: InferenceProfileId,
		): Effect.Effect<CatalogueModelsResult, SqlError> =>
			Effect.gen(function* () {
				let snapshot = yield* options.db.transaction((tx) => readCatalogueModels(tx, profileId));
				const nowMs = yield* Clock.currentTimeMillis;
				if (snapshot.fetchedAtMs === null || nowMs - snapshot.fetchedAtMs > PICKER_FRESHNESS_MS) {
					yield* refresh(profileId);
					snapshot = yield* options.db.transaction((tx) => readCatalogueModels(tx, profileId));
				}
				const preferences = options.preferences ? yield* options.preferences(profileId) : undefined;
				const eligible = snapshot.models.filter((entry) => eligibleModel(entry));
				const defaultSelected = resolveClass(eligible, "deep", preferences);
				const described: CatalogueDescribedModel[] = eligible.map((entry) => {
					const family = parseModelVersion(entry.slug)?.family;
					return {
						slug: entry.slug,
						displayName: entry.displayName,
						provider: entry.provider,
						modelClass: modelFamilyClass(entry.slug),
						...(family ? { family } : {}),
						contextWindow: entry.contextWindow,
						efforts: entry.reasoningLevels,
						defaultEffort: resolveEffort(entry, "catalogue"),
						inputModalities: entry.inputModalities,
					};
				});
				return {
					catalogueRev: snapshot.rev,
					status: snapshot.status,
					fetchedAtMs: snapshot.fetchedAtMs,
					defaultModel: defaultSelected?.slug ?? null,
					models: described,
				};
			});

		const context = (
			profileId: InferenceProfileId,
			pin?: ModelPin,
		): Effect.Effect<CatalogueContextResult, SqlError> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const preferences = options.preferences ? yield* options.preferences(profileId) : undefined;
				return yield* options.db.transaction((tx) =>
					Effect.gen(function* () {
						const snapshot = yield* readCatalogueModels(tx, profileId);
						const observations = yield* readLiveCapabilityObservations(tx, nowMs, profileId);
						const listed = snapshot.models.filter((entry) => eligibleModel(entry));
						const classes: Record<ModelClass, string | null> = {
							standard: resolveClass(listed, "standard", preferences)?.slug ?? null,
							deep: resolveClass(listed, "deep", preferences)?.slug ?? null,
							utility: resolveClass(listed, "utility", preferences)?.slug ?? null,
						};
						const activeModelSlug = pin?.modelSlug ?? classes.deep ?? undefined;
						const capabilities = resolveCapabilitiesFromObservations(
							observations,
							activeModelSlug,
							nowMs,
						);
						const modelCapabilities: Record<string, ModelCapabilities> = {};
						for (const entry of listed) {
							modelCapabilities[entry.slug] = resolveCapabilitiesFromObservations(
								observations,
								entry.slug,
								nowMs,
							);
						}
						const activeEntry = listed.find((entry) => entry.slug === activeModelSlug);
						const cacheLifetimeMs = yield* qualifiedCacheLifetimeMs(
							tx,
							"siwc",
							activeModelSlug ?? null,
							nowMs,
							profileId,
						);
						return {
							catalogueRev: snapshot.rev,
							status: snapshot.status,
							models: listed,
							classes,
							capabilities,
							modelCapabilities,
							maxInputTokens: modelWindow(activeEntry?.contextWindow, capabilities),
							cacheLifetimeMs,
							...(pin !== undefined ? { pin } : {}),
						};
					}),
				);
			});

		const learn = (
			input: LearnCapabilityInput,
		): Effect.Effect<CapabilityName, SqlError | InferenceFailure> =>
			Effect.gen(function* () {
				const capability = rejectedCapability(input.param, input.context);
				if (!capability) {
					return yield* Effect.fail(
						new InferenceFailure({
							code: "bad_request",
							message: `Unsupported capability parameter: ${input.param}`,
							fatal: false,
							retryOwner: "none",
						}),
					);
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const updatedRev = yield* options.db.transaction((tx) =>
					Effect.gen(function* () {
						const snapshot = yield* readCatalogueModels(tx, input.profileId);
						const found = snapshot.models.some(
							(entry) => entry.slug === input.model && eligibleModel(entry),
						);
						if (!found) {
							return yield* Effect.fail(
								new InferenceFailure({
									code: "model_not_found",
									message: `Model unavailable for profile ${input.profileId}: ${input.model}`,
									fatal: false,
									retryOwner: "runner",
								}),
							);
						}
						if (input.replay) {
							yield* saveCapabilityObservation(tx, {
								route: "replay",
								model: input.model,
								capability,
								source: "replay",
								state: "no",
								param: input.param,
								observedAtMs: nowMs,
								expiresAtMs: null,
							});
							return undefined;
						}
						yield* saveCapabilityObservation(tx, {
							route: "siwc",
							model: input.model,
							capability,
							source: "learned",
							state: "no",
							param: input.param,
							observedAtMs: nowMs,
							expiresAtMs: nowMs + CAPABILITY_LEARNING_TTL_MS,
						});
						const nextRev = snapshot.rev + 1;
						yield* tx.run(
							`INSERT INTO inference_catalogue_state(profile_id, rev, status, fetched_at_ms, failure_reason, updated_at_ms)
							VALUES(?, ?, 'snapshot', NULL, NULL, ?)
							ON CONFLICT(profile_id) DO UPDATE SET rev = inference_catalogue_state.rev + 1, updated_at_ms = excluded.updated_at_ms`,
							input.profileId,
							nextRev,
							nowMs,
						);
						if (input.threadId) {
							const pinOpt = yield* readModelPin(tx, input.threadId);
							if (Option.isSome(pinOpt)) {
								const observations = yield* readLiveCapabilityObservations(
									tx,
									nowMs,
									input.profileId,
								);
								const updatedCaps = resolveCapabilitiesFromObservations(
									observations,
									pinOpt.value.modelSlug,
									nowMs,
								);
								yield* transitionModelPinEpoch(
									tx,
									input.threadId,
									pinOpt.value,
									"capability_learned",
									nowMs,
									{ capabilities: updatedCaps },
								);
							}
						}
						return nextRev;
					}),
				);
				if (updatedRev !== undefined) {
					options.onChanged?.(input.profileId, updatedRev);
				}
				return capability;
			});

		const recordObservation = (obs: CapabilityObservation): Effect.Effect<void, SqlError> =>
			options.db.transaction((tx) => saveCapabilityObservation(tx, obs));

		const recordQualification: CatalogueServiceApi["recordQualification"] = (
			model,
			observation,
		) => {
			const records = observationToRecords(observation);
			if (!model.trim() || model === "*" || records.length === 0) {
				return Effect.fail(
					new InferenceFailure({
						code: "bad_request",
						message: "Qualification requires an exact model and a capability matching the probe",
						fatal: false,
						retryOwner: "none",
					}),
				);
			}
			return options.db.transaction((tx) =>
				Effect.gen(function* () {
					for (const record of records) {
						if (record.capability === undefined) continue;
						yield* saveCapabilityObservation(tx, {
							route: record.provenance === "replay" ? "replay" : "siwc",
							model,
							...(observation.profileId ? { profileId: observation.profileId } : {}),
							capability: record.capability,
							state: record.setting,
							source: record.provenance,
							observedAtMs: record.observedAtMs,
							...(record.expiresAtMs !== undefined ? { expiresAtMs: record.expiresAtMs } : {}),
						});
					}
				}),
			);
		};

		const resolvePin: CatalogueServiceApi["resolvePin"] = (input) =>
			Effect.gen(function* () {
				if (!Schema.is(ModelSelectionRequestSchema)(input))
					return yield* new InferenceFailure({
						code: "bad_request",
						message: "Invalid model family, cost class or fallback policy",
						fatal: false,
						retryOwner: "none",
					});
				const selection = normalizeModelSelection(input);
				const previous = yield* options.db.transaction((tx) => readModelPin(tx, input.threadId));
				if (Option.isNone(previous)) {
					const snapshot = yield* options.db.transaction((tx) =>
						readCatalogueModels(tx, input.profileId),
					);
					const now = yield* Clock.currentTimeMillis;
					if (
						(!selection.allow_fallback && snapshot.status !== "live") ||
						snapshot.fetchedAtMs === null ||
						now - snapshot.fetchedAtMs > PICKER_FRESHNESS_MS
					)
						yield* refresh(input.profileId);
				}
				const preferences = options.preferences
					? yield* options.preferences(input.profileId)
					: undefined;
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* options.db.transaction((tx) =>
					Effect.gen(function* () {
						const existing = yield* readModelPin(tx, input.threadId);
						const requestedEffort = input.reasoningEffort ?? input.reasoning_effort;
						if (Option.isSome(existing)) {
							const pin = existing.value;
							if (
								pin.profileId === input.profileId &&
								pin.selection?.family === selection.family &&
								pin.selection?.cost_class === selection.cost_class &&
								pin.selection.allow_fallback === selection.allow_fallback
							) {
								const nextEffort = requestedEffort
									? resolveEffort(
											{
												slug: pin.modelSlug,
												reasoningLevels: defaultReasoningLevelsForSlug(pin.modelSlug),
												defaultReasoningLevel: defaultReasoningLevelForSlug(pin.modelSlug),
											},
											requestedEffort,
										)
									: pin.reasoningEffort;
								if (
									nextEffort !== pin.reasoningEffort ||
									pin.selection.reasoning_effort !== selection.reasoning_effort
								) {
									const updated: ModelPin = { ...pin, selection, reasoningEffort: nextEffort };
									yield* saveModelPin(tx, input.threadId, updated);
									return updated;
								}
								return pin;
							}
							return yield* new InferenceFailure({
								code: "bad_request",
								message: "Thread already has a different model selection",
								fatal: false,
								retryOwner: "none",
							});
						}
						const snapshot = yield* readCatalogueModels(tx, input.profileId);
						if (
							!selection.allow_fallback &&
							(snapshot.status !== "live" ||
								snapshot.fetchedAtMs === null ||
								nowMs - snapshot.fetchedAtMs > PICKER_FRESHNESS_MS)
						)
							return yield* new InferenceFailure({
								code: "unavailable",
								message: "Strict model placement requires a current subscription catalogue.",
								fatal: false,
								retryOwner: "runner",
							});
						const model = resolveSelectedModel(
							snapshot.models.filter(
								(model) =>
									eligibleModel(model) && (selection.allow_fallback || model.missingFetches === 0),
							),
							selection,
							preferences,
						);
						if (!model)
							return yield* new InferenceFailure({
								code: "model_not_found",
								message: `Model unavailable on target host (family=${selection.family ?? "any"}, cost_class=${selection.cost_class}, allow_fallback=${selection.allow_fallback})`,
								fatal: false,
								retryOwner: "none",
							});
						const observations = yield* readLiveCapabilityObservations(tx, nowMs, input.profileId);
						const capabilities = resolveCapabilitiesFromObservations(
							observations,
							model.slug,
							nowMs,
						);
						const pin: ModelPin = {
							profileId: input.profileId,
							provider: model.provider,
							modelSlug: model.slug,
							selection,
							reasoningEffort: resolveEffort(model, requestedEffort ?? "catalogue"),
							cacheLineage: input.cacheLineage,
							release: input.release,
							prefixEpoch: 1,
							capabilities,
							contextWindow: modelWindow(model.contextWindow, capabilities),
							pinnedAtMs: nowMs,
						};
						yield* saveModelPin(tx, input.threadId, pin);
						return pin;
					}),
				);
			});

		const rebind = (
			input: RebindPinInput,
		): Effect.Effect<RebindPinResult, SqlError | InferenceFailure> =>
			Effect.gen(function* () {
				if (input.current.profileId !== input.profileId) {
					return yield* Effect.fail(
						new InferenceFailure({
							code: "bad_request",
							message: "Catalogue profile mismatch on rebind",
							fatal: true,
							retryOwner: "none",
						}),
					);
				}
				if (input.cause === "model_not_found") {
					yield* refresh(input.profileId);
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const preferences = options.preferences
					? yield* options.preferences(input.profileId)
					: undefined;
				return yield* options.db.transaction((tx) =>
					Effect.gen(function* () {
						const snapshot = yield* readCatalogueModels(tx, input.profileId);
						const observations = yield* readLiveCapabilityObservations(tx, nowMs, input.profileId);
						const candidates = snapshot.models.filter(
							(entry) => entry.slug !== input.current.modelSlug && eligibleModel(entry),
						);
						const wantedClass = input.modelClass ?? modelFamilyClass(input.current.modelSlug);
						const replacement = resolveSelectedModel(
							candidates,
							input.current.selection ?? { cost_class: wantedClass, allow_fallback: true },
							preferences,
						);
						if (!replacement) {
							return {
								kind: "suspended" as const,
								reason: "auth_required" as const,
								detail: "model_unavailable" as const,
							};
						}
						const caps = resolveCapabilitiesFromObservations(observations, replacement.slug, nowMs);
						const nextEffort = resolveEffort(replacement, input.current.reasoningEffort);
						const nextWindow = modelWindow(replacement.contextWindow, caps);
						const change: PrefixEpochChange = {
							previousEpoch: input.current.prefixEpoch,
							nextEpoch: input.current.prefixEpoch + 1,
							reason: "model_rebind",
							changedAtMs: nowMs,
						};
						const nextPin: ModelPin = {
							...input.current,
							modelSlug: replacement.slug,
							provider: replacement.provider,
							reasoningEffort: nextEffort,
							capabilities: caps,
							contextWindow: nextWindow,
							prefixEpoch: change.nextEpoch,
							pinnedAtMs: nowMs,
						};
						if (input.threadId) {
							yield* transitionModelPinEpoch(
								tx,
								input.threadId,
								input.current,
								"model_rebind",
								nowMs,
								{
									modelSlug: replacement.slug,
									provider: replacement.provider,
									reasoningEffort: nextEffort,
									capabilities: caps,
									contextWindow: nextWindow,
								},
							);
						}
						return {
							kind: "rebound" as const,
							pin: nextPin,
							change,
							dropEncryptedReasoning: true as const,
							notice: {
								previousModel: input.current.modelSlug,
								model: replacement.slug,
							},
						};
					}),
				);
			});

		const savePin = (
			threadId: ThreadId,
			pin: ModelPin,
			lastChange?: PrefixEpochChange,
		): Effect.Effect<void, SqlError> =>
			options.db.transaction((tx) => saveModelPin(tx, threadId, pin, lastChange));

		const readPin = (threadId: ThreadId): Effect.Effect<Option.Option<ModelPin>, SqlError> =>
			options.db.transaction((tx) => readModelPin(tx, threadId));

		const advancePinEpoch = (
			threadId: ThreadId,
			reason: PrefixEpochChange["reason"],
			patch?: Partial<Omit<ModelPin, "prefixEpoch" | "pinnedAtMs">>,
		): Effect.Effect<
			{ readonly pin: ModelPin; readonly change: PrefixEpochChange },
			SqlError | InferenceFailure
		> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* options.db.transaction((tx) =>
					Effect.gen(function* () {
						const existing = yield* readModelPin(tx, threadId);
						if (Option.isNone(existing)) {
							return yield* Effect.fail(
								new InferenceFailure({
									code: "bad_request",
									message: `No model pin stored for thread ${threadId}`,
									fatal: false,
									retryOwner: "none",
								}),
							);
						}
						return yield* transitionModelPinEpoch(
							tx,
							threadId,
							existing.value,
							reason,
							nowMs,
							patch,
						);
					}),
				);
			});

		return {
			refresh,
			capabilitiesForModel: (model, profileId) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const observations = yield* options.db.transaction((tx) =>
						readLiveCapabilityObservations(tx, now, profileId, model),
					);
					return resolveCapabilitiesFromObservations(observations, model, now);
				}),
			resolvePin,
			recordQualification,
			threadLoaded,
			models,
			context,
			learn,
			recordObservation,
			rebind,
			savePin,
			readPin,
			advancePinEpoch,
		};
	});
}

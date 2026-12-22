import type {
	ModelProviderKind,
	ModelSelection,
	ThinkingLevel,
} from "@hudson/protocol/harness-models";
import type {
	AccountId,
	HostId,
	InferenceProfileId,
	ProjectId,
	StaffId,
	ThreadId,
} from "@hudson/protocol/ids";
import type { RunRecord } from "@hudson/protocol/model-roles";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type { WireDialectPreset } from "./dialect-registry.ts";
import type { LeftOutMemo } from "./prompt-cache.ts";
import type { InferenceSearchSource } from "./providers/hosted-search.ts";

export const OPENAI_ISSUER = "https://auth.openai.com";
export const OPENAI_PLAN_SCOPE = "chatgpt.tokens.use.direct";

export function isSubscriptionToken(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9._~+/-]+=*$/u.test(value) &&
		!/^(?:sk[-_]|rk[-_]|sess[-_]|AIza|AKIA|ASIA|gh[pousr]_|github_pat_|xox[bpars]-)/iu.test(value)
	);
}

export function hasSubscriptionProvenance(session: { issuer: string; scopes: readonly string[] }) {
	return session.issuer === OPENAI_ISSUER && session.scopes.includes(OPENAI_PLAN_SCOPE);
}

export function isLoopbackInferenceEndpoint(value: string | undefined): boolean {
	if (!value || !URL.canParse(value)) return false;
	const url = new URL(value);
	return (
		(url.protocol === "http:" || url.protocol === "https:") &&
		(url.hostname === "127.0.0.1" || url.hostname === "[::1]") &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash
	);
}

export const OPENAI_API_RESOURCE = "https://api.openai.com/v1";
export const OPENAI_SIWC_SCOPE =
	"openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const OPENAI_RESPONSES_PATH = "/responses";
export const OPENAI_MODELS_PATH = "/models";
export const OPENAI_CALLBACK_PATH = "/auth/callback";
export const OPENAI_CALLBACK_HOST = "127.0.0.1";

export const AMBIENT_API_KEY_EXIT_CODE = 78;
export const RUNNER_MIN_VALIDITY_MS = 60_000;
export const DESIRED_TOKEN_VALIDITY_MS = 600_000;
export const DEFAULT_ROUTE_CACHE_LIFETIME_MS = 1_800_000;
export const EXTENDED_ROUTE_CACHE_LIFETIME_MS = 43_200_000;
export const HEADER_TIMEOUT_MS = 60_000;
export const EVENT_IDLE_TIMEOUT_MS = 300_000;
export const ZSTD_THRESHOLD_BYTES = 262_144;
export const UNCOMPRESSED_REFUSAL_BYTES = 943_718;
export const LEASE_MAX_TTL_MS = 3_600_000;
export const LEASE_RENEW_BEFORE_MS = 720_000;
export const LEASE_RENEW_JITTER_MS = 60_000;
export const LEASE_WATCHDOG_MS = 30_000;
export const PLAN_IDLE_EXPIRY_MS = 120_000;
export const PRIORITY_AGE_MS = 600_000;
export const PICKER_FRESHNESS_MS = 600_000;
export const PERIODIC_CATALOGUE_REFRESH_MS = 21_600_000;
export const CAPABILITY_LEARNING_TTL_MS = 14 * 86_400_000;
export const CONSECUTIVE_ABSENCE_THRESHOLD = 2;
export const LIMIT_PROBE_CONFIRMATION_COUNT = 3;
export const LIMIT_RESET_GRACE_MS = 5_000;
export const LIMIT_BACKOFF_STEPS_MS = [60_000, 120_000, 240_000, 480_000, 900_000] as const;
export const RETRY_5XX_STREAM_MAX_ATTEMPTS = 4;
export const RETRY_RATE_LIMIT_WINDOW_MS = 600_000;
export const RETRY_NETWORK_WINDOW_MS = 600_000;
export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_MAX_BACKOFF_MS = 60_000;
export const RETRY_MAX_RETRY_AFTER_MS = 600_000;

export type RetryBudgetClass = "server_or_stream" | "rate_limit_or_network" | "none";

export interface SplitRetryPolicy {
	readonly budgetClass: RetryBudgetClass;
	readonly maxAttempts?: number;
	readonly windowMs?: number;
	readonly baseDelayMs: number;
	readonly maxBackoffMs: number;
	readonly maxRetryAfterMs: number;
}
export const SPLIT_RETRY_DEFAULTS = Object.freeze({
	serverOrStreamAttempts: RETRY_5XX_STREAM_MAX_ATTEMPTS,
	rateLimitWindowMs: RETRY_RATE_LIMIT_WINDOW_MS,
	networkWindowMs: RETRY_NETWORK_WINDOW_MS,
	baseDelayMs: RETRY_BASE_DELAY_MS,
	maxBackoffMs: RETRY_MAX_BACKOFF_MS,
	maxRetryAfterMs: RETRY_MAX_RETRY_AFTER_MS,
});
export class InferenceConfigError extends Data.TaggedError("InferenceConfigError")<{
	readonly code: "ambient_api_key" | "invalid_config" | "unsupported_provider";
	readonly exitCode?: number;
	readonly message: string;
}> {}
export const CRED_LEASE_DOMAIN = "hudson/cred-lease/v1";
export const SIGN_OUT_TOMBSTONE_DOMAIN = "hudson/profile-tombstone/v1";
export const SANDBOX_CHECKPOINT_DOMAIN = "hudson/sandbox-checkpoint/v1";
export const BACKGROUND_CONSENT_TEXT_VERSION = 1;

export type CapabilitySetting = "yes" | "no" | "hold" | "try";

export const CAPABILITY_NAMES = [
	"additionalTools",
	"topLevelFunctionTools",
	"hostedTools",
	"responsesToolSearch",
	"programmaticToolCalling",
	"configurationUpdate",
	"previousResponseId",
	"systemRoleItems",
	"serviceTier",
	"nativeCompaction",
	"background",
	"promptCacheKey",
	"promptCacheOptionsTtl",
	"promptCacheOptionsTtl12h",
	"promptCacheNestedTtl",
	"promptCacheNestedTtl12h",
	"promptCacheOptionsExplicit",
	"promptCacheOptionsPrewarm",
	"promptCacheDiagnostics",
	"reasoningEncryptedInclude",
	"reasoningEffort",
	"parallelToolCalls",
	"reasoningSummary",
	"reasoningContext",
	"textVerbosity",
	"textFormatStrict",
	"customGrammarTools",
	"toolChoiceNone",
	"toolChoiceAllowedTools",
	"asyncTools",
	"imageInput",
	"fileInput",
	"audioInput",
	"videoInput",
	"filesApi",
	"zstd",
	"webSocket",
	"webSocketSteer",
	"typedDecisions",
] as const;

export type CapabilityName = (typeof CAPABILITY_NAMES)[number];
export type ModelCapabilities = Readonly<Record<CapabilityName, CapabilitySetting>>;

export class CredentialError extends Data.TaggedError("CredentialError")<{
	readonly code:
		| "unauthenticated"
		| "invalid_grant"
		| "revoked"
		| "expired"
		| "scope_denied"
		| "generation_stale"
		| "frozen"
		| "transient"
		| "rate_limited"
		| "storage_failed"
		| "aborted";
	readonly message: string;
	readonly retryAtMs?: number;
	readonly detail?: string;
}> {}

export class SignInError extends Data.TaggedError("SignInError")<{
	readonly code:
		| "attempt_busy"
		| "invalid_state"
		| "invalid_callback"
		| "invalid_token"
		| "invalid_grant"
		| "discovery_failed"
		| "exchange_failed"
		| "web_unsupported"
		| "cancelled"
		| "expired"
		| "interrupted"
		| "storage_failed";
	readonly message: string;
}> {}

export class SessionStoreError extends Data.TaggedError("SessionStoreError")<{
	readonly code:
		| "not_found"
		| "corrupt"
		| "permission_denied"
		| "lock_held"
		| "generation_conflict"
		| "quarantined"
		| "io_failed";
	readonly message: string;
	readonly path?: string;
}> {}

export class LeaseError extends Data.TaggedError("LeaseError")<{
	readonly code:
		| "unauthorized"
		| "revoked"
		| "expired"
		| "generation_stale"
		| "ttl_exceeded"
		| "seal_failed"
		| "open_failed"
		| "admission_denied"
		| "storage_failed";
	readonly message: string;
}> {}

export class GovernorError extends Data.TaggedError("GovernorError")<{
	readonly code:
		| "consent_required"
		| "budget_exceeded"
		| "profile_limited"
		| "profile_unavailable"
		| "preempted"
		| "closed"
		| "invalid_request";
	readonly message: string;
	readonly retryAtMs?: number;
	readonly scope?: string;
}> {}

export class TransportError extends Data.TaggedError("TransportError")<{
	readonly code:
		| "origin_forbidden"
		| "redirect_forbidden"
		| "payload_too_large"
		| "header_timeout"
		| "idle_timeout"
		| "proxy_large_503"
		| "network_error"
		| "websocket_closed"
		| "websocket_prefix_mismatch"
		| "aborted";
	readonly status?: number;
	readonly message: string;
	readonly retryAfterMs?: number;
	readonly uploadUnfinished?: boolean;
	readonly uploadHandedOverBytes?: number;
}> {}

export class SseParseError extends Data.TaggedError("SseParseError")<{
	readonly code:
		| "malformed_frame"
		| "missing_terminal"
		| "idle_timeout"
		| "frame_too_large"
		| "invalid_utf8"
		| "aborted";
	readonly message: string;
}> {}

export class InferenceSuspend extends Data.TaggedError("InferenceSuspend")<{
	readonly reason:
		| "rate_limited"
		| "plan_limited"
		| "unavailable"
		| "auth_required"
		| "budget_paused";
	readonly retryAtMs?: number;
	readonly message: string;
	readonly profileId?: InferenceProfileId;
	readonly prefixEpoch?: number;
	readonly retryOwner: "governor" | "runner" | "owner";
}> {}

export class InferenceRetryDeferred extends Data.TaggedError("InferenceRetryDeferred")<{
	readonly reason:
		| "transient_http"
		| "proxy_large_503"
		| "stream_lost"
		| "empty_reasoning_burst"
		| "reasoning_rejected"
		| "capability_rejected"
		| "websocket_fallback"
		| "context_overflow";
	readonly retryAfterMs: number;
	readonly message: string;
	readonly rejectedParam?: string;
	readonly rejectedCapability?: CapabilityName;
	readonly prefixEpoch?: number;
	readonly reboundModel?: string;
	readonly partialDiscarded: boolean;
	readonly retryOwner: "runner" | "compaction";
}> {}

export class InferenceFailure extends Data.TaggedError("InferenceFailure")<{
	readonly code:
		| "unavailable"
		| "bad_request"
		| "invalid_schema"
		| "context_overflow"
		| "model_not_found"
		| "repetition_detected"
		| "provider_error"
		| "aborted"
		| "replay_mismatch";
	readonly status?: number;
	readonly message: string;
	readonly prefixEpoch?: number;
	readonly fatal: boolean;
	readonly retryOwner: "none" | "runner";
}> {}

export class ReplayError extends Data.TaggedError("ReplayError")<{
	readonly code:
		| "manifest_invalid"
		| "digest_mismatch"
		| "request_mismatch"
		| "cassette_exhausted"
		| "live_disallowed";
	readonly message: string;
}> {}

export class UtilityError extends Data.TaggedError("UtilityError")<{
	readonly code:
		| "consent_required"
		| "invalid_output"
		| "incomplete_stop"
		| "schema_mismatch"
		| "provider_failed";
	readonly message: string;
}> {}

export class DecisionError extends Data.TaggedError("DecisionError")<{
	readonly code:
		| "invalid_question_count"
		| "duplicate_question_name"
		| "invalid_input"
		| "typed_port_unavailable"
		| "utility_failed";
	readonly message: string;
}> {}

export type InferenceProviderError =
	| InferenceConfigError
	| CredentialError
	| TransportError
	| SseParseError
	| InferenceSuspend
	| InferenceRetryDeferred
	| InferenceFailure
	| ReplayError;

export interface RunnerBinding {
	readonly hostId: HostId;
	readonly threadId: ThreadId;
	readonly profileId: InferenceProfileId;
	readonly placementEpoch: number;
	readonly role: string;
	readonly projectId?: ProjectId;
	readonly staffId?: StaffId;
}

export interface TokenRequest {
	readonly binding: RunnerBinding;
	readonly minValidityMs?: number;
	readonly rejectedTokenId?: string;
	readonly purpose?: "turn" | "compaction" | "utility" | "catalogue" | "admission";
}

export interface TokenGrant {
	readonly accessToken: Redacted.Redacted<string>;
	readonly tokenId: string;
	readonly expiresAtMs: number;
	readonly generation: number;
	readonly shortGrant: boolean;
	readonly profileId: InferenceProfileId;
}

export interface RunnerCredentials {
	readonly token: (request: TokenRequest) => Effect.Effect<TokenGrant, CredentialError>;
}

export interface HudsonModelDescriptor {
	readonly slug: string;
	readonly displayName: string;
	readonly provider: ModelProviderKind;
	readonly visibility: "list" | "hidden" | "deprecated";
	readonly supportedInApi: boolean;
	readonly contextWindow: number;
	readonly inputModalities: readonly string[];
	readonly reasoningLevels: readonly ThinkingLevel[];
	readonly defaultReasoningLevel: ThinkingLevel;
	readonly position: number;
	readonly raw?: Record<string, unknown>;
}

export interface ModelPin {
	readonly selection?: ModelSelection;
	readonly profileId: InferenceProfileId;
	readonly provider: ModelProviderKind;
	readonly modelSlug: string;
	readonly reasoningEffort: ThinkingLevel;
	readonly serviceTier?: string;
	readonly release: string;
	readonly cacheLineage: string;
	readonly prefixEpoch: number;
	readonly capabilities: ModelCapabilities;
	readonly contextWindow: number;
	readonly pinnedAtMs: number;
}

export interface PrefixEpochChange {
	readonly previousEpoch: number;
	readonly nextEpoch: number;
	readonly reason:
		| "reasoning_rejected"
		| "capability_learned"
		| "model_rebind"
		| "compaction"
		| "reset";
	readonly changedAtMs: number;
}

export type InferenceContentPart =
	| { readonly type: "text"; readonly text: string }
	| {
			readonly type: "image";
			readonly mediaType: string;
			readonly dataBase64?: string;
			readonly url?: string;
			readonly detail?: "auto" | "low" | "high" | "original";
	  }
	| {
			readonly type: "video";
			readonly mediaType: string;
			readonly dataBase64?: string;
			readonly url?: string;
			readonly byteLength?: number;
	  }
	| {
			readonly type: "tool_call";
			readonly callId: string;
			readonly name: string;
			readonly argumentsJson: string;
			readonly toolKind?: "function" | "custom";
			readonly thoughtSignature?: string;
			readonly signature?: string;
	  }
	| {
			readonly type: "tool_result";
			readonly callId: string;
			readonly name: string;
			readonly output: string;
			readonly isError?: boolean;
			readonly toolKind?: "function" | "custom";
	  }
	| {
			readonly type: "reasoning";
			readonly summary?: string;
			readonly encryptedContent?: string;
			readonly epoch?: number;
			readonly source?: string;
			readonly signature?: string;
			readonly reasoningDetails?: readonly Record<string, unknown>[];
	  }
	| {
			readonly type: "native_step";
			readonly step: Record<string, unknown>;
			readonly dialect?: string;
	  };

export interface InferenceMessage {
	readonly role: "system" | "developer" | "user" | "assistant" | "tool";
	readonly content: string | readonly InferenceContentPart[];
	readonly name?: string;
	readonly callId?: string;
	readonly cacheControl?: {
		readonly type: "ephemeral";
		readonly ttl?: "30m" | "12h";
	};
}

export interface InferenceToolDefinition {
	readonly kind: "function" | "custom" | "hosted";
	readonly name: string;
	readonly description: string;
	readonly parameters?: Record<string, unknown>;
	readonly strict?: boolean;
	readonly grammar?: string;
	readonly hostedType?: string;
	readonly hostedOptions?: Readonly<Record<string, string>>;
	readonly additional?: boolean;
}

interface InferenceTextFormat {
	readonly type: "text" | "json_object" | "json_schema";
	readonly name?: string;
	readonly schema?: Record<string, unknown>;
	readonly strict?: boolean;
}

export interface InferenceRequest {
	readonly requestId: string;
	readonly sessionId?: string;
	readonly model: string;
	readonly provider: ModelProviderKind;
	readonly instructions?: string;
	readonly messages: readonly InferenceMessage[];
	readonly tools?: readonly InferenceToolDefinition[];
	readonly toolChoice?:
		| "auto"
		| "none"
		| "required"
		| { readonly type: "function"; readonly name: string }
		| { readonly type: "allowed_tools"; readonly tools: readonly string[] };
	readonly reasoningEffort?: ThinkingLevel;
	readonly reasoningSummary?: "auto" | "concise" | "detailed";
	readonly includeEncryptedReasoning?: boolean;
	readonly textVerbosity?: "low" | "medium" | "high";
	readonly textFormat?: InferenceTextFormat;
	readonly parallelToolCalls?: boolean;
	readonly maxOutputTokens?: number;
	readonly promptCacheKey?: string;
	readonly promptCacheTtl?: "30m" | "12h";
	readonly serviceTier?: string;
	readonly previousResponseId?: string;
	readonly prefixEpoch?: number;
	readonly capabilities?: Partial<ModelCapabilities>;
	readonly purpose?: "turn" | "compaction" | "utility" | "admission";
	readonly dialect?: WireDialectPreset;
	readonly baseUrl?: string;
	readonly leftOut?: LeftOutMemo;
	readonly omitImages?: boolean;
	readonly streamOptions?: { readonly includeUsage?: boolean };
	readonly geminiApiMode?: "generate_content" | "interactions";
	readonly previousInteractionId?: string;
	readonly zeroDataRetention?: boolean;
	readonly skipThoughtSignatureValidator?: boolean;
	readonly signal?: AbortSignal;
	readonly layoutPayload?: (payload: Record<string, unknown>) => Record<string, unknown>;
}

export interface UsageMeasurement {
	readonly inputTokens: number | null;
	readonly outputTokens: number | null;
	readonly cachedTokens: number | null;
	readonly reasoningTokens: number | null;
	readonly totalTokens: number | null;
	readonly estimatedPlanCredits: number | null;
	readonly rateVersion?: string;
	readonly replay: boolean;
}

export type StopReason =
	| "stop"
	| "tool_calls"
	| "length"
	| "content_filter"
	| "incomplete"
	| "aborted"
	| "error";

export interface InferenceRequestFrame {
	readonly byteLength: number;
	readonly sectionDigests: Readonly<Record<string, string>>;
	readonly itemDigests: readonly string[];
}

export type InferenceStreamEvent =
	| { readonly _tag: "ResponseStarted"; readonly responseId: string; readonly model: string }
	| { readonly _tag: "TextDelta"; readonly delta: string; readonly outputIndex: number }
	| { readonly _tag: "ReasoningDelta"; readonly delta: string; readonly outputIndex: number }
	| {
			readonly _tag: "ReasoningEncrypted";
			readonly encryptedContent: string;
			readonly outputIndex: number;
	  }
	| {
			readonly _tag: "ToolCallStart";
			readonly callId: string;
			readonly name: string;
			readonly outputIndex: number;
			readonly toolKind?: "function" | "custom";
	  }
	| {
			readonly _tag: "ToolCallArgumentsDelta";
			readonly callId: string;
			readonly delta: string;
			readonly outputIndex: number;
	  }
	| {
			readonly _tag: "ToolCallDone";
			readonly callId: string;
			readonly name: string;
			readonly argumentsJson: string;
			readonly outputIndex: number;
			readonly toolKind?: "function" | "custom";
	  }
	| {
			readonly _tag: "ResponseCompleted";
			readonly requestFrame?: InferenceRequestFrame;
			readonly responseId: string;
			readonly model: string;
			readonly stopReason: StopReason;
			readonly usage: UsageMeasurement;
			readonly response: InferenceResponse;
	  };

export interface InferenceResponse {
	readonly responseId: string;
	readonly model: string;
	readonly provider: ModelProviderKind;
	readonly stopReason: StopReason;
	readonly text: string;
	readonly reasoningSummary?: string;
	readonly encryptedReasoning?: readonly string[];
	readonly toolCalls: readonly {
		readonly callId: string;
		readonly name: string;
		readonly argumentsJson: string;
		readonly toolKind?: "function" | "custom";
		readonly thoughtSignature?: string;
		readonly signature?: string;
	}[];
	readonly thoughtSignatures?: Readonly<Record<string, string>>;
	readonly sources?: readonly InferenceSearchSource[];
	readonly leftOut?: LeftOutMemo;
	readonly nativeSteps?: readonly Record<string, unknown>[];
	readonly interactionId?: string;
	readonly reasoningDetails?: readonly Record<string, unknown>[];
	readonly pictures?: readonly string[];
	readonly usage: UsageMeasurement;
	readonly serviceTier?: string;
	readonly run?: RunRecord;
	readonly prefixEpoch?: number;
	readonly reboundFrom?: string;
}

export interface InferenceProviderService {
	readonly provider: ModelProviderKind;
	readonly stream: (
		request: InferenceRequest,
	) => Stream.Stream<InferenceStreamEvent, InferenceProviderError>;
	readonly complete: (
		request: InferenceRequest,
	) => Effect.Effect<InferenceResponse, InferenceProviderError>;
	readonly waitForHold?: (input: {
		readonly reason: "auth_required" | "budget" | "usage_limit";
		readonly detail?: "background_consent";
	}) => Effect.Effect<{ readonly held: boolean; readonly consent?: "missing" | "granted" }>;
}

export class InferenceProvider extends Context.Service<
	InferenceProvider,
	InferenceProviderService
>()("@hudson/inference/InferenceProvider") {}

export type WorkPriorityClass =
	| "interactive"
	| "principal"
	| "background"
	| "compaction"
	| "utility";

export interface PlanLeaseRequest {
	readonly requestId: string;
	readonly profileId: InferenceProfileId;
	readonly priority: WorkPriorityClass;
	readonly threadId?: ThreadId;
	readonly projectId?: ProjectId;
	readonly staffId?: StaffId;
	readonly chiefId?: string;
	readonly accountId?: AccountId;
	readonly runId?: string;
	readonly nestedParentLeaseId?: string;
	readonly backgroundConsentVersion?: number;
}

export interface PlanLease {
	readonly leaseId: string;
	readonly profileId: InferenceProfileId;
	readonly priority: WorkPriorityClass;
	readonly acquiredAtMs: number;
	readonly attemptGeneration?: number;
	readonly preempted: () => Effect.Effect<boolean>;
	readonly markActiveRequest: (active: boolean) => Effect.Effect<void>;
	readonly release: Effect.Effect<void>;
}

export interface PlanGovernorService {
	readonly acquireLease: (
		request: PlanLeaseRequest,
	) => Effect.Effect<PlanLease, GovernorError, Scope.Scope>;
	readonly recordLimitSignal: (signal: {
		readonly profileId: InferenceProfileId;
		readonly kind: "rate_limited" | "plan_limited" | "unavailable" | "recovered";
		readonly retryAfterMs?: number;
		readonly resetAtMs?: number;
		readonly utilization?: number;
		readonly velocity?: number;
		readonly generation?: number;
		readonly attemptGeneration?: number;
	}) => Effect.Effect<void>;
	readonly profileState: (profileId: InferenceProfileId) => Effect.Effect<{
		readonly phase: "ok" | "limited" | "probing" | "unavailable";
		readonly retryAtMs?: number;
		readonly generation?: number;
		readonly probeDue?: boolean;
		readonly activeCount: number;
		readonly queuedCount: number;
	}>;
}

export class PlanGovernor extends Context.Service<PlanGovernor, PlanGovernorService>()(
	"@hudson/inference/PlanGovernor",
) {}

export interface UsageAttemptBegin {
	readonly settlementKey: string;
	readonly rootSettlementKey?: string;
	readonly threadId?: ThreadId;
	readonly projectId?: ProjectId;
	readonly staffId?: StaffId;
	readonly runId?: string;
	readonly hostId: HostId;
	readonly profileId: InferenceProfileId;
	readonly provider: ModelProviderKind;
	readonly modelSlug: string;
	readonly prefixEpoch: number;
	readonly route: string;
	readonly trigger: "turn" | "compaction" | "utility" | "admission" | "wake";
	readonly replay: boolean;
}

export interface UsageAttemptFinish {
	readonly settlementKey: string;
	readonly outcome: "completed" | "incomplete" | "failed" | "interrupted";
	readonly usage: UsageMeasurement;
	readonly cacheHitObserved?: boolean;
	readonly cacheBreakReason?: string;
}

export interface UsageLedgerService {
	readonly beginAttempt: (input: UsageAttemptBegin) => Effect.Effect<{ readonly seq: number }>;
	readonly finishAttempt: (input: UsageAttemptFinish) => Effect.Effect<void>;
	readonly recoverUnfinished: () => Effect.Effect<number>;
	readonly acknowledgeSeq: (seq: number) => Effect.Effect<number>;
	readonly highestAckedSeq: () => Effect.Effect<number>;
	readonly queryTotals: (filter?: {
		readonly profileId?: InferenceProfileId;
		readonly projectId?: ProjectId;
		readonly threadId?: ThreadId;
		readonly sinceMs?: number;
	}) => Effect.Effect<{
		readonly attempts: number;
		readonly inputTokens: number;
		readonly outputTokens: number;
		readonly cachedTokens: number;
		readonly reasoningTokens: number;
		readonly unknownCount: number;
		readonly estimatedPlanCredits: number;
	}>;
}

export function hasAmbientApiKey(
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	// invariant(02-agent-runner-inference-and-harnesses §Credential boundary): even an empty OPENAI_API_KEY env entry must be rejected at startup.
	return Object.hasOwn(env, "OPENAI_API_KEY") && env.OPENAI_API_KEY !== undefined;
}

export function assertNoAmbientApiKey(
	env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<void, InferenceConfigError> {
	return Effect.suspend(() => {
		if (hasAmbientApiKey(env)) {
			return Effect.fail(
				new InferenceConfigError({
					code: "ambient_api_key",
					exitCode: AMBIENT_API_KEY_EXIT_CODE,
					message:
						"Ambient OPENAI_API_KEY environment variable is forbidden; Hudson uses ChatGPT subscription sign-in only",
				}),
			);
		}
		return Effect.void;
	});
}

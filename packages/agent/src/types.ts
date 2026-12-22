import type {
	InferenceMessage,
	InferenceToolDefinition,
	ModelCapabilities,
} from "@hudson/inference/types";
import type { EffectReplay } from "@hudson/policy/effect";
import type { CompactionRole, ThinkingLevel } from "@hudson/protocol/harness-models";
import type {
	ConversationId,
	HostId,
	InteractionId,
	ProjectId,
	ThreadId,
} from "@hudson/protocol/ids";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export const PROMPT_SECTION_ORDER = [
	"hudson.overlay",
	"hudson.base",
	"hudson.kind",
	"hudson.role",
	"hudson.capabilities",
	"hudson.skills",
	"hudson.memory",
	"hudson.context",
	"codemode",
] as const;

export type PromptSectionKey = (typeof PROMPT_SECTION_ORDER)[number];

export const DEVELOPER_CONTEXT_ROLES = [
	"thread",
	"environment",
	"directory",
	"workspace",
	"policy",
	"mode",
	"channel",
] as const;

export const USER_CONTEXT_ROLES = ["instructions", "charter", "memory", "persona"] as const;

export const CONTEXT_ROLE_ORDER = [...DEVELOPER_CONTEXT_ROLES, ...USER_CONTEXT_ROLES] as const;

export type DeveloperContextRole = (typeof DEVELOPER_CONTEXT_ROLES)[number];
export type UserContextRole = (typeof USER_CONTEXT_ROLES)[number];
export type ContextRole = (typeof CONTEXT_ROLE_ORDER)[number];

export const CORE_TOOL_NAMES = [
	"exec_command",
	"write_stdin",
	"apply_patch",
	"read",
	"grep",
	"tool_search",
	"load_skill",
	"update_plan",
	"request_user_input",
	"await",
	"spawn_agent",
	"send_input",
	"close_agent",
] as const;

export type CoreToolName = (typeof CORE_TOOL_NAMES)[number];

export const ALL_FIXED_TOOL_NAMES = [
	"exec_command",
	"write_stdin",
	"grep",
	"read",
	"view_image",
	"apply_patch",
	"await",
	"update_plan",
	"request_user_input",
	"submit_plan",
	"send_input",
	"close_agent",
	"spawn_agent",
	"access_set",
	"preauth_set",
	"rules_set",
	"action_run",
	"action_stop",
	"action_logs",
	"code_intel",
	"workspace_handoff",
	"workspace_status",
	"workspace_diff",
	"publish",
	"change_request_read",
	"change_request_comment",
	"change_request_update",
	"change_request_merge",
	"workspace_sync",
	"watch_change_request",
	"history_search",
	"history_read",
	"context_checkpoint",
	"list_files",
	"compare_paths",
	"call_tool",
	"tool_search",
	"load_skill",
	"html_render",
	"ui_render",
	"suggest_replies",
	"browser_pay",
	"browser_login",
	"browser_code",
	"browser_sessions",
	"browser_close",
	"browser_execute",
	"browser_navigate",
	"browser_snapshot",
	"browser_click",
	"browser_fill",
	"browser_type",
	"browser_press",
	"browser_select",
	"browser_hover",
	"browser_drag",
	"browser_scroll",
	"browser_wait_for",
	"browser_dialog",
	"browser_upload",
	"browser_eval",
	"browser_screenshot",
	"browser_screenshot_diff",
	"browser_pdf",
	"browser_network",
	"browser_console",
	"browser_recording",
	"browser_emulate",
	"browser_webmcp",
	"browser_tabs",
	"browser_status",
	"browser_settings",
	"browser_demonstrate",
	"browser",
	"browser_handoff",
	"browser_extract",
	"server_auth",
	"server_add",
	"server_remove",
	"secrets_request",
	"secrets_list",
	"web_fetch",
	"web_search",
	"web_structured",
	"website_build",
	"website_publish",
	"website_run",
	"website_jobs",
	"website_cancel",
	"website_reconcile",
	"website_search",
	"fixture_echo",
	"fixture_revision",
] as const;

export type FixedToolName = (typeof ALL_FIXED_TOOL_NAMES)[number];

export const BUILTIN_NAMESPACE_PRIORITY = [
	"history",
	"files",
	"web",
	"browser",
	"computer",
	"website",
	"source_control",
	"skills",
	"connectors",
	"settings",
	"secrets",
	"events",
	"time",
	"channel",
	"threads",
	"commerce",
	"project",
	"team",
	"memory",
	"host",
] as const;

export const BUNDLED_SKILL_NAMES = [
	"hudson-guide",
	"hudson-spaces",
	"browser-commands",
	"personal-cards-and-briefings",
	"booking-and-travel",
	"shopping-and-compare",
	"personal-goals-and-tracking",
	"forget-and-privacy",
	"self-awareness",
	"deliverable-verification",
	"wide-research",
	"team-composition",
	"skill-creator",
] as const;

export type BundledSkillName = (typeof BUNDLED_SKILL_NAMES)[number];

export const OVERLAY_MAX_WORDS = 150;
export const BASE_MAX_WORDS = 1_400;
export const KIND_MAX_WORDS = 900;
export const MANAGER_WAKE_MAX_WORDS = 450;
export const ROLE_REPORTING_MAX_WORDS = 800;
export const HANDBOOK_MAX_WORDS = 800;
export const CAPABILITY_CATALOGUE_MAX_BYTES = 4_096;
export const SKILL_CATALOGUE_MAX_TOKENS = 10_000;
export const SKILL_CATALOGUE_WINDOW_FRACTION = 0.02;
export const SKILL_CATALOGUE_FULL_LIST_THRESHOLD = 60;
export const REPO_INSTRUCTION_FILE_MAX_BYTES = 32_768;
export const REPO_INSTRUCTION_TOTAL_MAX_CHARS = 64_000;
export const TOOL_SCHEMA_MAX_BYTES = 5_000;
export const TOOL_SIGNATURE_MAX_CHARS = 300;
export const RESIDENT_DECLARATIONS_MAX_TOKENS = 6_500;
export const ORDINARY_RESIDENT_TOOL_LIMIT = 20;
export const DISCOVERED_TOOLS_MAX_FUNCTIONS = 64;
export const DISCOVERED_TOOLS_MAX_TOKENS = 40_000;
export const INLINE_DEFAULT_TOKENS = 8_000;
export const ROUND_INLINE_BUDGET_TOKENS = 30_000;
export const TOOL_OUTPUT_MAX_BYTES = 1_048_576;
export const TOOL_OUTPUT_MAX_LINES = 20_000;
export const MAX_INLINE_IMAGES = 4;
export const CODEMODE_DEFAULT_OUTPUT_TOKENS = 8_000;
export const CODEMODE_MAX_OUTPUT_ITEMS = 64;
export const CODEMODE_MAX_TIMEOUT_MS = 2_147_483_647;
export const CHECKPOINT_MAX_ATTEMPTS = 5;
export const OVERFLOW_REDUCTION_FRACTIONS = [1, 0.85, 0.7, 0.5, 0.35] as const;
export const SKILL_MAX_FILES = 20_000;
export const SKILL_MAX_EXTRACTED_BYTES = 524_288_000;
export const SKILL_MAX_DOWNLOAD_BYTES = 104_857_600;

export type AgentKind =
	| "thread"
	| "staff"
	| "manager"
	| "chief"
	| "errand"
	| "helper"
	| "ops"
	| "mission";
export type ToolReplayClass = EffectReplay;

export class PromptError extends Data.TaggedError("PromptError")<{
	readonly code:
		| "invalid_template"
		| "word_cap_exceeded"
		| "contradiction_detected"
		| "unregistered_kind"
		| "duplicate_kind"
		| "role_disallowed"
		| "catalogue_overflow"
		| "missing_epoch"
		| "invalid_asset";
	readonly message: string;
}> {}

export class ContextError extends Data.TaggedError("ContextError")<{
	readonly code:
		| "invalid_path"
		| "outside_access_root"
		| "symlink_forbidden"
		| "io_failed"
		| "epoch_conflict"
		| "invalid_layout";
	readonly message: string;
}> {}

export class CompactionError extends Data.TaggedError("CompactionError")<{
	readonly code:
		| "no_cut"
		| "invalid_summary"
		| "exhausted"
		| "head_changed"
		| "placement_refused"
		| "storage_failed";
	readonly message: string;
}> {}

export class CheckpointOverflowError extends Data.TaggedError("CheckpointOverflowError")<{
	readonly attempt: number;
	readonly fraction: number;
	readonly message: string;
}> {}

export class CheckpointRecoveryRequiredError extends Data.TaggedError(
	"CheckpointRecoveryRequiredError",
)<{
	readonly effectKey: string;
	readonly message: string;
}> {}

export class SkillError extends Data.TaggedError("SkillError")<{
	readonly code:
		| "not_found"
		| "invalid_path"
		| "invalid_frontmatter"
		| "invalid_sidecar"
		| "digest_mismatch"
		| "unavailable"
		| "cas_conflict"
		| "validation_failed"
		| "io_failed";
	readonly message: string;
}> {}

export class SkillInstallLimitError extends Data.TaggedError("SkillInstallLimitError")<{
	readonly bound: "files" | "extracted_bytes" | "download_bytes";
	readonly actual: number;
	readonly maximum: number;
	readonly message: string;
}> {}

export class ToolRegistryError extends Data.TaggedError("ToolRegistryError")<{
	readonly code:
		| "duplicate_tool"
		| "tool_not_found"
		| "unauthorized_tool"
		| "schema_too_large"
		| "signature_too_long"
		| "budget_exceeded"
		| "invalid_arguments"
		| "version_conflict"
		| "install_failed";
	readonly toolName?: string;
	readonly message: string;
}> {}

export class ToolExecutionError extends Data.TaggedError("ToolExecutionError")<{
	readonly code:
		| "invalid_arguments"
		| "denied"
		| "unavailable"
		| "timeout"
		| "aborted"
		| "failed"
		| "reattach_lost";
	readonly toolName: string;
	readonly message: string;
	readonly partialOutput?: string;
}> {}

export class CodeModeError extends Data.TaggedError("CodeModeError")<{
	readonly code:
		| "invalid_pragma"
		| "empty_source"
		| "syntax_error"
		| "runtime_error"
		| "timeout"
		| "interrupted"
		| "worker_failed"
		| "output_overflow";
	readonly message: string;
}> {}

export class ImageProcessorError extends Data.TaggedError("ImageProcessorError")<{
	readonly code:
		| "unsupported_format"
		| "decode_failed"
		| "encode_failed"
		| "too_large"
		| "invalid_dimensions";
	readonly message: string;
}> {}

export class ScmError extends Data.TaggedError("ScmError")<{
	readonly code:
		| "not_a_repo"
		| "dirty_worktree"
		| "outside_checkout"
		| "git_internals_forbidden"
		| "tree_mismatch"
		| "review_required"
		| "command_failed";
	readonly message: string;
}> {}

export interface PromptSection {
	readonly key: PromptSectionKey;
	readonly text: string;
	readonly sha256: string;
}

export interface PromptPin {
	readonly release: string;
	readonly id: string;
	readonly epoch: number;
	readonly effort: ThinkingLevel;
	readonly mount: readonly string[];
	readonly sections: readonly PromptSection[];
	readonly digest: string;
	readonly baseDigest: string;
}

export interface PrivateInputProvenance {
	readonly version: 2;
	readonly audience: "public" | "workspace" | "owner" | "sealed" | "unknown";
	readonly privateRead: boolean;
	readonly standing: boolean;
	readonly accountRecord?: boolean;
	readonly sourceLabels?: readonly string[];
}

export interface ContextFragment {
	readonly kind: ContextRole;
	readonly role: "developer" | "user";
	readonly rev: number;
	readonly replaces?: number;
	readonly hash: string;
	readonly value: string;
	readonly moved?: boolean;
	readonly provenance?: PrivateInputProvenance;
}

export interface ToolPolicyMetadata {
	readonly replay: ToolReplayClass;
	readonly untrusted?: boolean;
	readonly readOnly?: boolean;
	readonly namespace: string;
	readonly tags?: readonly string[];
	readonly summary?: string;
	readonly signature?: string;
	readonly deferred?: boolean;
	readonly requiredCapabilities?: readonly (keyof ModelCapabilities)[];
}

export interface ToolExecutionContext {
	readonly threadId: ThreadId;
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly callId: string;
	readonly parentCallId?: string;
	readonly hostId: HostId;
	readonly projectId?: ProjectId;
	readonly cwd: string;
	readonly inlineTokenBudget: number;
	readonly effectKey?: string;
	readonly isRecovery?: boolean;
	readonly publishPartialOutput?: (chunk: string) => Effect.Effect<void>;
	readonly signal?: AbortSignal;
	readonly canCallTool?: boolean;
	readonly deferredTools?: readonly RegisteredTool[];
	readonly resumed?: {
		readonly interactionId: InteractionId;
		readonly resolution: Record<string, unknown>;
		readonly payload: Record<string, unknown>;
	};
}

export interface ToolOutputBlock {
	readonly type: "text" | "image" | "blob_ref";
	readonly text?: string;
	readonly mediaType?: string;
	readonly dataBase64?: string;
	readonly blobSha256?: string;
	readonly bytes?: number;
	readonly name?: string;
}

export interface ToolExecutionResult {
	readonly content: readonly ToolOutputBlock[];
	readonly fullText?: string;
	readonly isError?: boolean;
	readonly structured?: Record<string, unknown>;
	readonly truncated?: boolean;
	readonly omittedBytes?: number;
	readonly omittedLines?: number;
	readonly savedRef?: string;
	readonly provenance?: PrivateInputProvenance;
	readonly details?: Record<string, unknown>;
	readonly park?: {
		readonly interactionId: InteractionId;
		readonly payload: Record<string, unknown>;
	};
}

export interface RegisteredTool {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	readonly strict?: boolean;
	readonly grammar?: string;
	readonly kind?: "function" | "custom" | "hosted";
	readonly policy: ToolPolicyMetadata;
	readonly resolveReplay?: (args: Record<string, unknown>) => ToolReplayClass;
	readonly execute: (
		args: Record<string, unknown>,
		ctx: ToolExecutionContext,
	) => Effect.Effect<ToolExecutionResult, ToolExecutionError>;
}

export interface ToolRegistryService {
	readonly epoch: () => Effect.Effect<number>;
	readonly listAll: () => Effect.Effect<readonly RegisteredTool[]>;
	readonly listExposed: (options?: {
		readonly residentNames?: readonly string[];
		readonly loadedNames?: readonly string[];
		readonly allowedFilter?: (tool: RegisteredTool) => boolean;
	}) => Effect.Effect<readonly InferenceToolDefinition[]>;
	readonly get: (name: string) => Effect.Effect<RegisteredTool | undefined>;
	readonly declarationDigest: (
		definitions: readonly InferenceToolDefinition[],
	) => Effect.Effect<string>;
	readonly invoke: (
		name: string,
		args: Record<string, unknown>,
		ctx: ToolExecutionContext,
	) => Effect.Effect<ToolExecutionResult, ToolRegistryError | ToolExecutionError>;
}

export class ToolRegistry extends Context.Service<ToolRegistry, ToolRegistryService>()(
	"@hudson/agent/ToolRegistry",
) {}

export interface SkillFrontmatter {
	readonly name: string;
	readonly description: string;
	readonly license?: string;
	readonly compatibility?: string;
	readonly metadata?: Record<string, unknown>;
	readonly allowedTools?: readonly string[];
}

export interface SkillSidecar {
	readonly version?: 1;
	readonly displayName?: string;
	readonly summary?: string;
	readonly icon?: string;
	readonly roles?: readonly string[];
	readonly requires?: {
		readonly tools?: readonly string[];
		readonly mcp?: readonly string[];
		readonly bins?: readonly string[];
		readonly platforms?: readonly string[];
		readonly network?: readonly string[];
	};
	readonly implicit?: boolean;
	readonly userInvocable?: boolean;
	readonly category?: string;
	readonly tags?: readonly string[];
}

export type SkillScope = "thread" | "role" | "project" | "owner" | "bundled" | "workspace" | "mcp";

export interface SkillRecord {
	readonly name: string;
	readonly revision: string;
	readonly scope: SkillScope;
	readonly origin: string;
	readonly frontmatter: SkillFrontmatter;
	readonly sidecar?: SkillSidecar;
	readonly body: string;
	readonly files: readonly string[];
	readonly diagnostics: readonly string[];
	readonly loads30d?: number;
}

export interface SkillCatalogService {
	readonly listVisible: (options?: {
		readonly role?: string;
		readonly platform?: string;
		readonly availableTools?: ReadonlySet<string>;
		readonly includeNonImplicit?: boolean;
	}) => Effect.Effect<readonly SkillRecord[], SkillError>;
	readonly load: (request: {
		readonly name: string;
		readonly pinnedRevision?: string;
		readonly file?: string;
		readonly offset?: number;
		readonly maxBytes?: number;
		readonly argsText?: string;
	}) => Effect.Effect<
		{
			readonly name: string;
			readonly revision: string;
			readonly scope: SkillScope;
			readonly origin: string;
			readonly file: string;
			readonly offset: number;
			readonly endOffset: number;
			readonly text: string;
			readonly truncated: boolean;
		},
		SkillError
	>;
}

export class SkillCatalog extends Context.Service<SkillCatalog, SkillCatalogService>()(
	"@hudson/agent/SkillCatalog",
) {}

export interface CodeModePragma {
	readonly maxOutputTokens: number;
	readonly timeoutMs?: number;
	readonly yieldTimeMs?: number;
}

export interface CodeModeNestedCall {
	readonly callId: string;
	readonly toolName: string;
	readonly args: Record<string, unknown>;
	readonly wait: boolean;
}

export interface CodeModeRunRequest {
	readonly runId: string;
	readonly source: string;
	readonly boundArgs?: Record<string, unknown>;
	readonly seed?: number;
	readonly deadlineMs?: number;
	readonly maxOutputTokens?: number;
	readonly allowedTools: readonly string[];
	readonly invokeTool: (
		call: CodeModeNestedCall,
	) => Effect.Effect<ToolExecutionResult, ToolExecutionError>;
	readonly signal?: AbortSignal;
}

export interface CodeModeRunResult {
	readonly output: string;
	readonly fullOutput?: string;
	readonly returnValue?: unknown;
	readonly nestedCalls: readonly {
		readonly callId: string;
		readonly toolName: string;
		readonly settled: boolean;
		readonly isError: boolean;
	}[];
	readonly yieldUnsupportedNotice?: boolean;
	readonly truncated: boolean;
	readonly maxOutputTokens: number;
}

export interface CodeModeRuntimeService {
	readonly execute: (
		request: CodeModeRunRequest,
	) => Effect.Effect<CodeModeRunResult, CodeModeError, Scope.Scope>;
	readonly isWorkerLoaded: () => Effect.Effect<boolean>;
	readonly recycleIdle: () => Effect.Effect<void>;
}

export class CodeModeRuntime extends Context.Service<CodeModeRuntime, CodeModeRuntimeService>()(
	"@hudson/agent/CodeModeRuntime",
) {}

export interface ImageFitRequest {
	readonly bytes: Uint8Array;
	readonly mediaType?: string;
	readonly maxWidth?: number;
	readonly maxHeight?: number;
	readonly maxBytes?: number;
	readonly preferFormat?: "png" | "jpeg" | "webp";
}

export interface ImageFitResult {
	readonly bytes: Uint8Array;
	readonly mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
	readonly width: number;
	readonly height: number;
	readonly resized: boolean;
	readonly originalBytes: number;
}

export interface ImageProcessorService {
	readonly inspect: (
		bytes: Uint8Array,
	) => Effect.Effect<
		{ readonly mediaType: string; readonly width: number; readonly height: number },
		ImageProcessorError
	>;
	readonly fit: (request: ImageFitRequest) => Effect.Effect<ImageFitResult, ImageProcessorError>;
	readonly isPhotonLoaded: () => Effect.Effect<boolean>;
}

export class ImageProcessor extends Context.Service<ImageProcessor, ImageProcessorService>()(
	"@hudson/agent/ImageProcessor",
) {}

export interface CompactionCut {
	readonly firstKeptIndex: number;
	readonly firstKeptEntryId: number;
	readonly droppedMessages: readonly InferenceMessage[];
	readonly keptMessages: readonly InferenceMessage[];
	readonly tailHint: string;
}

export interface CompactionControllerService {
	readonly selectCut: (input: {
		readonly role: CompactionRole;
		readonly messages: readonly {
			readonly entryId: number;
			readonly message: InferenceMessage;
			readonly estimatedTokens: number;
		}[];
		readonly zstdConfirmed: boolean;
		readonly modelWindow?: number;
	}) => Effect.Effect<CompactionCut | undefined, CompactionError>;
	readonly buildCheckpointRequest: (input: {
		readonly role: CompactionRole;
		readonly tailHint: string;
		readonly ownerInstructions?: string;
	}) => string;
}

export class CompactionController extends Context.Service<
	CompactionController,
	CompactionControllerService
>()("@hudson/agent/CompactionController") {}

import type {
	CapabilityCatalogueInput,
	SkillCatalogueInput,
	SkillCatalogueItem,
} from "@hudson/agent/catalogues";
import type { ContextSnapshots, PromptRoleInput } from "@hudson/agent/prompts";
import type {
	AgentKind,
	CompactionControllerService,
	ToolRegistryService,
} from "@hudson/agent/types";
import type {
	InferenceMessage,
	InferenceProviderError,
	InferenceProviderService,
	InferenceResponse,
} from "@hudson/inference/types";
import { SourceSpan } from "@hudson/protocol/executive";
import type { ThinkingLevel } from "@hudson/protocol/harness-models";
import type { ConversationId, ThreadId } from "@hudson/protocol/ids";
import type { PartialUiView } from "@hudson/shared/ui-spec-stream";
import type {
	BusyBeforeBeginError,
	CommitOutcomeUnknownError,
	FenceSupersededError,
	StoreError,
} from "@hudson/store/errors";
import type { ThreadJournalService } from "@hudson/store/journal";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HookRegistry } from "../hooks.ts";
import type { ToolRunnerService, ToolRunOutcome } from "../tool-runner.ts";
import type { RunnerError, RunOutcomeKind, StreamObserverEvent } from "../types.ts";

export const LIVE_DOCUMENT_KIND = "hudson.live";
export const TURN_TASK_KIND = "hudson.turn";
export const TOOL_TASK_KIND = "hudson.tool";
export const TURN_DEFINITION_VERSION = 1;
export const DEFAULT_MAX_TURNS = 32;
export const DEFAULT_MAX_RETRIES = 3;

export interface TurnTaskInput {
	readonly conversationId: ConversationId;
	readonly firstEntryId?: number;
	readonly initialSubmissionId?: number;
	readonly model?: string;
	readonly thinkingLevel?: ThinkingLevel;
	readonly instructions?: string;
	readonly maxTurns?: number;
	readonly targetRunRef?: string;
	readonly compact?: CompactionTrigger;
}

type CompactionTrigger = "manual" | "refresh" | "idle";

export interface TurnRunMemo {
	readonly turnsExecuted: number;
	readonly firstEntryId?: number;
	readonly answerEntryId?: number;
	readonly outcome?: RunOutcomeKind;
	readonly reason?: string;
	readonly handoffText?: string;
	readonly lastResponseId?: string;
	readonly partialAttemptCounter?: number;
}

type AttestDreamContext = (
	task: number,
	readEpoch: number,
	spans: readonly (typeof SourceSpan.Type)[],
	assignment?: { pass: string; cursor: number },
) => Effect.Effect<boolean>;

type PromptPublication = (input: {
	partial?: boolean;
	token: string;
	readEpoch: number;
	activatedMs: number;
	release: boolean;
}) => Effect.Effect<boolean>;

export type ReadPromptSources = (
	spans: readonly (typeof SourceSpan.Type)[],
) => Effect.Effect<typeof import("@hudson/protocol/executive").PromptSourceMask.Type>;

export type PromptProvenance = {
	readonly epoch: number;
	readonly spans: readonly (typeof SourceSpan.Type)[];
};

export const Provenance = Schema.Struct({ epoch: Schema.Int, spans: Schema.Array(SourceSpan) });

export interface LivePartialDocumentPayload {
	readonly v: 1;
	readonly taskId: number;
	readonly attempt: number;
	readonly model: string;
	readonly text: string;
	readonly reasoning: string;
	readonly updatedMs: number;
	readonly promptProvenance?: PromptProvenance;
}

export interface TurnLiveDeltaUpdate {
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly streaming: boolean;
	readonly retrying: boolean;
	readonly compacting: boolean;
	readonly activeToolCount: number;
	readonly partialText: string;
	readonly partialThinking: string;
	readonly partialViews?: readonly PartialUiView[];
	readonly lastOutcome?: RunOutcomeKind;
}

export interface TurnExecutionResult {
	readonly taskId: number;
	readonly status: "completed" | "parked" | "sleeping" | "aborted" | "failed";
	readonly turnsExecuted: number;
	readonly outcome?: RunOutcomeKind;
	readonly answerEntryId?: number;
	readonly nextTurnTaskId?: number;
}

export type PromptAuthorityPorts = Pick<
	TurnSchedulerDependencies,
	| "attestDreamContext"
	| "promptPublication"
	| "promptSources"
	| "admitModelTurn"
	| "forgetWatermark"
	| "renderEnvironment"
>;

export interface TurnSchedulerDependencies {
	readonly journal: ThreadJournalService;
	readonly provider: InferenceProviderService;
	readonly tools: ToolRegistryService;
	readonly toolRunner: ToolRunnerService;
	readonly hooks: HookRegistry;
	readonly threadId: ThreadId;
	readonly defaultModel?: string;
	readonly defaultThinkingLevel?: ThinkingLevel;
	readonly turnDefaults?: () => { readonly model?: string; readonly thinkingLevel?: ThinkingLevel };
	readonly instructions?: string;
	readonly release?: string;
	readonly agentKind?: AgentKind;
	readonly contextWindow?: number;
	readonly zstdConfirmed?: boolean;
	readonly promptRole?: PromptRoleInput;
	readonly promptCapabilities?: CapabilityCatalogueInput;
	readonly promptSkills?: SkillCatalogueInput | readonly SkillCatalogueItem[];
	readonly promptMemory?: { readonly text: string };
	readonly attestDreamContext?: AttestDreamContext;
	readonly promptPublication?: PromptPublication;
	readonly promptSources?: ReadPromptSources;
	readonly admitModelTurn?: () => Effect.Effect<boolean>;
	readonly forgetWatermark?: () => Effect.Effect<number>;
	readonly promptContext?: ContextSnapshots;
	readonly renderEnvironment?: (nowMs: number) => string;
	readonly promptCodeMode?: string;
	readonly isCodeModeEnabled?: () => boolean;
	readonly enabledOverlays?: Readonly<Partial<Record<"utility" | "vision" | "reasoning", boolean>>>;
	readonly compactionController?: CompactionControllerService;
	readonly compactMessages?: (input: {
		readonly messages: readonly InferenceMessage[];
		readonly cutCount: number;
		readonly summaryTranscript: string;
	}) => Effect.Effect<string, RunnerError>;
	readonly maxTurns?: number;
	readonly maxRetries?: number;
	readonly livePartialFlushChars?: number;
	readonly livePartialFlushMs?: number;
	readonly pollResponse?: (
		handle: string,
	) => Effect.Effect<
		| { readonly status: "pending"; readonly pollAfterMs?: number }
		| { readonly status: "completed"; readonly response: InferenceResponse },
		InferenceProviderError
	>;
	readonly onStreamEvent?: (event: StreamObserverEvent) => Effect.Effect<void>;
	readonly onLiveUpdate?: (update: TurnLiveDeltaUpdate) => Effect.Effect<void>;
	readonly executeToolSlot?: (
		toolTaskId: number,
		callId: string,
	) => Effect.Effect<ToolRunOutcome, RunnerError>;
	readonly readAttachmentBlob?: (
		sha256: string,
		maxBytes: number,
	) => Effect.Effect<{ readonly bytes: Uint8Array; readonly totalBytes: number } | undefined>;
}

export interface TurnSchedulerService {
	readonly stepTurnTask: (taskId: number) => Effect.Effect<TurnExecutionResult, RunnerError>;
	readonly recoverCommittedLivePartial: (
		conversationId: ConversationId,
		taskId: number,
	) => Effect.Effect<
		{ readonly recovered: boolean; readonly partialEntryId?: number },
		RunnerError
	>;
}

export interface TurnSchedulerContext {
	readonly deps: TurnSchedulerDependencies;
	readonly defaultMaxTurns: number;
	readonly defaultMaxRetries: number;
	readonly flushChars: number;
	readonly flushMs: number;
	readonly emitLive: (update: TurnLiveDeltaUpdate) => Effect.Effect<void>;
}

export type JournalCommitFailure =
	| StoreError
	| BusyBeforeBeginError
	| FenceSupersededError
	| CommitOutcomeUnknownError;

export const PrefixTool = Schema.Struct({
	kind: Schema.Literals(["function", "custom", "hosted"]),
	name: Schema.String,
	description: Schema.String,
	parameters: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	strict: Schema.optionalKey(Schema.Boolean),
	grammar: Schema.optionalKey(Schema.String),
	hostedType: Schema.optionalKey(Schema.String),
	additional: Schema.optionalKey(Schema.Boolean),
});

const ContextSnapshot = Schema.Struct({ rev: Schema.Int, text: Schema.String });

export const EpochPrefix = Schema.Struct({
	prefix_epoch: Schema.Int,
	host_id: Schema.String,
	placement_epoch: Schema.optionalKey(Schema.Int),
	audience_digest: Schema.optionalKey(Schema.String),
	tools: Schema.Array(PrefixTool),
	environment: Schema.optionalKey(ContextSnapshot),
	memory: Schema.optionalKey(ContextSnapshot),
	memoryMap: Schema.optionalKey(Schema.String),
});

export const HardCheckpoint = Schema.Struct({
	cut_entry_id: Schema.Int,
	checkpoint_text: Schema.String,
	envelope: Schema.String,
	written_at_iso: Schema.String,
	memory_map_revision: Schema.Union([Schema.Int, Schema.String, Schema.Null]),
	prefix_epoch: Schema.Int,
});

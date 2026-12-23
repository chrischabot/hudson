import type { AgentKind, ToolExecutionResult, ToolReplayClass } from "@hudson/agent/types";
import type {
	InferenceRequest,
	InferenceResponse,
	InferenceStreamEvent,
	UsageMeasurement,
} from "@hudson/inference/types";
import type { DeltaBatch } from "@hudson/protocol/delta";
import type {
	ExternalHarnessKind,
	HarnessKind,
	ThinkingLevel,
} from "@hudson/protocol/harness-models";
import type {
	ConversationId,
	HostId,
	InferenceProfileId,
	InteractionId,
	ProjectId,
	ThreadId,
} from "@hudson/protocol/ids";
import type { PartialUiView } from "@hudson/shared/ui-spec-stream";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export type RunnerMode = "work" | "view" | "maintenance";

export type TurnPhase =
	| "prepare"
	| "request"
	| "retry"
	| "poll"
	| "tools"
	| "afterTools"
	| "finish"
	| "drain"
	| "yield";

export type RunUnansweredReason =
	| "model_error"
	| "no_model"
	| "aborted"
	| "reset"
	| "faulted"
	| "orphaned"
	| "interrupted"
	| "restart_limit"
	| "nothing_to_answer"
	| "turn_limit";

export type RunOutcomeKind = "done" | RunUnansweredReason;

export type CrashCutStage =
	| "beforeRequest"
	| "earlyStream"
	| "midStream"
	| "afterResponse"
	| "beforeTool"
	| "unsafeExecute"
	| "safeExecute"
	| "afterUnsafeTool"
	| "afterSafeTool"
	| "afterTools";

export const LIVE_PARTIAL_FLUSH_CHARS = 4_096;
export const LIVE_PARTIAL_FLUSH_MS = 40;
export const MAX_HANDOFF_CAPSULE_BYTES = 24_000;
export const HANDOFF_PLAN_BYTES = 4_000;
export const HANDOFF_TODOS_BYTES = 2_000;
export const HANDOFF_ENTRY_BYTES = 4_000;
export const MCP_BRIDGE_TASK_TTL_MS = 300_000;
export const MCP_BRIDGE_TASK_POLL_MS = 500;
export const MCP_BRIDGE_TASK_CAP = 64;
export const MCP_BRIDGE_LEDGER_CAP = 256;
export const EXTERNAL_TOOL_OUTPUT_SPILL_BYTES = 32_768;
export const EXTERNAL_INLINE_IMAGE_MAX_BYTES = 262_144;
export const EXTERNAL_HTML_MAX_BYTES = 2 * 1024 * 1024;
export const EXTERNAL_UI_SPEC_MAX_BYTES = 512 * 1024;
export const EXTERNAL_NESTED_LIVE_CAP = 1_000;

export class RunnerError extends Data.TaggedError("RunnerError")<{
	readonly code:
		| "invalid_boot"
		| "ambient_api_key"
		| "fence_lost"
		| "busy"
		| "closed"
		| "stale_target"
		| "wrong_target"
		| "already_placed"
		| "invalid_phase"
		| "hook_failed"
		| "mount_conflict"
		| "rewind_refused"
		| "fork_refused"
		| "handoff_blocked"
		| "storage_failed"
		| "aborted";
	readonly message: string;
	readonly exitCode?: number;
}> {}

export class DriverFault extends Data.TaggedError("DriverFault")<{
	readonly harness: ExternalHarnessKind;
	readonly code:
		| "overage_blocked"
		| "auth_required"
		| "quota_exceeded"
		| "cli_crashed"
		| "sandbox_unavailable"
		| "unsupported_operation"
		| "protocol_error"
		| "aborted";
	readonly recoverable: boolean;
	readonly cta?: string;
	readonly message: string;
}> {}

export class SandboxProxyError extends Data.TaggedError("SandboxProxyError")<{
	readonly code:
		| "auth_failed"
		| "version_mismatch"
		| "disconnected"
		| "frame_error"
		| "window_exceeded"
		| "timeout"
		| "command_failed"
		| "aborted";
	readonly message: string;
}> {}

export interface TurnPrepareCheckpoint {
	readonly phase: "prepare";
	readonly attempt: number;
	readonly compacted?: boolean;
	readonly overflow?: boolean;
	readonly threshold?: boolean;
}

export interface TurnRequestCheckpoint {
	readonly phase: "request";
	readonly attempt: number;
	readonly compacted?: boolean;
	readonly overflow?: boolean;
	readonly model: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly cutoffEntryId: number;
	readonly streamOptions?: Record<string, unknown>;
}

export interface TurnRetryCheckpoint {
	readonly admissionHold?: boolean;
	readonly inferenceHold?: "auth_required" | "budget" | "usage_limit";
	readonly phase: "retry";
	readonly attempt: number;
	readonly compacted?: boolean;
	readonly overflow?: boolean;
	readonly untilMs: number;
	readonly pollHandle?: string;
}

export interface TurnPollCheckpoint {
	readonly phase: "poll";
	readonly attempt: number;
	readonly compacted?: boolean;
	readonly model: string;
	readonly thinkingLevel?: ThinkingLevel;
	readonly cutoffEntryId: number;
	readonly handle: string;
	readonly pollAtMs: number;
}

export interface TurnToolSlot {
	readonly callId: string;
	readonly name: string;
	readonly argumentsJson: string;
	readonly toolKind?: "function" | "custom";
	readonly taskId?: number;
	readonly status: "pending" | "running" | "parked" | "completed" | "failed" | "interrupted";
	readonly replayClass: ToolReplayClass;
	readonly resultEntryId?: number;
}

export interface TurnToolsCheckpoint {
	readonly phase: "tools";
	readonly assistantEntryId: number;
	readonly toolTaskIds: readonly number[];
	readonly pendingCallIds: readonly string[];
	readonly slots: readonly TurnToolSlot[];
}

export interface TurnAfterToolsCheckpoint {
	readonly phase: "afterTools";
	readonly assistantEntryId: number;
	readonly completedCallIds: readonly string[];
	readonly hookTaskIds: readonly number[];
}

export interface TurnFinishCheckpoint {
	readonly phase: "finish";
	readonly answerEntryId?: number;
	readonly outcome: RunOutcomeKind;
	readonly reason?: string;
}

export interface TurnDrainCheckpoint {
	readonly phase: "drain";
	readonly answerEntryId?: number;
	readonly hookTaskIds: readonly number[];
}

export interface TurnYieldCheckpoint {
	readonly phase: "yield";
	readonly answerEntryId: number;
	readonly hookTaskIds: readonly number[];
}

export type TurnCheckpoint =
	| TurnPrepareCheckpoint
	| TurnRequestCheckpoint
	| TurnRetryCheckpoint
	| TurnPollCheckpoint
	| TurnToolsCheckpoint
	| TurnAfterToolsCheckpoint
	| TurnFinishCheckpoint
	| TurnDrainCheckpoint
	| TurnYieldCheckpoint;

export interface ToolTaskCheckpoint {
	readonly callId: string;
	readonly parentCallId?: string;
	readonly toolName: string;
	readonly toolKind?: "function" | "custom";
	readonly roundSize?: number;
	readonly finalArgs: Record<string, unknown>;
	readonly replayClass: ToolReplayClass;
	readonly intentCommitted: boolean;
	readonly publishedPartialOutput?: string;
	readonly interactionId?: InteractionId;
	readonly nestedCallIds?: readonly string[];
	readonly resultEntryId?: number;
}

export interface SubmissionEnvelope {
	readonly requestId: string;
	readonly conversationId?: ConversationId;
	readonly kind: "input" | "steer" | "follow_up" | "passive_write" | "continue" | "wake";
	readonly text: string;
	readonly whenBusy?: "steer" | "follow_up";
	readonly onAbort?: "withdraw" | "keep";
	readonly sender?: {
		readonly kind: "owner_device" | "channel" | "service" | "agent" | "timer";
		readonly id: string;
		readonly humanVerified?: boolean;
		readonly mission?: string;
	};
	readonly targetRunRef?: string;
	readonly attachments?: readonly {
		readonly sha256: string;
		readonly mediaType: string;
		readonly name?: string;
		readonly bytes?: number;
	}[];
	readonly data?: Record<string, unknown>;
}

export interface DeliveryResult {
	readonly requestId: string;
	readonly submissionId?: number;
	readonly placed?: "run" | "steer" | "follow_up" | "held" | "closed" | "duplicate" | "rejected";
	readonly duplicate: boolean;
	readonly entryId?: number;
	readonly reviewId?: string;
	readonly refusalCode?: "stale_target" | "wrong_target" | "closed" | "invalid_input";
}

export interface HookBeforeRequestInput {
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly request: InferenceRequest;
}

export interface HookAfterResponseInput {
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly response: InferenceResponse;
}

export interface HookBeforeToolInput {
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly callId: string;
	readonly toolName: string;
	readonly args: Record<string, unknown>;
	readonly replayClass: ToolReplayClass;
	readonly memo?: Record<string, unknown>;
}

export type HookBeforeToolVerdict =
	| { readonly action: "run"; readonly memo?: Record<string, unknown> }
	| {
			readonly action: "park";
			readonly interactionId: InteractionId;
			readonly payload: Record<string, unknown>;
			readonly memo?: Record<string, unknown>;
	  }
	| { readonly action: "deny"; readonly reason: string; readonly memo?: Record<string, unknown> };

export interface HookAfterToolInput {
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly callId: string;
	readonly toolName: string;
	readonly replayClass: ToolReplayClass;
	readonly result: ToolExecutionResult;
}

export interface HookAfterToolsInput {
	readonly conversationId: ConversationId;
	readonly taskId: number;
	readonly assistantEntryId: number;
	readonly completedCallIds: readonly string[];
}

export interface RunnerHooks {
	readonly beforeRequest?: (
		input: HookBeforeRequestInput,
	) => Effect.Effect<InferenceRequest, RunnerError>;
	readonly afterResponse?: (input: HookAfterResponseInput) => Effect.Effect<void, RunnerError>;
	readonly beforeTool?: (
		input: HookBeforeToolInput,
	) => Effect.Effect<HookBeforeToolVerdict, RunnerError>;
	readonly afterTool?: (
		input: HookAfterToolInput,
	) => Effect.Effect<ToolExecutionResult, RunnerError>;
	readonly afterTools?: (
		input: HookAfterToolsInput,
	) => Effect.Effect<{ readonly terminate?: boolean; readonly handoffText?: string }, RunnerError>;
	readonly afterRun?: (input: {
		readonly conversationId: ConversationId;
		readonly taskId: number;
		readonly outcome: RunOutcomeKind;
		readonly answerEntryId?: number;
	}) => Effect.Effect<void, RunnerError>;
	readonly onCrashCut?: (stage: CrashCutStage) => Effect.Effect<void>;
}

export interface HudsonViewCursor {
	readonly epoch: number;
	readonly live: number;
	readonly head: number;
}

export interface HudsonLiveViewState {
	readonly threadId: ThreadId;
	readonly conversationId: ConversationId;
	readonly rev: number;
	readonly cursor: HudsonViewCursor;
	readonly streaming: boolean;
	readonly activeToolCount: number;
	readonly compacting: boolean;
	readonly retrying: boolean;
	readonly partialText: string;
	readonly partialThinking: string;
	readonly partialViews: readonly PartialUiView[];
	readonly activeRunTaskId?: number;
	readonly activeRunFirstEntryId?: number;
	readonly queuedCount: number;
	readonly openInteractionCount: number;
	readonly lastOutcome?: RunOutcomeKind;
}

export interface LiveViewEvent {
	readonly rev: number;
	readonly cursor: HudsonViewCursor;
	readonly snapshot?: HudsonLiveViewState;
	readonly delta?: DeltaBatch;
}

export interface LiveViewPublisherService {
	readonly currentState: () => Effect.Effect<HudsonLiveViewState>;
	readonly publishState: (next: HudsonLiveViewState) => Effect.Effect<LiveViewEvent>;
	readonly subscribe: () => Stream.Stream<LiveViewEvent>;
}

export class LiveViewPublisher extends Context.Service<
	LiveViewPublisher,
	LiveViewPublisherService
>()("@hudson/runner/LiveViewPublisher") {}

export type HarnessAutonomyClass = "autonomous" | "interactive_only";

export interface ExternalHarnessCapabilities {
	readonly midTurnSteer: boolean;
	readonly nativeFork: boolean;
	readonly nativeRewind: boolean;
	readonly nativeCompact: boolean;
	readonly dynamicMode: boolean;
	readonly historyInjection: boolean;
	readonly singleToolCancel: boolean;
}

export interface ExternalProcessIdentity {
	readonly pid: number;
	readonly pgid: number;
	readonly bootId?: string;
	readonly startSignature: string;
	readonly binaryPath: string;
	readonly runInstanceId: string;
}

export interface DriverStartOptions {
	readonly harness: ExternalHarnessKind;
	readonly threadId: ThreadId;
	readonly conversationId: ConversationId;
	readonly cwd: string;
	readonly model?: string;
	readonly effort?: ThinkingLevel;
	readonly permissionMode?: string;
	readonly resumeSessionId?: string;
	readonly forkFromSessionId?: string;
	readonly mcpBridgeUrl?: string;
	readonly mcpBearerToken?: string;
	readonly sealed?: boolean;
	readonly accessLevel?: "sealed" | "workspace" | "full";
	readonly signal?: AbortSignal;
}

export interface DriverTurnRequest {
	readonly promptText: string;
	readonly images?: readonly {
		readonly mediaType: string;
		readonly dataBase64: string;
	}[];
	readonly humanToken?: string;
	readonly mission?: string;
	readonly expectedTurnId?: string;
	readonly signal?: AbortSignal;
}

export interface DriverSteerRequest {
	readonly text: string;
	readonly expectedTurnId?: string;
	readonly humanToken?: string;
	readonly mission?: string;
}

export interface DriverConfigChange {
	readonly model?: string;
	readonly effort?: ThinkingLevel;
	readonly permissionMode?: string;
}

export type DriverEvent =
	| {
			readonly _tag: "SessionBound";
			readonly nativeSessionId: string;
			readonly version?: string;
	  }
	| { readonly _tag: "TextDelta"; readonly delta: string }
	| { readonly _tag: "ThinkingDelta"; readonly delta: string }
	| {
			readonly _tag: "ToolStart";
			readonly callId: string;
			readonly name: string;
			readonly input?: Record<string, unknown>;
			readonly parentCallId?: string;
	  }
	| {
			readonly _tag: "ToolUpdate";
			readonly callId: string;
			readonly status: "pending" | "running";
			readonly output?: string;
	  }
	| {
			readonly _tag: "ToolEnd";
			readonly callId: string;
			readonly name: string;
			readonly isError: boolean;
			readonly output: string;
			readonly diffs?: readonly {
				readonly path: string;
				readonly before?: string;
				readonly after?: string;
				readonly diff?: string;
			}[];
			readonly presentation?: {
				readonly kind: "html" | "ui";
				readonly title?: string;
				readonly payload: unknown;
			};
			readonly parentCallId?: string;
	  }
	| {
			readonly _tag: "PlanUpdate";
			readonly items: readonly {
				readonly id: string;
				readonly title: string;
				readonly status: "pending" | "in_progress" | "completed";
			}[];
	  }
	| { readonly _tag: "Usage"; readonly usage: UsageMeasurement }
	| { readonly _tag: "AuthRecovery"; readonly detail: string }
	| { readonly _tag: "Error"; readonly fault: DriverFault }
	| {
			readonly _tag: "TurnCompleted";
			readonly outcome: "answered" | "interrupted" | "model_error";
			readonly nativeSessionId?: string;
			readonly detail?: string;
			readonly usage?: UsageMeasurement;
	  };

export interface ExternalSession {
	readonly kind: ExternalHarnessKind;
	readonly autonomy: HarnessAutonomyClass;
	readonly capabilities: ExternalHarnessCapabilities;
	readonly processIdentity: () => ExternalProcessIdentity | undefined;
	readonly runTurn: (request: DriverTurnRequest) => Stream.Stream<DriverEvent, DriverFault>;
	readonly steerTurn?: (request: DriverSteerRequest) => Effect.Effect<void, DriverFault>;
	readonly interruptTurn: () => Effect.Effect<void, DriverFault>;
	readonly stopTool?: (callId: string) => Effect.Effect<boolean, DriverFault>;
	readonly injectHistory?: (text: string) => Effect.Effect<boolean, DriverFault>;
	readonly revertTurn?: (entryId: number) => Effect.Effect<boolean, DriverFault>;
	readonly configure?: (change: DriverConfigChange) => Effect.Effect<void, DriverFault>;
}

export class ExternalHarnessDriver extends Context.Service<
	ExternalHarnessDriver,
	{
		readonly open: (
			options: DriverStartOptions,
		) => Effect.Effect<ExternalSession, DriverFault, Scope.Scope>;
	}
>()("@hudson/runner/ExternalHarnessDriver") {}

export interface RunnerBootRecord {
	readonly mode: RunnerMode;
	readonly threadId: ThreadId;
	readonly directory: string;
	readonly hostId: HostId;
	readonly runnerInstanceId: string;
	readonly runnerVersion: string;
	readonly spawnSecret: string;
	readonly expectedPlacementEpoch: number;
	readonly kind: AgentKind;
	readonly harness: HarnessKind;
	readonly profileId?: InferenceProfileId;
	readonly projectId?: ProjectId;
	readonly cwd?: string;
	readonly model?: string;
	readonly thinkingLevel?: ThinkingLevel;
	readonly maxTurns?: number;
}

export interface ThreadEngineService {
	readonly deliver: (envelope: SubmissionEnvelope) => Effect.Effect<DeliveryResult, RunnerError>;
	readonly deliverBatch: (
		envelopes: readonly SubmissionEnvelope[],
	) => Effect.Effect<readonly DeliveryResult[], RunnerError>;
	readonly runPending: () => Effect.Effect<
		{
			readonly turnsExecuted: number;
			readonly lastOutcome?: RunOutcomeKind;
			readonly answerEntryId?: number;
		},
		RunnerError
	>;
	readonly answerInteraction: (input: {
		readonly id: InteractionId;
		readonly answerId: string;
		readonly resolution: Record<string, unknown>;
		readonly by: string;
		readonly via: string;
	}) => Effect.Effect<{ readonly applied: boolean; readonly taskResumed: boolean }, RunnerError>;
	readonly interrupt: (input: {
		readonly requestId: string;
		readonly actor: string;
		readonly queuePolicy: "keep" | "withdraw";
		readonly conversationId?: ConversationId;
	}) => Effect.Effect<
		{ readonly interruptedTasks: number; readonly withdrawnCount: number },
		RunnerError
	>;
	readonly stopTool: (input: {
		readonly requestId: string;
		readonly callId: string;
	}) => Effect.Effect<{ readonly stopped: boolean }, RunnerError>;
	readonly withdraw: (input: {
		readonly requestId: string;
	}) => Effect.Effect<{ readonly status: string; readonly submissionId?: number }, RunnerError>;
	readonly startQueued: (input: {
		readonly conversationId?: ConversationId;
	}) => Effect.Effect<{ readonly started: boolean; readonly submissionId?: number }, RunnerError>;
	readonly compact: (input: {
		readonly mode: "manual" | "refresh" | "idle";
		readonly conversationId?: ConversationId;
	}) => Effect.Effect<
		{ readonly status: "queued" | "busy"; readonly taskId?: number },
		RunnerError
	>;
	readonly configure: (input: {
		readonly model?: string;
		readonly thinkingLevel?: ThinkingLevel;
		readonly codemode?: { readonly enabled: boolean };
	}) => Effect.Effect<void>;
	readonly getLiveState: () => Effect.Effect<HudsonLiveViewState>;
	readonly subscribeLive: () => Stream.Stream<LiveViewEvent>;
	readonly close: Effect.Effect<void>;
}

export class ThreadEngine extends Context.Service<ThreadEngine, ThreadEngineService>()(
	"@hudson/runner/ThreadEngine",
) {}

export interface StreamObserverEvent {
	readonly event: InferenceStreamEvent;
	readonly atMs: number;
}

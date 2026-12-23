import type { JsonObject } from "@hudson/protocol/canonical";
import type { ExternalHarnessKind, HarnessKind } from "@hudson/protocol/harness-models";
import type { ThreadId } from "@hudson/protocol/ids";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { ProcessIdentityProbe } from "../external-drivers.ts";
import type { HandoffState } from "../handoff.ts";
import type {
	DeliveryResult,
	DriverFault,
	DriverStartOptions,
	ExternalProcessIdentity,
	ExternalSession,
	RunnerError,
	SubmissionEnvelope,
} from "../types.ts";

export const EXTERNAL_RUN_TASK_KIND = "hudson.external_run" as const;

export const HARNESS_DOC_KIND = "hudson.harness" as const;

export const HARNESS_SESSION_DOC_KIND = "hudson.harness-session" as const;

export const EXTERNAL_INBOX_DOC_KIND = "hudson.external_inbox" as const;

export const BUS_REVIEW_DOC_KIND = "hudson.bus.review" as const;

export const TODOS_DOC_KIND = "hudson.todos" as const;

export const USAGE_DOC_KIND = "hudson.usage" as const;

export type ExternalRunOutcome =
	| "answered"
	| "model_error"
	| "aborted"
	| "interrupted"
	| "faulted"
	| "orphaned"
	| "restart_limit";

export type CodexAuthMode = "hudson_broker" | "local_login";

export interface StoredHarnessError {
	readonly code:
		| "auth_expired"
		| "overage_blocked"
		| "quota_exhausted"
		| "incompatible_version"
		| "cli_crashed"
		| "sandbox_denied"
		| "unknown";
	readonly recoverable: boolean;
	readonly ctaKind:
		| "reauthenticate"
		| "switch_to_native"
		| "resume"
		| "terminal_login"
		| "none"
		| "unknown";
	readonly message: string;
	readonly at: number;
}

export interface HarnessDocState {
	readonly harness: HarnessKind;
	readonly harnessProfileId?: string;
	readonly model?: string;
	readonly mode?: string;
	readonly effort?: string;
	readonly authMode?: CodexAuthMode;
	readonly binaryPath?: string;
	readonly profileDir?: string;
	readonly options?: JsonObject;
}

export interface HarnessSessionDocState {
	readonly hostId: string;
	readonly cliVersion?: string;
	readonly nativeSessionId?: string;
	readonly forkOrigin?: {
		readonly parentConversationId: number;
		readonly parentNativeSessionId: string;
	};
	readonly activeProcess?: ExternalProcessIdentity;
	readonly lastAccessRevision?: number;
	readonly driverMeta?: JsonObject;
	readonly handoff?: HandoffState;
	readonly lastError?: StoredHarnessError;
}

export interface ExternalInboxItem {
	readonly submissionId: number;
	readonly requestId: string;
	readonly entryId?: number;
	readonly entryKind?: string;
	readonly entryData?: JsonObject;
	readonly kind: "input" | "steer" | "configure";
	readonly whenBusy: "steer" | "follow_up";
	readonly onAbort: "withdraw" | "keep";
	readonly content?: string;
	readonly attachments?: readonly JsonObject[];
	readonly humanVerified: boolean;
	readonly mission?: string;
	readonly createdAt: number;
}

export interface ExternalInboxDocState {
	readonly items: readonly ExternalInboxItem[];
}

export interface StoredReviewSender {
	readonly kind: "owner_device" | "channel" | "service" | "agent" | "timer";
	readonly id: string;
	readonly humanVerified?: boolean;
	readonly mission?: string;
	readonly localHostId?: string;
}

export interface PendingOwnerReviewItem {
	readonly reviewId: string;
	readonly originRequestId: string;
	readonly kind: "input" | "wake" | "passive_write" | "continue" | "steer" | "follow_up";
	readonly entryId: number;
	readonly sender: StoredReviewSender;
	readonly content: string;
	readonly originalWhenBusy: "steer" | "follow_up";
	readonly entryKind?: string;
	readonly entryData?: JsonObject;
	readonly wantsReceipt: boolean;
	readonly receivedAt: number;
	readonly status: "pending" | "dispatched" | "withdrawn";
	readonly dispatchedSubmissionId?: number;
	readonly resolvedAt?: number;
}

export interface BusReviewDocState {
	readonly pending: Readonly<Record<string, PendingOwnerReviewItem>>;
}

export interface HumanTurnToken {
	readonly token: string;
	readonly source: "local_device" | "paired_device" | "owner_channel" | "review_dispatch";
	readonly verifiedAt: number;
}

export interface VerifyHumanOriginSender {
	readonly kind: "owner_device" | "channel" | "service" | "agent" | "timer";
	readonly id: string;
	readonly humanVerified?: boolean;
	readonly mission?: string;
	readonly localHostId?: string;
}

export interface StoredBlobReceipt {
	readonly sha256: string;
	readonly bytes: number;
}

export type ExternalBlobWriter = (
	bytes: Uint8Array,
	mediaType: string,
) => Effect.Effect<StoredBlobReceipt, RunnerError>;

export type ExternalBlobReader = (sha256Hex: string) => Effect.Effect<Uint8Array, RunnerError>;

export interface EndExternalRunOptions {
	readonly answerEntryId?: number;
	readonly detail?: string;
	readonly turns?: number;
	readonly checkpointId?: string;
	readonly emitRunEndEntry?: boolean;
	readonly forceWithdrawAll?: boolean;
}

export interface ActiveExternalHandle {
	readonly conversationId: number;
	readonly taskId: number;
	readonly session: ExternalSession;
	readonly abortController: AbortController;
	readonly notifyInbox: () => void;
}

export interface RecoverExternalRunsOptions {
	readonly emitRunEndEntry?: boolean;
	readonly expectedBootId?: string;
	readonly probe?: ProcessIdentityProbe;
	readonly hasActiveHandle?: (conversationId: number, taskId?: number) => boolean;
}

export interface ExternalLivePartial {
	readonly conversationId: number;
	readonly taskId: number;
	readonly streaming: boolean;
	readonly activeToolCount: number;
	readonly partialText: string;
	readonly partialThinking: string;
}

export interface ExternalHarnessRuntimeConfig {
	readonly threadId: ThreadId;
	readonly hostId: string;
	readonly bootId?: string;
	readonly journal: ThreadJournalService;
	readonly openDriver: (
		harness: ExternalHarnessKind,
		options: DriverStartOptions,
		context: { readonly doc: HarnessDocState; readonly taskId: number },
	) => Effect.Effect<ExternalSession, DriverFault, Scope.Scope>;
	readonly cwdForConversation: (conversationId: number) => Effect.Effect<string, RunnerError>;
	readonly onLivePartial?: (partial: ExternalLivePartial) => Effect.Effect<void>;
	readonly writeBlob?: ExternalBlobWriter;
	readonly readBlob?: ExternalBlobReader;
	readonly memoryPrefixForConversation?: (
		conversationId: number,
	) => Effect.Effect<string | undefined, RunnerError>;
	readonly mcpBridgeForConversation?: (
		conversationId: number,
		taskId: number,
	) => Effect.Effect<
		{ readonly url: string; readonly bearerToken: string } | undefined,
		RunnerError,
		Scope.Scope
	>;
	readonly emitRunEndEntry?: boolean;
	readonly allowOwnerChannel?: boolean;
	readonly missionCurrent?: (mission: string) => Effect.Effect<boolean>;
	readonly accessLevel?: "sealed" | "workspace" | "full";
	readonly accessRevision?: number;
	readonly processProbe?: ProcessIdentityProbe;
}

export interface ExternalRunExecutionResult {
	readonly taskId: number;
	readonly outcome: ExternalRunOutcome;
	readonly turns: number;
	readonly answerEntryId?: number;
	readonly detail?: string;
}

export interface ExternalHarnessRuntimeService {
	readonly deliver: (
		conversationId: number,
		envelope: SubmissionEnvelope,
		options?: { readonly wantsReceipt?: boolean; readonly humanToken?: HumanTurnToken },
	) => Effect.Effect<DeliveryResult, RunnerError>;
	readonly dispatchPendingReview: (
		conversationId: number,
		params: {
			readonly reviewId: string;
			readonly editedText?: string;
			readonly whenBusy?: "steer" | "follow_up";
			readonly deviceId: string;
		},
	) => Effect.Effect<
		{ readonly dispatched: boolean; readonly submissionId?: number; readonly requestId?: string },
		RunnerError
	>;
	readonly dismissPendingReview: (
		conversationId: number,
		reviewId: string,
	) => Effect.Effect<
		{
			readonly dismissed: boolean;
			readonly originRequestId?: string;
			readonly wantsReceipt?: boolean;
		},
		RunnerError
	>;
	readonly lookupReviewStatus: (
		conversationId: number,
		originRequestId: string,
	) => Effect.Effect<
		| {
				readonly status: "queued" | "aborted" | "dispatched";
				readonly dispatchedSubmissionId?: number;
		  }
		| undefined,
		RunnerError
	>;
	readonly runExternalTask: (
		conversationId: number,
		taskId: number,
	) => Effect.Effect<ExternalRunExecutionResult, RunnerError>;
	readonly interrupt: (
		conversationId: number,
		options?: { readonly queuePolicy?: "keep" | "withdraw" },
	) => Effect.Effect<{ readonly interrupted: boolean }, RunnerError>;
	readonly recover: () => Effect.Effect<number, RunnerError>;
	readonly activeHandle: (conversationId: number) => ActiveExternalHandle | undefined;
}

export class ExternalHarnessRuntime extends Context.Service<
	ExternalHarnessRuntime,
	ExternalHarnessRuntimeService
>()("@hudson/runner/ExternalHarnessRuntime") {}

import type { ConversationId } from "@hudson/protocol/ids";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type {
	BusyBeforeBeginError,
	CommitOutcomeUnknownError,
	FenceSupersededError,
	PlacementState,
	StoreError,
} from "../errors.ts";
import type { RunnerLockIdentity } from "../lock.ts";
import type { IsolatedReaderService } from "../reader-child.ts";
import type { ThreadInitMeta, ThreadLifecycle, ThreadTitleSource } from "../schema-v1.ts";
import type {
	CheckpointResult,
	DurabilityProfile,
	SqliteConnection,
	SqliteReadSyncTx,
} from "../sqlite.ts";

export type EntryKind =
	| "system"
	| "user"
	| "assistant"
	| "tool_result"
	| "compaction"
	| "reset"
	| "external"
	| "notice";

export type TaskStatus =
	| "queued"
	| "running"
	| "sleeping"
	| "parked"
	| "completed"
	| "failed"
	| "aborted";

export type SubmissionKind =
	| "input"
	| "steer"
	| "follow_up"
	| "passive_write"
	| "continue"
	| "wake";

export type SubmissionStatus = "queued" | "placed" | "settled" | "rejected" | "aborted";

export type DocumentScopeKind = "thread" | "conversation" | "task";
export type DocumentHistoryMode = "latest" | "rewindable";
export type DocumentForkMode = "initial" | "current" | "as_of";
export type DocumentRevisionKind = "base" | "delta";

export type CommandState = "admitted" | "running" | "exited" | "interrupted" | "unknown";
export type UsageOutcome = "completed" | "incomplete" | "failed" | "interrupted";
export type RequestState = "pending" | "committed" | "refused";
export type InteractionStatus = "open" | "answered" | "expired" | "cancelled";

export type RefusalCode =
	| "invalid_lineage"
	| "missing_conversation"
	| "missing_task"
	| "missing_entry"
	| "missing_blob"
	| "stale_task_state"
	| "immutable_owner_task"
	| "invalid_task_payload"
	| "idempotency_conflict"
	| "stale_submission_state"
	| "missing_submission"
	| "document_already_exists"
	| "missing_document"
	| "document_retired"
	| "document_already_retired"
	| "invalid_document_scope"
	| "unknown_interaction"
	| "interaction_already_resolved"
	| "stale_revision"
	| "prefix_epoch_regression"
	| "blob_size_mismatch"
	| "invalid_op";

export interface RefusalReason {
	readonly code: RefusalCode;
	readonly message: string;
	readonly detail?: Readonly<Record<string, unknown>>;
}

export interface ThreadMetaRow {
	readonly singleton: number;
	readonly thread_id: string;
	readonly account_id: string | null;
	readonly kind: string;
	readonly lifecycle: ThreadLifecycle;
	readonly title: string | null;
	readonly title_source: ThreadTitleSource | null;
	readonly active_conversation_id: number;
	readonly project_id: string | null;
	readonly staff_id: string | null;
	readonly role: string;
	readonly inference_profile_id: string | null;
	readonly compaction_profile: string;
	readonly work_kind: string | null;
	readonly access_json: string;
	readonly pinned: number;
	readonly pin_order_key: string | null;
	readonly next_record_id: number;
	readonly next_commit_seq: number;
	readonly writer_epoch: number;
	readonly placement_epoch: number;
	readonly host_id: string;
	readonly placement_state: PlacementState;
	readonly migration_id: string | null;
	readonly peer_host_id: string | null;
	readonly clean_close: number;
	readonly open_count: number;
	readonly created_ms: number;
	readonly updated_ms: number;
	readonly archived_ms: number | null;
	readonly last_visited_ms: number | null;
	readonly fork_json: string | null;
}

export interface ThreadConversationRow {
	readonly id: number;
	readonly parent_conversation_id: number | null;
	readonly parent_entry_id: number | null;
	readonly owner_conversation_id: number | null;
	readonly owner_task_id: number | null;
	readonly created_ms: number;
}

export interface ThreadEntryRow {
	readonly id: number;
	readonly conversation_id: number;
	readonly commit_seq: number;
	readonly kind: EntryKind;
	readonly head_entry_id: number | null;
	readonly turn_id: number | null;
	readonly by_task_id: number | null;
	readonly created_ms: number;
	readonly payload_json: string;
	readonly search_text: string;
}

export interface ThreadTaskRow {
	readonly id: number;
	readonly conversation_id: number;
	readonly owner_task_id: number | null;
	readonly kind: string;
	readonly definition_version: number;
	readonly status: TaskStatus;
	readonly phase: string;
	readonly background: number;
	readonly abort_requested: number;
	readonly wake_at_ms: number | null;
	readonly wake_key: string | null;
	readonly restart_count: number;
	readonly trace_json: string | null;
	readonly input_json: string;
	readonly checkpoint_json: string;
	readonly memo_json: string | null;
	readonly result_json: string | null;
	readonly created_ms: number;
	readonly updated_ms: number;
}

export interface ThreadSubmissionRow {
	readonly id: number;
	readonly conversation_id: number;
	readonly request_id: string;
	readonly kind: SubmissionKind;
	readonly status: SubmissionStatus;
	readonly placed_entry_id: number | null;
	readonly settled_answer_entry_id: number | null;
	readonly notify_task_id: number | null;
	readonly notify_key: string | null;
	readonly notified_ms: number | null;
	readonly trace_json: string | null;
	readonly created_ms: number;
	readonly settled_ms: number | null;
	readonly payload_json: string;
	readonly outcome_json: string | null;
}

export interface ThreadDocumentRow {
	readonly id: number;
	readonly kind: string;
	readonly definition_version: number;
	readonly scope_kind: DocumentScopeKind;
	readonly owner_id: number;
	readonly is_family: number;
	readonly family_key: string;
	readonly history_mode: DocumentHistoryMode;
	readonly fork_mode: DocumentForkMode;
	readonly created_seq: number;
	readonly retired_seq: number | null;
}

export interface ThreadDocRevisionRow {
	readonly document_id: number;
	readonly seq: number;
	readonly definition_version: number;
	readonly rev_kind: DocumentRevisionKind;
	readonly payload_json: string;
}

export interface ThreadInteractionRow {
	readonly id: string;
	readonly conversation_id: number;
	readonly kind: string;
	readonly audience: string;
	readonly status: InteractionStatus;
	readonly revision: number;
	readonly task_id: number;
	readonly tool_call_id: string;
	readonly wait: number;
	readonly urgency: string;
	readonly payload_json: string;
	readonly payload_digest: string;
	readonly question_digest: string;
	readonly default_value: string | null;
	readonly created_ms: number;
	readonly expires_ms: number | null;
	readonly remind_ms: number | null;
	readonly resolution_json: string | null;
	readonly resolved_by: string | null;
	readonly resolved_via: string | null;
	readonly resolved_ms: number | null;
	readonly answer_id: string | null;
	readonly delivered_ms: number | null;
	readonly membership_event: number | null;
}

export interface ThreadContextRow {
	readonly conversation_id: number;
	readonly prefix_epoch: number;
	readonly last_request_ms: number | null;
	readonly last_input_tokens: number | null;
	readonly last_cached_tokens: number | null;
	readonly est_ratio: number | null;
	readonly compactions: number;
	readonly last_compaction_ms: number | null;
	readonly last_compaction_method: string | null;
	readonly last_compacted_head_tokens?: number;
}

export interface ThreadUsageAttemptRow {
	readonly id: number;
	readonly conversation_id: number;
	readonly task_id: number;
	readonly attempt: number;
	readonly settlement_key: string;
	readonly provider_id: string;
	readonly model_id: string;
	readonly outcome: UsageOutcome;
	readonly input_tokens: number | null;
	readonly output_tokens: number | null;
	readonly cached_tokens: number | null;
	readonly reasoning_tokens: number | null;
	readonly created_ms: number;
}

export interface ThreadRequestRow {
	readonly request_id: string;
	readonly digest: string;
	readonly state: RequestState;
	readonly result_json: string | null;
	readonly created_ms: number;
}

export interface DocumentLookupKey {
	readonly kind: string;
	readonly scopeKind: DocumentScopeKind;
	readonly ownerId: number;
	readonly isFamily: boolean;
	readonly familyKey?: string;
}

export interface ResolvedDocumentSnapshot {
	readonly document: ThreadDocumentRow;
	readonly baseRevision: ThreadDocRevisionRow | undefined;
	readonly deltaRevisions: readonly ThreadDocRevisionRow[];
}

export interface ThreadSearchHit {
	readonly entryId: number;
	readonly conversationId: number;
	readonly kind: EntryKind;
	readonly snippet: string;
	readonly rank: number;
}

export interface ThreadReadTx extends SqliteReadSyncTx {
	readonly getMeta: () => ThreadMetaRow;
	readonly getConversation: (id: number) => ThreadConversationRow | undefined;
	readonly getEntry: (id: number) => ThreadEntryRow | undefined;
	readonly listEntries: (
		conversationId: number,
		options?: { readonly afterId?: number; readonly beforeId?: number; readonly limit?: number },
	) => readonly ThreadEntryRow[];
	readonly searchEntries: (
		ftsQuery: string,
		options?: { readonly conversationId?: number; readonly limit?: number },
	) => readonly ThreadSearchHit[];
	readonly getTask: (id: number) => ThreadTaskRow | undefined;
	readonly listTasks: (options?: {
		readonly conversationId?: number;
		readonly status?: TaskStatus;
	}) => readonly ThreadTaskRow[];
	readonly getSubmission: (
		conversationId: number,
		requestId: string,
	) => ThreadSubmissionRow | undefined;
	readonly getInteraction: (id: string) => ThreadInteractionRow | undefined;
	readonly getOpenDocument: (key: DocumentLookupKey) => ThreadDocumentRow | undefined;
	readonly getDocumentAsOf: (
		key: DocumentLookupKey,
		seq: number,
	) => ResolvedDocumentSnapshot | undefined;
	readonly getContext: (conversationId: number) => ThreadContextRow | undefined;
	readonly getRequest: (requestId: string) => ThreadRequestRow | undefined;
	readonly getUsageBySettlementKey: (settlementKey: string) => ThreadUsageAttemptRow | undefined;
}

export type JournalOp =
	| {
			readonly _tag: "MissionWake";
			readonly conversationId: number;
			readonly taskId: number;
			readonly key: string;
			readonly requestId: string;
			readonly digest: string;
			readonly text: string;
	  }
	| {
			readonly _tag: "MissionWait";
			readonly roundEntryId: number;
			readonly taskId: number;
			readonly key: string;
			readonly deadlineMs: number;
	  }
	| {
			readonly _tag: "SavePromptEpoch";
			readonly conversationId: number;
			readonly previousEpoch: number;
			readonly prefixEpoch: number;
			readonly environmentBytes: Uint8Array<ArrayBuffer>;
			readonly toolsBytes: Uint8Array<ArrayBuffer>;
			readonly prefixBytes: Uint8Array<ArrayBuffer>;
			readonly mountDigest: string;
			readonly audienceDigest: string;
			readonly memoryRevision: number;
			readonly forgetWatermark: number;
			readonly writtenAtIso: string;
			readonly checkpoint?: {
				readonly cutEntryId: number;
				readonly text: string;
				readonly newCut: boolean;
			};
	  }
	| {
			readonly _tag: "AppendEntry";
			readonly conversationId: number;
			readonly kind: EntryKind;
			readonly headEntryId?: number | "self" | null;
			readonly turnId?: number | null;
			readonly byTaskId?: number | null;
			readonly createdMs?: number;
			readonly payloadJson: string;
			readonly searchText?: string;
			readonly truncateSearchText?: boolean;
	  }
	| {
			readonly _tag: "CreateConversation";
			readonly parentConversationId?: number | null;
			readonly parentEntryId?: number | null;
			readonly ownerConversationId?: number | null;
			readonly ownerTaskId?: number | null;
			readonly createdMs?: number;
			readonly setActive?: boolean;
	  }
	| {
			readonly _tag: "UpsertTask";
			readonly id?: number;
			readonly conversationId: number;
			readonly ownerTaskId?: number | null;
			readonly kind: string;
			readonly definitionVersion?: number;
			readonly status: TaskStatus;
			readonly phase: string;
			readonly background?: boolean;
			readonly abortRequested?: boolean;
			readonly wakeAtMs?: number | null;
			readonly wakeKey?: string | null;
			readonly restartCount?: number;
			readonly traceJson?: string | null;
			readonly inputJson: string;
			readonly checkpointJson: string;
			readonly memoJson?: string | null;
			readonly resultJson?: string | null;
			readonly createdMs?: number;
			readonly updatedMs?: number;
	  }
	| {
			readonly _tag: "TransitionTask";
			readonly taskId: number;
			readonly expectedStatus?: TaskStatus | readonly TaskStatus[];
			readonly expectedPhase?: string;
			readonly expectedAbortRequested?: boolean;
			readonly status: TaskStatus;
			readonly phase?: string;
			readonly abortRequested?: boolean;
			readonly wakeAtMs?: number | null;
			readonly wakeKey?: string | null;
			readonly restartCount?: number;
			readonly checkpointJson?: string;
			readonly memoJson?: string | null;
			readonly resultJson?: string | null;
			readonly updatedMs?: number;
			readonly cancelOpenInteractions?: boolean;
	  }
	| {
			readonly _tag: "SubmitInput";
			readonly conversationId: number;
			readonly requestId: string;
			readonly kind: SubmissionKind;
			readonly status?: SubmissionStatus;
			readonly placedEntryId?: number | null;
			readonly notifyTaskId?: number | null;
			readonly notifyKey?: string | null;
			readonly traceJson?: string | null;
			readonly payloadJson: string;
			readonly createdMs?: number;
	  }
	| {
			readonly _tag: "SettleSubmissions";
			readonly submissionIds: readonly number[];
			readonly expectedStatus?: SubmissionStatus | readonly SubmissionStatus[];
			readonly status: Exclude<SubmissionStatus, "queued">;
			readonly placedEntryId?: number | null;
			readonly settledAnswerEntryId?: number | null;
			readonly notifiedMs?: number | null;
			readonly outcomeJson?: string | null;
			readonly settledMs?: number;
	  }
	| {
			readonly _tag: "CreateDocument";
			readonly kind: string;
			readonly definitionVersion?: number;
			readonly scopeKind: DocumentScopeKind;
			readonly ownerId: number;
			readonly isFamily: boolean;
			readonly familyKey?: string;
			readonly historyMode: DocumentHistoryMode;
			readonly forkMode: DocumentForkMode;
			readonly initialPayloadJson: string;
	  }
	| {
			readonly _tag: "WriteDocRevision";
			readonly documentId: number;
			readonly definitionVersion?: number;
			readonly revKind: DocumentRevisionKind;
			readonly payloadJson: string;
	  }
	| {
			readonly _tag: "RetireDocument";
			readonly documentId: number;
	  }
	| {
			readonly _tag: "ParkToolWithInteraction";
			readonly taskId: number;
			readonly expectedTaskStatus?: TaskStatus | readonly TaskStatus[];
			readonly phase?: string;
			readonly checkpointJson?: string;
			readonly updatedMs?: number;
			readonly interaction: {
				readonly id: string;
				readonly conversationId: number;
				readonly kind: string;
				readonly audience: string;
				readonly toolCallId: string;
				readonly wait?: boolean;
				readonly urgency: string;
				readonly payloadJson: string;
				readonly payloadDigest: string;
				readonly questionDigest: string;
				readonly defaultValue?: string | null;
				readonly createdMs?: number;
				readonly expiresMs?: number | null;
				readonly remindMs?: number | null;
				readonly membershipEvent?: number | null;
			};
	  }
	| {
			readonly _tag: "AnswerInteractionCas";
			readonly interactionId: string;
			readonly answerId: string;
			readonly expectedRevision?: number;
			readonly resolutionJson: string;
			readonly resolvedBy: string;
			readonly resolvedVia: string;
			readonly resolvedMs?: number;
			readonly deliveredMs?: number | null;
			readonly unparkTask?: boolean;
	  }
	| {
			readonly _tag: "RecordUsageAttempt";
			readonly conversationId: number;
			readonly taskId: number;
			readonly attempt: number;
			readonly settlementKey: string;
			readonly providerId: string;
			readonly modelId: string;
			readonly outcome: UsageOutcome;
			readonly inputTokens: number | null;
			readonly outputTokens: number | null;
			readonly cachedTokens: number | null;
			readonly reasoningTokens: number | null;
			readonly createdMs?: number;
	  }
	| {
			readonly _tag: "RecordCommand";
			readonly cmdId: string;
			readonly conversationId: number;
			readonly taskId: number;
			readonly callId: string;
			readonly mode: string;
			readonly background?: boolean;
			readonly hostId: string;
			readonly bootId?: string | null;
			readonly startedMs: number;
			readonly deadlineMs?: number | null;
			readonly state: CommandState;
			readonly exitCode?: number | null;
			readonly endedMs?: number | null;
			readonly outBytes?: number;
			readonly outSha256?: string | null;
	  }
	| {
			readonly _tag: "UpdateContext";
			readonly conversationId: number;
			readonly prefixEpoch?: number;
			readonly lastRequestMs?: number | null;
			readonly lastInputTokens?: number | null;
			readonly lastCachedTokens?: number | null;
			readonly estRatio?: number | null;
			readonly compactions?: number;
			readonly incrementCompactions?: boolean;
			readonly lastCompactionMs?: number | null;
			readonly lastCompactionMethod?: string | null;
			readonly lastCompactedHeadTokens?: number | null;
	  }
	| {
			readonly _tag: "UpdateMeta";
			readonly cancelReservation?: { readonly migrationId: string; readonly peerHostId: string };
			readonly lifecycle?: ThreadLifecycle;
			readonly title?: string | null;
			readonly titleSource?: ThreadTitleSource | null;
			readonly activeConversationId?: number;
			readonly projectId?: string | null;
			readonly staffId?: string | null;
			readonly role?: string;
			readonly inferenceProfileId?: string | null;
			readonly compactionProfile?: string;
			readonly workKind?: string | null;
			readonly accessJson?: string;
			readonly pinned?: boolean;
			readonly pinOrderKey?: string | null;
			readonly placementEpoch?: number;
			readonly placementState?: PlacementState;
			readonly migrationId?: string | null;
			readonly peerHostId?: string | null;
			readonly archivedMs?: number | null;
			readonly lastVisitedMs?: number | null;
			readonly forkJson?: string | null;
			readonly updatedMs?: number;
	  }
	| {
			readonly _tag: "RecordEvent";
			readonly atMs?: number;
			readonly kind: string;
			readonly hostId?: string;
			readonly detailJson: string;
	  }
	| {
			readonly _tag: "RecordRequest";
			readonly requestId: string;
			readonly digest: string;
			readonly state: RequestState;
			readonly resultJson?: string | null;
			readonly createdMs?: number;
	  }
	| {
			readonly _tag: "UpsertWorkspace";
			readonly conversationId: number;
			readonly kind: string;
			readonly hostPath?: string | null;
			readonly repoUrl?: string | null;
			readonly repoCommit?: string | null;
			readonly repoBranch?: string | null;
			readonly workspaceRef?: string | null;
			readonly updatedMs?: number;
	  }
	| {
			readonly _tag: "UpsertBranch";
			readonly conversationId: number;
			readonly parentConversationId?: number | null;
			readonly parentEntryId?: number | null;
			readonly label?: string | null;
			readonly shadowCommitSha?: string | null;
			readonly createdMs?: number;
	  }
	| {
			readonly _tag: "AttachBlobRef";
			readonly entryId: number;
			readonly role: string;
			readonly sha256?: string;
			readonly blob?: {
				readonly sha256: string;
				readonly bytes: number;
				readonly mediaType: string;
				readonly name?: string | null;
				readonly origin: string;
				readonly width?: number | null;
				readonly height?: number | null;
				readonly createdMs?: number;
				readonly expiresMs?: number | null;
			};
	  };

export type AppliedOpOutcome =
	| { readonly _tag: "MissionWake"; readonly duplicate: boolean; readonly submissionId: number }
	| { readonly _tag: "MissionWait"; readonly parked: boolean }
	| { readonly _tag: "SavePromptEpoch"; readonly prefixEpoch: number }
	| {
			readonly _tag: "AppendEntry";
			readonly entryId: number;
			readonly headEntryId: number | null;
			readonly commitSeq: number;
	  }
	| { readonly _tag: "CreateConversation"; readonly conversationId: number }
	| { readonly _tag: "UpsertTask"; readonly taskId: number; readonly inserted: boolean }
	| {
			readonly _tag: "TransitionTask";
			readonly taskId: number;
			readonly status: TaskStatus;
			readonly phase: string;
	  }
	| { readonly _tag: "SubmitInput"; readonly submissionId: number; readonly duplicate: boolean }
	| { readonly _tag: "SettleSubmissions"; readonly settledIds: readonly number[] }
	| { readonly _tag: "CreateDocument"; readonly documentId: number; readonly createdSeq: number }
	| { readonly _tag: "WriteDocRevision"; readonly documentId: number; readonly seq: number }
	| { readonly _tag: "RetireDocument"; readonly documentId: number; readonly retiredSeq: number }
	| {
			readonly _tag: "ParkToolWithInteraction";
			readonly taskId: number;
			readonly interactionId: string;
	  }
	| {
			readonly _tag: "AnswerInteractionCas";
			readonly interactionId: string;
			readonly revision: number;
			readonly duplicate: boolean;
			readonly unparkedTaskId: number | null;
	  }
	| { readonly _tag: "RecordUsageAttempt"; readonly usageId: number; readonly duplicate: boolean }
	| { readonly _tag: "RecordCommand"; readonly cmdId: string }
	| {
			readonly _tag: "UpdateContext";
			readonly conversationId: number;
			readonly prefixEpoch: number;
	  }
	| {
			readonly _tag: "UpdateMeta";
			readonly placementEpoch: number;
			readonly placementState: PlacementState;
	  }
	| { readonly _tag: "RecordEvent"; readonly eventId: number }
	| {
			readonly _tag: "RecordRequest";
			readonly requestId: string;
			readonly state: RequestState;
			readonly duplicate: boolean;
	  }
	| { readonly _tag: "UpsertWorkspace"; readonly conversationId: number }
	| { readonly _tag: "UpsertBranch"; readonly conversationId: number }
	| {
			readonly _tag: "AttachBlobRef";
			readonly entryId: number;
			readonly sha256: string;
			readonly role: string;
	  };

export interface AppliedBatch {
	readonly batchSeq: number;
	readonly outcomes: readonly AppliedOpOutcome[];
	readonly conversationIds: readonly number[];
	readonly read: ThreadReadTx;
}

export type CommitBatchResult<A> =
	| {
			readonly _tag: "Committed";
			readonly batchSeq: number;
			readonly acceptedCount: number;
			readonly value: A;
	  }
	| {
			readonly _tag: "PartialPrefix";
			readonly batchSeq: number;
			readonly acceptedCount: number;
			readonly refusedIndex: number;
			readonly reason: RefusalReason;
	  };

export interface JournalCommitEvent {
	readonly threadId: string;
	readonly batchSeq: number;
	readonly writerEpoch: number;
	readonly placementEpoch: number;
	readonly acceptedCount: number;
	readonly conversationIds: readonly number[];
	readonly threadWide: boolean;
	readonly committedMs: number;
	readonly outcomes: readonly AppliedOpOutcome[];
}

export type ThreadPreflightStatus = "clean" | "verified" | "deferred" | "damaged" | "unavailable";

export interface ThreadJournalService {
	readonly threadId: string;
	readonly writerEpoch: number;
	readonly placementEpoch: () => number;
	readonly placementState: () => PlacementState;
	readonly wasCleanClose: boolean;
	readonly preflightStatus: ThreadPreflightStatus;
	readonly connection: SqliteConnection;
	readonly read: <A>(fn: (tx: ThreadReadTx) => A) => Effect.Effect<A, StoreError>;
	readonly commitBatch: <A>(
		ops: ReadonlyArray<JournalOp>,
		projectResult: (applied: AppliedBatch) => A,
	) => Effect.Effect<
		CommitBatchResult<A>,
		StoreError | BusyBeforeBeginError | FenceSupersededError | CommitOutcomeUnknownError
	>;
	readonly subscribe: (conversationId?: ConversationId) => Stream.Stream<JournalCommitEvent>;
	readonly checkpointBeforeEffect: Effect.Effect<
		CheckpointResult | undefined,
		StoreError | BusyBeforeBeginError | FenceSupersededError
	>;
	readonly finish: Effect.Effect<
		void,
		StoreError | BusyBeforeBeginError | FenceSupersededError | CommitOutcomeUnknownError
	>;
	readonly discard: Effect.Effect<void>;
	readonly currentBatchSeq: Effect.Effect<number>;
}

export class ThreadJournal extends Context.Service<ThreadJournal, ThreadJournalService>()(
	"@hudson/store/ThreadJournal",
) {}

export const DEFAULT_DIRTY_PREFLIGHT_TIMEOUT_MS = 5_000;

export interface OpenThreadJournalOptions {
	readonly directory: string;
	readonly runner: RunnerLockIdentity;
	readonly profile?: DurabilityProfile;
	readonly expectedPlacementEpoch?: number;
	readonly reservedWriterEpoch?: number;
	readonly allowedPlacementStates?: readonly PlacementState[];
	readonly init?: ThreadInitMeta;
	readonly create?: boolean;
	readonly supportedCapabilities?: Readonly<Record<string, number>>;
	readonly reader?: IsolatedReaderService;
	readonly skipDirtyPreflight?: boolean;
	readonly dirtyPreflightTimeoutMs?: number;
}

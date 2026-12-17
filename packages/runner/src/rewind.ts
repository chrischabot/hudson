import { isAbsolute, join, relative, sep } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { ConversationId } from "@hudson/protocol/ids";
import {
	type CopyServiceContract,
	type ForkThreadRequest,
	type ForkThreadResult,
	publishThreadMirrorSync,
	type ThreadMirrorSummary,
	type WorkspaceSpec,
} from "@hudson/store/copy";
import {
	FenceSupersededError,
	FutureSchemaVersionError,
	type StorageFailure,
	StoreError,
	UnsupportedCapabilityError,
} from "@hudson/store/errors";
import { assertPrivateDirectorySync } from "@hudson/store/fs";
import type {
	EntryKind,
	JournalOp,
	ThreadEntryRow,
	ThreadJournalService,
	ThreadMetaRow,
	ThreadReadTx,
} from "@hudson/store/journal";
import { acquireThreadLock, type RunnerLockIdentity } from "@hudson/store/lock";
import type {
	ActivateImportedThreadRequest,
	ActivateImportedThreadResult,
	RecoveryServiceContract,
	VerifiedStagedImport,
	VerifyStagedImportRequest,
} from "@hudson/store/recovery";
import { SUPPORTED_THREAD_CAPABILITIES } from "@hudson/store/schema-v1";
import { type DurabilityProfile, openSqliteDatabase } from "@hudson/store/sqlite";
import {
	type ConversationSegment,
	isEntryVisibleInAncestrySync,
	resolveConversationAncestrySync,
} from "@hudson/store/transcript";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { RunnerError } from "./types.ts";

export type RewindMode = "branch" | "regenerate" | "rewind" | "edit";

interface ShadowRestoreRequest {
	readonly requestId: string;
	readonly conversationId: ConversationId;
	readonly targetEntryId: number;
	readonly shadowCommitSha: string;
	readonly workspaceHostPath?: string | null;
	readonly signal?: AbortSignal;
}

interface ShadowRestoreResult {
	readonly restored: readonly string[];
	readonly removed: readonly string[];
	readonly skippedOwnerEdits: readonly string[];
	readonly preRestoreSha?: string;
}

type ShadowGitRestoreHook = (
	request: ShadowRestoreRequest,
) => Effect.Effect<ShadowRestoreResult, RunnerError>;

interface HistoricalWorkspaceRecord {
	readonly conversationId: number;
	readonly kind: string;
	readonly hostPath: string | null;
	readonly repoUrl: string | null;
	readonly repoCommit: string | null;
	readonly repoBranch: string | null;
	readonly workspaceRef: string | null;
}

interface RewindEffectSummary {
	readonly entryId: number;
	readonly toolName: string;
	readonly callId: string;
	readonly summary: string;
}

interface RewindPreviewRequest {
	readonly conversationId: ConversationId;
	readonly targetEntryId: number;
	readonly mode?: RewindMode;
}

interface RewindPreviewResult {
	readonly conversationId: ConversationId;
	readonly targetEntryId: number;
	readonly priorEntryId: number | null;
	readonly removedEntries: number;
	readonly entryKind: EntryKind;
	readonly text?: string;
	readonly attachments: readonly Readonly<Record<string, unknown>>[];
	readonly shadowCommitSha: string | null;
	readonly workspace: HistoricalWorkspaceRecord | null;
	readonly effects: readonly RewindEffectSummary[];
	readonly canRestoreFiles: boolean;
	readonly hasActiveTaskCollision: boolean;
}

interface RewindExecuteRequest {
	readonly requestId: string;
	readonly conversationId: ConversationId;
	readonly targetEntryId: number;
	readonly mode: RewindMode;
	readonly activate?: boolean;
	readonly restoreFiles?: boolean;
	readonly label?: string | null;
	readonly editedText?: string;
	readonly editedContent?: readonly Readonly<Record<string, unknown>>[];
	readonly editedAttachments?: readonly Readonly<Record<string, unknown>>[];
	readonly keepLocalEdits?: boolean;
	readonly shadowRestore?: ShadowGitRestoreHook;
	readonly signal?: AbortSignal;
}

interface RewindExecuteResult {
	readonly requestId: string;
	readonly mode: RewindMode;
	readonly sourceConversationId: ConversationId;
	readonly conversationId: ConversationId;
	readonly targetEntryId: number;
	readonly forkEntryId: number | null;
	readonly activated: boolean;
	readonly duplicate: boolean;
	readonly commitSeq: number;
	readonly noticeEntryId?: number;
	readonly submissionId?: number;
	readonly shadowCommitSha: string | null;
	readonly workspaceRestore?: ShadowRestoreResult;
	readonly text?: string;
	readonly attachments?: readonly Readonly<Record<string, unknown>>[];
}

interface SanitizeForkedThreadRequest extends ForkThreadRequest {
	readonly destinationCwd?: string;
}

interface SanitizeForkedThreadResult {
	readonly fork: ForkThreadResult;
	readonly retiredDocuments: number;
	readonly clearedTasks: number;
	readonly updatedWorkspaces: number;
	readonly destinationCwd: string | null;
}

interface MovePathAlias {
	readonly from: string;
	readonly to: string;
	readonly sinceEntryId?: number;
}

interface MoveAdmissionCheckRequest extends VerifyStagedImportRequest {
	readonly requiredCapabilities?: Readonly<Record<string, number>>;
	readonly supportedCapabilities?: Readonly<Record<string, number>>;
}

interface MoveAdmissionReport {
	readonly admitted: true;
	readonly verified: VerifiedStagedImport;
	readonly checkedAtMs: number;
}

interface ActivateMovedThreadRequest extends ActivateImportedThreadRequest {
	readonly destinationCwd?: string;
	readonly cwdMap?: Readonly<Record<string, string>>;
	readonly pathAliases?: readonly MovePathAlias[];
	readonly requiredCapabilities?: Readonly<Record<string, number>>;
	readonly supportedCapabilities?: Readonly<Record<string, number>>;
	readonly skipPreflightVerify?: boolean;
}

interface ActivateMovedThreadResult {
	readonly activation: ActivateImportedThreadResult;
	readonly admission?: MoveAdmissionReport;
	readonly rewrittenConversations: readonly number[];
	readonly destinationCwd: string | null;
	readonly placementEpoch: number;
}

interface RewindForkServiceContract {
	readonly previewRewind: (
		request: RewindPreviewRequest,
	) => Effect.Effect<RewindPreviewResult, RunnerError>;
	readonly executeRewind: (
		request: RewindExecuteRequest,
	) => Effect.Effect<RewindExecuteResult, RunnerError>;
	readonly sanitizeForkedThread: (
		request: SanitizeForkedThreadRequest,
	) => Effect.Effect<SanitizeForkedThreadResult, RunnerError>;
	readonly checkMoveAdmission: (
		request: MoveAdmissionCheckRequest,
	) => Effect.Effect<MoveAdmissionReport, RunnerError>;
	readonly activateMovedThread: (
		request: ActivateMovedThreadRequest,
	) => Effect.Effect<ActivateMovedThreadResult, RunnerError>;
}

interface MakeRewindForkServiceOptions {
	readonly journal: ThreadJournalService;
	readonly copy: CopyServiceContract;
	readonly recovery: RecoveryServiceContract;
	readonly shadowRestore?: ShadowGitRestoreHook;
}

const STALE_FORK_DOCUMENT_KINDS: readonly string[] = [
	"hudson.control",
	"hudson.pause",
	"hudson.timers",
	"hudson.outbox",
	"hudson.live",
	"hudson.external_session",
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> | undefined {
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		return isPlainRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function mapStorageError(
	error: StorageFailure | unknown,
	fallbackCode: RunnerError["code"],
): RunnerError {
	if (error instanceof RunnerError) return error;
	if (error instanceof FenceSupersededError) {
		return new RunnerError({ code: "fence_lost", message: error.message });
	}
	if (error instanceof FutureSchemaVersionError || error instanceof UnsupportedCapabilityError) {
		return new RunnerError({ code: "handoff_blocked", message: error.message });
	}
	if (error instanceof StoreError) {
		if (
			error.code === "idempotency_conflict" ||
			error.code === "active_tasks_present" ||
			error.code === "invalid_rewind_target"
		) {
			return new RunnerError({ code: "rewind_refused", message: error.message });
		}
		if (
			error.code === "workspace_required_for_fork" ||
			error.code === "fork_source_mismatch" ||
			error.code === "fork_epoch_mismatch" ||
			error.code === "invalid_head_entry"
		) {
			return new RunnerError({ code: "fork_refused", message: error.message });
		}
		if (error.code === "aborted") {
			return new RunnerError({ code: "aborted", message: error.message });
		}
		return new RunnerError({ code: fallbackCode, message: error.message });
	}
	return new RunnerError({
		code: fallbackCode,
		message: error instanceof Error ? error.message : String(error),
	});
}

function extractEntryTextAndAttachments(entry: ThreadEntryRow): {
	readonly text?: string;
	readonly attachments: readonly Readonly<Record<string, unknown>>[];
} {
	const payload = parseJsonRecord(entry.payload_json);
	if (!payload) {
		return {
			...(entry.search_text.length > 0 ? { text: entry.search_text } : {}),
			attachments: [],
		};
	}

	const attachments: Readonly<Record<string, unknown>>[] = [];
	if (Array.isArray(payload.attachments)) {
		for (const item of payload.attachments) {
			if (isPlainRecord(item)) attachments.push(item);
		}
	}

	if (typeof payload.text === "string") {
		return { text: payload.text, attachments };
	}

	const messages = Array.isArray(payload.messages)
		? payload.messages
		: Array.isArray(payload.model)
			? payload.model
			: undefined;
	if (messages) {
		const parts: string[] = [];
		for (const msg of messages) {
			if (!isPlainRecord(msg)) continue;
			if (typeof msg.content === "string") {
				parts.push(msg.content);
			} else if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (!isPlainRecord(part)) continue;
					if (part.type === "text" && typeof part.text === "string") {
						parts.push(part.text);
					} else if (part.type === "image") {
						attachments.push(part);
					}
				}
			}
		}
		if (parts.length > 0) {
			return { text: parts.join("\n"), attachments };
		}
	}

	return {
		...(entry.search_text.length > 0 ? { text: entry.search_text } : {}),
		attachments,
	};
}

function isAssistantEntryWithToolCalls(entry: ThreadEntryRow): boolean {
	if (entry.kind !== "assistant") return false;
	const payload = parseJsonRecord(entry.payload_json);
	if (!payload) return false;
	if (Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0) {
		return true;
	}
	const messages = Array.isArray(payload.messages)
		? payload.messages
		: Array.isArray(payload.model)
			? payload.model
			: undefined;
	if (!messages) return false;
	for (const msg of messages) {
		if (!isPlainRecord(msg) || msg.role !== "assistant") continue;
		if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) return true;
		if (Array.isArray(msg.content)) {
			for (const part of msg.content) {
				if (isPlainRecord(part) && part.type === "toolCall") {
					return true;
				}
			}
		}
	}
	return false;
}

function resolvePriorVisibleEntryId(
	tx: ThreadReadTx,
	ancestry: readonly ConversationSegment[],
	targetEntryId: number,
): number | null {
	let bestPrior: number | null = null;
	for (const segment of ancestry) {
		const upper = Math.min(segment.upperEntryId, targetEntryId - 1);
		if (upper < 1) continue;
		const row = tx.get<{ readonly id: number }>(
			`SELECT id FROM thread_entries
			 WHERE conversation_id = ? AND id <= ?
			 ORDER BY id DESC
			 LIMIT 1`,
			segment.conversationId,
			upper,
		);
		if (row && (bestPrior === null || row.id > bestPrior)) {
			bestPrior = row.id;
		}
	}
	return bestPrior;
}

function resolveHistoricalWorkspace(
	tx: ThreadReadTx,
	ancestry: readonly ConversationSegment[],
): HistoricalWorkspaceRecord | null {
	for (const segment of ancestry) {
		const row = tx.get<{
			readonly conversation_id: number;
			readonly kind: string;
			readonly host_path: string | null;
			readonly repo_url: string | null;
			readonly repo_commit: string | null;
			readonly repo_branch: string | null;
			readonly workspace_ref: string | null;
		}>(
			`SELECT conversation_id, kind, host_path, repo_url, repo_commit, repo_branch, workspace_ref
			 FROM thread_workspaces
			 WHERE conversation_id = ?`,
			segment.conversationId,
		);
		if (row) {
			return {
				conversationId: row.conversation_id,
				kind: row.kind,
				hostPath: row.host_path,
				repoUrl: row.repo_url,
				repoCommit: row.repo_commit,
				repoBranch: row.repo_branch,
				workspaceRef: row.workspace_ref,
			};
		}
	}
	return null;
}

function resolveShadowCommitSha(
	tx: ThreadReadTx,
	ancestry: readonly ConversationSegment[],
	targetEntry: ThreadEntryRow,
): string | null {
	const payload = parseJsonRecord(targetEntry.payload_json);
	if (payload) {
		if (typeof payload.shadowCommitSha === "string" && payload.shadowCommitSha.length > 0) {
			return payload.shadowCommitSha;
		}
		const workspace = isPlainRecord(payload.workspace) ? payload.workspace : undefined;
		const checkpoint =
			workspace && isPlainRecord(workspace.checkpoint) ? workspace.checkpoint : undefined;
		if (checkpoint && typeof checkpoint.sha === "string" && checkpoint.sha.length > 0) {
			return checkpoint.sha;
		}
		if (checkpoint && typeof checkpoint.id === "string" && checkpoint.id.length > 0) {
			return checkpoint.id;
		}
	}

	const entryBranch = tx.get<{ readonly shadow_commit_sha: string | null }>(
		`SELECT shadow_commit_sha FROM thread_branches
		 WHERE parent_entry_id = ? AND shadow_commit_sha IS NOT NULL
		 ORDER BY created_ms DESC
		 LIMIT 1`,
		targetEntry.id,
	);
	if (entryBranch?.shadow_commit_sha) {
		return entryBranch.shadow_commit_sha;
	}

	for (const segment of ancestry) {
		const row = tx.get<{ readonly shadow_commit_sha: string | null }>(
			`SELECT shadow_commit_sha FROM thread_branches
			 WHERE conversation_id = ? AND shadow_commit_sha IS NOT NULL`,
			segment.conversationId,
		);
		if (row?.shadow_commit_sha) {
			return row.shadow_commit_sha;
		}
	}

	return null;
}

function collectRemovedEntriesAndEffects(
	tx: ThreadReadTx,
	ancestry: readonly ConversationSegment[],
	targetEntryId: number,
	excludeTarget: boolean,
): { readonly removedEntries: number; readonly effects: readonly RewindEffectSummary[] } {
	let removedEntries = 0;
	const effects: RewindEffectSummary[] = [];
	const lowerBound = excludeTarget ? targetEntryId + 1 : targetEntryId;

	for (const segment of ancestry) {
		if (segment.upperEntryId < lowerBound) continue;
		const rows = tx.all<ThreadEntryRow>(
			`SELECT * FROM thread_entries
			 WHERE conversation_id = ? AND id >= ? AND id <= ?
			 ORDER BY id ASC`,
			segment.conversationId,
			lowerBound,
			segment.upperEntryId,
		);
		for (const row of rows) {
			removedEntries += 1;
			if (effects.length >= 20) continue;
			const payload = parseJsonRecord(row.payload_json);
			const messages =
				payload && Array.isArray(payload.messages)
					? payload.messages
					: payload && Array.isArray(payload.model)
						? payload.model
						: undefined;
			if (!messages) continue;
			for (const msg of messages) {
				if (!isPlainRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.content)) {
					continue;
				}
				for (const part of msg.content) {
					if (
						isPlainRecord(part) &&
						part.type === "toolCall" &&
						typeof part.id === "string" &&
						typeof part.name === "string"
					) {
						if (effects.length < 20) {
							effects.push({
								entryId: row.id,
								toolName: part.name,
								callId: part.id,
								summary: `${part.name} (${part.id})`,
							});
						}
					}
				}
			}
		}
	}

	return { removedEntries, effects };
}

function findActiveTaskCollision(
	tx: ThreadReadTx,
	conversationIds: readonly number[],
):
	| {
			readonly id: number;
			readonly conversationId: number;
			readonly status: string;
			readonly kind: string;
	  }
	| undefined {
	const unique = [...new Set(conversationIds)];
	for (const convId of unique) {
		const row = tx.get<{
			readonly id: number;
			readonly conversation_id: number;
			readonly status: string;
			readonly kind: string;
		}>(
			`SELECT id, conversation_id, status, kind FROM thread_tasks
			 WHERE conversation_id = ? AND status IN ('queued', 'running', 'sleeping', 'parked')
			 LIMIT 1`,
			convId,
		);
		if (row) {
			return {
				id: row.id,
				conversationId: row.conversation_id,
				status: row.status,
				kind: row.kind,
			};
		}
	}
	return undefined;
}

function buildRewindNoticeText(
	mode: RewindMode,
	effects: readonly RewindEffectSummary[],
	restore: ShadowRestoreResult | undefined,
): string {
	const lines: string[] = [
		mode === "branch"
			? "This conversation branched from a prior entry."
			: "The conversation was rewound to an earlier point.",
	];
	for (const effect of effects) {
		lines.push(`- ${effect.summary}`);
	}
	if (restore !== undefined) {
		lines.push(
			`Workspace restore changed ${restore.restored.length} files, removed ${restore.removed.length}, and kept ${restore.skippedOwnerEdits.length} owner edits.`,
		);
	}
	return lines.join("\n");
}

function remapPathByAliases(path: string, aliases: readonly MovePathAlias[]): string | undefined {
	let best: { readonly depth: number; readonly next: string } | undefined;
	for (const alias of aliases) {
		const suffix = relative(alias.from, path);
		if (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) continue;
		const depth = alias.from.split(sep).filter(Boolean).length;
		if (!best || best.depth < depth) {
			best = { depth, next: join(alias.to, suffix) };
		}
	}
	return best?.next;
}

function metaToMirrorSummary(meta: ThreadMetaRow, mirroredAtMs: number): ThreadMirrorSummary {
	return {
		schemaVersion: 1,
		threadId: meta.thread_id,
		accountId: meta.account_id,
		kind: meta.kind,
		lifecycle: meta.lifecycle,
		title: meta.title,
		titleSource: meta.title_source,
		activeConversationId: meta.active_conversation_id,
		projectId: meta.project_id,
		staffId: meta.staff_id,
		role: meta.role,
		compactionProfile: meta.compaction_profile,
		pinned: meta.pinned === 1,
		pinOrderKey: meta.pin_order_key,
		writerEpoch: meta.writer_epoch,
		placementEpoch: meta.placement_epoch,
		hostId: meta.host_id,
		placementState: meta.placement_state,
		cleanClose: meta.clean_close === 1,
		nextCommitSeq: meta.next_commit_seq,
		updatedMs: meta.updated_ms,
		mirroredAtMs,
	};
}

export function makeRewindForkService(
	options: MakeRewindForkServiceOptions,
): Effect.Effect<RewindForkServiceContract> {
	return Effect.gen(function* () {
		const rewindLock = yield* Semaphore.make(1);

		const previewRewind: RewindForkServiceContract["previewRewind"] = (request) =>
			options.journal
				.read((tx) => {
					const ancestry = resolveConversationAncestrySync(tx, request.conversationId);
					if (!isEntryVisibleInAncestrySync(tx, ancestry, request.targetEntryId)) {
						throw new StoreError({
							code: "invalid_rewind_target",
							message: `Entry ${request.targetEntryId} is not visible in conversation ${request.conversationId}`,
						});
					}
					const entry = tx.getEntry(request.targetEntryId);
					if (!entry) {
						throw new StoreError({
							code: "invalid_rewind_target",
							message: `Entry ${request.targetEntryId} does not exist`,
						});
					}
					const priorEntryId = resolvePriorVisibleEntryId(tx, ancestry, request.targetEntryId);
					const workspace = resolveHistoricalWorkspace(tx, ancestry);
					const shadowCommitSha = resolveShadowCommitSha(tx, ancestry, entry);
					const mode = request.mode ?? "rewind";
					const excludeTarget = mode === "branch" || mode === "regenerate";
					const { removedEntries, effects } = collectRemovedEntriesAndEffects(
						tx,
						ancestry,
						request.targetEntryId,
						excludeTarget,
					);
					const { text, attachments } = extractEntryTextAndAttachments(entry);
					const meta = tx.getMeta();
					const collision = findActiveTaskCollision(tx, [
						request.conversationId,
						meta.active_conversation_id,
					]);
					return {
						conversationId: request.conversationId,
						targetEntryId: request.targetEntryId,
						priorEntryId,
						removedEntries,
						entryKind: entry.kind,
						...(text !== undefined ? { text } : {}),
						attachments,
						shadowCommitSha,
						workspace,
						effects,
						canRestoreFiles: shadowCommitSha !== null,
						hasActiveTaskCollision: collision !== undefined,
					} satisfies RewindPreviewResult;
				})
				.pipe(Effect.mapError((err) => mapStorageError(err, "rewind_refused")));

		const executeRewind: RewindForkServiceContract["executeRewind"] = (request) =>
			rewindLock.withPermit(
				Effect.gen(function* () {
					if (request.signal?.aborted) {
						return yield* Effect.fail(
							new RunnerError({ code: "aborted", message: "Rewind request aborted" }),
						);
					}

					const clock = yield* Clock.Clock;
					const nowMs = clock.currentTimeMillisUnsafe();
					const activate = request.activate ?? true;
					const restoreFiles =
						(request.mode === "rewind" || request.mode === "edit") && request.restoreFiles === true;
					const keepLocalEdits = request.keepLocalEdits ?? true;

					const requestDigest = sha256Hex(
						canonicalJson({
							op: "runner_rewind",
							mode: request.mode,
							conversationId: request.conversationId,
							targetEntryId: request.targetEntryId,
							activate,
							restoreFiles,
							label: request.label ?? null,
							editedText: request.editedText ?? null,
							editedContent: request.editedContent ?? null,
							editedAttachments: request.editedAttachments ?? null,
							keepLocalEdits,
						}),
					);

					const inspection = yield* options.journal
						.read((tx) => {
							const existing = tx.getRequest(request.requestId);
							if (existing) {
								if (existing.digest !== requestDigest) {
									throw new StoreError({
										code: "idempotency_conflict",
										message: `Rewind request "${request.requestId}" conflicts with prior rewind digest`,
									});
								}
								if (existing.state === "committed" && existing.result_json) {
									const parsed = JSON.parse(existing.result_json) as RewindExecuteResult;
									return { kind: "duplicate" as const, result: { ...parsed, duplicate: true } };
								}
								if (existing.state === "refused") {
									throw new StoreError({
										code: "invalid_rewind_target",
										message: `Rewind request "${request.requestId}" was previously refused`,
									});
								}
							}

							const ancestry = resolveConversationAncestrySync(tx, request.conversationId);
							if (!isEntryVisibleInAncestrySync(tx, ancestry, request.targetEntryId)) {
								throw new StoreError({
									code: "invalid_rewind_target",
									message: `Entry ${request.targetEntryId} is not visible in conversation ${request.conversationId}`,
								});
							}

							const targetEntry = tx.getEntry(request.targetEntryId);
							if (!targetEntry) {
								throw new StoreError({
									code: "invalid_rewind_target",
									message: `Entry ${request.targetEntryId} does not exist`,
								});
							}

							if (request.mode !== "branch" && targetEntry.kind !== "user") {
								throw new StoreError({
									code: "invalid_rewind_target",
									message: `Rewind mode "${request.mode}" requires a user entry anchor (found "${targetEntry.kind}")`,
								});
							}

							if (
								request.mode === "edit" &&
								request.editedText === undefined &&
								(request.editedContent === undefined || request.editedContent.length === 0)
							) {
								throw new StoreError({
									code: "invalid_rewind_target",
									message: `Rewind mode "edit" requires editedText or editedContent`,
								});
							}

							const meta = tx.getMeta();
							const collisionTargets = activate
								? [request.conversationId, meta.active_conversation_id]
								: [request.conversationId];
							const collision = findActiveTaskCollision(tx, collisionTargets);
							if (collision) {
								throw new StoreError({
									code: "active_tasks_present",
									message: `Cannot ${request.mode} conversation ${request.conversationId} while task ${collision.id} (${collision.kind}) is ${collision.status}`,
								});
							}

							const priorEntryId = resolvePriorVisibleEntryId(tx, ancestry, request.targetEntryId);
							const workspace = resolveHistoricalWorkspace(tx, ancestry);
							const shadowCommitSha = resolveShadowCommitSha(tx, ancestry, targetEntry);
							const excludeTarget = request.mode === "branch" || request.mode === "regenerate";
							const { effects } = collectRemovedEntriesAndEffects(
								tx,
								ancestry,
								request.targetEntryId,
								excludeTarget,
							);
							const { text, attachments } = extractEntryTextAndAttachments(targetEntry);
							return {
								kind: "ready" as const,
								targetEntry,
								priorEntryId,
								workspace,
								shadowCommitSha,
								effects,
								text,
								attachments,
							};
						})
						.pipe(Effect.mapError((err) => mapStorageError(err, "rewind_refused")));

					if (inspection.kind === "duplicate") {
						return inspection.result;
					}

					const restoreHook = request.shadowRestore ?? options.shadowRestore;
					let workspaceRestore: ShadowRestoreResult | undefined;

					if (restoreFiles) {
						if (inspection.shadowCommitSha === null) {
							return yield* Effect.fail(
								new RunnerError({
									code: "rewind_refused",
									message: `Workspace restore requested at entry ${request.targetEntryId}, but no shadow_commit_sha is recorded`,
								}),
							);
						}
						if (!restoreHook) {
							return yield* Effect.fail(
								new RunnerError({
									code: "rewind_refused",
									message:
										"Workspace restore requested, but no shadow-Git restore hook is configured",
								}),
							);
						}
						// invariant(03-hudson-durable-engine-effect-v4-architecture.md §4.2): run idempotent shadow-Git restore outside SQLite tx BEFORE committing branch admission so Git failure never leaves an inconsistent journal branch.
						workspaceRestore = yield* restoreHook({
							requestId: request.requestId,
							conversationId: request.conversationId,
							targetEntryId: request.targetEntryId,
							shadowCommitSha: inspection.shadowCommitSha,
							workspaceHostPath: inspection.workspace?.hostPath ?? null,
							...(request.signal !== undefined ? { signal: request.signal } : {}),
						});
					}

					const forkEntryId =
						request.mode === "branch" || request.mode === "regenerate"
							? request.targetEntryId
							: inspection.priorEntryId;

					let branchConversationId: number;
					let baseCommitSeq: number;

					if (forkEntryId !== null) {
						const branchResult = yield* options.copy
							.rewindBranch({
								connection: options.journal.connection,
								journal: options.journal,
								parentConversationId: request.conversationId,
								targetEntryId: forkEntryId,
								shadowCommitSha: inspection.shadowCommitSha,
								...(request.label !== undefined ? { label: request.label } : {}),
								userEditDecision: {
									restoreWorkspace: restoreFiles,
									keepLocalEdits,
									...(request.editedText !== undefined
										? { editedInputText: request.editedText }
										: {}),
									reason: request.mode,
								},
								activate,
								requestId: `${request.requestId}:store-branch`,
							})
							.pipe(Effect.mapError((err) => mapStorageError(err, "rewind_refused")));
						branchConversationId = branchResult.conversationId;
						baseCommitSeq = branchResult.commitSeq;
					} else {
						const created = yield* options.journal
							.commitBatch(
								[
									{
										_tag: "CreateConversation",
										parentConversationId: null,
										parentEntryId: null,
										createdMs: nowMs,
										setActive: activate,
									},
								],
								(applied) => {
									const first = applied.outcomes[0];
									if (first?._tag !== "CreateConversation") {
										throw new StoreError({
											code: "rewind_branch_failed",
											message: "CreateConversation did not return a conversationId",
										});
									}
									return {
										conversationId: first.conversationId,
										commitSeq: applied.batchSeq,
									};
								},
							)
							.pipe(Effect.mapError((err) => mapStorageError(err, "rewind_refused")));
						if (created._tag !== "Committed") {
							return yield* Effect.fail(
								new RunnerError({
									code: "rewind_refused",
									message: `Rewind branch creation refused: ${created.reason.message}`,
								}),
							);
						}
						branchConversationId = created.value.conversationId;
						baseCommitSeq = created.value.commitSeq;

						const setupOps: JournalOp[] = [
							{
								_tag: "UpsertBranch",
								conversationId: branchConversationId,
								parentConversationId: request.conversationId,
								parentEntryId: null,
								label: request.label ?? request.mode,
								shadowCommitSha: inspection.shadowCommitSha,
								createdMs: nowMs,
							},
						];
						if (inspection.workspace !== null) {
							setupOps.push({
								_tag: "UpsertWorkspace",
								conversationId: branchConversationId,
								kind: inspection.workspace.kind,
								hostPath: inspection.workspace.hostPath,
								repoUrl: inspection.workspace.repoUrl,
								repoCommit: inspection.workspace.repoCommit,
								repoBranch: inspection.workspace.repoBranch,
								workspaceRef: inspection.workspace.workspaceRef,
								updatedMs: nowMs,
							});
						}
						const setupBatch = yield* options.journal
							.commitBatch(setupOps, (applied) => applied.batchSeq)
							.pipe(Effect.mapError((err) => mapStorageError(err, "rewind_refused")));
						if (setupBatch._tag !== "Committed") {
							return yield* Effect.fail(
								new RunnerError({
									code: "rewind_refused",
									message: `Rewind branch metadata setup refused: ${setupBatch.reason.message}`,
								}),
							);
						}
						baseCommitSeq = setupBatch.value;
					}

					const omitNotice =
						request.mode === "branch" && isAssistantEntryWithToolCalls(inspection.targetEntry);

					const followOps: JournalOp[] = [];
					let noticeOpIndex = -1;
					let submissionOpIndex = -1;

					if (!omitNotice) {
						const noticeText = buildRewindNoticeText(
							request.mode,
							inspection.effects,
							workspaceRestore,
						);
						noticeOpIndex = followOps.length;
						followOps.push({
							_tag: "AppendEntry",
							conversationId: branchConversationId,
							kind: "notice",
							createdMs: nowMs,
							payloadJson: canonicalJson({
								v: 1,
								type: "rewound",
								mode: request.mode,
								toEntryId: request.targetEntryId,
								fromConversationId: request.conversationId,
								effects: inspection.effects.map((e) => e.summary),
								...(workspaceRestore !== undefined
									? {
											checkpointId: inspection.shadowCommitSha,
											workspaceRestore,
										}
									: {}),
								messages: [{ role: "user", content: noticeText, timestamp: nowMs }],
							}),
							searchText: noticeText,
						});
					}

					if (request.mode === "edit") {
						submissionOpIndex = followOps.length;
						followOps.push({
							_tag: "SubmitInput",
							conversationId: branchConversationId,
							requestId: `${request.requestId}:edit`,
							kind: "input",
							status: "queued",
							createdMs: nowMs,
							payloadJson: canonicalJson({
								...(request.editedText !== undefined ? { text: request.editedText } : {}),
								...(request.editedContent !== undefined ? { content: request.editedContent } : {}),
								...(request.editedAttachments !== undefined
									? { attachments: request.editedAttachments }
									: {}),
							}),
						});
					} else if (request.mode === "regenerate") {
						submissionOpIndex = followOps.length;
						followOps.push({
							_tag: "SubmitInput",
							conversationId: branchConversationId,
							requestId: `${request.requestId}:regenerate`,
							kind: "continue",
							status: "queued",
							createdMs: nowMs,
							payloadJson: canonicalJson({
								regenerateFromEntryId: request.targetEntryId,
							}),
						});
					}

					let noticeEntryId: number | undefined;
					let submissionId: number | undefined;
					let finalCommitSeq = baseCommitSeq;

					if (followOps.length > 0) {
						const followBatch = yield* options.journal
							.commitBatch(followOps, (applied) => {
								let capturedNoticeId: number | undefined;
								let capturedSubId: number | undefined;
								if (noticeOpIndex >= 0) {
									const out = applied.outcomes[noticeOpIndex];
									if (out?._tag === "AppendEntry") {
										capturedNoticeId = out.entryId;
									}
								}
								if (submissionOpIndex >= 0) {
									const out = applied.outcomes[submissionOpIndex];
									if (out?._tag === "SubmitInput") {
										capturedSubId = out.submissionId;
									}
								}
								return {
									commitSeq: applied.batchSeq,
									noticeEntryId: capturedNoticeId,
									submissionId: capturedSubId,
								};
							})
							.pipe(Effect.mapError((err) => mapStorageError(err, "rewind_refused")));
						if (followBatch._tag !== "Committed") {
							return yield* Effect.fail(
								new RunnerError({
									code: "rewind_refused",
									message: `Rewind follow-up commit refused: ${followBatch.reason.message}`,
								}),
							);
						}
						noticeEntryId = followBatch.value.noticeEntryId;
						submissionId = followBatch.value.submissionId;
						finalCommitSeq = followBatch.value.commitSeq;
					}

					const receipt: RewindExecuteResult = {
						requestId: request.requestId,
						mode: request.mode,
						sourceConversationId: request.conversationId,
						conversationId: branchConversationId as ConversationId,
						targetEntryId: request.targetEntryId,
						forkEntryId,
						activated: activate,
						duplicate: false,
						commitSeq: finalCommitSeq,
						shadowCommitSha: inspection.shadowCommitSha,
						...(noticeEntryId !== undefined ? { noticeEntryId } : {}),
						...(submissionId !== undefined ? { submissionId } : {}),
						...(workspaceRestore !== undefined ? { workspaceRestore } : {}),
						...(inspection.text !== undefined ? { text: inspection.text } : {}),
						...(inspection.attachments.length > 0 ? { attachments: inspection.attachments } : {}),
					};

					const receiptBatch = yield* options.journal
						.commitBatch(
							[
								{
									_tag: "RecordRequest",
									requestId: request.requestId,
									digest: requestDigest,
									state: "committed",
									resultJson: canonicalJson(receipt),
									createdMs: nowMs,
								},
								{
									_tag: "RecordEvent",
									atMs: nowMs,
									kind: "rewind_receipt",
									detailJson: canonicalJson({
										requestId: request.requestId,
										mode: request.mode,
										sourceConversationId: request.conversationId,
										conversationId: branchConversationId,
										targetEntryId: request.targetEntryId,
										forkEntryId,
										activated: activate,
										...(noticeEntryId !== undefined ? { noticeEntryId } : {}),
										...(submissionId !== undefined ? { submissionId } : {}),
										...(workspaceRestore !== undefined ? { workspaceRestore } : {}),
									}),
								},
							],
							(applied) => applied.batchSeq,
						)
						.pipe(Effect.mapError((err) => mapStorageError(err, "rewind_refused")));

					if (receiptBatch._tag !== "Committed") {
						return yield* Effect.fail(
							new RunnerError({
								code: "rewind_refused",
								message: `Rewind receipt commit refused: ${receiptBatch.reason.message}`,
							}),
						);
					}

					return {
						...receipt,
						commitSeq: receiptBatch.value,
					};
				}),
			);

		const sanitizeForkedThread: RewindForkServiceContract["sanitizeForkedThread"] = (request) =>
			Effect.gen(function* () {
				if (request.signal?.aborted) {
					return yield* Effect.fail(
						new RunnerError({ code: "aborted", message: "Fork sanitation aborted" }),
					);
				}

				const destinationWorkspace: WorkspaceSpec | undefined =
					request.destinationCwd !== undefined
						? {
								kind: request.workspace?.kind ?? "local",
								hostPath: request.destinationCwd,
								...(request.workspace?.repoUrl !== undefined
									? { repoUrl: request.workspace.repoUrl }
									: {}),
								...(request.workspace?.repoCommit !== undefined
									? { repoCommit: request.workspace.repoCommit }
									: {}),
								...(request.workspace?.repoBranch !== undefined
									? { repoBranch: request.workspace.repoBranch }
									: {}),
								...(request.workspace?.workspaceRef !== undefined
									? { workspaceRef: request.workspace.workspaceRef }
									: {}),
								...(request.workspace?.cwdRelative !== undefined
									? { cwdRelative: request.workspace.cwdRelative }
									: {}),
							}
						: request.workspace;

				const forkResult = yield* options.copy
					.forkThread({
						...request,
						...(destinationWorkspace !== undefined ? { workspace: destinationWorkspace } : {}),
					})
					.pipe(Effect.mapError((err) => mapStorageError(err, "fork_refused")));

				const clock = yield* Clock.Clock;
				const nowMs = clock.currentTimeMillisUnsafe();
				const profile: DurabilityProfile = request.profile ?? "safe";

				const sanitation = yield* Effect.scoped(
					Effect.gen(function* () {
						const canonicalDir = yield* Effect.try({
							try: () => assertPrivateDirectorySync(forkResult.targetDirectory).canonicalPath,
							catch: (err) => mapStorageError(err, "fork_refused"),
						});
						yield* acquireThreadLock(canonicalDir, request.runner).pipe(
							Effect.mapError((err) => mapStorageError(err, "fork_refused")),
						);
						const dbPath = join(canonicalDir, "thread.sqlite");
						const conn = yield* openSqliteDatabase(dbPath, profile, { create: false }).pipe(
							Effect.mapError((err) => mapStorageError(err, "fork_refused")),
						);

						const counts = yield* conn
							.writeImmediate((tx) => {
								const meta = tx.get<ThreadMetaRow>("SELECT * FROM thread_meta WHERE singleton = 1");
								if (!meta) {
									throw new StoreError({
										code: "missing_thread_meta",
										message: "Forked thread database is missing thread_meta",
									});
								}

								let nextCommitSeq = meta.next_commit_seq;
								let retiredDocuments = 0;

								const stalePlaceholders = STALE_FORK_DOCUMENT_KINDS.map(() => "?").join(", ");
								const openStaleDocs = tx.all<{ readonly id: number; readonly created_seq: number }>(
									`SELECT id, created_seq FROM thread_documents
									 WHERE retired_seq IS NULL AND kind IN (${stalePlaceholders})`,
									...STALE_FORK_DOCUMENT_KINDS,
								);

								for (const doc of openStaleDocs) {
									const retiredSeq = Math.max(nextCommitSeq, doc.created_seq + 1);
									tx.run(
										"UPDATE thread_documents SET retired_seq = ? WHERE id = ?",
										retiredSeq,
										doc.id,
									);
									nextCommitSeq = retiredSeq + 1;
									retiredDocuments += 1;
								}

								const taskChange = tx.run(
									`UPDATE thread_tasks
									 SET status = 'aborted', abort_requested = 1, wake_at_ms = NULL, updated_ms = ?
									 WHERE status IN ('queued', 'running', 'sleeping', 'parked')`,
									nowMs,
								);
								const clearedTasks = taskChange.changes;

								tx.run(
									"UPDATE thread_interactions SET status = 'cancelled', resolved_ms = ? WHERE status = 'open'",
									nowMs,
								);
								tx.run(
									"UPDATE thread_submissions SET status = 'aborted', settled_ms = ? WHERE status IN ('queued', 'placed')",
									nowMs,
								);
								tx.run("DELETE FROM thread_carry");

								let updatedWorkspaces = 0;
								if (request.destinationCwd !== undefined) {
									const wsChange = tx.run(
										`UPDATE thread_workspaces
										 SET host_path = ?, updated_ms = ?
										 WHERE kind <> 'none'`,
										request.destinationCwd,
										nowMs,
									);
									updatedWorkspaces = wsChange.changes;
									if (updatedWorkspaces === 0) {
										tx.run(
											`INSERT INTO thread_workspaces(
												conversation_id, kind, host_path, updated_ms
											) VALUES (?, ?, ?, ?)
											ON CONFLICT(conversation_id) DO UPDATE SET
												host_path = excluded.host_path,
												updated_ms = excluded.updated_ms`,
											meta.active_conversation_id,
											destinationWorkspace?.kind ?? "local",
											request.destinationCwd,
											nowMs,
										);
										updatedWorkspaces = 1;
									}
								}

								tx.run(
									`UPDATE thread_meta
									 SET next_commit_seq = ?, clean_close = 1, updated_ms = max(updated_ms, ?)
									 WHERE singleton = 1`,
									nextCommitSeq,
									nowMs,
								);

								const refreshedMeta = tx.get<ThreadMetaRow>(
									"SELECT * FROM thread_meta WHERE singleton = 1",
								);
								if (!refreshedMeta) {
									throw new StoreError({
										code: "missing_thread_meta",
										message: "Forked thread_meta vanished during sanitation",
									});
								}

								tx.run(
									`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
									 VALUES (?, 'fork_sanitized', ?, ?, ?, ?, ?)`,
									nowMs,
									refreshedMeta.host_id,
									refreshedMeta.placement_epoch,
									refreshedMeta.writer_epoch,
									nextCommitSeq,
									canonicalJson({
										sourceThreadId: request.sourceThreadId,
										targetThreadId: request.targetThreadId,
										retiredDocuments,
										clearedTasks,
										updatedWorkspaces,
										destinationCwd:
											request.destinationCwd ?? destinationWorkspace?.hostPath ?? null,
									}),
								);

								return {
									retiredDocuments,
									clearedTasks,
									updatedWorkspaces,
									summary: metaToMirrorSummary(refreshedMeta, nowMs),
								};
							})
							.pipe(Effect.mapError((err) => mapStorageError(err, "fork_refused")));

						yield* conn.checkpoint("TRUNCATE").pipe(Effect.ignore);
						yield* conn.close.pipe(Effect.mapError((err) => mapStorageError(err, "fork_refused")));
						yield* Effect.try({
							try: () => publishThreadMirrorSync(canonicalDir, counts.summary),
							catch: (err) => mapStorageError(err, "fork_refused"),
						});
						return counts;
					}),
				);

				return {
					fork: forkResult,
					retiredDocuments: sanitation.retiredDocuments,
					clearedTasks: sanitation.clearedTasks,
					updatedWorkspaces: sanitation.updatedWorkspaces,
					destinationCwd: request.destinationCwd ?? destinationWorkspace?.hostPath ?? null,
				};
			});

		const checkMoveAdmission: RewindForkServiceContract["checkMoveAdmission"] = (request) =>
			Effect.gen(function* () {
				const clock = yield* Clock.Clock;
				const checkedAtMs = clock.currentTimeMillisUnsafe();

				if (request.requiredCapabilities !== undefined) {
					const supported = request.supportedCapabilities ?? SUPPORTED_THREAD_CAPABILITIES;
					for (const [name, minVersion] of Object.entries(request.requiredCapabilities)) {
						const have = supported[name];
						if (have === undefined || have < minVersion) {
							return yield* Effect.fail(
								new RunnerError({
									code: "handoff_blocked",
									message: `Host lacks required move capability "${name}" >= ${minVersion}`,
								}),
							);
						}
					}
				}

				// invariant(03-hudson-durable-engine-effect-v4-architecture.md §4.2): E7 read-only admission verifies staged import schema, capabilities, digest, and sidecars via isolated immutable reader before opening writable.
				const verified = yield* options.recovery
					.verifyStagedImport(request)
					.pipe(Effect.mapError((err) => mapStorageError(err, "handoff_blocked")));

				return {
					admitted: true,
					verified,
					checkedAtMs,
				};
			});

		const activateMovedThread: RewindForkServiceContract["activateMovedThread"] = (request) =>
			Effect.gen(function* () {
				if (request.signal?.aborted) {
					return yield* Effect.fail(
						new RunnerError({ code: "aborted", message: "Move activation aborted" }),
					);
				}

				let admission: MoveAdmissionReport | undefined;
				if (!request.skipPreflightVerify) {
					const canonicalDir = yield* Effect.try({
						try: () => assertPrivateDirectorySync(request.directory).canonicalPath,
						catch: (err) => mapStorageError(err, "handoff_blocked"),
					});
					const expectedThreadId =
						request.expectedThreadId ?? canonicalDir.split(sep).filter(Boolean).at(-1) ?? "";
					admission = yield* checkMoveAdmission({
						databasePath: join(canonicalDir, "thread.sqlite"),
						expectedThreadId,
						expectedSourceHostId: request.sourceHostId,
						expectedSourcePlacementEpoch: request.targetPlacementEpoch - 1,
						expectedSnapshotDigest: request.expectedSnapshotDigest,
						...(request.restoredHeadEntryId !== undefined
							? { expectedRestoredHeadEntryId: request.restoredHeadEntryId }
							: {}),
						...(request.requiredCapabilities !== undefined
							? { requiredCapabilities: request.requiredCapabilities }
							: {}),
						...(request.supportedCapabilities !== undefined
							? { supportedCapabilities: request.supportedCapabilities }
							: {}),
						...(request.signal !== undefined ? { signal: request.signal } : {}),
					});
				}

				const effectiveWorkspace: WorkspaceSpec | undefined =
					request.destinationCwd !== undefined
						? {
								kind: request.workspace?.kind ?? "local",
								hostPath: request.destinationCwd,
								...(request.workspace?.repoUrl !== undefined
									? { repoUrl: request.workspace.repoUrl }
									: {}),
								...(request.workspace?.repoCommit !== undefined
									? { repoCommit: request.workspace.repoCommit }
									: {}),
								...(request.workspace?.repoBranch !== undefined
									? { repoBranch: request.workspace.repoBranch }
									: {}),
								...(request.workspace?.workspaceRef !== undefined
									? { workspaceRef: request.workspace.workspaceRef }
									: {}),
							}
						: request.workspace;

				const activation = yield* options.recovery
					.activateImportedThread({
						...request,
						...(effectiveWorkspace !== undefined ? { workspace: effectiveWorkspace } : {}),
					})
					.pipe(Effect.mapError((err) => mapStorageError(err, "handoff_blocked")));

				const clock = yield* Clock.Clock;
				const nowMs = clock.currentTimeMillisUnsafe();
				const needsPathRewrite =
					request.destinationCwd !== undefined ||
					(request.cwdMap !== undefined && Object.keys(request.cwdMap).length > 0) ||
					(request.pathAliases !== undefined && request.pathAliases.length > 0);

				let rewrittenConversations: readonly number[] = [];

				if (needsPathRewrite) {
					rewrittenConversations = yield* rewriteActivatedPaths(
						request.directory,
						request.runner,
						request.profile ?? "safe",
						request.migrationId,
						nowMs,
						{
							...(request.destinationCwd !== undefined
								? { destinationCwd: request.destinationCwd }
								: {}),
							...(request.cwdMap !== undefined ? { cwdMap: request.cwdMap } : {}),
							...(request.pathAliases !== undefined ? { pathAliases: request.pathAliases } : {}),
						},
					);
				}

				return {
					activation,
					...(admission !== undefined ? { admission } : {}),
					rewrittenConversations,
					destinationCwd: request.destinationCwd ?? effectiveWorkspace?.hostPath ?? null,
					placementEpoch: activation.placementEpoch,
				};
			});

		return {
			previewRewind,
			executeRewind,
			sanitizeForkedThread,
			checkMoveAdmission,
			activateMovedThread,
		};
	});
}

function rewriteActivatedPaths(
	directory: string,
	runner: RunnerLockIdentity,
	profile: DurabilityProfile,
	migrationId: string,
	nowMs: number,
	paths: {
		readonly destinationCwd?: string;
		readonly cwdMap?: Readonly<Record<string, string>>;
		readonly pathAliases?: readonly MovePathAlias[];
	},
): Effect.Effect<readonly number[], RunnerError> {
	return Effect.scoped(
		Effect.gen(function* () {
			const canonicalDir = yield* Effect.try({
				try: () => assertPrivateDirectorySync(directory).canonicalPath,
				catch: (err) => mapStorageError(err, "handoff_blocked"),
			});
			yield* acquireThreadLock(canonicalDir, runner).pipe(
				Effect.mapError((err) => mapStorageError(err, "handoff_blocked")),
			);
			const dbPath = join(canonicalDir, "thread.sqlite");
			const conn = yield* openSqliteDatabase(dbPath, profile, { create: false }).pipe(
				Effect.mapError((err) => mapStorageError(err, "handoff_blocked")),
			);

			const outcome = yield* conn
				.writeImmediate((tx) => {
					const meta = tx.get<ThreadMetaRow>("SELECT * FROM thread_meta WHERE singleton = 1");
					if (!meta) {
						throw new StoreError({
							code: "missing_thread_meta",
							message: "Activated thread database is missing thread_meta",
						});
					}
					const rewritten: number[] = [];
					const workspaces = tx.all<{
						readonly conversation_id: number;
						readonly host_path: string | null;
					}>(
						"SELECT conversation_id, host_path FROM thread_workspaces ORDER BY conversation_id ASC",
					);

					for (const ws of workspaces) {
						const mappedFromAliases =
							ws.host_path !== null && paths.pathAliases && paths.pathAliases.length > 0
								? remapPathByAliases(ws.host_path, paths.pathAliases)
								: undefined;
						const mappedFromMap = paths.cwdMap?.[String(ws.conversation_id)];
						const nextHostPath = mappedFromAliases ?? mappedFromMap ?? paths.destinationCwd;
						if (nextHostPath !== undefined && nextHostPath !== ws.host_path) {
							tx.run(
								"UPDATE thread_workspaces SET host_path = ?, updated_ms = ? WHERE conversation_id = ?",
								nextHostPath,
								nowMs,
								ws.conversation_id,
							);
							rewritten.push(ws.conversation_id);
						}
					}

					if (workspaces.length === 0 && paths.destinationCwd !== undefined) {
						tx.run(
							`INSERT INTO thread_workspaces(conversation_id, kind, host_path, updated_ms)
							 VALUES (?, 'local', ?, ?)`,
							meta.active_conversation_id,
							paths.destinationCwd,
							nowMs,
						);
						rewritten.push(meta.active_conversation_id);
					}

					const nextCommitSeq = meta.next_commit_seq + 1;
					const openControl = tx.all<{ readonly id: number; readonly created_seq: number }>(
						`SELECT id, created_seq FROM thread_documents
						 WHERE retired_seq IS NULL AND kind IN ('hudson.control', 'hudson.pause')`,
					);
					let seqCursor = nextCommitSeq;
					for (const doc of openControl) {
						const retiredSeq = Math.max(seqCursor, doc.created_seq + 1);
						tx.run("UPDATE thread_documents SET retired_seq = ? WHERE id = ?", retiredSeq, doc.id);
						seqCursor = retiredSeq + 1;
					}

					tx.run(
						`UPDATE thread_meta
						 SET next_commit_seq = ?, clean_close = 1, updated_ms = max(updated_ms, ?)
						 WHERE singleton = 1`,
						seqCursor,
						nowMs,
					);

					const updatedMeta = tx.get<ThreadMetaRow>(
						"SELECT * FROM thread_meta WHERE singleton = 1",
					);
					if (!updatedMeta) {
						throw new StoreError({
							code: "missing_thread_meta",
							message: "Activated thread_meta vanished during path rewrite",
						});
					}

					tx.run(
						`INSERT INTO thread_events(at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json)
						 VALUES (?, 'move_cwd_rewritten', ?, ?, ?, ?, ?)`,
						nowMs,
						updatedMeta.host_id,
						updatedMeta.placement_epoch,
						updatedMeta.writer_epoch,
						seqCursor,
						canonicalJson({
							migrationId,
							rewrittenConversations: rewritten,
							destinationCwd: paths.destinationCwd ?? null,
							aliasCount: paths.pathAliases?.length ?? 0,
						}),
					);

					return {
						rewritten,
						summary: metaToMirrorSummary(updatedMeta, nowMs),
					};
				})
				.pipe(Effect.mapError((err) => mapStorageError(err, "handoff_blocked")));

			yield* conn.checkpoint("TRUNCATE").pipe(Effect.ignore);
			yield* conn.close.pipe(Effect.mapError((err) => mapStorageError(err, "handoff_blocked")));
			yield* Effect.try({
				try: () => publishThreadMirrorSync(canonicalDir, outcome.summary),
				catch: (err) => mapStorageError(err, "handoff_blocked"),
			});
			return outcome.rewritten;
		}),
	);
}

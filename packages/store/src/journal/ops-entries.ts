import { SEARCH_TEXT_MAX_UTF8_BYTES, truncateSearchTextUtf8 } from "../schema-v1.ts";
import type { SqliteSyncTx } from "../sqlite.ts";
import {
	allocateSeqAtLeast,
	assertValidJsonString,
	type BatchMutableState,
	isEntryVisibleInConversation,
	mintRecordId,
	refuse,
} from "./ops-common.ts";
import type { AppliedOpOutcome, JournalOp } from "./types.ts";

export function applyAppendEntry(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "AppendEntry" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "AppendEntry" }> {
	const conv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.conversationId,
	);
	if (!conv) {
		refuse("missing_conversation", `Conversation ${op.conversationId} does not exist`);
	}
	assertValidJsonString(op.payloadJson, "AppendEntry.payloadJson");

	if (op.byTaskId !== undefined && op.byTaskId !== null) {
		const task = tx.get<{ id: number; conversation_id: number }>(
			"SELECT id, conversation_id FROM thread_tasks WHERE id = ?",
			op.byTaskId,
		);
		if (!task) {
			refuse("missing_task", `Referenced task ${op.byTaskId} does not exist`);
		}
		if (task.conversation_id !== op.conversationId) {
			refuse(
				"invalid_lineage",
				`Referenced task ${op.byTaskId} belongs to conversation ${task.conversation_id}, not ${op.conversationId}`,
			);
		}
	}

	const entryId = mintRecordId(state);

	const commitSeq = allocateSeqAtLeast(state, state.currentSeq);
	let resolvedHead: number | null;
	if (op.headEntryId === "self") {
		resolvedHead = entryId;
	} else if (typeof op.headEntryId === "number") {
		if (!isEntryVisibleInConversation(tx, op.conversationId, op.headEntryId, entryId - 1)) {
			refuse(
				"invalid_lineage",
				`head_entry_id ${op.headEntryId} is not ancestor-visible in conversation ${op.conversationId}`,
				{ conversationId: op.conversationId, headEntryId: op.headEntryId },
			);
		}
		resolvedHead = op.headEntryId;
	} else {
		resolvedHead = null;
	}

	const rawSearch = op.searchText ?? "";
	const searchText =
		op.truncateSearchText === false
			? rawSearch
			: truncateSearchTextUtf8(rawSearch, SEARCH_TEXT_MAX_UTF8_BYTES);

	tx.run(
		`INSERT INTO thread_entries(
			id, conversation_id, commit_seq, kind, head_entry_id, turn_id, by_task_id, created_ms, payload_json, search_text
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		entryId,
		op.conversationId,
		commitSeq,
		op.kind,
		resolvedHead,
		op.turnId ?? null,
		op.byTaskId ?? null,
		op.createdMs ?? nowMs,
		op.payloadJson,
		searchText,
	);
	// invariant(03-hudson-durable-engine-effect-v4-architecture §3): maintain external-content thread_fts in the same transaction as thread_entries.
	tx.run("INSERT INTO thread_fts(rowid, search_text) VALUES (?, ?)", entryId, searchText);

	state.touchedConversations.add(op.conversationId);
	return {
		_tag: "AppendEntry",
		entryId,
		headEntryId: resolvedHead,
		commitSeq,
	};
}

export function applyCreateConversation(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "CreateConversation" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "CreateConversation" }> {
	const hasOwnerConv = op.ownerConversationId !== undefined && op.ownerConversationId !== null;
	const hasOwnerTask = op.ownerTaskId !== undefined && op.ownerTaskId !== null;
	if (hasOwnerConv !== hasOwnerTask) {
		refuse(
			"invalid_op",
			"ownerConversationId and ownerTaskId must both be present or both be null",
		);
	}
	if (op.parentConversationId !== undefined && op.parentConversationId !== null) {
		const parent = tx.get<{ id: number }>(
			"SELECT id FROM thread_conversations WHERE id = ?",
			op.parentConversationId,
		);
		if (!parent) {
			refuse(
				"missing_conversation",
				`Parent conversation ${op.parentConversationId} does not exist`,
			);
		}
		if (op.parentEntryId !== undefined && op.parentEntryId !== null) {
			if (!isEntryVisibleInConversation(tx, op.parentConversationId, op.parentEntryId)) {
				refuse(
					"invalid_lineage",
					`parent_entry_id ${op.parentEntryId} is not visible in parent conversation ${op.parentConversationId}`,
				);
			}
		}
	} else if (op.parentEntryId !== undefined && op.parentEntryId !== null) {
		refuse("invalid_lineage", "parentEntryId requires parentConversationId");
	}

	if (hasOwnerConv && hasOwnerTask) {
		const ownerConv = tx.get<{ id: number }>(
			"SELECT id FROM thread_conversations WHERE id = ?",
			op.ownerConversationId as number,
		);
		if (!ownerConv) {
			refuse(
				"missing_conversation",
				`Owner conversation ${String(op.ownerConversationId)} does not exist`,
			);
		}
		const ownerTask = tx.get<{ id: number; conversation_id: number }>(
			"SELECT id, conversation_id FROM thread_tasks WHERE id = ?",
			op.ownerTaskId as number,
		);
		if (!ownerTask) {
			refuse("missing_task", `Owner task ${String(op.ownerTaskId)} does not exist`);
		}
		if (ownerTask.conversation_id !== op.ownerConversationId) {
			refuse(
				"invalid_lineage",
				`Owner task ${ownerTask.id} belongs to conversation ${ownerTask.conversation_id}, not ${String(op.ownerConversationId)}`,
			);
		}
	}

	const convId = mintRecordId(state);
	tx.run(
		`INSERT INTO thread_conversations(
			id, parent_conversation_id, parent_entry_id, owner_conversation_id, owner_task_id, created_ms
		) VALUES (?, ?, ?, ?, ?, ?)`,
		convId,
		op.parentConversationId ?? null,
		op.parentEntryId ?? null,
		op.ownerConversationId ?? null,
		op.ownerTaskId ?? null,
		op.createdMs ?? nowMs,
	);
	tx.run("INSERT INTO thread_context(conversation_id, prefix_epoch) VALUES (?, 1)", convId);
	if (op.setActive) {
		tx.run("UPDATE thread_meta SET active_conversation_id = ? WHERE singleton = 1", convId);
		state.threadWide = true;
	}
	state.touchedConversations.add(convId);
	return { _tag: "CreateConversation", conversationId: convId };
}

export function applyUpsertWorkspace(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "UpsertWorkspace" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "UpsertWorkspace" }> {
	const conv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.conversationId,
	);
	if (!conv) {
		refuse("missing_conversation", `Conversation ${op.conversationId} does not exist`);
	}
	tx.run(
		`INSERT INTO thread_workspaces(
			conversation_id, kind, host_path, repo_url, repo_commit, repo_branch, workspace_ref, updated_ms
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(conversation_id) DO UPDATE SET
			kind = excluded.kind,
			host_path = excluded.host_path,
			repo_url = excluded.repo_url,
			repo_commit = excluded.repo_commit,
			repo_branch = excluded.repo_branch,
			workspace_ref = excluded.workspace_ref,
			updated_ms = excluded.updated_ms`,
		op.conversationId,
		op.kind,
		op.hostPath ?? null,
		op.repoUrl ?? null,
		op.repoCommit ?? null,
		op.repoBranch ?? null,
		op.workspaceRef ?? null,
		op.updatedMs ?? nowMs,
	);
	state.touchedConversations.add(op.conversationId);
	return { _tag: "UpsertWorkspace", conversationId: op.conversationId };
}

export function applyUpsertBranch(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "UpsertBranch" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "UpsertBranch" }> {
	const conv = tx.get<{ id: number }>(
		"SELECT id FROM thread_conversations WHERE id = ?",
		op.conversationId,
	);
	if (!conv) {
		refuse("missing_conversation", `Conversation ${op.conversationId} does not exist`);
	}
	if (op.parentConversationId !== undefined && op.parentConversationId !== null) {
		const parent = tx.get<{ id: number }>(
			"SELECT id FROM thread_conversations WHERE id = ?",
			op.parentConversationId,
		);
		if (!parent) {
			refuse(
				"missing_conversation",
				`Parent conversation ${op.parentConversationId} does not exist`,
			);
		}
		if (op.parentEntryId !== undefined && op.parentEntryId !== null) {
			if (!isEntryVisibleInConversation(tx, op.parentConversationId, op.parentEntryId)) {
				refuse(
					"invalid_lineage",
					`Parent entry ${op.parentEntryId} is not visible in parent conversation ${op.parentConversationId}`,
				);
			}
		}
	} else if (op.parentEntryId !== undefined && op.parentEntryId !== null) {
		refuse("invalid_lineage", "UpsertBranch parentEntryId requires parentConversationId");
	}
	tx.run(
		`INSERT INTO thread_branches(
			conversation_id, parent_conversation_id, parent_entry_id, label, shadow_commit_sha, created_ms
		) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(conversation_id) DO UPDATE SET
			parent_conversation_id = excluded.parent_conversation_id,
			parent_entry_id = excluded.parent_entry_id,
			label = excluded.label,
			shadow_commit_sha = excluded.shadow_commit_sha`,
		op.conversationId,
		op.parentConversationId ?? null,
		op.parentEntryId ?? null,
		op.label ?? null,
		op.shadowCommitSha ?? null,
		op.createdMs ?? nowMs,
	);
	state.touchedConversations.add(op.conversationId);
	return { _tag: "UpsertBranch", conversationId: op.conversationId };
}

export function applyAttachBlobRef(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "AttachBlobRef" }>,
	state: BatchMutableState,
	nowMs: number,
): Extract<AppliedOpOutcome, { _tag: "AttachBlobRef" }> {
	const entry = tx.get<{ id: number; conversation_id: number }>(
		"SELECT id, conversation_id FROM thread_entries WHERE id = ?",
		op.entryId,
	);
	if (!entry) {
		refuse("missing_entry", `Entry ${op.entryId} does not exist`);
	}
	const digest = op.blob?.sha256 ?? op.sha256;
	if (!digest) {
		refuse("invalid_op", "AttachBlobRef requires either blob or sha256");
	}
	if (op.blob) {
		const existingBlob = tx.get<{ sha256: string; bytes: number }>(
			"SELECT sha256, bytes FROM thread_blobs WHERE sha256 = ?",
			op.blob.sha256,
		);
		if (existingBlob) {
			if (existingBlob.bytes !== op.blob.bytes) {
				refuse(
					"blob_size_mismatch",
					`Blob ${op.blob.sha256} already exists with ${existingBlob.bytes} bytes, got ${op.blob.bytes}`,
				);
			}
		} else {
			tx.run(
				`INSERT INTO thread_blobs(
					sha256, bytes, media_type, name, origin, width, height, created_ms, expires_ms
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				op.blob.sha256,
				op.blob.bytes,
				op.blob.mediaType,
				op.blob.name ?? null,
				op.blob.origin,
				op.blob.width ?? null,
				op.blob.height ?? null,
				op.blob.createdMs ?? nowMs,
				op.blob.expiresMs ?? null,
			);
		}
	} else {
		const existingBlob = tx.get<{ sha256: string }>(
			"SELECT sha256 FROM thread_blobs WHERE sha256 = ?",
			digest,
		);
		if (!existingBlob) {
			refuse("missing_blob", `Blob ${digest} does not exist in thread_blobs`);
		}
	}

	tx.run(
		"INSERT INTO thread_blob_refs(entry_id, sha256, role) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
		op.entryId,
		digest,
		op.role,
	);
	state.touchedConversations.add(entry.conversation_id);
	return { _tag: "AttachBlobRef", entryId: op.entryId, sha256: digest, role: op.role };
}

import type { SqliteSyncTx } from "../sqlite.ts";
import {
	allocateSeqAtLeast,
	assertValidJsonString,
	type BatchMutableState,
	mintRecordId,
	refuse,
} from "./ops-common.ts";
import type { AppliedOpOutcome, JournalOp, ThreadDocumentRow } from "./types.ts";

export function applyCreateDocument(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "CreateDocument" }>,
	state: BatchMutableState,
): Extract<AppliedOpOutcome, { _tag: "CreateDocument" }> {
	const definitionVersion = op.definitionVersion ?? 1;
	if (!Number.isSafeInteger(definitionVersion) || definitionVersion < 1) {
		refuse("invalid_op", "CreateDocument.definitionVersion must be >= 1");
	}
	assertValidJsonString(op.initialPayloadJson, "CreateDocument.initialPayloadJson");

	const isFamily = op.isFamily ? 1 : 0;
	const familyKey = op.familyKey ?? "";
	if (!op.isFamily && familyKey !== "") {
		refuse("invalid_document_scope", "Non-family document must use empty familyKey");
	}

	let taskConversationId: number | undefined;
	if (op.scopeKind === "thread") {
		if (op.ownerId !== 0) {
			refuse("invalid_document_scope", "Thread-scoped document requires ownerId = 0");
		}
	} else if (op.scopeKind === "conversation") {
		if (op.ownerId <= 0) {
			refuse("invalid_document_scope", "Conversation-scoped document requires ownerId > 0");
		}
		const conv = tx.get<{ id: number }>(
			"SELECT id FROM thread_conversations WHERE id = ?",
			op.ownerId,
		);
		if (!conv) {
			refuse("missing_conversation", `Conversation ${op.ownerId} does not exist`);
		}
	} else {
		if (op.ownerId <= 0) {
			refuse("invalid_document_scope", "Task-scoped document requires ownerId > 0");
		}
		const task = tx.get<{ id: number; conversation_id: number }>(
			"SELECT id, conversation_id FROM thread_tasks WHERE id = ?",
			op.ownerId,
		);
		if (!task) {
			refuse("missing_task", `Task ${op.ownerId} does not exist`);
		}
		taskConversationId = task.conversation_id;
	}

	const existingOpen = tx.get<{ id: number }>(
		`SELECT id FROM thread_documents
		WHERE kind = ? AND scope_kind = ? AND owner_id = ? AND is_family = ? AND family_key = ? AND retired_seq IS NULL`,
		op.kind,
		op.scopeKind,
		op.ownerId,
		isFamily,
		familyKey,
	);
	if (existingOpen) {
		refuse(
			"document_already_exists",
			`Open document already exists for (${op.kind}, ${op.scopeKind}, ${op.ownerId}, ${familyKey})`,
			{ documentId: existingOpen.id },
		);
	}

	const latestHistorical = tx.get<{ created_seq: number; retired_seq: number | null }>(
		`SELECT created_seq, retired_seq FROM thread_documents
		WHERE kind = ? AND scope_kind = ? AND owner_id = ? AND is_family = ? AND family_key = ?
		ORDER BY created_seq DESC
		LIMIT 1`,
		op.kind,
		op.scopeKind,
		op.ownerId,
		isFamily,
		familyKey,
	);
	// invariant(03-hudson-durable-engine-effect-v4-architecture §3): enforce strictly non-overlapping half-open [created_seq, retired_seq) lifetimes so as_of(seq) always resolves at most 1 incarnation.
	const minCreatedSeq =
		latestHistorical && latestHistorical.retired_seq !== null
			? Math.max(state.currentSeq, latestHistorical.retired_seq)
			: state.currentSeq;
	const createdSeq = allocateSeqAtLeast(state, minCreatedSeq);

	const documentId = mintRecordId(state);
	tx.run(
		`INSERT INTO thread_documents(
			id, kind, definition_version, scope_kind, owner_id, is_family, family_key, history_mode, fork_mode, created_seq, retired_seq
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
		documentId,
		op.kind,
		definitionVersion,
		op.scopeKind,
		op.ownerId,
		isFamily,
		familyKey,
		op.historyMode,
		op.forkMode,
		createdSeq,
	);
	tx.run(
		`INSERT INTO thread_doc_revisions(
			document_id, seq, definition_version, rev_kind, payload_json
		) VALUES (?, ?, ?, 'base', ?)`,
		documentId,
		createdSeq,
		definitionVersion,
		op.initialPayloadJson,
	);

	if (op.scopeKind === "conversation") {
		state.touchedConversations.add(op.ownerId);
	} else if (op.scopeKind === "task" && taskConversationId !== undefined) {
		state.touchedConversations.add(taskConversationId);
	} else if (op.scopeKind === "thread") {
		state.threadWide = true;
	}
	return { _tag: "CreateDocument", documentId, createdSeq };
}

export function applyWriteDocRevision(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "WriteDocRevision" }>,
	state: BatchMutableState,
): Extract<AppliedOpOutcome, { _tag: "WriteDocRevision" }> {
	assertValidJsonString(op.payloadJson, "WriteDocRevision.payloadJson");
	const doc = tx.get<ThreadDocumentRow>(
		"SELECT * FROM thread_documents WHERE id = ?",
		op.documentId,
	);
	if (!doc) {
		refuse("missing_document", `Document ${op.documentId} does not exist`);
	}
	if (doc.retired_seq !== null) {
		refuse("document_retired", `Document ${op.documentId} was retired at seq ${doc.retired_seq}`);
	}

	const definitionVersion = op.definitionVersion ?? doc.definition_version;
	const maxRev = tx.get<{ max_seq: number | null }>(
		"SELECT MAX(seq) AS max_seq FROM thread_doc_revisions WHERE document_id = ?",
		op.documentId,
	);
	const requiredSeq =
		maxRev && maxRev.max_seq !== null && maxRev.max_seq >= state.currentSeq
			? maxRev.max_seq + 1
			: state.currentSeq;
	const seq = allocateSeqAtLeast(state, requiredSeq);

	if (doc.history_mode === "latest" && op.revKind === "base") {
		tx.run("DELETE FROM thread_doc_revisions WHERE document_id = ?", op.documentId);
	}
	tx.run(
		`INSERT INTO thread_doc_revisions(
			document_id, seq, definition_version, rev_kind, payload_json
		) VALUES (?, ?, ?, ?, ?)`,
		op.documentId,
		seq,
		definitionVersion,
		op.revKind,
		op.payloadJson,
	);
	if (definitionVersion !== doc.definition_version) {
		tx.run(
			"UPDATE thread_documents SET definition_version = ? WHERE id = ?",
			definitionVersion,
			op.documentId,
		);
	}

	if (doc.scope_kind === "conversation") {
		state.touchedConversations.add(doc.owner_id);
	} else if (doc.scope_kind === "task") {
		const ownerTask = tx.get<{ conversation_id: number }>(
			"SELECT conversation_id FROM thread_tasks WHERE id = ?",
			doc.owner_id,
		);
		if (ownerTask) {
			state.touchedConversations.add(ownerTask.conversation_id);
		}
	} else if (doc.scope_kind === "thread") {
		state.threadWide = true;
	}
	return { _tag: "WriteDocRevision", documentId: op.documentId, seq };
}

export function applyRetireDocument(
	tx: SqliteSyncTx,
	op: Extract<JournalOp, { _tag: "RetireDocument" }>,
	state: BatchMutableState,
): Extract<AppliedOpOutcome, { _tag: "RetireDocument" }> {
	const doc = tx.get<ThreadDocumentRow>(
		"SELECT * FROM thread_documents WHERE id = ?",
		op.documentId,
	);
	if (!doc) {
		refuse("missing_document", `Document ${op.documentId} does not exist`);
	}
	if (doc.retired_seq !== null) {
		refuse(
			"document_already_retired",
			`Document ${op.documentId} is already retired at seq ${doc.retired_seq}`,
		);
	}
	const maxRev = tx.get<{ max_seq: number | null }>(
		"SELECT MAX(seq) AS max_seq FROM thread_doc_revisions WHERE document_id = ?",
		op.documentId,
	);
	const minRetired = Math.max(
		doc.created_seq + 1,
		(maxRev?.max_seq ?? doc.created_seq) + 1,
		state.currentSeq,
	);
	const retiredSeq = allocateSeqAtLeast(state, minRetired);
	tx.run("UPDATE thread_documents SET retired_seq = ? WHERE id = ?", retiredSeq, op.documentId);
	if (doc.scope_kind === "conversation") {
		state.touchedConversations.add(doc.owner_id);
	} else if (doc.scope_kind === "task") {
		const ownerTask = tx.get<{ conversation_id: number }>(
			"SELECT conversation_id FROM thread_tasks WHERE id = ?",
			doc.owner_id,
		);
		if (ownerTask) {
			state.touchedConversations.add(ownerTask.conversation_id);
		}
	} else if (doc.scope_kind === "thread") {
		state.threadWide = true;
	}
	return { _tag: "RetireDocument", documentId: op.documentId, retiredSeq };
}

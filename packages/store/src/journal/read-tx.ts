import type { SqlValue } from "@hudson/shared/sql";
import { StoreError } from "../errors.ts";
import type { SqliteReadSyncTx } from "../sqlite.ts";
import type {
	DocumentLookupKey,
	ResolvedDocumentSnapshot,
	ThreadContextRow,
	ThreadConversationRow,
	ThreadDocRevisionRow,
	ThreadDocumentRow,
	ThreadEntryRow,
	ThreadInteractionRow,
	ThreadMetaRow,
	ThreadReadTx,
	ThreadRequestRow,
	ThreadSearchHit,
	ThreadSubmissionRow,
	ThreadTaskRow,
	ThreadUsageAttemptRow,
} from "./types.ts";

export function makeThreadReadTx(tx: SqliteReadSyncTx): ThreadReadTx {
	const getMeta = (): ThreadMetaRow => {
		const row = tx.get<ThreadMetaRow>("SELECT * FROM thread_meta WHERE singleton = 1");
		if (!row) {
			throw new StoreError({
				code: "missing_thread_meta",
				message: "thread_meta singleton row is missing",
			});
		}
		return row;
	};

	const getConversation = (id: number): ThreadConversationRow | undefined =>
		tx.get<ThreadConversationRow>("SELECT * FROM thread_conversations WHERE id = ?", id);

	const getEntry = (id: number): ThreadEntryRow | undefined =>
		tx.get<ThreadEntryRow>("SELECT * FROM thread_entries WHERE id = ?", id);

	const listEntries: ThreadReadTx["listEntries"] = (conversationId, options) => {
		const clauses = ["conversation_id = ?"];
		const bindings: SqlValue[] = [conversationId];
		if (options?.afterId !== undefined) {
			clauses.push("id > ?");
			bindings.push(options.afterId);
		}
		if (options?.beforeId !== undefined) {
			clauses.push("id < ?");
			bindings.push(options.beforeId);
		}
		const limitSql = options?.limit !== undefined ? " LIMIT ?" : "";
		if (options?.limit !== undefined) {
			bindings.push(options.limit);
		}
		return tx.all<ThreadEntryRow>(
			`SELECT * FROM thread_entries WHERE ${clauses.join(" AND ")} ORDER BY id ASC${limitSql}`,
			...bindings,
		);
	};

	const searchEntries: ThreadReadTx["searchEntries"] = (ftsQuery, options) => {
		const limit = options?.limit ?? 50;
		if (options?.conversationId !== undefined) {
			return tx.all<ThreadSearchHit>(
				`SELECT
					e.id AS entryId,
					e.conversation_id AS conversationId,
					e.kind AS kind,
					snippet(thread_fts, 0, '', '', '...', 24) AS snippet,
					bm25(thread_fts) AS rank
				FROM thread_fts
				JOIN thread_entries e ON e.id = thread_fts.rowid
				WHERE thread_fts MATCH ? AND e.conversation_id = ?
				ORDER BY rank ASC, e.id DESC
				LIMIT ?`,
				ftsQuery,
				options.conversationId,
				limit,
			);
		}
		return tx.all<ThreadSearchHit>(
			`SELECT
				e.id AS entryId,
				e.conversation_id AS conversationId,
				e.kind AS kind,
				snippet(thread_fts, 0, '', '', '...', 24) AS snippet,
				bm25(thread_fts) AS rank
			FROM thread_fts
			JOIN thread_entries e ON e.id = thread_fts.rowid
			WHERE thread_fts MATCH ?
			ORDER BY rank ASC, e.id DESC
			LIMIT ?`,
			ftsQuery,
			limit,
		);
	};

	const getTask = (id: number): ThreadTaskRow | undefined =>
		tx.get<ThreadTaskRow>("SELECT * FROM thread_tasks WHERE id = ?", id);

	const listTasks: ThreadReadTx["listTasks"] = (options) => {
		const clauses: string[] = [];
		const bindings: SqlValue[] = [];
		if (options?.conversationId !== undefined) {
			clauses.push("conversation_id = ?");
			bindings.push(options.conversationId);
		}
		if (options?.status !== undefined) {
			clauses.push("status = ?");
			bindings.push(options.status);
		}
		const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
		return tx.all<ThreadTaskRow>(`SELECT * FROM thread_tasks${where} ORDER BY id ASC`, ...bindings);
	};

	const getSubmission = (
		conversationId: number,
		requestId: string,
	): ThreadSubmissionRow | undefined =>
		tx.get<ThreadSubmissionRow>(
			"SELECT * FROM thread_submissions WHERE conversation_id = ? AND request_id = ?",
			conversationId,
			requestId,
		);

	const getInteraction = (id: string): ThreadInteractionRow | undefined =>
		tx.get<ThreadInteractionRow>("SELECT * FROM thread_interactions WHERE id = ?", id);

	const getOpenDocument = (key: DocumentLookupKey): ThreadDocumentRow | undefined =>
		tx.get<ThreadDocumentRow>(
			`SELECT * FROM thread_documents
			WHERE kind = ? AND scope_kind = ? AND owner_id = ? AND is_family = ? AND family_key = ? AND retired_seq IS NULL`,
			key.kind,
			key.scopeKind,
			key.ownerId,
			key.isFamily ? 1 : 0,
			key.isFamily ? (key.familyKey ?? "") : "",
		);

	const getDocumentAsOf = (
		key: DocumentLookupKey,
		seq: number,
	): ResolvedDocumentSnapshot | undefined => {
		const isFamily = key.isFamily ? 1 : 0;
		const familyKey = key.isFamily ? (key.familyKey ?? "") : "";
		const matches = tx.all<ThreadDocumentRow>(
			`SELECT * FROM thread_documents
			WHERE kind = ? AND scope_kind = ? AND owner_id = ? AND is_family = ? AND family_key = ?
				AND created_seq <= ? AND (retired_seq IS NULL OR retired_seq > ?)
			ORDER BY created_seq DESC`,
			key.kind,
			key.scopeKind,
			key.ownerId,
			isFamily,
			familyKey,
			seq,
			seq,
		);
		if (matches.length === 0) return undefined;
		if (matches.length > 1) {
			throw new StoreError({
				code: "overlapping_document_lifetime",
				message: `Document lookup (${key.kind}, ${key.scopeKind}, ${key.ownerId}, ${familyKey}) at seq ${seq} matched ${matches.length} overlapping incarnations`,
			});
		}
		const document = matches[0];
		if (!document) return undefined;

		const baseRevision = tx.get<ThreadDocRevisionRow>(
			`SELECT * FROM thread_doc_revisions
			WHERE document_id = ? AND rev_kind = 'base' AND seq <= ?
			ORDER BY seq DESC
			LIMIT 1`,
			document.id,
			seq,
		);
		const deltaRevisions = baseRevision
			? tx.all<ThreadDocRevisionRow>(
					`SELECT * FROM thread_doc_revisions
					WHERE document_id = ? AND rev_kind = 'delta' AND seq > ? AND seq <= ?
					ORDER BY seq ASC`,
					document.id,
					baseRevision.seq,
					seq,
				)
			: tx.all<ThreadDocRevisionRow>(
					`SELECT * FROM thread_doc_revisions
					WHERE document_id = ? AND rev_kind = 'delta' AND seq <= ?
					ORDER BY seq ASC`,
					document.id,
					seq,
				);

		return {
			document,
			baseRevision,
			deltaRevisions,
		};
	};

	const getContext = (conversationId: number): ThreadContextRow | undefined => {
		const row = tx.get<ThreadContextRow>(
			"SELECT * FROM thread_context WHERE conversation_id = ?",
			conversationId,
		);
		return row
			? { ...row, last_compacted_head_tokens: row.last_compacted_head_tokens ?? 0 }
			: undefined;
	};

	const getRequest = (requestId: string): ThreadRequestRow | undefined =>
		tx.get<ThreadRequestRow>("SELECT * FROM thread_requests WHERE request_id = ?", requestId);

	const getUsageBySettlementKey = (settlementKey: string): ThreadUsageAttemptRow | undefined =>
		tx.get<ThreadUsageAttemptRow>(
			"SELECT * FROM thread_usage_attempts WHERE settlement_key = ?",
			settlementKey,
		);

	return {
		get: tx.get,
		all: tx.all,
		getMeta,
		getConversation,
		getEntry,
		listEntries,
		searchEntries,
		getTask,
		listTasks,
		getSubmission,
		getInteraction,
		getOpenDocument,
		getDocumentAsOf,
		getContext,
		getRequest,
		getUsageBySettlementKey,
	};
}

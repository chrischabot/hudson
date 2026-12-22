import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { OwnerSubmissionRef, SourceSpan } from "@hudson/protocol/executive";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { admitPrincipal } from "./executive-grants.ts";
import type { ApplyRequest, ProjectGrantClaims } from "./home.ts";
import {
	applyMemoryWriteSync,
	bumpScopeVersionSync,
	type EntryAuthorityRecord,
	ensureMemoryAuthoritySchemaSync,
	indexMemoryEntryFtsSync,
	type MemoryAuthorKind,
	type MemoryEntryRecord,
	memoryScopeRevoked,
	recompileWikiPageSync,
	recordHumanActionSync,
	recordMemoryDelivery,
	revokeHomeMemory,
	writeHomeNotes,
} from "./memory.ts";
import { ageHomeMemory, forgetMemorySync, undoHomeMemory } from "./memory-dream.ts";
import { forgottenSpans, hasForgottenSpan } from "./memory-origins.ts";
import { type ExecutiveMemorySearchRow, searchExecutiveMemoryFtsSync } from "./memory-search.ts";
import { RefusalSignal } from "./refusals.ts";
import { EditorialGate } from "./strategic-candidates.ts";

export { hasForgottenSpan } from "./memory-origins.ts";

const cj = canonicalJson;
const Lineage = Schema.Array(SourceSpan);
const Spans = Lineage.check(Schema.isMaxLength(16));
const NonEmpty = Schema.NonEmptyString.check(Schema.isMaxLength(1024));
const Nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const OptNonEmpty = Schema.optionalKey(NonEmpty);
const OptNonneg = Schema.optionalKey(Nonnegative);
const OptStr = Schema.optionalKey(Schema.String);
const S = Schema.Struct;
const L = Schema.Literal;
const MemoryMaintenance = Schema.Union([
	S({
		action: L("age"),
		passId: NonEmpty,
		staleUncitedDays: OptNonneg,
		staleUnchangedDays: OptNonneg,
	}),
	S({
		action: L("undo"),
		passId: OptNonEmpty,
		maxSteps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
	}),
	S({
		action: L("working_notes"),
		bindingId: NonEmpty,
		content: Schema.String,
		expectedVersion: OptNonneg,
	}),
	S({ action: L("revoke_scope") }),
	S({
		action: Schema.Literals(["promote", "revert"]),
		entryId: NonEmpty,
		sourceThreadId: OptNonEmpty,
		sourceEntryId: OptNonneg,
		sourceText: OptStr,
		reason: OptStr,
	}),
	S({
		action: L("supersede"),
		entryId: NonEmpty,
		newEntryId: NonEmpty,
		text: NonEmpty,
		subject: OptNonEmpty,
		reason: OptStr,
	}),
	S({ action: L("waiting_proposals"), autonomous: Schema.optionalKey(Schema.Boolean) }),
]);
const MemoryChange = S({
	editorial: Schema.optionalKey(EditorialGate),
	action: Schema.Literals(["save", "edit", "append", "pin", "retire", "restore", "forget", "cite"]),
	entryId: NonEmpty,
	expectedRevision: Nonnegative,
	source_spans: Spans,
	category: OptNonEmpty,
	tags: Schema.optionalKey(Schema.Array(NonEmpty)),
	runId: OptNonEmpty,
	subject: OptNonEmpty,
	text: OptNonEmpty,
	owner_submission_ref: Schema.optionalKey(OwnerSubmissionRef),
});
export interface MemoryOriginProof {
	readonly excerpt?: string;
	readonly span: typeof SourceSpan.Type;
	readonly audience: readonly string[];
	readonly ownerDecision?: {
		readonly operation: string;
		readonly target: string;
		readonly payloadDigest: string;
		readonly writtenMs: number;
	};
}
export interface OwnerObjectiveProof {
	readonly submission: typeof OwnerSubmissionRef.Type;
	readonly operation: string;
	readonly target: string;
	readonly payloadDigest: string;
}
export function memoryAuthority(tx: SqliteReadSyncTx, grant: ProjectGrantClaims, op: string) {
	if (grant.seat === "owner" && grant.allowedOps.includes(op)) return grant.seat;
	if (grant.seat !== "chief" && grant.seat !== "manager" && grant.seat !== "dream")
		throw new RefusalSignal("wrong_seat");
	admitPrincipal(tx, grant, op);
	return grant.seat;
}
function visible(audience: readonly string[], grant: ProjectGrantClaims) {
	return (
		grant.seat === "owner" ||
		grant.audience.some((id) => id !== "owner" && (audience.includes("*") || audience.includes(id)))
	);
}
export function assertDreamReadContext(tx: SqliteReadSyncTx, grant: ProjectGrantClaims) {
	if (
		grant.seat === "dream" &&
		grant.dreamContext &&
		!tx.get(
			"SELECT 1 FROM dream_contexts WHERE scope=? AND thread=? AND generation=? AND token=? AND ready=1",
			grant.projectId,
			grant.threadId,
			grant.generation ?? 0,
			grant.dreamContext,
		)
	)
		throw new RefusalSignal("stale_grant");
}
export function recordDreamReads(
	tx: SqliteSyncTx,
	grant: ProjectGrantClaims,
	reads: readonly MemoryOriginProof[],
) {
	if (grant.seat !== "dream") return;
	assertDreamReadContext(tx, grant);
	for (const { span, audience } of reads)
		tx.run(
			"INSERT OR IGNORE INTO dream_reads VALUES(?,?,?,?)",
			grant.projectId,
			grant.dreamContext ?? grant.threadId,
			cj(span),
			cj([...audience].sort()),
		);
}
const Merge = S({
	action: L("merge"),
	entryId: NonEmpty,
	expectedRevision: Nonnegative,
	source_spans: Spans,
	duplicates: Schema.Array(S({ entryId: NonEmpty, expectedRevision: Nonnegative })).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(8),
	),
});
function quotesVerbatim(claimText: string, sourceText: string): boolean {
	const norm = (s: string) => s.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
	const n = norm(claimText),
		h = norm(sourceText),
		idx = n && h ? h.indexOf(n) : -1;
	return (
		idx >= 0 &&
		!/[\p{L}\p{N}]/u.test(h[idx - 1] ?? " ") &&
		!/[\p{L}\p{N}]/u.test(h[idx + n.length] ?? " ")
	);
}

function readEntryAuthoritySync(
	tx: SqliteReadSyncTx,
	entryId: string,
): EntryAuthorityRecord | undefined {
	return tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='mem_entry_authority'")
		? tx.get<EntryAuthorityRecord>("SELECT * FROM mem_entry_authority WHERE entry_id=?", entryId)
		: undefined;
}

function setStatusAndReindexSync(
	tx: SqliteSyncTx,
	scope: string,
	id: string,
	status: "active" | "retired",
	nowMs: number,
	recompile = false,
): void {
	tx.run(
		"UPDATE mem_entry SET status=?, revision=revision+1, updated_at=? WHERE scope=? AND id=? AND status<>'forgotten'",
		status,
		nowMs,
		scope,
		id,
	);
	const row = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id=?", id);
	if (!row) return;
	indexMemoryEntryFtsSync(tx, row);
	if (recompile && row.page_id) recompileWikiPageSync(tx, row.page_id, nowMs);
}

function promoteToDirectiveSync(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly entryId: string;
		readonly actorId: string;
		readonly sourceThreadId?: string;
		readonly sourceEntryId?: number;
		readonly sourceText?: string;
		readonly reason?: string;
		readonly nowMs: number;
	},
) {
	ensureMemoryAuthoritySchemaSync(tx);
	const { scope, entryId, actorId, sourceThreadId, sourceEntryId, sourceText, reason, nowMs } =
		input;
	const entry = tx.get<MemoryEntryRecord>(
		"SELECT * FROM mem_entry WHERE scope=? AND id=? AND status='active'",
		scope,
		entryId,
	);
	if (!entry) throw new RefusalSignal("not_found");
	const existing = readEntryAuthoritySync(tx, entry.id);
	const humanAuthored =
		existing?.author_kind === "human" ||
		entry.authority === "owner" ||
		(sourceText !== undefined && quotesVerbatim(entry.text, sourceText));
	const authorKind: MemoryAuthorKind = humanAuthored ? "human" : (existing?.author_kind ?? "agent");
	const action = recordHumanActionSync(tx, {
		scope,
		entryId: entry.id,
		action: "promote",
		actorId,
		sourceThreadId: sourceThreadId ?? null,
		sourceEntryId: sourceEntryId ?? null,
		verbatimQuote: humanAuthored && sourceText !== undefined ? entry.text : null,
		reason: reason ?? null,
		nowMs,
	});
	tx.run(
		"INSERT OR REPLACE INTO mem_entry_authority(entry_id,scope,entry_class,author_kind,standing,human_action_id,decided_at_ms,updated_at) VALUES(?,?,'directive',?,'as_left',?,?,?)",
		entry.id,
		scope,
		authorKind,
		action.id,
		nowMs,
		nowMs,
	);
	bumpScopeVersionSync(tx, scope, nowMs, true);
	return {
		entryId: entry.id,
		entryClass: "directive" as const,
		authorKind,
		standing: "as_left" as const,
		humanActionId: action.id,
	};
}

function supersedeMemoryEntrySync(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly entryId: string;
		readonly newEntryId: string;
		readonly actorRole: "dream" | "owner" | "chief" | "manager";
		readonly text: string;
		readonly subject?: string;
		readonly reason?: string;
		readonly nowMs: number;
	},
) {
	ensureMemoryAuthoritySchemaSync(tx);
	const { scope, entryId, newEntryId, actorRole, text, subject, reason, nowMs } = input;
	const t = tx.get<MemoryEntryRecord>(
		"SELECT * FROM mem_entry WHERE scope=? AND id=? AND status='active'",
		scope,
		entryId,
	);
	if (!t) throw new RefusalSignal("not_found");
	setStatusAndReindexSync(tx, scope, t.id, "retired", nowMs);
	const authorKind: MemoryAuthorKind =
		actorRole === "dream" ? "dreamer" : actorRole === "owner" ? "human" : "agent";
	tx.run(
		"INSERT INTO mem_entry(id,scope,category,legacy_category,subject,text,why,tags,slug,page_id,privacy,authority,status,pinned,revision,use_count,cite_count,last_used_at,valid_until,conflict_note,source_ref,audience,source_spans,created_at,updated_at) SELECT ?,scope,category,legacy_category,?,?,NULL,tags,slug,NULL,privacy,?,'active',pinned,1,0,0,NULL,NULL,?,source_ref,audience,source_spans,?,? FROM mem_entry WHERE id=?",
		newEntryId,
		subject ?? t.subject,
		text,
		actorRole,
		reason ?? null,
		nowMs,
		nowMs,
		t.id,
	);
	const created = tx.get<MemoryEntryRecord>("SELECT * FROM mem_entry WHERE id=?", newEntryId);
	if (!created) throw new Error(`Missing superseding entry '${newEntryId}'.`);
	indexMemoryEntryFtsSync(tx, created);
	tx.run(
		"INSERT INTO mem_revision_sources(entry_id,revision,audience,source_spans) VALUES(?,1,?,?)",
		created.id,
		t.audience,
		t.source_spans,
	);
	tx.run(
		"INSERT INTO mem_entry_authority(entry_id,scope,entry_class,author_kind,standing,superseded_by_id,updated_at) VALUES(?,?,?,?,'superseded',?,?) ON CONFLICT(entry_id) DO UPDATE SET standing='superseded',superseded_by_id=excluded.superseded_by_id,updated_at=excluded.updated_at",
		t.id,
		scope,
		t.authority === "owner" ? "directive" : "note",
		t.authority === "owner" ? "human" : "agent",
		created.id,
		nowMs,
	);
	tx.run(
		"INSERT OR REPLACE INTO mem_entry_authority(entry_id,scope,entry_class,author_kind,standing,replaces_id,decided_at_ms,updated_at) VALUES(?,?,'note',?,'verified',?,?,?)",
		created.id,
		scope,
		authorKind,
		t.id,
		nowMs,
		nowMs,
	);
	if (t.page_id) recompileWikiPageSync(tx, t.page_id, nowMs);
	bumpScopeVersionSync(tx, scope, nowMs, true);
	return { supersededId: t.id, replacementId: created.id, replacementClass: "note" as const };
}

function revertMemoryEntrySync(
	tx: SqliteSyncTx,
	input: {
		readonly scope: string;
		readonly entryId: string;
		readonly actorId: string;
		readonly reason?: string;
		readonly nowMs: number;
	},
) {
	ensureMemoryAuthoritySchemaSync(tx);
	const auth = readEntryAuthoritySync(tx, input.entryId);
	if (!auth) throw new RefusalSignal("not_found");
	const orig = auth.replaces_id ?? input.entryId;
	const repl = auth.replaces_id ? input.entryId : auth.superseded_by_id;
	const action = recordHumanActionSync(tx, {
		scope: input.scope,
		entryId: orig,
		action: "revert",
		actorId: input.actorId,
		reason: input.reason ?? null,
		nowMs: input.nowMs,
	});
	setStatusAndReindexSync(tx, input.scope, repl ?? orig, "retired", input.nowMs);
	if (repl) {
		tx.run(
			"UPDATE mem_entry_authority SET standing='reverted',updated_at=? WHERE entry_id=?",
			input.nowMs,
			repl,
		);
		setStatusAndReindexSync(tx, input.scope, orig, "active", input.nowMs, true);
		tx.run(
			"UPDATE mem_entry_authority SET standing='as_left',superseded_by_id=NULL,human_action_id=?,updated_at=? WHERE entry_id=?",
			action.id,
			input.nowMs,
			orig,
		);
	} else
		tx.run(
			"UPDATE mem_entry_authority SET standing='reverted',human_action_id=?,grace_until_ms=?,updated_at=? WHERE entry_id=?",
			action.id,
			input.nowMs,
			input.nowMs,
			orig,
		);
	bumpScopeVersionSync(tx, input.scope, input.nowMs, true);
	return { revertedEntryId: orig, retiredReplacementId: repl ?? null, actionId: action.id };
}

function listWaitingProposalsSync(
	tx: SqliteReadSyncTx,
	scope: string,
	nowMs: number,
	options?: { readonly autonomous?: boolean },
) {
	if (!tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='mem_entry_authority'"))
		return [];
	const auto = options?.autonomous !== false;
	return tx.all<{
		entryId: string;
		scope: string;
		standing: string;
		candidateAtMs: number | null;
		graceUntilMs: number | null;
	}>(
		"SELECT a.entry_id AS entryId,a.scope,a.standing,a.candidate_at_ms AS candidateAtMs,a.grace_until_ms AS graceUntilMs FROM mem_entry_authority a JOIN mem_entry e ON e.id=a.entry_id WHERE a.scope=? AND e.status<>'forgotten' AND ((a.standing='candidate' AND e.status='active' AND (?=0 OR COALESCE(a.grace_until_ms,a.candidate_at_ms,0)<=?)) OR a.standing='reverted') ORDER BY COALESCE(a.candidate_at_ms,a.updated_at) ASC,a.entry_id ASC",
		scope,
		auto ? 1 : 0,
		auto ? nowMs : Number.MAX_SAFE_INTEGER,
	);
}

export function executiveMemoryWrite(
	tx: SqliteSyncTx,
	request: ApplyRequest,
	nowMs: number,
	mergedText?: string,
	mergedOrigins: readonly (typeof SourceSpan.Type)[] = [],
	onForget?: (scope: string) => void,
): Record<string, unknown> {
	const grant = request.grant,
		scope = grant.projectId,
		role = memoryAuthority(tx, grant, "memory_write");
	const assignment = grant.investigation;
	if (
		request.args.assignment !== undefined &&
		(!assignment || cj(request.args.assignment) !== cj(assignment))
	)
		throw new RefusalSignal("stale_grant");
	if (
		assignment &&
		(role !== "dream" ||
			!tx.get(
				"SELECT 1 FROM investigator_context_assignments a JOIN investigator_passes j ON j.id=a.pass AND j.cursor=a.cursor JOIN dream_contexts d ON d.token=a.token AND d.scope=a.scope WHERE a.scope=? AND a.token=? AND a.pass=? AND a.cursor=? AND j.thread=? AND j.generation=? AND j.state='running' AND d.ready=1",
				scope,
				grant.dreamContext ?? "",
				assignment.pass,
				assignment.cursor,
				grant.threadId,
				grant.generation ?? 0,
			))
	)
		throw new RefusalSignal("stale_grant");
	const maintenance = Schema.decodeUnknownOption(MemoryMaintenance)(request.args);
	if (maintenance._tag === "Some") {
		const command = maintenance.value;
		if (command.action === "supersede") {
			if (role !== "dream" && role !== "owner") throw new RefusalSignal("wrong_seat");
			return supersedeMemoryEntrySync(tx, { ...command, scope, actorRole: role, nowMs });
		}
		if (role !== "owner") throw new RefusalSignal("wrong_seat");
		switch (command.action) {
			case "age":
				return { ...ageHomeMemory(tx, { ...command, scope, nowMs }) };
			case "undo":
				return { ...undoHomeMemory(tx, { ...command, scope, nowMs }) };
			case "working_notes":
				return writeHomeNotes(tx, { ...command, scope, nowMs, requestId: request.requestId });
			case "revoke_scope":
				return revokeHomeMemory(tx, scope, nowMs);
			case "promote":
				return promoteToDirectiveSync(tx, { ...command, scope, actorId: grant.actorId, nowMs });
			case "revert":
				return revertMemoryEntrySync(tx, { ...command, scope, actorId: grant.actorId, nowMs });
			case "waiting_proposals":
				return { proposals: listWaitingProposalsSync(tx, scope, nowMs, command) };
		}
	}
	const merge = Schema.decodeUnknownOption(Merge)(request.args);
	if (merge._tag === "Some") {
		const m = merge.value,
			targets = [m, ...m.duplicates];
		if (!m.source_spans.length || new Set(targets.map((r) => r.entryId)).size !== targets.length)
			throw new RefusalSignal("invalid_memory");
		const rows = targets.map((t) => {
			const r = tx.get<MemoryEntryRecord>(
				"SELECT * FROM mem_entry WHERE scope=? AND id=? AND status='active'",
				scope,
				t.entryId,
			);
			if (!r || !visible(JSON.parse(r.audience), grant)) throw new RefusalSignal("not_found");
			if (r.revision !== t.expectedRevision) throw new RefusalSignal("stale_revision");
			return r;
		});
		const idKey = (r: MemoryEntryRecord) =>
			cj([
				r.subject.normalize("NFC").trim().toLowerCase(),
				r.text.normalize("NFC"),
				r.audience,
				r.authority,
				r.category,
				r.privacy,
				r.pinned,
			]);
		const [primary] = rows;
		if (!primary || !rows.every((r) => idKey(r) === idKey(primary)))
			throw new RefusalSignal("invalid_memory");
		const mergedLineage = rows.flatMap((r) =>
			Schema.decodeUnknownSync(Lineage)(JSON.parse(r.source_spans)),
		);
		for (const [i, t] of targets.entries())
			executiveMemoryWrite(
				tx,
				{
					...request,
					args: {
						action: i === 0 ? "edit" : "retire",
						entryId: t.entryId,
						expectedRevision: t.expectedRevision,
						source_spans: m.source_spans,
					},
				},
				nowMs,
				i === 0 ? primary.text : undefined,
				i === 0 ? mergedLineage : [],
			);
		return {
			disposition: "merged",
			entryId: m.entryId,
			revision: m.expectedRevision + 1,
			retired: m.duplicates.map((r) => r.entryId),
		};
	}
	const decoded = Schema.decodeUnknownOption(MemoryChange)(request.args);
	if (decoded._tag === "None") throw new RefusalSignal("invalid_memory");
	const args = decoded.value;
	let editorialAudience: readonly string[] | undefined;
	if (args.editorial) {
		const gate = args.editorial;
		if (
			!["chief", "manager"].includes(role) ||
			args.action !== "save" ||
			args.entryId !== `fact-${gate.candidate}` ||
			!gate.projectImpact ||
			!gate.externalFact ||
			!gate.novel
		)
			throw new RefusalSignal("invalid_memory");
		const row = tx.get<{
			quote: string;
			source_spans: string;
			audience: string;
			revision: number;
			disposition: string;
		}>("SELECT * FROM strategic_fact_candidates WHERE scope=? AND id=?", scope, gate.candidate);
		if (
			row?.disposition !== "forwarded" ||
			row.revision !== gate.expectedRevision ||
			row.quote !== args.text ||
			row.source_spans !== cj(args.source_spans) ||
			!visible(JSON.parse(row.audience), grant)
		)
			throw new RefusalSignal("stale_revision");
		editorialAudience = JSON.parse(row.audience);
	}
	const current = tx.get<MemoryEntryRecord>(
		"SELECT * FROM mem_entry WHERE scope=? AND id=?",
		scope,
		args.entryId,
	);
	if (current && (!visible(JSON.parse(current.audience), grant) || current.status === "forgotten"))
		throw new RefusalSignal("not_found");
	if ((current?.revision ?? 0) !== args.expectedRevision || (args.action === "save") !== !current)
		throw new RefusalSignal("stale_revision");
	if (args.action === "cite") {
		const res = applyMemoryWriteSync(tx, {
			...args,
			action: "cite",
			scope,
			seat: role,
			nowMs,
			sourceThreadId: grant.threadId,
		});
		return { entryId: res.entry.id, revision: res.entry.revision, disposition: "cited" };
	}
	const origins = grant.memoryOrigins ?? [];
	const proof = grant.ownerObjective;
	const submitted =
		!!proof &&
		!!args.owner_submission_ref &&
		cj(proof.submission) === cj(args.owner_submission_ref);
	const ownerCorrected = (t: string | undefined, afterMs: number) => {
		const digest = sha256Hex(
			cj({
				scope,
				entryId: args.entryId,
				expectedRevision: args.expectedRevision,
				action: args.action,
				text: t ?? null,
			}),
		);
		return origins.some(
			({ ownerDecision: d }) =>
				d?.operation === "memory_correct" &&
				d.target === args.entryId &&
				d.payloadDigest === digest &&
				d.writtenMs > afterMs,
		);
	};
	if (
		role === "owner" &&
		args.action === "edit" &&
		args.owner_submission_ref &&
		(!submitted || !ownerCorrected(args.text, -Infinity))
	)
		throw new RefusalSignal("invalid_grant");
	if (args.action === "forget") {
		if (
			role !== "owner" ||
			!submitted ||
			proof?.operation !== "memory_forget" ||
			proof.target !== args.entryId ||
			proof.payloadDigest !==
				sha256Hex(cj({ scope, entryId: args.entryId, expectedRevision: args.expectedRevision }))
		)
			throw new RefusalSignal("invalid_grant");
		if (tx.get("SELECT 1 FROM prompt_publications WHERE scope=? LIMIT 1", scope))
			throw new Error("Assistant publication in progress");
		forgetMemorySync(tx, { scope, entryId: args.entryId, nowMs });
		onForget?.(scope);
		return { entryId: args.entryId, revision: args.expectedRevision + 1, disposition: "forgotten" };
	}
	if (
		args.source_spans.length !== origins.length ||
		((["save", "edit", "append"].includes(args.action) || role === "dream") && !origins.length)
	)
		throw new RefusalSignal("invalid_memory");
	const extract = assignment && ["save", "edit", "append"].includes(args.action);
	if (extract && (!origins.length || origins.some((o) => !o.excerpt)))
		throw new RefusalSignal("invalid_memory");
	const text = mergedText ?? (extract ? origins.map((o) => o.excerpt).join("\n") : args.text);
	const currentAuth = current ? readEntryAuthoritySync(tx, current.id) : undefined;
	if (
		(current?.authority === "owner" || currentAuth?.entry_class === "directive") &&
		role !== "owner" &&
		!ownerCorrected(text, current?.updated_at ?? 0)
	)
		throw new RefusalSignal("invalid_grant");
	const prior = Schema.decodeUnknownSync(Lineage)(JSON.parse(current?.source_spans ?? "[]"));
	const byKey = new Map([...prior, ...mergedOrigins, ...args.source_spans].map((s) => [cj(s), s]));
	let allowed: ReadonlySet<string> | undefined = current
		? new Set<string>(JSON.parse(current.audience))
		: editorialAudience
			? new Set(editorialAudience)
			: undefined;
	if (origins.some((source, i) => cj(source.span) !== cj(args.source_spans[i])))
		throw new RefusalSignal("out_of_scope");
	const context =
		role === "dream"
			? tx.get<{ token: string; ready: number }>(
					"SELECT token,ready FROM dream_contexts WHERE scope=? AND thread=? AND generation=?",
					scope,
					grant.threadId,
					grant.generation ?? 0,
				)
			: undefined;
	if (
		role === "dream" &&
		((grant.dreamContext && grant.dreamContext !== context?.token) || (context && !context.ready))
	)
		throw new RefusalSignal("stale_grant");
	const decSpan = Schema.decodeUnknownSync(SourceSpan);
	const decAud = Schema.decodeUnknownSync(Schema.Array(Schema.String));
	const readSet =
		role === "dream"
			? tx
					.all<{ span: string; audience: string }>(
						"SELECT span,audience FROM dream_reads WHERE scope=? AND thread_id IN (?,?)",
						scope,
						grant.dreamContext ?? grant.threadId,
						context?.token ?? grant.threadId,
					)
					.map((r) => ({
						span: decSpan(JSON.parse(r.span)),
						audience: decAud(JSON.parse(r.audience)),
					}))
			: [];
	for (const src of [...origins, ...readSet]) {
		if (src.span.sourceHome !== scope || !visible(src.audience, grant))
			throw new RefusalSignal("out_of_scope");
		if (src.audience.includes("*")) continue;
		const cur = allowed;
		allowed = new Set(
			cur && !cur.has("*") ? src.audience.filter((id) => cur.has(id)) : src.audience,
		);
	}
	const audience = allowed ? [...allowed].sort() : ["*"];
	const spans = [...byKey].sort(([a], [b]) => a.localeCompare(b)).map(([, s]) => s);
	const [firstSpan] = spans;
	if (!audience.length || !firstSpan || !visible(audience, grant))
		throw new RefusalSignal("out_of_scope");
	if ([...spans, ...readSet.map((r) => r.span)].some((s) => hasForgottenSpan(tx, s)))
		throw new RefusalSignal("forgotten_source");
	const entry = applyMemoryWriteSync(tx, {
		...args,
		...(text !== undefined ? { text } : {}),
		action: args.action,
		scope,
		seat: role,
		authority: role,
		nowMs,
		sourceRef: firstSpan.entryDigest,
		spanBound: true,
	}).entry;
	const audJson = cj(audience),
		spanJson = cj(spans);
	tx.run("UPDATE mem_entry SET audience=?,source_spans=? WHERE id=?", audJson, spanJson, entry.id);
	tx.run(
		"INSERT INTO mem_revision_sources(entry_id,revision,audience,source_spans) VALUES(?,?,?,?)",
		entry.id,
		entry.revision,
		audJson,
		spanJson,
	);
	tx.run(
		"UPDATE mem_undo_delta SET pass_id=?,after_json=json_set(after_json,'$.audience',?,'$.source_spans',?) WHERE entry_id=? AND forgotten=0 AND json_extract(after_json,'$.revision')=?",
		assignment?.pass ?? null,
		audJson,
		spanJson,
		entry.id,
		entry.revision,
	);
	if (args.editorial)
		tx.run(
			"UPDATE strategic_fact_candidates SET entry_id=?,disposition='saved',revision=revision+1,updated_ms=? WHERE id=?",
			entry.id,
			nowMs,
			args.editorial.candidate,
		);
	return { entryId: entry.id, revision: entry.revision, disposition: "applied" };
}

const READ_SQL =
	"WITH eligible AS MATERIALIZED (SELECT e.id,e.category,e.tags,e.privacy,r.revision,r.audience,r.source_spans,CASE WHEN r.revision=e.revision THEN e.subject ELSE coalesce(json_extract(d.after_json,'$.subject'),(SELECT json_extract(p.before_json,'$.subject') FROM mem_undo_delta p WHERE p.entry_id=e.id AND p.forgotten=0 AND json_extract(p.before_json,'$.revision')=r.revision ORDER BY p.seq LIMIT 1)) END AS subject,CASE WHEN r.revision=e.revision THEN e.text ELSE coalesce(json_extract(d.after_json,'$.text'),(SELECT json_extract(p.before_json,'$.text') FROM mem_undo_delta p WHERE p.entry_id=e.id AND p.forgotten=0 AND json_extract(p.before_json,'$.revision')=r.revision ORDER BY p.seq LIMIT 1)) END AS text FROM mem_entry e JOIN mem_revision_sources r ON r.entry_id=e.id LEFT JOIN mem_undo_delta d ON d.entry_id=r.entry_id AND r.revision<>e.revision AND json_extract(d.after_json,'$.revision')=r.revision AND d.forgotten=0 WHERE e.scope=? AND e.status='active' AND (? IS NULL OR e.id=?) AND r.revision=COALESCE(?,e.revision) AND (?=1 OR (e.privacy='normal' AND json_array_length(r.source_spans)>0 AND EXISTS(SELECT 1 FROM json_each(r.audience) a,json_each(?) recipient WHERE recipient.value<>'owner' AND (a.value=recipient.value OR a.value='*')))) AND NOT " +
	forgottenSpans("r.source_spans") +
	") SELECT * FROM eligible WHERE text IS NOT NULL AND (? IS NULL OR instr(lower(subject||' '||text),lower(?))>0) ORDER BY id LIMIT ? OFFSET ?";

export function executiveMemoryRead(
	tx: SqliteSyncTx,
	grant: ProjectGrantClaims,
	input: unknown,
	requestId: string,
	nowMs: number,
) {
	memoryAuthority(tx, grant, "memory_read");
	if (memoryScopeRevoked(tx, grant.projectId)) throw new RefusalSignal("scope_unavailable");
	const query = Schema.decodeUnknownOption(
		S({
			entryId: OptNonEmpty,
			revision: Schema.optionalKey(Schema.Int),
			query: OptNonEmpty,
			offset: OptNonneg,
			spanOffset: OptNonneg,
			limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))),
			browse: Schema.optionalKey(Schema.Boolean),
		}),
	)(input);
	if (query._tag === "None") throw new RefusalSignal("invalid_args");
	const args = query.value;
	const { limit = 8, offset = 0, spanOffset = 0, entryId, revision, query: q, browse } = args;
	const isOwner = grant.seat === "owner";
	const rows: readonly ExecutiveMemorySearchRow[] =
		q !== undefined && revision === undefined
			? searchExecutiveMemoryFtsSync(tx, {
					scope: grant.projectId,
					...(entryId !== undefined ? { entryId } : {}),
					query: q,
					isOwner,
					audience: grant.audience,
					limit,
					offset,
				})
			: tx.all<ExecutiveMemorySearchRow>(
					READ_SQL,
					grant.projectId,
					entryId ?? null,
					entryId ?? null,
					revision ?? null,
					Number(isOwner),
					canonicalJson(grant.audience),
					q ?? null,
					q ?? null,
					limit,
					offset,
				);
	const hits = [];
	for (const row of rows) {
		const lineage = Schema.decodeUnknownSync(Lineage)(JSON.parse(row.source_spans));
		const audience: readonly string[] = JSON.parse(row.audience);
		const hit = {
			entryId: row.id,
			...(isOwner
				? { category: row.category, privacy: row.privacy, tags: JSON.parse(row.tags) }
				: {}),
			revision: row.revision,
			subject: row.subject,
			text: row.text,
			audience,
			source_spans: lineage.slice(spanOffset, spanOffset + 16),
			...(spanOffset + 16 < lineage.length ? { nextSpanOffset: spanOffset + 16 } : {}),
		};
		if (Buffer.byteLength(cj([...hits, hit])) > 30000) break;
		recordDreamReads(
			tx,
			grant,
			lineage.map((span) => ({ span, audience })),
		);
		if (!(browse && isOwner))
			recordMemoryDelivery(tx, grant.projectId, requestId, hit.entryId, grant.seat, nowMs);
		hits.push(hit);
	}
	return hits;
}

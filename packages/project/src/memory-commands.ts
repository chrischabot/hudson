import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { OwnerSubmissionRef, SourceSpan } from "@hudson/protocol/executive";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { admitPrincipal } from "./executive-grants.ts";
import type { ApplyRequest, ProjectGrantClaims } from "./home.ts";
import {
	applyMemoryWriteSync,
	type MemoryEntryRecord,
	memoryScopeRevoked,
	recordMemoryDelivery,
	revokeHomeMemory,
	writeHomeNotes,
} from "./memory.ts";
import { ageHomeMemory, forgetMemorySync, undoHomeMemory } from "./memory-dream.ts";
import { forgottenSpans, hasForgottenSpan } from "./memory-origins.ts";
import { RefusalSignal } from "./refusals.ts";
import { EditorialGate } from "./strategic-candidates.ts";

export { hasForgottenSpan } from "./memory-origins.ts";

const Lineage = Schema.Array(SourceSpan);
const Spans = Lineage.check(Schema.isMaxLength(16));
const NonEmpty = Schema.NonEmptyString.check(Schema.isMaxLength(1024));
const Nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const MemoryMaintenance = Schema.Union([
	Schema.Struct({
		action: Schema.Literal("age"),
		passId: NonEmpty,
		staleUncitedDays: Schema.optionalKey(Nonnegative),
		staleUnchangedDays: Schema.optionalKey(Nonnegative),
	}),
	Schema.Struct({
		action: Schema.Literal("undo"),
		passId: Schema.optionalKey(NonEmpty),
		maxSteps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
	}),
	Schema.Struct({
		action: Schema.Literal("working_notes"),
		bindingId: NonEmpty,
		content: Schema.String,
		expectedVersion: Schema.optionalKey(Nonnegative),
	}),
	Schema.Struct({ action: Schema.Literal("revoke_scope") }),
]);
const MemoryChange = Schema.Struct({
	editorial: Schema.optionalKey(EditorialGate),
	action: Schema.Literals(["save", "edit", "append", "pin", "retire", "restore", "forget", "cite"]),
	entryId: NonEmpty,
	expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	source_spans: Spans,
	category: Schema.optionalKey(NonEmpty),
	tags: Schema.optionalKey(Schema.Array(NonEmpty)),
	runId: Schema.optionalKey(NonEmpty),
	subject: Schema.optionalKey(NonEmpty),
	text: Schema.optionalKey(NonEmpty),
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
	if (grant.seat !== "dream") return;
	const context = grant.dreamContext;
	if (
		context &&
		!tx.get(
			"SELECT 1 FROM dream_contexts WHERE scope=? AND thread=? AND generation=? AND token=? AND ready=1",
			grant.projectId,
			grant.threadId,
			grant.generation ?? 0,
			context,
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
	const context = grant.dreamContext;
	for (const { span, audience } of reads)
		tx.run(
			"INSERT OR IGNORE INTO dream_reads VALUES(?,?,?,?)",
			grant.projectId,
			context ?? grant.threadId,
			canonicalJson(span),
			canonicalJson([...audience].sort()),
		);
}
const Merge = Schema.Struct({
	action: Schema.Literal("merge"),
	entryId: NonEmpty,
	expectedRevision: Nonnegative,
	source_spans: Spans,
	duplicates: Schema.Array(
		Schema.Struct({ entryId: NonEmpty, expectedRevision: Nonnegative }),
	).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
export function executiveMemoryWrite(
	tx: SqliteSyncTx,
	request: ApplyRequest,
	nowMs: number,
	mergedText?: string,
	mergedOrigins: readonly (typeof SourceSpan.Type)[] = [],
): Record<string, unknown> {
	const grant = request.grant,
		scope = grant.projectId,
		role = memoryAuthority(tx, grant, "memory_write");
	const assignment = grant.investigation;
	if (
		request.args.assignment !== undefined &&
		(!assignment || canonicalJson(request.args.assignment) !== canonicalJson(assignment))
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
		if (role !== "owner") throw new RefusalSignal("wrong_seat");
		const command = maintenance.value;
		switch (command.action) {
			case "age":
				return { ...ageHomeMemory(tx, { ...command, scope, nowMs }) };
			case "undo":
				return { ...undoHomeMemory(tx, { ...command, scope, nowMs }) };
			case "working_notes":
				return writeHomeNotes(tx, { ...command, scope, nowMs, requestId: request.requestId });
			case "revoke_scope":
				return revokeHomeMemory(tx, scope, nowMs);
		}
	}
	const merge = Schema.decodeUnknownOption(Merge)(request.args);
	if (merge._tag === "Some") {
		const m = merge.value,
			targets = [m, ...m.duplicates];
		if (!m.source_spans.length || new Set(targets.map((r) => r.entryId)).size !== targets.length)
			throw new RefusalSignal("invalid_memory");

		const rows = targets.map((target) => {
			const row = tx.get<MemoryEntryRecord>(
				"SELECT * FROM mem_entry WHERE scope=? AND id=? AND status='active'",
				scope,
				target.entryId,
			);
			if (!row || !visible(JSON.parse(row.audience), grant)) throw new RefusalSignal("not_found");
			if (row.revision !== target.expectedRevision) throw new RefusalSignal("stale_revision");
			return row;
		});
		const identity = (r: (typeof rows)[number]) =>
			canonicalJson([
				r.subject.normalize("NFC").trim().toLowerCase(),
				r.text.normalize("NFC"),
				r.audience,
				r.authority,
				r.category,
				r.privacy,
				r.pinned,
			]);
		const [primaryRow] = rows;
		if (!primaryRow) throw new RefusalSignal("invalid_memory");
		const primaryIdentity = identity(primaryRow);
		if (!rows.every((r) => identity(r) === primaryIdentity))
			throw new RefusalSignal("invalid_memory");
		for (const [i, target] of targets.entries())
			executiveMemoryWrite(
				tx,
				{
					...request,
					args: {
						action: i === 0 ? "edit" : "retire",
						entryId: target.entryId,
						expectedRevision: target.expectedRevision,
						source_spans: m.source_spans,
					},
				},
				nowMs,
				i === 0 ? primaryRow.text : undefined,
				i === 0
					? rows.flatMap((r) => Schema.decodeUnknownSync(Lineage)(JSON.parse(r.source_spans)))
					: [],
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
		if (!row) throw new RefusalSignal("stale_revision");
		if (
			row.disposition !== "forwarded" ||
			row.revision !== gate.expectedRevision ||
			row.quote !== args.text ||
			row.source_spans !== canonicalJson(args.source_spans) ||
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
		const result = applyMemoryWriteSync(tx, {
			...args,
			action: "cite",
			scope,
			seat: role,
			nowMs,
			sourceThreadId: grant.threadId,
		});
		return { entryId: result.entry.id, revision: result.entry.revision, disposition: "cited" };
	}
	const origins = grant.memoryOrigins ?? [];
	const proof = grant.ownerObjective;
	const submitted =
		!!proof &&
		!!args.owner_submission_ref &&
		canonicalJson(proof.submission) === canonicalJson(args.owner_submission_ref);
	const ownerCorrected = (text: string | undefined, afterMs: number) => {
		const digest = sha256Hex(
			canonicalJson({
				scope,
				entryId: args.entryId,
				expectedRevision: args.expectedRevision,
				action: args.action,
				text: text ?? null,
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
				sha256Hex(
					canonicalJson({ scope, entryId: args.entryId, expectedRevision: args.expectedRevision }),
				)
		)
			throw new RefusalSignal("invalid_grant");
		if (tx.get("SELECT 1 FROM prompt_publications WHERE scope=? LIMIT 1", scope))
			throw new Error("Assistant publication in progress");
		forgetMemorySync(tx, { scope, entryId: args.entryId, nowMs });
		return { entryId: args.entryId, revision: args.expectedRevision + 1, disposition: "forgotten" };
	}
	if (
		args.source_spans.length !== origins.length ||
		((role === "dream" ||
			args.action === "save" ||
			args.action === "edit" ||
			args.action === "append") &&
			!origins.length)
	)
		throw new RefusalSignal("invalid_memory");
	const extract = assignment && ["save", "edit", "append"].includes(args.action);
	if (extract && (!origins.length || origins.some((o) => !o.excerpt)))
		throw new RefusalSignal("invalid_memory");
	const text = mergedText ?? (extract ? origins.map((o) => o.excerpt).join("\n") : args.text);
	if (
		current?.authority === "owner" &&
		role !== "owner" &&
		!ownerCorrected(text, current.updated_at)
	)
		throw new RefusalSignal("invalid_grant");
	const prior = Schema.decodeUnknownSync(Lineage)(JSON.parse(current?.source_spans ?? "[]"));
	const byKey = new Map(
		[...prior, ...mergedOrigins, ...args.source_spans].map((s) => [canonicalJson(s), s]),
	);
	let allowed: ReadonlySet<string> | undefined = current
		? new Set<string>(JSON.parse(current.audience))
		: editorialAudience
			? new Set(editorialAudience)
			: undefined;
	if (
		origins.some((source, i) => canonicalJson(source.span) !== canonicalJson(args.source_spans[i]))
	)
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
	const readSet =
		role === "dream"
			? tx
					.all<{ span: string; audience: string }>(
						"SELECT span,audience FROM dream_reads WHERE scope=? AND thread_id IN (?,?)",
						scope,
						grant.dreamContext ?? grant.threadId,
						context?.token ?? grant.threadId,
					)
					.map((row) => ({
						span: Schema.decodeUnknownSync(SourceSpan)(JSON.parse(row.span)),
						audience: Schema.decodeUnknownSync(Schema.Array(Schema.String))(
							JSON.parse(row.audience),
						),
					}))
			: [];
	for (const source of [...origins, ...readSet]) {
		const span = source.span;
		if (span.sourceHome !== scope || !visible(source.audience, grant))
			throw new RefusalSignal("out_of_scope");
		if (source.audience.includes("*")) continue;
		const currentAllowed = allowed;
		allowed = new Set(
			currentAllowed && !currentAllowed.has("*")
				? source.audience.filter((id) => currentAllowed.has(id))
				: source.audience,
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
	tx.run(
		"UPDATE mem_entry SET audience=?,source_spans=? WHERE id=?",
		canonicalJson(audience),
		canonicalJson(spans),
		entry.id,
	);
	tx.run(
		"INSERT INTO mem_revision_sources(entry_id,revision,audience,source_spans) VALUES(?,?,?,?)",
		entry.id,
		entry.revision,
		canonicalJson(audience),
		canonicalJson(spans),
	);
	tx.run(
		"UPDATE mem_undo_delta SET pass_id=?,after_json=json_set(after_json,'$.audience',?,'$.source_spans',?) WHERE entry_id=? AND forgotten=0 AND json_extract(after_json,'$.revision')=?",
		assignment?.pass ?? null,
		canonicalJson(audience),
		canonicalJson(spans),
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
		Schema.Struct({
			entryId: Schema.optionalKey(NonEmpty),
			revision: Schema.optionalKey(Schema.Int),
			query: Schema.optionalKey(NonEmpty),
			offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
			spanOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
			limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))),
			browse: Schema.optionalKey(Schema.Boolean),
		}),
	)(input);
	if (query._tag === "None") throw new RefusalSignal("invalid_args");
	const args = query.value;
	const rows = tx.all<{
		id: string;
		revision: number;
		audience: string;
		source_spans: string;
		subject: string;
		text: string;
		category: string;
		privacy: string;
		tags: string;
	}>(
		`WITH eligible AS MATERIALIZED (
		SELECT e.id,e.category,e.tags,e.privacy,r.revision,r.audience,r.source_spans,
		CASE WHEN r.revision=e.revision THEN e.subject ELSE coalesce(json_extract(d.after_json,'$.subject'),(SELECT json_extract(p.before_json,'$.subject') FROM mem_undo_delta p WHERE p.entry_id=e.id AND p.forgotten=0 AND json_extract(p.before_json,'$.revision')=r.revision ORDER BY p.seq LIMIT 1)) END AS subject,
		CASE WHEN r.revision=e.revision THEN e.text ELSE coalesce(json_extract(d.after_json,'$.text'),(SELECT json_extract(p.before_json,'$.text') FROM mem_undo_delta p WHERE p.entry_id=e.id AND p.forgotten=0 AND json_extract(p.before_json,'$.revision')=r.revision ORDER BY p.seq LIMIT 1)) END AS text
		FROM mem_entry e JOIN mem_revision_sources r ON r.entry_id=e.id
		LEFT JOIN mem_undo_delta d ON d.entry_id=r.entry_id AND r.revision<>e.revision AND json_extract(d.after_json,'$.revision')=r.revision AND d.forgotten=0
		WHERE e.scope=? AND e.status='active' AND (? IS NULL OR e.id=?) AND r.revision=COALESCE(?,e.revision)
		AND (?=1 OR (e.privacy='normal' AND json_array_length(r.source_spans)>0 AND
			EXISTS(SELECT 1 FROM json_each(r.audience) a,json_each(?) recipient WHERE recipient.value<>'owner' AND (a.value=recipient.value OR a.value='*'))))
		AND NOT ${forgottenSpans("r.source_spans")}
		) SELECT * FROM eligible WHERE text IS NOT NULL AND instr(lower(subject||' '||text),lower(?))>0 ORDER BY id LIMIT ? OFFSET ?`,
		grant.projectId,
		args.entryId ?? null,
		args.entryId ?? null,
		args.revision ?? null,
		Number(grant.seat === "owner"),
		canonicalJson(grant.audience),
		args.query ?? "",
		args.limit ?? 8,
		args.offset ?? 0,
	);
	const hits = [];
	for (const row of rows) {
		const lineage = Schema.decodeUnknownSync(Lineage)(JSON.parse(row.source_spans));
		const spanOffset = args.spanOffset ?? 0;
		const hit = {
			entryId: row.id,
			...(grant.seat === "owner"
				? { category: row.category, privacy: row.privacy, tags: JSON.parse(row.tags) }
				: {}),
			revision: row.revision,
			subject: row.subject,
			text: row.text,
			audience: JSON.parse(row.audience),
			source_spans: lineage.slice(spanOffset, spanOffset + 16),
			...(spanOffset + 16 < lineage.length ? { nextSpanOffset: spanOffset + 16 } : {}),
		};
		if (Buffer.byteLength(canonicalJson([...hits, hit])) > 30000) break;
		recordDreamReads(
			tx,
			grant,
			lineage.map((span) => ({
				span,
				audience: hit.audience,
			})),
		);
		if (!(args.browse && grant.seat === "owner"))
			recordMemoryDelivery(tx, grant.projectId, requestId, hit.entryId, grant.seat, nowMs);
		hits.push(hit);
	}
	return hits;
}

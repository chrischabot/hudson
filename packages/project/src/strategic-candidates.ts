import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { SourceSpan } from "@hudson/protocol/executive";
import { Ulid } from "@hudson/protocol/ids";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { roomIdle } from "./frontstage.ts";
import type { ProjectGrantClaims } from "./home.ts";
import { hasForgottenSpan } from "./memory-origins.ts";
import { RefusalSignal } from "./refusals.ts";
export const CaptureFact = Schema.Struct({ source: SourceSpan });
export const FilterFact = Schema.Struct({
	candidate: Ulid,
	expectedRevision: Schema.Int,
	forward: Schema.Boolean,
});
export const EditorialGate = Schema.Struct({
	candidate: Ulid,
	expectedRevision: Schema.Int,
	projectImpact: Schema.Boolean,
	externalFact: Schema.Boolean,
	novel: Schema.Boolean,
	subject: Schema.NonEmptyString.check(Schema.isMaxLength(160)),
});
interface Candidate {
	id: string;
	scope: string;
	quote: string;
	source_spans: string;
	audience: string;
	revision: number;
	disposition: string;
	entry_id: string | null;
}
export function captureFact(
	tx: SqliteSyncTx,
	input: {
		scope: string;
		id: string;
		quote: string;
		span: typeof SourceSpan.Type;
		audience: readonly string[];
	},
	now: number,
) {
	if (!input.audience.length || !input.quote.trim() || hasForgottenSpan(tx, input.span))
		throw new RefusalSignal("invalid_memory");
	const origin = sha256Hex(canonicalJson(input.span)),
		digest = sha256Hex(input.quote);
	tx.run(
		"INSERT OR IGNORE INTO strategic_fact_candidates(id,scope,origin_key,claim_digest,quote,source_spans,audience,disposition,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,'pending',?,?)",
		input.id,
		input.scope,
		origin,
		digest,
		input.quote,
		canonicalJson([input.span]),
		canonicalJson(input.audience),
		now,
		now,
	);
	const fact = tx.get<Candidate>(
		"SELECT * FROM strategic_fact_candidates WHERE scope=? AND origin_key=? AND claim_digest=? AND disposition!='forgotten'",
		input.scope,
		origin,
		digest,
	);
	if (!fact) throw new RefusalSignal("invalid_memory");
	return { candidate: fact.id, disposition: fact.disposition, revision: fact.revision };
}
const sharedWith = (column: string) =>
	`EXISTS(SELECT 1 FROM json_each(${column}) a WHERE a.value='*' OR a.value IN(SELECT value FROM json_each(?)))`;
export function readCandidates(tx: SqliteReadSyncTx, grant: ProjectGrantClaims, id?: string) {
	const allowed = grant.audience.filter((a) => a !== "owner");
	if (!allowed.length) return [];
	const state = grant.seat === "ops" ? "pending" : "forwarded";
	return tx
		.all<Candidate>(
			`SELECT c.* FROM strategic_fact_candidates c WHERE scope=? AND disposition=? AND (? IS NULL OR id=?) AND ${sharedWith("c.audience")} ORDER BY created_ms,id LIMIT 12`,
			grant.projectId,
			state,
			id ?? null,
			id ?? null,
			canonicalJson(allowed),
		)
		.map((c) => {
			const spans = Schema.decodeUnknownSync(Schema.Array(SourceSpan))(JSON.parse(c.source_spans));
			const source = spans[0];
			if (!source) throw new RefusalSignal("invalid_memory");
			return {
				candidate: c.id,
				revision: c.revision,
				existing: tx.all<{ entryId: string; text: string }>(
					`SELECT id AS entryId,subject || ' ' || text AS text FROM mem_entry e WHERE scope=? AND status='active' AND privacy='normal' AND ${sharedWith("e.audience")} AND EXISTS(SELECT 1 FROM json_each(?) word WHERE instr(lower(e.subject||' '||e.text),word.value)>0) ORDER BY updated_at DESC,id LIMIT 4`,
					grant.projectId,
					canonicalJson(allowed),
					canonicalJson(c.quote.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []),
				),
				quote: c.quote,
				source,
			};
		});
}
export function filterFact(
	tx: SqliteSyncTx,
	grant: ProjectGrantClaims,
	q: typeof FilterFact.Type,
	now: number,
) {
	const row = readCandidates(tx, grant, q.candidate)[0];
	if (
		(grant.seat !== "ops" && q.forward) ||
		!row ||
		row.revision !== q.expectedRevision ||
		hasForgottenSpan(tx, row.source)
	)
		throw new RefusalSignal("stale_revision");
	const disposition = q.forward ? "forwarded" : "discarded";
	tx.run(
		"UPDATE strategic_fact_candidates SET revision=revision+1,disposition=?,updated_ms=? WHERE id=? AND revision=?",
		disposition,
		now,
		q.candidate,
		q.expectedRevision,
	);
	return { candidate: q.candidate, disposition };
}
export function candidateWakes(tx: SqliteReadSyncTx, scope: string, host: string, now: number) {
	return tx.all<{
		batch: string;
		thread: string;
		generation: number;
		epoch: number;
		body: string;
		class: string;
	}>(
		`SELECT 'fact-'||c.id||'-'||c.revision AS batch,p.thread_id AS thread,p.generation,m.epoch,json_object('task','Review the strategic candidate inbox','candidate',c.id,'revision',c.revision) AS body,'editorial' AS class
 FROM strategic_fact_candidates c JOIN executive_principals p ON p.scope=c.scope AND p.active=1 JOIN mission_placements m ON m.thread_id=p.thread_id
 WHERE c.scope=? AND c.disposition IN ('pending','forwarded') AND m.host_id=? AND ((p.role='ops' AND c.disposition='pending') OR (p.role IN ('chief','manager') AND c.disposition='forwarded' AND ${roomIdle})) AND EXISTS(SELECT 1 FROM json_each(c.audience) a,json_each(p.audience) s WHERE s.value<>'owner' AND a.value IN ('*',s.value)) AND NOT EXISTS(SELECT 1 FROM executive_offer_deliveries d WHERE d.batch='fact-'||c.id||'-'||c.revision AND d.thread=p.thread_id AND d.generation=p.generation) AND NOT EXISTS(SELECT 1 FROM seat_changes sc WHERE sc.scope=p.scope AND sc.thread=p.thread_id) ORDER BY c.created_ms,c.id LIMIT 12`,
		scope,
		host,
		now,
		now,
	);
}

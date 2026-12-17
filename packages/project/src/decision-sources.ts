import { MissionReview } from "@hudson/protocol/agents";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { DecisionCard } from "@hudson/protocol/decision-card";
import { asSentence } from "@hudson/protocol/decision-view";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { artifactRef, readArtifact } from "./artifacts.ts";
import { standingOf } from "./decision-effects.ts";
import { ownerVisible } from "./frontstage.ts";
import { plainSummary } from "./mission-outcomes.ts";

export interface DecisionSource {
	readonly ref: string;
	readonly kind: "agreement" | "result" | "source";
	readonly state: "observed" | "reported" | "stale" | "missing" | "failed";
	readonly label: string;
	readonly detail: string;
	readonly at: number | null;
	readonly digest?: string;
}

interface RelatedDecision {
	readonly id: string;
	readonly title: string;
	readonly reason: string;
	readonly first: boolean;
	readonly state: "open" | "confirming" | "settled" | "gone";
	readonly answer: string | null;
	readonly changed: boolean;
}

export interface DecisionFacts {
	readonly sources: readonly DecisionSource[];
	readonly blocked: readonly { readonly option: number; readonly reason: string }[];
	readonly related: readonly RelatedDecision[];
	readonly held: RelatedDecision | null;
	readonly basis: string | null;
}

type Found = Omit<DecisionSource, "ref">;
interface DecisionState {
	readonly question: string;
	readonly state: string;
	readonly answered_option: string | null;
	readonly note: string | null;
	readonly updated_at: number;
	readonly created_at: number;
	readonly fold_key: string;
}

const Review = Schema.fromJsonString(MissionReview);
const SHA = /^[0-9a-f]{64}$/u;
export const SOURCE_REF =
	/^(?:[0-9a-f]{64}|(?:decision|memory|mission|check|event|plan):\S{1,180})$/u;

// invariant(mission-control-16): a source that was forgotten, revoked, never existed or belongs elsewhere reads exactly the same, so asking about it reveals nothing.
const CLOSED: Found = {
	kind: "source",
	state: "missing",
	label: "One source can’t be opened",
	detail: "",
	at: null,
};

const decisionState = (tx: SqliteReadSyncTx, id: string) =>
	tx.get<DecisionState>(
		"SELECT question,state,answered_option,note,updated_at,created_at,fold_key FROM decisions WHERE id=? AND authority='owner'",
		id,
	);

function decisionSource(tx: SqliteReadSyncTx, id: string): Found {
	const row = decisionState(tx, id);
	if (!row) return CLOSED;
	const found = { kind: "agreement" as const, label: row.question, at: row.updated_at };
	if (row.state === "open") return { ...found, state: "missing", detail: "Not decided yet." };
	if (row.answered_option === null)
		return { ...found, state: "stale", detail: row.note ?? "No longer needed." };
	const later = tx.get(
		"SELECT 1 FROM decisions WHERE fold_key=? AND id<>? AND created_at>? AND answered_option IS NOT NULL",
		row.fold_key,
		id,
		row.created_at,
	);
	return later
		? {
				...found,
				state: "stale",
				detail: `${row.answered_option}. A later decision replaced this.`,
			}
		: { ...found, state: "observed", detail: row.answered_option };
}

function memorySource(tx: SqliteReadSyncTx, scope: string, id: string, now: number): Found {
	const row = tx.get<{
		text: string;
		status: string;
		valid_until: number | null;
		conflict_note: string | null;
		updated_at: number;
	}>(
		`SELECT text,status,valid_until,conflict_note,updated_at FROM mem_entry WHERE id=? AND scope=? AND status IN ('active','retired') AND ${ownerVisible("audience")}`,
		id,
		scope,
	);
	if (!row) return CLOSED;
	const old = row.status !== "active" || (row.valid_until !== null && row.valid_until <= now);
	return {
		kind: "agreement",
		state: old ? "stale" : row.conflict_note ? "failed" : "observed",
		label: row.text.slice(0, 300),
		detail: old ? "This no longer applies." : (row.conflict_note ?? ""),
		at: row.updated_at,
	};
}

function missionSource(tx: SqliteReadSyncTx, id: string): Found {
	const row = tx.get<{ brief: string; state: string; at: number; packet: string | null }>(
		`SELECT coalesce(json_extract(m.brief_json,'$.brief'),'Mission') AS brief,m.state,m.updated_ms AS at,(SELECT s.payload_json FROM mission_settlements s JOIN mission_outbox o USING(event_key) WHERE o.mission_id=m.id AND o.generation=m.generation LIMIT 1) AS packet FROM missions m WHERE m.id=? AND m.current=1 AND ${ownerVisible("m.audience")}`,
		id,
	);
	if (!row) return CLOSED;
	const packet = JSON.parse(row.packet ?? "{}") as { outcome?: string; outcome_summary?: string };
	const found = {
		kind: "result" as const,
		label: row.brief.split("\n", 1)[0]?.slice(0, 160) || "Mission",
		detail: plainSummary(packet.outcome_summary ?? "").slice(0, 600),
		at: row.at,
	};
	if (row.state === "cancelled" || row.state === "superseded")
		return { ...found, state: "failed", detail: "Stopped before it finished." };
	if (row.state !== "settled") return { ...found, state: "missing", detail: "Still running." };
	return { ...found, state: packet.outcome === "succeeded" ? "observed" : "failed" };
}

function checkSource(tx: SqliteReadSyncTx, id: string): Found {
	if (!tx.get("SELECT 1 FROM sqlite_schema WHERE name='work_evidence'")) return CLOSED;
	const row = tx.get<{
		description: string;
		verified: number;
		at: number;
		old: number;
		digest: string | null;
		objections: number;
		approvals: number;
	}>(
		`SELECT e.description,e.verified,e.created_at AS at,e.digest,e.work_revision<w.revision AS old,
		(SELECT count(*) FROM work_reviews r WHERE r.work_item_id=e.work_item_id AND r.work_revision=e.work_revision AND r.disposition='changes_requested') AS objections,
		(SELECT count(*) FROM work_reviews r WHERE r.work_item_id=e.work_item_id AND r.work_revision=e.work_revision AND r.disposition LIKE 'approved%') AS approvals
		FROM work_evidence e JOIN work_items w ON w.id=e.work_item_id WHERE e.id=? AND ${ownerVisible("e.audience_json")}`,
		id,
	);
	if (!row) return CLOSED;
	const found = {
		kind: "result" as const,
		label: row.description,
		at: row.at,
		...(row.digest ? { digest: row.digest } : {}),
	};
	if (row.old)
		return { ...found, state: "stale", detail: "This was checked on an earlier version." };
	if (row.objections > 0)
		return { ...found, state: "failed", detail: "A reviewer asked for changes." };
	return row.verified || row.approvals > 0
		? { ...found, state: "observed", detail: "" }
		: { ...found, state: "reported", detail: "Nobody else has checked this." };
}

function eventSource(tx: SqliteReadSyncTx, id: string): Found {
	const row = tx.get<{ subject: string; at: number }>(
		"SELECT subject,received_at AS at FROM ingested_events WHERE event_id=?",
		id,
	);
	return row
		? {
				kind: "source",
				state: "reported",
				label: row.subject.slice(0, 300),
				detail: "",
				at: row.at,
			}
		: CLOSED;
}

function planSource(tx: SqliteReadSyncTx, id: string): Found {
	const row = tx.get<{ at: number; latest: number }>(
		"SELECT v.created_at AS at,d.version AS latest FROM living_document_versions v JOIN living_documents d ON d.id=v.document_id WHERE v.document_id='prd' AND CAST(v.version AS TEXT)=?",
		id,
	);
	if (!row) return CLOSED;
	const found = { kind: "agreement" as const, label: "The plan", at: row.at };
	return String(row.latest) === id
		? { ...found, state: "observed", detail: "" }
		: { ...found, state: "stale", detail: "The plan has changed since." };
}

function artifactSource(tx: SqliteReadSyncTx, scope: string, digest: string): Found {
	const stored = readArtifact(tx, digest);
	if (!stored) return CLOSED;
	const { title } = artifactRef(scope, stored);
	const found = { kind: "result" as const, label: title, at: stored.readyAt, digest };
	const replaced = tx.get(
		"SELECT 1 FROM mission_artifacts a WHERE a.digest=? AND EXISTS(SELECT 1 FROM mission_artifacts b WHERE b.mission=a.mission AND b.name=a.name AND b.digest<>a.digest AND b.rowid>a.rowid) UNION ALL SELECT 1 FROM review_jobs WHERE base_digest=? AND verdict='accepted'",
		digest,
		digest,
	);
	if (replaced) return { ...found, state: "stale", detail: "There is a newer version." };
	const reviews = tx
		.all<{ body_json: string }>(
			`SELECT r.body_json FROM mission_reviews r JOIN missions m ON m.id=r.mission_id AND m.generation=r.generation WHERE r.digest=? AND ${ownerVisible("m.audience")} ORDER BY r.created_ms`,
			digest,
		)
		.map((row) => Schema.decodeUnknownSync(Review)(row.body_json));
	const against = reviews.find((review) => review.disposition === "changes_requested");
	if (against)
		return {
			...found,
			state: "failed",
			detail: against.findings[0]?.consequence ?? "A reviewer asked for changes.",
		};
	const caveat = reviews.flatMap((review) => review.caveats).find((c) => !c.resolved);
	return reviews.length > 0
		? { ...found, state: "observed", detail: caveat?.summary ?? "Independently checked." }
		: { ...found, state: "reported", detail: "Nobody else has checked this version." };
}

function resolveSource(
	tx: SqliteReadSyncTx,
	scope: string,
	ref: string,
	now: number,
): DecisionSource {
	const [kind, ...rest] = ref.split(":");
	const id = rest.join(":");
	const found = SHA.test(ref)
		? artifactSource(tx, scope, ref)
		: kind === "decision"
			? decisionSource(tx, id)
			: kind === "memory"
				? memorySource(tx, scope, id, now)
				: kind === "mission"
					? missionSource(tx, id)
					: kind === "check"
						? checkSource(tx, id)
						: kind === "event"
							? eventSource(tx, id)
							: kind === "plan"
								? planSource(tx, id)
								: CLOSED;
	return { ref: found === CLOSED ? "" : ref, ...found };
}

export const resolveSources = (
	tx: SqliteReadSyncTx,
	scope: string,
	refs: readonly string[],
	now: number,
): readonly DecisionSource[] => refs.map((ref) => resolveSource(tx, scope, ref, now));

export const settledAs = (tx: SqliteReadSyncTx, scope: string, id: string): string => {
	const standing = standingOf(tx, scope, id);
	return standing === undefined
		? "gone"
		: standing.state === "settled"
			? `settled:${standing.answer ?? ""}`
			: "open";
};

function relatedDecisions(
	tx: SqliteReadSyncTx,
	scope: string,
	id: string,
	related: NonNullable<DecisionCard["related"]>,
): readonly RelatedDecision[] {
	const named = related.map(({ decision, first, reason, was }): RelatedDecision => {
		const standing = standingOf(tx, scope, decision);
		const title = tx.get<{ title: string | null }>(
			"SELECT json_extract(body_json,'$.title') AS title FROM decision_cards WHERE decision_id=?",
			decision,
		)?.title;
		return {
			id: decision,
			title: title ?? standing?.question ?? "",
			reason,
			first,
			state: standing?.state ?? "gone",
			answer: standing?.answer ?? null,
			changed: settledAs(tx, scope, decision) !== was,
		};
	});
	const waiting = tx
		.all<{ id: string; question: string; body_json: string }>(
			"SELECT d.id,d.question,c.body_json FROM decision_cards c CROSS JOIN decisions d ON d.id=c.decision_id WHERE instr(c.body_json,?1)>0 AND d.state='open' AND d.authority='owner' AND EXISTS(SELECT 1 FROM json_each(c.body_json,'$.related') r WHERE json_extract(r.value,'$.decision')=?1) ORDER BY d.created_at,d.id LIMIT 8",
			id,
		)
		.filter((row) => !related.some(({ decision }) => decision === row.id))
		.map((row): RelatedDecision => {
			const card = JSON.parse(row.body_json) as DecisionCard;
			const link = card.related?.find(({ decision }) => decision === id);
			return {
				id: row.id,
				title: card.title ?? row.question,
				reason: link?.reason ?? "",
				first: false,
				state: "open",
				answer: null,
				changed: false,
			};
		});
	return [...named, ...waiting];
}

const explain = ({ detail, label }: DecisionSource) => asSentence(label, detail);

// invariant(mission-control-16): the state of every source, of every answer that depends on one and of every decision that has to come first is read again whenever the ask is shown or answered. The combined digest is part of what the person saw, so an answer to older facts is refused.
export function decisionFacts(
	tx: SqliteReadSyncTx,
	scope: string,
	id: string,
	card: DecisionCard | null,
	now: number,
): DecisionFacts {
	const read = new Map<string, DecisionSource>();
	const source = (ref: string) => {
		const found = read.get(ref) ?? resolveSource(tx, scope, ref, now);
		read.set(ref, found);
		return found;
	};
	const view = card?.view;
	const named = [...(card?.sources ?? []), ...(view?.kind === "release" ? [view.build] : [])].map(
		source,
	);
	const blocked = new Map<number, string>();
	for (const { needs, option } of card?.outcomes ?? [])
		for (const need of needs ?? []) {
			const found = source(need);
			if (found.state !== "observed" && !blocked.has(option)) blocked.set(option, explain(found));
		}
	if (view?.kind === "release") {
		const build = source(view.build);
		const reason =
			view.tested === null
				? "This version has not been tested."
				: view.tested !== view.build
					? "The checks ran on a different version."
					: build.state === "observed"
						? undefined
						: explain(build);
		if (reason)
			for (const { option } of view.reach) if (!blocked.has(option)) blocked.set(option, reason);
	}
	const related = relatedDecisions(tx, scope, id, card?.related ?? []);
	const sources = [...new Set([...named, ...read.values()])];
	const bound = sources.length > 0 || related.some((item) => item.first) || blocked.size > 0;
	return {
		sources,
		blocked: [...blocked].map(([option, reason]) => ({ option, reason })),
		related,
		held:
			related.find(
				(item) =>
					item.first && item.changed && item.state !== "open" && item.state !== "confirming",
			) ?? null,
		basis: bound
			? sha256Hex(
					canonicalJson([
						sources.map(({ detail, ref, state }) => [ref, state, detail]),
						related
							.filter((item) => item.first)
							.map(({ answer, id, state }) =>
								state === "confirming" ? [id, "open", null] : [id, state, answer],
							),
						[...blocked],
					]),
				)
			: null,
	};
}

export const withheldAnswer = (
	facts: Pick<DecisionFacts, "blocked" | "held"> | undefined,
	index: unknown,
): string | undefined =>
	facts?.held
		? `“${facts.held.title}” was decided first. This ask is being updated for it.`
		: facts?.blocked.find(({ option }) => option === index)?.reason;

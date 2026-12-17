import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { RefusalSignal } from "./refusals.ts";

const Key = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const Text = Schema.NonEmptyString.check(Schema.isMaxLength(256));
const clip = (s: string, length: number) => Array.from(s).slice(0, length).join("");

const SignalProfile = Schema.Struct({
	source: Key,
	ingress: Schema.Literals(["webhook", "mcp", "schedule"]),
	audience: Schema.Array(Key).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
	quietThrough: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
	digestThrough: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
	digestAnchorMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	cadenceMs: Schema.Int.check(Schema.isBetween({ minimum: 60000, maximum: 2678400000 })),
	reason: Text,
	options: Schema.Array(Text).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
	recommendation: Text,
	emergencyAllowed: Schema.optionalKey(Schema.Boolean),
});
export const signalDdl = [
	"CREATE TABLE IF NOT EXISTS signal_profiles(source TEXT PRIMARY KEY,profile TEXT NOT NULL) STRICT",
	"CREATE TABLE IF NOT EXISTS signal_occurrences(id TEXT PRIMARY KEY,source TEXT NOT NULL REFERENCES signal_profiles(source),occurrence TEXT NOT NULL,digest TEXT NOT NULL,tier INTEGER NOT NULL,audience TEXT NOT NULL,body TEXT NOT NULL,emergency INTEGER NOT NULL,due_ms INTEGER NOT NULL,notice TEXT,fingerprint TEXT NOT NULL DEFAULT '',UNIQUE(source,occurrence)) STRICT",
	"CREATE INDEX IF NOT EXISTS idx_signal_due ON signal_occurrences(due_ms,id) WHERE tier>1 AND notice IS NULL",
	"CREATE TABLE IF NOT EXISTS signal_notice_routes(notice TEXT NOT NULL,thread TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(notice,thread,generation)) STRICT",
];
export function narrowAudience(prior: string, current: readonly string[]) {
	const upper = JSON.parse(prior) as string[];
	return canonicalJson(
		upper.includes("*")
			? current
			: current.includes("*")
				? upper
				: upper.filter((a) => current.includes(a)),
	);
}
export function configureSignal(tx: SqliteSyncTx, args: unknown) {
	const profile = Schema.decodeUnknownSync(SignalProfile)(args, { onExcessProperty: "error" });
	if (
		profile.digestThrough < profile.quietThrough ||
		!profile.options.includes(profile.recommendation)
	)
		throw new RefusalSignal("invalid_args");
	const prior = tx.get<{ ingress: string }>(
		"SELECT json_extract(profile,'$.ingress') AS ingress FROM signal_profiles WHERE source=?",
		profile.source,
	);
	const encoded = canonicalJson({ ...profile, audience: [...new Set(profile.audience)].sort() });
	const profileDigest = sha256Hex(encoded);
	tx.run(
		"INSERT INTO signal_profiles VALUES(?,?) ON CONFLICT(source) DO UPDATE SET profile=excluded.profile",
		profile.source,
		encoded,
	);
	for (const escalation of tx.all<{ id: string; audience: string }>(
		"SELECT id,audience FROM executive_escalations WHERE json_extract(body,'$.verification.source')=?",
		profile.source,
	)) {
		const audience = narrowAudience(escalation.audience, profile.audience);
		tx.run("UPDATE executive_escalations SET audience=? WHERE id=?", audience, escalation.id);
		tx.run(
			"UPDATE executive_room_notices SET audience=? WHERE id=? AND class='escalation'",
			audience,
			escalation.id,
		);
	}
	for (const row of tx.all<{ id: string; audience: string; notice: string | null }>(
		"SELECT id,audience,notice FROM signal_occurrences WHERE source=? AND (notice IS NULL OR NOT EXISTS(SELECT 1 FROM executive_offer_deliveries d WHERE d.batch=signal_occurrences.notice) OR EXISTS(SELECT 1 FROM signal_notice_routes r WHERE r.notice=signal_occurrences.notice AND NOT EXISTS(SELECT 1 FROM executive_offer_deliveries d WHERE d.batch=r.notice AND d.thread=r.thread AND d.generation=r.generation)))",
		profile.source,
	)) {
		const audience = narrowAudience(
			row.audience,
			prior?.ingress === profile.ingress ? profile.audience : [],
		);
		tx.run(
			"UPDATE signal_occurrences SET tier=CASE WHEN ?1='[]' THEN 1 ELSE tier END,audience=?1,body=json_set(body,'$.profileDigest',?2) WHERE id=?3",
			audience,
			profileDigest,
			row.id,
		);
		if (row.notice) {
			const notice = tx.get<{ audience: string }>(
				"SELECT audience FROM executive_room_notices WHERE id=?",
				row.notice,
			);
			if (notice)
				tx.run(
					"UPDATE executive_room_notices SET audience=? WHERE id=?",
					narrowAudience(notice.audience, JSON.parse(audience)),
					row.notice,
				);
			tx.run(
				"DELETE FROM signal_notice_routes AS r WHERE notice=? AND NOT EXISTS(SELECT 1 FROM executive_principals p,json_each(p.audience) a,json_each(?) s WHERE p.thread_id=r.thread AND p.generation=r.generation AND a.value<>'owner' AND s.value IN ('*',a.value))",
				row.notice,
				audience,
			);
		}
	}
	return { source: profile.source, profileDigest };
}
export function admitSignal(
	tx: SqliteSyncTx,
	scope: string,
	ingress: (typeof SignalProfile.Type)["ingress"],
	event: {
		source: string;
		occurrence: string;
		severity: number;
		subject: string;
		evidence: string;
		verified: boolean;
		emergency: boolean;
		profileDigest?: string;
		fingerprint?: string;
		excerpt?: string;
	},
	now: number,
	scan?: {
		silent: boolean;
		presentation: string;
		records: readonly unknown[];
		matched: number;
		context?: readonly { title: string; evidence: string }[];
		budgetMinor?: number;
	},
) {
	const row = tx.get<{ profile: string }>(
		"SELECT profile FROM signal_profiles WHERE source=?",
		event.source,
	);
	if (!row) {
		if (event.profileDigest) throw new RefusalSignal("invalid_grant");
		return;
	}
	const profile = Schema.decodeUnknownSync(SignalProfile)(JSON.parse(row.profile));
	if (
		!event.verified ||
		profile.ingress !== ingress ||
		(ingress !== "schedule" && event.profileDigest !== sha256Hex(row.profile))
	)
		throw new RefusalSignal("invalid_grant");
	const id = sha256Hex(canonicalJson([scope, ingress, event.source, event.occurrence]));
	const digest = sha256Hex(canonicalJson(event));
	const existing = tx.get<{ digest: string; tier: number }>(
		"SELECT digest,tier FROM signal_occurrences WHERE id=?",
		id,
	);
	if (existing) {
		if (existing.digest !== digest) throw new RefusalSignal("idempotency_conflict");
		return { id, tier: existing.tier, replayed: true };
	}
	const emergency = event.emergency && profile.emergencyAllowed !== false;
	const tier = scan?.silent
		? 1
		: emergency
			? 3
			: event.severity <= profile.quietThrough
				? 1
				: event.severity <= profile.digestThrough
					? 2
					: 3;
	const due =
		tier === 2
			? profile.digestAnchorMs +
				Math.max(0, Math.floor((now - profile.digestAnchorMs) / profile.cadenceMs) + 1) *
					profile.cadenceMs
			: now;
	const body = canonicalJson({
		severity: event.severity,
		...(event.excerpt ? { excerpt: clip(event.excerpt, 160) } : {}),
		subject: clip(event.subject, 256),
		...(scan
			? {
					presentation: scan.presentation,
					profileDigest: sha256Hex(row.profile),
					records: scan.records,
					...(scan.context?.length ? { context: scan.context } : {}),
					matched: scan.matched,
					...(scan.budgetMinor === undefined ? {} : { budgetMinor: scan.budgetMinor }),
				}
			: {}),
		source: event.source,
		occurrence: event.occurrence,
		evidence: event.evidence,
		...(tier === 3
			? { reason: profile.reason, options: profile.options, recommendation: profile.recommendation }
			: {}),
	});
	tx.run(
		"INSERT INTO signal_occurrences(id,source,occurrence,digest,tier,audience,body,emergency,due_ms,fingerprint) VALUES(?,?,?,?,?,?,?,?,?,?)",
		id,
		event.source,
		event.occurrence,
		digest,
		tier,
		canonicalJson(profile.audience),
		body,
		Number(emergency),
		due,
		event.fingerprint ?? event.source,
	);
	return { id, tier, replayed: false };
}
interface NoticeRecord {
	id: string;
	revision: string;
	title: string;
	evidence: string;
	attributes: Record<string, unknown>;
}
interface SignalFact {
	subject: string;
	source: string;
	occurrence: string;
	evidence: string;
	reason?: string;
	options?: string[];
	recommendation?: string;
	context?: { title: string; evidence: string }[];
	records?: NoticeRecord[];
}
const fitsNotice = (id: string, kind: string, body: unknown) =>
	Buffer.byteLength(canonicalJson({ id, class: kind, body })) <= 8192;
const summaryFields = ({ source, occurrence, evidence, subject }: SignalFact) => ({
	source,
	occurrence,
	evidence,
	subject,
});
function compactFact(fact: SignalFact): SignalFact {
	return {
		...fact,
		occurrence:
			Buffer.byteLength(fact.occurrence) > 512
				? `sha256:${sha256Hex(fact.occurrence)}`
				: fact.occurrence,
		subject: clip(fact.subject, 60),
		...(fact.reason ? { reason: clip(fact.reason, 48) } : {}),
		...(fact.options ? { options: fact.options.map((o) => clip(o, 48)) } : {}),
		...(fact.recommendation ? { recommendation: clip(fact.recommendation, 48) } : {}),
		...(fact.context
			? {
					context: fact.context.map((c) => ({
						title: clip(c.title, 32),
						evidence: sha256Hex(c.evidence),
					})),
				}
			: {}),
	};
}
function ownerNotice(
	id: string,
	kind: string,
	input: SignalFact[],
	total: number,
): Record<string, unknown> {
	const original = input[0];
	if (!original) throw new RefusalSignal("invalid_args");
	const records: NoticeRecord[] = [];
	const extra: ReturnType<typeof summaryFields>[] = [];
	let first: SignalFact = original.records ? { ...original, records } : original;
	let compacted = false;
	const render = () => {
		const head = records.length
			? { ...first, subject: clip(records.map((r) => r.title).join(" · "), 120) }
			: first;
		const facts = [summaryFields(head), ...extra];
		return { ...head, summary: facts.map((f) => f.subject).join("\n"), eventCount: total, facts };
	};
	const fits = () => fitsNotice(id, kind, render());
	const shrink = () => {
		if (compacted || fits()) return;
		first = compactFact(first);
		compacted = true;
	};
	shrink();
	for (const item of original.records ?? []) {
		records.push(item);
		if (fits()) continue;
		records.pop();
		if (!records.length) {
			records.push({
				...item,
				title: clip(item.title, 64),
				evidence: sha256Hex(item.evidence),
				attributes: {},
			});
			shrink();
		}
		break;
	}
	for (const fact of input.slice(1)) {
		extra.push(summaryFields(fact));
		if (!fits()) {
			extra.pop();
			break;
		}
	}
	if (!fits()) throw new RefusalSignal("invalid_args");
	return render();
}
export function refreshScheduledSignals(tx: SqliteSyncTx, now: number, quiet: boolean) {
	for (const row of tx.all<{
		id: string;
		source: string;
		body: string;
		audience: string;
		profile: string;
	}>(
		"SELECT o.id,o.source,o.body,o.audience,p.profile FROM signal_occurrences o JOIN signal_profiles p USING(source) WHERE o.notice IS NULL AND o.tier>1 AND o.due_ms<=? AND (?=0 OR o.emergency=1) AND json_type(o.body,'$.presentation') IS NOT NULL",
		now,
		Number(quiet),
	)) {
		const profile = Schema.decodeUnknownSync(SignalProfile)(JSON.parse(row.profile));
		const audience = narrowAudience(
			row.audience,
			profile.ingress === "schedule" ? profile.audience : [],
		);
		const fact = JSON.parse(row.body) as SignalFact;
		const records = fact.records?.filter((record) =>
			tx.get(
				"SELECT 1 FROM domain_watch_hits WHERE source=? AND item=? AND revision=? AND disposition='observed'",
				row.source,
				record.id,
				record.revision,
			),
		);
		const empty = !!fact.records?.length && !records?.length;
		const subject = records?.length
			? clip(records.map((r) => r.title).join(" · "), 256)
			: empty
				? "No outstanding matches"
				: fact.subject;
		tx.run(
			"UPDATE signal_occurrences SET body=?,audience=?,tier=CASE WHEN ? THEN 1 ELSE tier END WHERE id=?",
			canonicalJson({
				...fact,
				subject,
				records,
				matched: records?.length ?? 0,
				profileDigest: sha256Hex(row.profile),
			}),
			audience,
			Number(empty || audience === "[]"),
			row.id,
		);
	}
}
export function publishSignals(
	tx: SqliteSyncTx,
	scope: string,
	now: number,
	quiet: boolean,
	batch?: string,
) {
	const pending = tx.all<{
		id: string;
		tier: number;
		audience: string;
		due_ms: number;
		body: string;
	}>(
		"SELECT * FROM signal_occurrences WHERE notice IS NULL AND due_ms<=? AND ((? IS NULL AND tier=2 AND ?=0) OR (tier=3 AND id IN(SELECT e.event_id FROM ingested_events e JOIN wake_items w USING(seq) WHERE w.batch_id=?))) ORDER BY due_ms,rowid LIMIT 64",
		now,
		batch ?? null,
		Number(quiet),
		batch ?? null,
	);
	const groups = new Map<string, typeof pending>();
	for (const row of pending) {
		const key = batch ?? canonicalJson([row.audience, row.due_ms]);
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	for (const rows of groups.values()) {
		const first = rows[0];
		if (!first) throw new Error("Expected non-empty signal group");
		const notice =
			batch ?? sha256Hex(canonicalJson(["digest", scope, first.audience, first.due_ms, first.id]));
		const claimed = batch
			? tx.get<{ class: string; body: string }>(
					"SELECT class,body FROM executive_room_notices WHERE id=?",
					batch,
				)
			: undefined;
		const kind = claimed?.class ?? "digest";
		const sections: Record<string, unknown>[] = [];
		const rendered: typeof rows = [];
		const digestOf = (list: Record<string, unknown>[]): Record<string, unknown> => {
			const [single] = list;
			return list.length === 1 && single !== undefined
				? single
				: {
						sections: list,
						summary: list.map((s) => s.summary).join("\n"),
						eventCount: list.length,
					};
		};
		if (batch) {
			const batchRow = tx.get<{ n: number }>(
				"SELECT event_count AS n FROM wake_batches WHERE batch_id=?",
				batch,
			);
			if (!batchRow) throw new Error(`Missing wake batch ${batch}`);
			const total = batchRow.n;
			sections.push(
				ownerNotice(
					notice,
					kind,
					rows.slice(0, 8).map((r) => JSON.parse(r.body) as SignalFact),
					total,
				),
			);
			rendered.push(first);
		} else
			for (const r of rows.slice(0, 8)) {
				const section = ownerNotice(notice, kind, [JSON.parse(r.body)], 1);
				const proposed = [...sections, section];
				if (sections.length && !fitsNotice(notice, kind, digestOf(proposed))) break;
				sections.push(section);
				rendered.push(r);
			}
		const detail = digestOf(sections);
		const groups: unknown[] = claimed ? JSON.parse(claimed.body).groups : [];
		if (!detail.presentation && groups.length) {
			const included: unknown[] = [];
			for (const group of groups) {
				if (!fitsNotice(notice, kind, { ...detail, groups: [...included, group] })) break;
				included.push(group);
			}
			detail.groups = included;
		}
		const body = canonicalJson(detail);
		for (const [index, r] of rendered.entries()) {
			const fact: SignalFact = JSON.parse(r.body);
			const section = sections[index];
			if (!section) throw new Error(`Missing rendered section at index ${index}`);
			const records: NoticeRecord[] = Array.isArray(section.records) ? section.records : [];
			for (const record of records)
				tx.run(
					"UPDATE domain_watch_hits SET disposition='delivered' WHERE source=? AND item=? AND revision=? AND disposition='observed'",
					fact.source,
					record.id,
					record.revision,
				);
			const remaining = fact.records?.slice(records.length);
			const firstRemaining = remaining?.[0];
			if (remaining && firstRemaining) {
				const occurrence = `page-${sha256Hex(canonicalJson([r.id, firstRemaining.id, remaining.length]))}`;
				const nextBody = canonicalJson({
					...fact,
					occurrence,
					subject: clip(remaining.map((v) => v.title).join(" · "), 256),
					records: remaining,
					matched: remaining.length,
				});
				tx.run(
					"INSERT OR IGNORE INTO signal_occurrences(id,source,occurrence,digest,tier,audience,body,emergency,due_ms,fingerprint) SELECT ?,source,?,?,tier,audience,?,emergency,due_ms,fingerprint FROM signal_occurrences WHERE id=?",
					sha256Hex(canonicalJson([scope, "schedule", fact.source, occurrence])),
					occurrence,
					sha256Hex(nextBody),
					nextBody,
					r.id,
				);
			}
		}
		tx.run(
			"INSERT INTO executive_room_notices VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,audience=excluded.audience",
			notice,
			kind,
			body,
			first.audience,
			now,
		);
		tx.run(
			"INSERT OR IGNORE INTO signal_notice_routes SELECT ?,p.thread_id,p.generation FROM executive_principals p WHERE p.active=1 AND p.scope=? AND p.role=? AND EXISTS(SELECT 1 FROM json_each(p.audience) a,json_each(?) s WHERE a.value<>'owner' AND s.value IN ('*',a.value))",
			notice,
			scope,
			scope.startsWith("acct_") ? "chief" : "manager",
			first.audience,
		);
		if (batch)
			tx.run(
				"UPDATE signal_occurrences SET notice=? WHERE notice IS NULL AND id IN(SELECT e.event_id FROM ingested_events e JOIN wake_items w USING(seq) WHERE w.batch_id=?)",
				notice,
				batch,
			);
		else
			for (const row of rendered)
				tx.run(
					"UPDATE signal_occurrences SET notice=? WHERE id=? AND notice IS NULL",
					notice,
					row.id,
				);
	}
}

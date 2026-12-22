import { MAX_ADAPTIVE_WAKE_INTERVAL_MS } from "@hudson/events/wake";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { ConnectorRead, type ConnectorReply } from "@hudson/protocol/executive-connectors";
import { DailyWatchTimes, nextDailyWatchTime } from "@hudson/protocol/frontstage";
import { NonNegativeInt } from "@hudson/protocol/ids";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { RefusalSignal } from "./refusals.ts";
import { admitSignal } from "./signals.ts";
import { driveTargetWakeMachineSync } from "./wake-pace.ts";

const Key = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const Value = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
const Watch = Schema.Struct({
	source: Key,
	read: ConnectorRead,
	contextReads: Schema.optionalKey(Schema.Array(ConnectorRead).check(Schema.isMaxLength(3))),
	firstMs: NonNegativeInt,
	timesUtc: Schema.optionalKey(DailyWatchTimes),
	intervalMs: Schema.Int.check(Schema.isBetween({ minimum: 60000, maximum: 366 * 86400000 })),
	filters: Schema.Array(
		Schema.Struct({ attribute: Key, test: Schema.Literals(["eq", "gte", "lte"]), value: Value }),
	).check(Schema.isMaxLength(8)),
	severity: Schema.Literals([1, 2, 3, 4]),
	presentation: Schema.Literals(["summary", "comparison", "itinerary", "budget"]),
	budgetMinor: Schema.optionalKey(NonNegativeInt),
});
export const watchDdl = [
	"CREATE TABLE IF NOT EXISTS domain_watches(source TEXT PRIMARY KEY REFERENCES signal_profiles(source),spec TEXT NOT NULL,next_ms INTEGER NOT NULL,lease_ms INTEGER NOT NULL DEFAULT 0,health TEXT NOT NULL DEFAULT 'healthy',pages_in_slot INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'active') STRICT",
	"CREATE TABLE IF NOT EXISTS domain_watch_hits(source TEXT NOT NULL REFERENCES domain_watches(source),item TEXT NOT NULL,revision TEXT NOT NULL,disposition TEXT NOT NULL,PRIMARY KEY(source,item,revision)) STRICT",
];
const statusFor: Record<string, string> = { delete: "deleted", pause: "paused", resume: "active" };
export function setWatch(tx: SqliteSyncTx, args: unknown) {
	const mutation = Schema.decodeUnknownOption(
		Schema.Struct({
			action: Schema.Literals(["pause", "resume", "delete", "update", "filters"]),
			source: Key,
			expectedVersion: Schema.Int,
			watch: Schema.optionalKey(Watch),
			filters: Schema.optionalKey(Watch.fields.filters),
		}),
	)(args);
	if (mutation._tag === "Some") {
		const m = mutation.value;
		if (m.action === "update" && m.watch?.source !== m.source)
			throw new RefusalSignal("invalid_args");
		let w = m.action === "update" ? m.watch : undefined;
		if (m.action === "filters") {
			if (!m.filters) throw new RefusalSignal("invalid_args");
			const current = tx.get<{ spec: string }>(
				"SELECT spec FROM domain_watches WHERE source=? AND version=? AND status<>'deleted'",
				m.source,
				m.expectedVersion,
			);
			if (!current) throw new RefusalSignal("stale_revision");
			w = { ...Schema.decodeUnknownSync(Watch)(JSON.parse(current.spec)), filters: m.filters };
		}
		const status = statusFor[m.action] ?? null;
		if (
			!tx.run(
				"UPDATE domain_watches SET version=version+1,status=coalesce(?,status),spec=coalesce(?,spec),next_ms=coalesce(?,next_ms),lease_ms=0,pages_in_slot=0 WHERE source=? AND version=? AND status<>'deleted'",
				status,
				w ? canonicalJson(w) : null,
				m.action === "update" ? (w?.firstMs ?? null) : null,
				m.source,
				m.expectedVersion,
			).changes
		)
			throw new RefusalSignal("stale_revision");
		if (w) tx.run("DELETE FROM domain_watch_pages WHERE source=?", m.source);
		if (status === "paused" || status === "deleted" || w)
			tx.run("UPDATE lecture_consents SET revoked=1 WHERE source=?", m.source);
		const nextStatus =
			status ??
			tx.get<{ status: string }>("SELECT status FROM domain_watches WHERE source=?", m.source)
				?.status;
		if (!nextStatus) throw new Error(`Missing domain_watches row for ${m.source}`);
		return {
			source: m.source,
			status: nextStatus,
			version: m.expectedVersion + 1,
			...(w ? { watchDigest: sha256Hex(canonicalJson(w)) } : {}),
		};
	}
	const w = Schema.decodeUnknownSync(Watch)(args, { onExcessProperty: "error" });
	if (
		!tx.get(
			"SELECT 1 FROM signal_profiles WHERE source=? AND json_extract(profile,'$.ingress')='schedule'",
			w.source,
		)
	)
		throw new RefusalSignal("invalid_args");
	const spec = canonicalJson(w);
	tx.run(
		"INSERT OR IGNORE INTO domain_watches(source,spec,next_ms) VALUES(?,?,?)",
		w.source,
		spec,
		w.firstMs,
	);
	const row = tx.get<{ version: number; nextMs: number }>(
		"SELECT version,next_ms AS nextMs FROM domain_watches WHERE source=? AND spec=? AND status<>'deleted'",
		w.source,
		spec,
	);
	if (!row) throw new RefusalSignal("idempotency_conflict");
	return {
		source: w.source,
		version: row.version,
		watchDigest: sha256Hex(spec),
		nextMs: row.nextMs,
	};
}
export function claimWatch(tx: SqliteSyncTx, now: number) {
	const r = tx.get<{ spec: string; next_ms: number; version: number; pages_in_slot: number }>(
		"SELECT spec,next_ms,version,pages_in_slot FROM domain_watches WHERE status='active' AND next_ms<=? AND lease_ms<=? ORDER BY next_ms,source LIMIT 1",
		now,
		now,
	);
	if (!r) return;
	const spec = Schema.decodeUnknownSync(Watch)(JSON.parse(r.spec));
	tx.run("UPDATE domain_watches SET lease_ms=? WHERE source=?", now + 30000, spec.source);
	const profileRow = tx.get<{ profile: string }>(
		"SELECT profile FROM signal_profiles WHERE source=?",
		spec.source,
	);
	if (!profileRow) throw new Error(`Missing signal_profiles row for ${spec.source}`);
	const profile = profileRow.profile;
	const page = tx.get<{ cursor: string | null; pending: string | null }>(
		"SELECT cursor,pending FROM domain_watch_pages WHERE source=? AND profile=?",
		spec.source,
		profile,
	);
	const audience = JSON.parse(profile).audience as string[];
	return {
		spec,
		slot: r.next_ms,
		version: r.version,
		page: r.pages_in_slot,
		audience,
		profile,
		cursor: page?.cursor ?? spec.read.after,
		pending: page?.pending ? (JSON.parse(page.pending) as ConnectorReply) : undefined,
	};
}
const RecordRow = Schema.Struct({
	id: Schema.String,
	revision: Schema.String,
	title: Schema.String,
	evidence: Schema.String,
	attributes: Schema.Record(Schema.String, Value),
});
export function recordScan(
	tx: SqliteSyncTx,
	scope: string,
	spec: typeof Watch.Type,
	slot: number,
	version: number,
	page: number,
	reply: ConnectorReply,
	now: number,
	profile: string,
	context: readonly {
		domain: string;
		id: string;
		revision: string;
		title: string;
		evidence: string;
	}[],
) {
	const watch = tx.get<{ health: string; pages_in_slot: number }>(
		"SELECT health,pages_in_slot FROM domain_watches WHERE source=? AND next_ms=? AND version=? AND pages_in_slot=? AND status='active' AND spec=? AND EXISTS(SELECT 1 FROM signal_profiles p WHERE p.source=domain_watches.source AND profile=?)",
		spec.source,
		slot,
		version,
		page,
		canonicalJson(spec),
		profile,
	);
	if (!watch) return;
	const rows =
		reply.state === "ready" ? Schema.decodeUnknownSync(Schema.Array(RecordRow))(reply.records) : [];
	const contextDigest = spec.contextReads?.length ? sha256Hex(canonicalJson(context)) : null;
	const records = rows.filter(
		(row) =>
			spec.filters.every((f) => {
				const val = row.attributes[f.attribute];
				return f.test === "eq"
					? val === f.value
					: typeof val === "number" &&
							typeof f.value === "number" &&
							(f.test === "gte" ? val >= f.value : val <= f.value);
			}) &&
			!tx.get(
				"SELECT 1 FROM domain_watch_hits WHERE source=? AND item=? AND (disposition='rejected' OR (revision=? AND (? IS NULL OR EXISTS(SELECT 1 FROM watch_item_context c WHERE c.source=domain_watch_hits.source AND c.item=domain_watch_hits.item AND c.revision=domain_watch_hits.revision AND c.context_digest=?))))",
				spec.source,
				row.id,
				row.revision,
				contextDigest,
				contextDigest,
			),
	);
	const evidence = sha256Hex(canonicalJson({ state: reply.state, records, contextDigest }));
	const available = reply.state === "ready";
	const reasons = context.slice(0, 3).map((r) => ({
		title: Array.from(r.title).slice(0, 100).join(""),
		evidence: Array.from(r.evidence).slice(0, 120).join(""),
	}));
	if (available || watch.health === "healthy") {
		const result = admitSignal(
			tx,
			scope,
			"schedule",
			{
				source: spec.source,
				occurrence: `${spec.source}/${slot}${version > 1 ? `/v${version}` : ""}${watch.pages_in_slot ? `/${watch.pages_in_slot}` : ""}`,
				fingerprint: spec.source,
				severity: available ? (records.length ? spec.severity : 1) : 4,
				subject: available
					? records.length
						? records.map((h) => h.title).join(" · ")
						: "No new matches"
					: "Connector unavailable: " +
						spec.read.domain +
						". Check its configuration and enrollment. " +
						String(reply.reason ?? ""),
				evidence,
				verified: true,
				emergency: false,
			},
			now,
			{
				silent: available && !records.length,
				presentation: spec.presentation,
				records,
				matched: records.length,
				context: reasons,
				...(spec.budgetMinor === undefined ? {} : { budgetMinor: spec.budgetMinor }),
			},
		);
		if (!result) throw new RefusalSignal("invalid_grant");
	}
	for (const h of records) {
		tx.run(
			"INSERT OR IGNORE INTO lecture_reservations(source,item,effect_key,state) SELECT source,?,?,'pending' FROM lecture_consents WHERE source=? AND revoked=0",
			h.id,
			`rsvp-${sha256Hex(canonicalJson([scope, spec.source, h.id]))}`,
			spec.source,
		);
		tx.run(
			"INSERT INTO domain_watch_hits VALUES(?,?,?,'observed') ON CONFLICT(source,item,revision) DO UPDATE SET disposition='observed' WHERE disposition<>'rejected'",
			spec.source,
			h.id,
			h.revision,
		);
		if (contextDigest)
			tx.run(
				"INSERT OR REPLACE INTO watch_item_context VALUES(?,?,?,?)",
				spec.source,
				h.id,
				h.revision,
				contextDigest,
			);
	}
	if (available)
		tx.run(
			"INSERT OR REPLACE INTO domain_watch_pages VALUES(?,?,?,?)",
			spec.source,
			typeof reply.next === "string" ? reply.next : null,
			null,
			profile,
		);

	const more = available && typeof reply.next === "string" && watch.pages_in_slot < 3;
	const wakeState = more
		? null
		: driveTargetWakeMachineSync(tx, {
				targetId: `watch:${spec.source}`,
				account: false,
				baseIntervalMs: spec.intervalMs,
				maxIntervalMs: Math.max(spec.intervalMs, MAX_ADAPTIVE_WAKE_INTERVAL_MS),
				idleBatchesBeforeBackoff: 10,
				nowMs: now,
				outcome: { kind: "idle_tick", acted: !available || records.length > 0 },
			});
	const stepMs = Math.max(spec.intervalMs, wakeState?.currentIntervalMs ?? spec.intervalMs);
	tx.run(
		"UPDATE domain_watches SET health=?,pages_in_slot=?,next_ms=?,lease_ms=0 WHERE source=? AND next_ms=?",
		available ? "healthy" : "unavailable",
		more ? watch.pages_in_slot + 1 : 0,
		more
			? slot
			: spec.timesUtc
				? nextDailyWatchTime(Math.max(now, slot), spec.timesUtc)
				: slot + (Math.floor(Math.max(0, now - slot) / stepMs) + 1) * stepMs,
		spec.source,
		slot,
	);
}

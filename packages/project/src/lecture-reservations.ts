import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { OwnerSubmissionRef } from "@hudson/protocol/executive";
import type { PreparedConnector } from "@hudson/protocol/executive-connectors";
import { connectorAction } from "@hudson/protocol/executive-effects";
import { PositiveInt, ThreadId } from "@hudson/protocol/ids";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { authorizeEffectCapability, openOrFoldDecisionSync, termsDigest } from "./decisions.ts";
import { RefusalSignal } from "./refusals.ts";
import { admitSignal } from "./signals.ts";

const Field = Schema.NonEmptyString.check(Schema.isMaxLength(160));
const Fields = Schema.Array(Field).check(Schema.isMinLength(1), Schema.isMaxLength(8));
export const LectureConsent = Schema.Struct({
	source: Field,
	watchDigest: Field,
	homeEpoch: PositiveInt,
	thread: ThreadId,
	generation: PositiveInt,
	merchant: Field,
	recipients: Fields,
	fields: Fields,
	body: Field,
	terms: Field,
	currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u)),
	limit: PositiveInt.check(Schema.isLessThanOrEqualTo(32)),
	expiresMs: PositiveInt,
});
export const lectureDdl = [
	"CREATE TABLE IF NOT EXISTS lecture_consents(source TEXT PRIMARY KEY REFERENCES domain_watches(source),spec TEXT NOT NULL,epoch INTEGER NOT NULL,submission TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0) STRICT",
	"CREATE TABLE IF NOT EXISTS lecture_reservations(source TEXT NOT NULL REFERENCES lecture_consents(source),item TEXT NOT NULL,effect_key TEXT NOT NULL UNIQUE,state TEXT NOT NULL,automatic INTEGER NOT NULL DEFAULT 0,decision TEXT,lease_ms INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source,item)) STRICT",
];
const unavailable = (result: string) =>
	`(json_extract(${result},'$.reason')='unavailable' OR (json_extract(${result},'$.committed')=0 AND json_extract(${result},'$.disposition')='unavailable'))`;
export function recordLectureConsent(
	tx: SqliteSyncTx,
	scope: string,
	epoch: number,
	spec: typeof LectureConsent.Type,
	ref: typeof OwnerSubmissionRef.Type,
	now: number,
) {
	const watch = tx.get<{ spec: string }>(
		"SELECT spec FROM domain_watches WHERE source=? AND json_extract(spec,'$.read.domain')='lectures' AND EXISTS(SELECT 1 FROM signal_profiles p WHERE p.source=domain_watches.source AND json_extract(profile,'$.audience')=json_array('owner'))",
		spec.source,
	);
	if (
		epoch !== spec.homeEpoch ||
		!watch ||
		sha256Hex(watch.spec) !== spec.watchDigest ||
		spec.expiresMs <= now ||
		!tx.get(
			"SELECT 1 FROM executive_principals WHERE scope=? AND active=1 AND thread_id=? AND generation=? AND role='ops'",
			scope,
			spec.thread,
			spec.generation,
		) ||
		tx.get(
			"SELECT 1 FROM mem_source_tombstones WHERE source_home=? AND thread_id=? AND entry_id=?",
			scope,
			ref.threadId,
			ref.entryId,
		)
	)
		throw new RefusalSignal("invalid_grant");
	tx.run(
		"INSERT INTO lecture_consents(source,spec,epoch,submission) VALUES(?,?,?,?) ON CONFLICT(source) DO UPDATE SET spec=excluded.spec,epoch=excluded.epoch,submission=excluded.submission,revoked=0 WHERE lecture_consents.submission<>excluded.submission AND (lecture_consents.epoch<excluded.epoch OR lecture_consents.revoked=1 OR json_extract(lecture_consents.spec,'$.expiresMs')<=?)",
		spec.source,
		canonicalJson(spec),
		epoch,
		canonicalJson(ref),
		now,
	);
	if (
		!tx.get(
			"SELECT 1 FROM lecture_consents WHERE source=? AND spec=? AND submission=? AND epoch=? AND revoked=0",
			spec.source,
			canonicalJson(spec),
			canonicalJson(ref),
			epoch,
		)
	)
		throw new RefusalSignal("idempotency_conflict");
	tx.run(
		"UPDATE lecture_reservations SET state='pending',lease_ms=0 WHERE source=? AND state='expired' AND NOT EXISTS(SELECT 1 FROM executive_effects e WHERE e.scope=? AND e.effect_key=lecture_reservations.effect_key AND e.state IN ('committed','unknown'))",
		spec.source,
		scope,
	);
	return { source: spec.source, disposition: "enrolled" };
}
export function claimLecture(tx: SqliteSyncTx, scope: string, now: number) {
	const row = tx.get<{
		spec: string;
		item: string;
		effect_key: string;
		state: string;
		attempts: number;
	}>(
		"SELECT c.spec,r.item,r.effect_key,r.state,r.attempts FROM lecture_reservations r JOIN lecture_consents c USING(source) WHERE r.state IN ('pending','decision','executing','unknown') AND r.lease_ms<=? AND (r.state<>'decision' OR EXISTS(SELECT 1 FROM decisions d WHERE d.id=r.decision AND d.state<>'open')) ORDER BY r.lease_ms,r.rowid LIMIT 1",
		now,
	);
	if (!row) return;
	const current = tx.get<{ epoch: number }>(
		scope.startsWith("acct_")
			? "SELECT home_epoch AS epoch FROM account_meta WHERE account_id=? AND status='active'"
			: "SELECT home_epoch AS epoch FROM project_meta WHERE id=? AND status='active'",
		scope,
	);
	if (!current) return;
	if (
		row.state !== "unknown" &&
		row.state !== "executing" &&
		!lecturePermitted(tx, scope, row.effect_key, current.epoch, now)
	) {
		tx.run("UPDATE lecture_reservations SET state='expired' WHERE effect_key=?", row.effect_key);
		return;
	}
	tx.run(
		"UPDATE lecture_reservations SET lease_ms=? WHERE effect_key=?",
		now + 20000,
		row.effect_key,
	);
	return { ...row, consent: Schema.decodeUnknownSync(LectureConsent)(JSON.parse(row.spec)) };
}
export function lecturePermitted(
	tx: SqliteReadSyncTx,
	scope: string,
	key: string,
	epoch: number,
	at: number,
) {
	return !!tx.get(
		"SELECT 1 FROM lecture_consents c JOIN lecture_reservations r USING(source) JOIN domain_watches w USING(source) WHERE w.status='active' AND r.effect_key=? AND c.epoch=? AND c.epoch=json_extract(c.spec,'$.homeEpoch') AND c.revoked=0 AND EXISTS(SELECT 1 FROM signal_profiles p WHERE p.source=c.source AND json_extract(p.profile,'$.audience')=json_array('owner')) AND json_extract(c.spec,'$.expiresMs')>? AND NOT EXISTS(SELECT 1 FROM mem_source_tombstones t WHERE t.source_home=? AND t.thread_id=json_extract(c.submission,'$.threadId') AND t.entry_id=json_extract(c.submission,'$.entryId')) AND NOT EXISTS(SELECT 1 FROM domain_watch_hits h WHERE h.source=c.source AND h.item=r.item AND h.disposition='rejected')",
		key,
		epoch,
		at,
		scope,
	);
}
export function prepareLecture(
	tx: SqliteSyncTx,
	scope: string,
	epoch: number,
	job: NonNullable<ReturnType<typeof claimLecture>>,
	quote: PreparedConnector,
	freeSlot: boolean,
	now: number,
	newId: () => string,
) {
	const c = job.consent,
		key = job.effect_key,
		action = connectorAction(quote),
		terms = {
			thread: c.thread,
			generation: c.generation,
			effectKey: key,
			action,
			expiresMs: Math.min(quote.expiresMs, c.expiresMs),
		};
	const digest = termsDigest(scope, terms);
	const seat = tx.get<{ seat_id: string; host_id: string; epoch: number }>(
		"SELECT p.seat_id,m.host_id,m.epoch FROM executive_principals p JOIN mission_placements m USING(thread_id) WHERE scope=? AND p.role='ops' AND p.active=1 AND p.thread_id=? AND p.generation=? AND NOT EXISTS(SELECT 1 FROM seat_changes WHERE scope=p.scope AND seat=p.seat_id)",
		scope,
		c.thread,
		c.generation,
	);
	const setState = (state: string) =>
		tx.run("UPDATE lecture_reservations SET state=? WHERE effect_key=?", state, key);
	if (!seat || !lecturePermitted(tx, scope, key, epoch, now) || terms.expiresMs <= now) {
		setState("expired");
		return;
	}
	const card = tx.get<{ state: string; answered_option: string | null; effect_approval: string }>(
		"SELECT d.* FROM decisions d JOIN lecture_reservations r ON r.decision=d.id WHERE r.effect_key=?",
		key,
	);
	if (card && (card.state !== "answered" || card.answered_option !== "Approve")) {
		if (card.state !== "open") setState("declined");
		return;
	}
	const baseAutomatic =
		!card &&
		freeSlot &&
		quote.amountMinor === 0 &&
		quote.currency === c.currency &&
		quote.merchant === c.merchant &&
		quote.terms === c.terms &&
		canonicalJson(quote.fields) === canonicalJson(c.fields);
	let automatic = false;
	if (baseAutomatic) {
		const automaticCount = tx.get<{ n: number }>(
			"SELECT COUNT(*) AS n FROM lecture_reservations WHERE source=? AND automatic=1 AND effect_key<>?",
			c.source,
			key,
		);
		if (!automaticCount) throw new Error(`Missing automatic count for source ${c.source}`);
		automatic = automaticCount.n < c.limit;
	}
	if (
		!automatic &&
		(!card ||
			!tx.get(
				"SELECT 1 FROM executive_capabilities WHERE scope=? AND effect_key=? AND digest=? AND revoked=0 AND expires_ms>?",
				scope,
				key,
				digest,
				now,
			))
	) {
		const id = `rsvp-${digest.slice(0, 40)}`;
		if (card && tx.get("SELECT 1 FROM decisions WHERE id=?", id)) {
			setState("expired");
			return;
		}
		openOrFoldDecisionSync(tx, {
			scope,
			id,
			foldKey: id,
			askerId: c.thread,
			authority: "owner",
			question:
				"Reserve " +
				job.item +
				" at " +
				quote.merchant +
				"? " +
				(freeSlot
					? "Review the quoted terms."
					: "Review the calendar conflict or unconfirmed availability."),
			options: ["Decline", "Approve"],
			approval: { option: "Approve", terms },
			nowMs: now,
		});
		tx.run(
			"UPDATE lecture_reservations SET decision=?,state='decision',lease_ms=0 WHERE effect_key=?",
			id,
			key,
		);
		return;
	}
	const run = sha256Hex(
		canonicalJson([scope, "lecture", c.source, job.item, ...(job.attempts ? [job.attempts] : [])]),
	);
	if (
		tx.get(
			"SELECT 1 FROM executive_direct_runs WHERE scope=? AND seat_id=? AND generation=? AND state='direct' AND id<>?",
			scope,
			seat.seat_id,
			c.generation,
			run,
		)
	)
		return;
	if (automatic && !authorizeEffectCapability(tx, scope, terms, `watch:${c.watchDigest}`, now)) {
		setState("held");
		return;
	}
	tx.run(
		"INSERT OR IGNORE INTO executive_direct_runs(id,scope,thread,seat_id,generation,cause,deadline_ms,started_ms,brief,host,epoch,mission,mission_thread,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'direct')",
		run,
		scope,
		c.thread,
		seat.seat_id,
		c.generation,
		run,
		Math.min(terms.expiresMs, now + 120000),
		now,
		"Confirm one approved lecture reservation.",
		seat.host_id,
		seat.epoch,
		newId(),
		`thr_${newId()}`,
	);
	if (job.attempts && automatic)
		tx.run(
			`UPDATE executive_effects SET run=?,state='held',digest=?,result=NULL WHERE scope=? AND effect_key=? AND state='failed' AND ${unavailable("result")}`,
			run,
			digest,
			scope,
			key,
		);
	tx.run(
		"UPDATE lecture_reservations SET state='executing',automatic=? WHERE effect_key=?",
		Number(automatic),
		key,
	);
	return {
		ops: { threadId: c.thread, hostId: seat.host_id, epoch: seat.epoch },
		run,
		action,
		effectKey: key,
	};
}

export function settleLecture(
	tx: SqliteSyncTx,
	scope: string,
	job: NonNullable<ReturnType<typeof claimLecture>>,
	state: string,
	now: number,
) {
	if (
		state === "failed" &&
		tx.get(
			`SELECT 1 FROM executive_effects e JOIN lecture_reservations r USING(effect_key) WHERE e.scope=? AND e.effect_key=? AND r.automatic=1 AND ${unavailable("e.result")}`,
			scope,
			job.effect_key,
		)
	)
		state = "unavailable";
	if (state === "unavailable" || state === "unknown") {
		tx.run(
			"UPDATE lecture_reservations SET state=?,attempts=attempts+1,lease_ms=?+min(3600000,60000*(1<<min(attempts,6))) WHERE effect_key=? AND state IN ('pending','decision','executing','unknown')",
			state === "unknown" ? "unknown" : "pending",
			now,
			job.effect_key,
		);
		return;
	}
	const changed = tx.run(
		"UPDATE lecture_reservations SET state=? WHERE effect_key=? AND state IN ('executing','pending','decision','unknown')",
		state,
		job.effect_key,
	);
	if (!changed.changes) return;
	const profile = tx.get<{ audience: string; severity: number }>(
		"SELECT json_extract(profile,'$.audience') AS audience,json_extract(profile,'$.digestThrough') AS severity FROM signal_profiles WHERE source=?",
		job.consent.source,
	);
	if (profile?.audience !== canonicalJson(["owner"])) return;
	admitSignal(
		tx,
		scope,
		"schedule",
		{
			source: job.consent.source,
			occurrence: `${job.effect_key}/${state}`,
			severity: state === "committed" ? profile.severity : 4,
			subject:
				state === "committed"
					? `RSVP confirmed for ${job.item}`
					: `RSVP for ${job.item} requires attention (${state}).`,
			evidence: job.effect_key,
			verified: true,
			emergency: false,
		},
		now,
	);
}

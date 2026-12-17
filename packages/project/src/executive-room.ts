import { createPublicKey, verify } from "node:crypto";
import { canonicalBytes, canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode, type P256PublicJwk, p256Verify } from "@hudson/protocol/crypto";
import {
	decisionViewRef,
	InlineDecisionReply,
	inlineAnswerIntent,
	inlineChoices,
	RoomSeat,
} from "@hudson/protocol/decisions-executive";
import { PositiveInt, ProjectId, Ulid } from "@hudson/protocol/ids";
import { CROCKFORD_ULID } from "@hudson/shared/identity";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { type ShownDecision, shownDecision } from "./decision-shown.ts";
import { withheldAnswer } from "./decision-sources.ts";
import { type DecisionRow, requireRoomSeat } from "./decisions.ts";
import { setWatch } from "./domain-watches.ts";
import {
	placeWithRules,
	RoomEventFacts,
	RoomEventTriage,
	refreshEventSnoozes,
} from "./event-rules.ts";
import { ingestOnce } from "./executive-events.ts";
import {
	activity,
	missionVisible,
	ownerStaff,
	ownerVisible,
	projectSetup,
	readBackstage,
	readProjectSetup,
	readProof,
	readWiki,
	roomIdle,
} from "./frontstage.ts";
import { configureInvestigator } from "./investigator.ts";
import { managerWakes } from "./manager-wakes.ts";
import { escalateMission, publishEscalations } from "./mission-sweeps.ts";
import { RefusalSignal } from "./refusals.ts";
import {
	admitSignal,
	configureSignal,
	publishSignals,
	refreshScheduledSignals,
} from "./signals.ts";
import { invalidateDeletionWatermark, persistDeletionWatermark } from "./storage.ts";
import { claimWakeSync, ingestPlacedEventsSync } from "./wake-engine.ts";
import { wakesWorthReading } from "./wake-pace.ts";

export const Key = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const Severity = Schema.Literals([1, 2, 3, 4, 5]);
const Signal = Schema.Struct({
	profileDigest: Schema.optionalKey(Digest),
	source: Key,
	guest: Schema.optionalKey(
		Schema.Struct({
			id: Key,
			observedMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
			status: Schema.Literals(["accepted", "declined", "tentative"]),
		}),
	),
	id: Key,
	fingerprint: Key,
	severity: Severity,
	class: Schema.Literals(["event", "security", "data_loss", "expiring_approval"]),
	subject: Schema.NonEmptyString.check(Schema.isMaxLength(240)),
	verification: Schema.optionalKey(
		Schema.Struct({ mission: Ulid, generation: PositiveInt, evidence: Digest }),
	),
});
export const READ_ONLY_EXECUTIVE_ROOM_OPS = new Set([
	"room_bind",
	"room_log_access",
	"room_backstage",
	"room_proof",
	"room_wiki",
	"signal_ledger",
	"investigator_status",
	"guest_tracker",
	"room_setup_state",
]);
export const EXECUTIVE_ROOM_OPS = new Set([
	"investigator_schedule",
	"room_control",
	"investigator_status",
	"domain_watch",
	"lecture_consent",
	"lecture_revoke",
	"domain_reject",
	"signal_profile",
	"signal_ledger",
	"guest_tracker",
	"room_bind",
	"room_log",
	"room_log_access",
	"room_backstage",
	"room_proof",
	"room_wiki",
	"room_setup_preview",
	"room_setup_confirm",
	"room_setup_complete",
	"room_setup_state",
	"room_state",
	"room_briefings",
	"room_presence",
	"room_configure",
	"room_match",
	"room_source",
	"room_signal",
]);
export function decode<S extends Schema.ConstraintDecoder<unknown>>(
	schema: S,
	raw: unknown,
): S["Type"] {
	const result = Schema.decodeUnknownOption(schema)(raw, { onExcessProperty: "error" });
	if (result._tag === "None") throw new RefusalSignal("invalid_args");
	return result.value;
}
const isAccount = (scope: string) => scope.startsWith("acct_");
const wakeTarget = (scope: string) =>
	isAccount(scope) ? "account" : Schema.decodeUnknownSync(ProjectId)(scope);
const frontRole = (scope: string) => (isAccount(scope) ? "chief" : "manager");
const homeActive = (tx: SqliteReadSyncTx, scope: string) =>
	isAccount(scope) || !!tx.get("SELECT 1 FROM project_meta WHERE status='active'");
function sourceKey(tx: SqliteReadSyncTx, source: string) {
	return tx.get<{ public_key: string }>(
		"SELECT public_key FROM executive_alert_sources a WHERE id=? AND NOT EXISTS(SELECT 1 FROM executive_source_revocations r WHERE r.source=a.id AND r.public_key=a.public_key)",
		source,
	)?.public_key;
}
function signedBy(publicKey: string, message: unknown, signature: string) {
	return verify(
		null,
		Buffer.from(canonicalJson(message)),
		createPublicKey({ format: "der", type: "spki", key: Buffer.from(publicKey, "base64url") }),
		Buffer.from(signature, "base64url"),
	);
}
const roomFacts = (ask: ShownDecision | undefined) => ({
	...(ask?.support?.title ? { title: ask.support.title } : {}),
	deeper: Boolean(ask?.support && Object.keys(ask.support).some((key) => key !== "title")),
});
function queueSignalWakes(tx: SqliteSyncTx, scope: string, now: number) {
	for (const item of tx.all<{ seq: number; group_id: string }>(
		"SELECT w.seq,e.group_id FROM wake_items w JOIN ingested_events e USING(seq) JOIN signal_occurrences s ON s.id=e.event_id WHERE w.state='held' AND s.tier=1",
	)) {
		tx.run("UPDATE wake_items SET state='resolved' WHERE seq=?", item.seq);
		tx.run(
			"UPDATE event_groups SET unseen_count=max(0,unseen_count-1) WHERE group_id=?",
			item.group_id,
		);
	}
	const queued = tx.all<{
		id: string;
		source: string;
		occurrence: string;
		fingerprint: string;
		body: string;
		due_ms: number;
		emergency: number;
	}>(
		"SELECT o.* FROM signal_occurrences o WHERE o.notice IS NULL AND tier=3 AND due_ms<=? AND NOT EXISTS(SELECT 1 FROM ingested_events e WHERE e.event_id=o.id) ORDER BY emergency DESC,due_ms,o.rowid LIMIT 256",
		now,
	);
	const targetId = wakeTarget(scope);
	ingestPlacedEventsSync(
		tx,
		queued.map((o) => {
			const fact = JSON.parse(o.body);
			return {
				eventId: o.id,
				sourceId: o.source,
				externalId: o.occurrence,
				fingerprint: o.fingerprint || o.source,
				severity: fact.severity ?? (o.emergency ? 5 : 3),
				subject: fact.subject,
				excerpt: fact.excerpt ?? "",
				payload: { evidenceDigest: fact.evidence },
				verifiedEmergency: !!o.emergency,
				receivedAt: o.due_ms,
				targetId,
			};
		}),
	);
}
export function executiveWakeTick(tx: SqliteSyncTx, scope: string, now: number) {
	if (!homeActive(tx, scope)) return null;
	const idleRow = tx.get<{ idle: number }>(`SELECT ${roomIdle} AS idle`, now, now);
	if (!idleRow) throw new Error("Room idle query returned no row");
	const quiet = !idleRow.idle;
	refreshScheduledSignals(tx, now, quiet);
	refreshEventSnoozes(tx, now);
	queueSignalWakes(tx, scope, now);
	publishSignals(tx, scope, now, quiet);
	if (!quiet) {
		publishEscalations(tx, scope, now);
		tx.run("UPDATE executive_room_notices SET class='handoff' WHERE class='pending_handoff'");
		tx.run(
			"INSERT OR IGNORE INTO executive_briefings(event_key,packet) SELECT p.event_key,o.payload_json FROM executive_pending_briefings p JOIN mission_settlements o USING(event_key) ORDER BY p.seq LIMIT 100",
		);
		tx.run(
			"DELETE FROM executive_pending_briefings WHERE seq IN(SELECT seq FROM executive_pending_briefings ORDER BY seq LIMIT 100) AND EXISTS(SELECT 1 FROM executive_briefings b WHERE b.event_key=executive_pending_briefings.event_key)",
		);
		tx.run("UPDATE executive_room_notices SET class='periodic' WHERE class='pending_periodic'");
	}
	const targetId = wakeTarget(scope);
	if (!wakesWorthReading(tx, targetId, now)) return null;
	const batch = claimWakeSync(tx, { targetId, nowMs: now, wakeClass: "routine", publish: true });
	if (batch) publishSignals(tx, scope, now, quiet, batch.batchId);
	return batch;
}
export function applySourceCheckpoint(conn: SqliteConnection, stage: "pending" | "committed") {
	if (stage === "pending") invalidateDeletionWatermark(conn);
	else persistDeletionWatermark(conn, true);
}
function investigatorStatus(tx: SqliteReadSyncTx, scope: string) {
	return {
		schedules: tx.all(
			"SELECT id,thread,generation,status,version,next_ms AS nextMs FROM investigator_schedules ORDER BY id LIMIT 64",
		),
		watches: tx
			.all<{ spec: string }>(
				"SELECT source,status,version,health,next_ms AS nextMs,spec FROM domain_watches ORDER BY source LIMIT 128",
			)
			.map(({ spec, ...watch }) => ({
				...watch,
				watch: JSON.parse(spec),
				watchDigest: sha256Hex(spec),
			})),
		homeEpoch: tx.get<{ epoch: number }>(
			`SELECT home_epoch AS epoch FROM ${isAccount(scope) ? "account_meta" : "project_meta"}`,
		)?.epoch,
		ops: tx.get(
			"SELECT thread_id AS thread,generation FROM executive_principals WHERE role='ops' AND active=1 AND scope=? ORDER BY generation DESC LIMIT 1",
			scope,
		),
		passes: tx.all(
			"SELECT j.id,j.schedule,j.thread,j.generation,j.cursor,CASE WHEN j.state='running' AND b.pass IS NOT NULL THEN 'blocked' ELSE j.state END AS state,j.slot_ms,b.reason,b.attempts,b.retry_ms AS retryMs FROM investigator_passes j LEFT JOIN investigator_blocks b ON b.pass=j.id ORDER BY j.slot_ms DESC,j.id LIMIT 32",
		),
	};
}
function roomLogAccess(tx: SqliteReadSyncTx, scope: string, thread: string) {
	if (
		tx.get(
			`SELECT 1 FROM barrier_members w JOIN barriers b ON b.id=w.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation WHERE w.child_thread_id=? AND NOT ${ownerVisible("m.audience")} LIMIT 1`,
			thread,
		)
	)
		throw new RefusalSignal("invalid_grant");
	const row =
		tx.get<{ host: string; epoch: number }>(
			`SELECT s.host_id AS host,coalesce(p.epoch,1) AS epoch FROM staff_seats s LEFT JOIN mission_placements p ON p.thread_id=s.thread_id WHERE s.thread_id=? AND s.host_id IS NOT NULL AND (p.host_id IS NULL OR p.host_id=s.host_id) AND ${ownerStaff(scope)}`,
			thread,
		) ??
		tx.get<{ host: string; epoch: number }>(
			`SELECT p.host_id AS host,p.epoch FROM mission_placements p WHERE p.thread_id=? AND (EXISTS(SELECT 1 FROM executive_principals e WHERE e.scope=? AND e.thread_id=p.thread_id AND e.active=1 AND ${ownerVisible("e.audience")}) OR EXISTS(SELECT 1 FROM missions m WHERE m.mission_thread_id=p.thread_id AND ${missionVisible}) OR EXISTS(SELECT 1 FROM missions m JOIN barriers b ON b.mission_id=m.id AND b.generation=m.generation JOIN barrier_members w ON w.barrier_id=b.id WHERE w.child_thread_id=p.thread_id AND ${missionVisible}))`,
			thread,
			scope,
		);
	if (!row) throw new RefusalSignal("invalid_grant");
	const deletionRow = tx.get<{ n: number }>(
		"SELECT count(*) AS n FROM mem_source_tombstones WHERE source_home=? AND thread_id=?",
		scope,
		thread,
	);
	if (!deletionRow) throw new Error("Deletion count query returned no row");
	const deletion = deletionRow.n;
	return { ...row, deletion };
}
function setRoomSource(tx: SqliteSyncTx, args: unknown) {
	const { source, publicKey: rawKey } = decode(
		Schema.Struct({
			source: Key,
			publicKey: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
		}),
		args,
	);
	const key =
		rawKey === null
			? null
			: createPublicKey({ format: "der", type: "spki", key: Buffer.from(rawKey, "base64url") });
	if (key && key.asymmetricKeyType !== "ed25519") throw new RefusalSignal("invalid_args");
	const publicKey = key?.export({ format: "der", type: "spki" }).toString("base64url") ?? null;
	if (
		publicKey !== null &&
		tx.get(
			"SELECT 1 FROM executive_source_revocations WHERE source=? AND public_key=?",
			source,
			publicKey,
		)
	)
		throw new RefusalSignal("invalid_grant");
	tx.run(
		"INSERT OR IGNORE INTO executive_source_revocations SELECT id,public_key FROM executive_alert_sources WHERE id=? AND public_key IS NOT ?",
		source,
		publicKey,
	);
	if (publicKey === null) tx.run("DELETE FROM executive_alert_sources WHERE id=?", source);
	else
		tx.run(
			"INSERT INTO executive_alert_sources VALUES(?,?) ON CONFLICT(id) DO UPDATE SET public_key=excluded.public_key",
			source,
			publicKey,
		);
	return { source, active: publicKey !== null };
}
function admitRoomSignal(
	tx: SqliteSyncTx,
	scope: string,
	args: unknown,
	now: number,
): Record<string, unknown> {
	const { signal, signature } = decode(
		Schema.Struct({ signal: Signal, signature: Schema.String.check(Schema.isMaxLength(128)) }),
		args,
	);
	const key = sourceKey(tx, signal.source);
	if (!key || !signedBy(key, [scope, signal], signature)) throw new RefusalSignal("invalid_grant");
	const eventId = sha256Hex(canonicalJson([scope, signal.source, signal.id]));
	const body = canonicalJson(signal);
	const profileRow = tx.get<{ profile: string }>(
		"SELECT profile FROM signal_profiles WHERE source=?",
		signal.source,
	);
	const emergencyAllowed =
		!profileRow ||
		(JSON.parse(profileRow.profile) as { emergencyAllowed?: boolean }).emergencyAllowed !== false;
	const emergency = emergencyAllowed && (signal.severity === 5 || signal.class !== "event");
	let escalation: Record<string, unknown> | undefined;
	if (signal.verification) {
		const existing = tx.get<{ body: string }>(
			"SELECT body FROM executive_signal_receipts WHERE id=?",
			eventId,
		);
		if (existing) {
			if (existing.body !== body) throw new RefusalSignal("idempotency_conflict");
			const enrolled = tx.get<{ profile: string }>(
				"SELECT profile FROM signal_profiles WHERE source=?",
				signal.source,
			);
			if ((enrolled ? sha256Hex(enrolled.profile) : undefined) !== signal.profileDigest)
				throw new RefusalSignal("invalid_grant");
			if (!enrolled) return { id: eventId, replayed: true };
			const occurrence = tx.get<{ id: string; tier: number }>(
				"SELECT id,tier FROM signal_occurrences WHERE source=? AND occurrence=?",
				signal.source,
				signal.id,
			);
			if (!occurrence) throw new RefusalSignal("invalid_grant");
			return { ...occurrence, replayed: true };
		}
		escalation = escalateMission(
			tx,
			signal.verification.mission,
			signal.verification.generation,
			"verification_failed",
			signal.verification.evidence,
			now,
			{ source: signal.source, occurrence: signal.id },
		);
		tx.run("INSERT INTO executive_signal_receipts VALUES(?,?)", eventId, body);
	}
	const filtered = admitSignal(
		tx,
		scope,
		"mcp",
		{
			source: signal.source,
			...(signal.profileDigest ? { profileDigest: signal.profileDigest } : {}),
			occurrence: signal.id,
			fingerprint: signal.fingerprint,
			severity: signal.severity,
			subject: signal.subject,
			evidence: sha256Hex(body),
			verified: true,
			emergency,
		},
		now,
	);
	if (filtered) {
		if (signal.guest && !filtered.replayed)
			tx.run(
				"INSERT INTO guest_responses(source,guest,status,occurrence,observed_ms) VALUES(?,?,?,?,?) ON CONFLICT(source,guest) DO UPDATE SET status=excluded.status,occurrence=excluded.occurrence,observed_ms=excluded.observed_ms WHERE excluded.observed_ms>guest_responses.observed_ms",
				signal.source,
				signal.guest.id,
				signal.guest.status,
				filtered.id,
				signal.guest.observedMs,
			);
		executiveWakeTick(tx, scope, now);
		return filtered;
	}
	if (escalation) return escalation;
	const receipt = ingestOnce(tx, {
		targetId: wakeTarget(scope),
		sourceId: signal.source,
		externalId: signal.id,
		eventId,
		fingerprint: signal.fingerprint,
		severity: signal.severity,
		subject: signal.subject,
		excerpt: "",
		payload: signal,
		receivedAt: now,
		verifiedEmergency: emergency,
	});
	executiveWakeTick(tx, scope, now);
	return { ...receipt };
}
const RoomBriefingsQuery = Schema.Struct({
	after: Schema.optionalKey(Schema.Int),
	cursor: Schema.optionalKey(Schema.Struct({ head: Schema.Int, cursor: Schema.Int })),
	limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
const GuestTrackerQuery = Schema.Union([
	Schema.Struct({ source: Key }),
	Schema.Struct({ sources: Schema.Array(Key).check(Schema.isMaxLength(16)) }),
]);
function readGuestTracker(tx: SqliteReadSyncTx, args: unknown) {
	const query = decode(GuestTrackerQuery, args);
	if ("source" in query) {
		return {
			guests: tx.all(
				`SELECT g.guest,g.status,o.occurrence FROM guest_responses g JOIN signal_occurrences o ON o.id=g.occurrence WHERE g.source=? AND ${ownerVisible("o.audience")} ORDER BY g.guest LIMIT 128`,
				query.source,
			),
		};
	}
	const bySource: Record<string, { guest: string; status: string; occurrence: string }[]> = {};
	const guests: { source: string; guest: string; status: string; occurrence: string }[] = [];
	for (const source of new Set(query.sources)) {
		const rows = tx.all<{ guest: string; status: string; occurrence: string }>(
			`SELECT g.guest,g.status,o.occurrence FROM guest_responses g JOIN signal_occurrences o ON o.id=g.occurrence WHERE g.source=? AND ${ownerVisible("o.audience")} ORDER BY g.guest LIMIT 128`,
			source,
		);
		bySource[source] = rows;
		for (const row of rows) guests.push({ source, ...row });
	}
	return { guests, bySource };
}
function readRoomBriefingsPage(
	tx: SqliteReadSyncTx,
	scope: string,
	query: typeof RoomBriefingsQuery.Type,
) {
	const headRow = tx.get<{ seq: number }>(
		"SELECT coalesce(max(seq),0) AS seq FROM executive_briefings",
	);
	if (!headRow) throw new Error("Briefings head query returned no row");
	const head = headRow.seq;
	const start =
		query.cursor?.cursor ??
		(query.after !== undefined && query.after >= 0 && query.after <= head
			? query.after
			: Math.max(0, head - 100));
	const seq = query.cursor?.head ?? Math.min(head, start + 100);
	if (seq > head || start < 0 || start > seq || seq - start > 100)
		throw new RefusalSignal("invalid_args");
	const limit = query.limit ?? 50;
	const candidates = tx.all<{ seq: number; packet: string }>(
		"SELECT seq,packet FROM executive_briefings WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?",
		start,
		seq,
		limit,
	);
	const selected: { seq: number; packet: string }[] = [];
	let bytes = 0;
	for (const row of candidates) {
		const packetBytes = Buffer.byteLength(row.packet, "utf8");
		if (selected.length > 0 && bytes + packetBytes > 256 * 1024) break;
		selected.push(row);
		bytes += packetBytes;
	}
	const last = selected.at(-1)?.seq ?? seq;
	return {
		projectId: scope,
		seq,
		rows: selected.map((r) => ({
			op: "mission_settle",
			changes: [{ packet: JSON.parse(r.packet) }],
		})),
		...(last < seq ? { nextCursor: JSON.stringify({ head: seq, cursor: last }) } : {}),
	};
}
function roomBriefings(tx: SqliteSyncTx, scope: string, args: unknown, now: number) {
	const query = decode(RoomBriefingsQuery, args);
	if (query.cursor === undefined) executiveWakeTick(tx, scope, now);
	return readRoomBriefingsPage(tx, scope, query);
}
function savedAnswer(tx: SqliteSyncTx, scope: string, answerId: string, binding: string) {
	const prior = tx.get<{ binding: string }>(
		"SELECT binding FROM executive_answer_requests WHERE id=?",
		answerId,
	);
	if (!prior) return undefined;
	if (prior.binding !== binding) throw new RefusalSignal("idempotency_conflict");
	const saved = tx.get<{ response_json: string }>(
		`SELECT response_json FROM ${isAccount(scope) ? "account_receipts" : "receipts"} WHERE idempotency_key=? AND op='decision_answer' AND status IN ('ok','applied')`,
		`req:answer:${answerId}`,
	);
	if (!saved) return undefined;
	const record = JSON.parse(saved.response_json);
	const result = isAccount(scope) ? record : record.result;
	return {
		kind: "answered" as const,
		...(result?.submission && result.decision
			? { submission: result.submission, decision: result.decision }
			: {}),
	};
}
export function executiveRoomRead(
	tx: SqliteReadSyncTx,
	scope: string,
	op: string,
	args: Record<string, unknown>,
	now: number,
): Record<string, unknown> {
	if (op === "guest_tracker") return readGuestTracker(tx, args);
	if (op === "signal_ledger")
		return {
			occurrences: tx.all(
				`SELECT source,occurrence,fingerprint,tier,notice,json_extract(body,'$.subject') AS subject,json_extract(body,'$.evidence') AS evidence FROM signal_occurrences WHERE ${ownerVisible("audience")} ORDER BY rowid DESC LIMIT 64`,
			),
		};
	if (op === "investigator_status") return investigatorStatus(tx, scope);
	if (op === "room_bind") {
		const seat = decode(
			Schema.Struct({
				thread: Schema.String,
				host: Schema.String,
				epoch: PositiveInt,
				directory: Schema.optionalKey(Schema.Boolean),
			}),
			args,
		);
		const binding = requireRoomSeat(tx, scope, seat.thread, seat.host, seat.epoch);
		if (!seat.directory) return binding;
		const metadata = isAccount(scope)
			? { account: scope, name: "Chief" }
			: tx.get<{ account: string | null; name: string }>(
					"SELECT account_id AS account,name FROM project_meta WHERE id=?",
					scope,
				);
		if (!metadata) throw new RefusalSignal("not_found");
		return { ...binding, ...metadata };
	}
	const { roomSeat: rawSeat, ...data } = args;
	const roomSeat = rawSeat === undefined ? undefined : decode(RoomSeat, rawSeat);
	if (roomSeat)
		requireRoomSeat(tx, scope, roomSeat.thread, roomSeat.host, roomSeat.epoch, roomSeat.generation);
	args = data;
	if (
		op === "room_setup_state" ||
		["room_log_access", "room_backstage", "room_proof", "room_wiki"].includes(op)
	) {
		if (!roomSeat) throw new RefusalSignal("invalid_grant");
		if (op === "room_log_access")
			return roomLogAccess(tx, scope, decode(Schema.Struct({ thread: Key }), args).thread);
		if (op === "room_backstage")
			return readBackstage(
				tx,
				scope,
				now,
				decode(
					Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10000000 })),
					args.offset ?? 0,
				),
			);
		if (op === "room_proof" || op === "room_wiki") {
			if (op === "room_proof" && isAccount(scope)) throw new RefusalSignal("not_found");
			const input = decode(
				Schema.Struct({ id: Key, offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
				args,
			);
			return op === "room_wiki"
				? readWiki(tx, scope, input.id, input.offset)
				: readProof(tx, input.id, input.offset);
		}
		return readProjectSetup(tx, scope, args);
	}
	if (op === "room_briefings") {
		const query = decode(RoomBriefingsQuery, args);
		if (query.cursor === undefined) throw new RefusalSignal("invalid_args");
		return readRoomBriefingsPage(tx, scope, query);
	}
	throw new RefusalSignal("invalid_args");
}
export function executiveRoom(
	tx: SqliteSyncTx,
	scope: string,
	op: string,
	args: Record<string, unknown>,
	now: number,
): Record<string, unknown> {
	if (READ_ONLY_EXECUTIVE_ROOM_OPS.has(op)) return executiveRoomRead(tx, scope, op, args, now);
	if (op === "lecture_revoke") {
		const { source, watchDigest } = decode(Schema.Struct({ source: Key, watchDigest: Key }), args);
		if (
			!tx.run(
				"UPDATE lecture_consents SET revoked=1 WHERE source=? AND json_extract(spec,'$.watchDigest')=?",
				source,
				watchDigest,
			).changes
		)
			throw new RefusalSignal("not_found");
		return { source, disposition: "revoked" };
	}
	if (op === "domain_watch") return setWatch(tx, args);
	if (op === "domain_reject") {
		const item = decode(Schema.Struct({ source: Key, item: Key }), args);
		if (
			!tx.run(
				"UPDATE domain_watch_hits SET disposition='rejected' WHERE source=? AND item=?",
				item.source,
				item.item,
			).changes
		)
			throw new RefusalSignal("not_found");
		return { disposition: "rejected" };
	}
	if (op === "signal_profile") return configureSignal(tx, args);
	if (op === "guest_tracker") {
		const { source } = decode(Schema.Struct({ source: Key }), args);
		return {
			guests: tx.all(
				`SELECT g.guest,g.status,o.occurrence FROM guest_responses g JOIN signal_occurrences o ON o.id=g.occurrence WHERE g.source=? AND ${ownerVisible("o.audience")} ORDER BY g.guest LIMIT 128`,
				source,
			),
		};
	}
	if (op === "signal_ledger")
		return {
			occurrences: tx.all(
				`SELECT source,occurrence,fingerprint,tier,notice,json_extract(body,'$.subject') AS subject,json_extract(body,'$.evidence') AS evidence FROM signal_occurrences WHERE ${ownerVisible("audience")} ORDER BY rowid DESC LIMIT 64`,
			),
		};
	if (op === "investigator_schedule") return configureInvestigator(tx, scope, args);
	if (op === "investigator_status") return investigatorStatus(tx, scope);
	if (op === "room_bind") {
		const seat = decode(
			Schema.Struct({
				thread: Schema.String,
				host: Schema.String,
				epoch: PositiveInt,
				directory: Schema.optionalKey(Schema.Boolean),
			}),
			args,
		);
		const binding = requireRoomSeat(tx, scope, seat.thread, seat.host, seat.epoch);
		if (!seat.directory) return binding;
		const metadata = isAccount(scope)
			? { account: scope, name: "Chief" }
			: tx.get<{ account: string | null; name: string }>(
					"SELECT account_id AS account,name FROM project_meta WHERE id=?",
					scope,
				);
		if (!metadata) throw new RefusalSignal("not_found");
		return { ...binding, ...metadata };
	}
	const { roomSeat: rawSeat, ...data } = args;
	const roomSeat = rawSeat === undefined ? undefined : decode(RoomSeat, rawSeat);
	if (roomSeat)
		requireRoomSeat(tx, scope, roomSeat.thread, roomSeat.host, roomSeat.epoch, roomSeat.generation);
	args = data;
	if (
		op.startsWith("room_setup_") ||
		["room_log_access", "room_backstage", "room_proof", "room_wiki"].includes(op)
	) {
		if (!roomSeat) throw new RefusalSignal("invalid_grant");
		if (op === "room_log_access")
			return roomLogAccess(tx, scope, decode(Schema.Struct({ thread: Key }), args).thread);
		if (op === "room_backstage")
			return readBackstage(
				tx,
				scope,
				now,
				decode(
					Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10000000 })),
					args.offset ?? 0,
				),
			);
		if (op === "room_proof" || op === "room_wiki") {
			if (op === "room_proof" && isAccount(scope)) throw new RefusalSignal("not_found");
			const input = decode(
				Schema.Struct({ id: Key, offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
				args,
			);
			return op === "room_wiki"
				? readWiki(tx, scope, input.id, input.offset)
				: readProof(tx, input.id, input.offset);
		}
		return projectSetup(tx, scope, roomSeat, op, args, now);
	}
	if (op === "room_configure") {
		const p = decode(
			Schema.Struct({
				typingMs: Schema.Int.check(Schema.isBetween({ minimum: 60000, maximum: 90000 })),
				questionMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 900000 })),
				idleMs: Schema.Int.check(Schema.isBetween({ minimum: 1800000, maximum: 3600000 })),
			}),
			args,
		);
		tx.run(
			"UPDATE executive_room_settings SET typing_ms=?,question_ms=?,idle_ms=? WHERE id=1",
			p.typingMs,
			p.questionMs,
			p.idleMs,
		);
		return p;
	}
	if (op === "room_presence") {
		const { surface, typing } = decode(
			Schema.Struct({ surface: Key, typing: Schema.Boolean }),
			args,
		);
		const settingsRow = tx.get<{ typing_ms: number }>(
			"SELECT typing_ms FROM executive_room_settings WHERE id=1",
		);
		if (!settingsRow) throw new Error("Missing executive_room_settings row");
		const typingMs = settingsRow.typing_ms;
		tx.run("DELETE FROM executive_presence WHERE expires_ms<=?", now - typingMs);
		if (!typing) {
			tx.run("DELETE FROM executive_presence WHERE surface=?", surface);
			return { expiresMs: now };
		}
		const prior = tx.get<{ started_ms: number }>(
			"SELECT started_ms FROM executive_presence WHERE surface=?",
			surface,
		);
		const started = prior && prior.started_ms > 0 ? prior.started_ms : now;
		const expires = Math.min(now + typingMs, started + 300_000);
		tx.run(
			"INSERT INTO executive_presence(surface,expires_ms,started_ms) VALUES(?,?,?) ON CONFLICT(surface) DO UPDATE SET expires_ms=excluded.expires_ms,started_ms=excluded.started_ms",
			surface,
			expires,
			started,
		);
		return { expiresMs: Math.max(now, expires) };
	}
	if (op === "room_source") return setRoomSource(tx, args);
	if (op === "room_signal") return admitRoomSignal(tx, scope, args, now);
	if (op === "room_briefings") return roomBriefings(tx, scope, args, now);
	const { answerRequest, ...replyArgs } = args;
	const reply = op === "room_match" ? decode(InlineDecisionReply, replyArgs) : undefined;
	const answerId =
		reply && roomSeat && answerRequest !== undefined
			? decode(Schema.NonEmptyString.check(Schema.isMaxLength(256)), answerRequest)
			: undefined;
	const binding = answerId ? sha256Hex(canonicalJson([roomSeat, reply])) : undefined;
	const answered = answerId && binding && savedAnswer(tx, scope, answerId, binding);
	if (answered) return answered;
	if (op === "room_state") executiveWakeTick(tx, scope, now);
	const unavailableCards: string[] = [];
	const known = new Map<string, ShownDecision>();
	const cards = tx
		.all<DecisionRow & { version: number }>(
			"SELECT * FROM decisions WHERE authority='owner' AND state='open' AND (? IS NULL OR id=?) ORDER BY created_at,id LIMIT 65",
			reply?.selectedId ?? null,
			reply?.selectedId ?? null,
		)
		.flatMap((row) => {
			const ask = shownDecision(tx, scope, row, now);
			known.set(row.id, ask);
			if (ask.card) return [ask.card];
			unavailableCards.push(row.id);
			return [];
		});
	if (op === "room_state")
		return {
			activity: activity(tx, scope),
			answered: tx.all(
				"SELECT id,version,question,answered_option AS answer FROM decisions WHERE authority='owner' AND state='answered' AND answered_option IS NOT NULL ORDER BY updated_at DESC,id LIMIT 8",
			),
			settings: tx.get(
				"SELECT typing_ms AS typingMs,question_ms AS questionMs,idle_ms AS idleMs FROM executive_room_settings WHERE id=1",
			),
			unavailableCards,
			cards: cards.slice(0, 64).map((c) => ({
				...c,
				...roomFacts(known.get(c.id)),
				...decisionViewRef(scope, c),
				expired: !!c.approval && c.approval.terms.expiresMs <= now,
			})),
			notices: tx
				.all<{ id: string; class: string; body: string }>(
					`SELECT id,class,body FROM executive_room_notices WHERE class NOT IN ('pending_periodic','pending_handoff') AND ${ownerVisible("audience")} ORDER BY created_ms DESC,rowid DESC LIMIT 64`,
				)
				.map((n) => ({ ...n, body: JSON.parse(n.body) })),
		};
	if (!reply) throw new RefusalSignal("invalid_args");
	if (unavailableCards.length) return { kind: "refresh" as const, unavailableCards };
	const matches = cards.flatMap((card) => {
		if (reply.optionIndex === undefined)
			return inlineChoices(reply.text, card.options).map((choice) => ({ card, choice }));
		const option = card.options[reply.optionIndex];
		return reply.selectedId === card.id && option === reply.text
			? [{ card, choice: { option, cap: undefined } }]
			: [];
	});
	if (matches.length > 1)
		return {
			kind: "clarify" as const,
			choices: matches.map(({ card }) => ({ id: card.id, question: card.question })),
		};
	const shown = (card: (typeof cards)[number]) => {
		const ref = canonicalJson(decisionViewRef(scope, card));
		return reply.displayed.some((d) => canonicalJson(d) === ref);
	};
	const hit = matches[0];
	if (
		!hit &&
		!reply.selectedId &&
		cards.some(shown) &&
		inlineAnswerIntent(
			reply.text,
			cards.flatMap((c) => c.options),
		)
	)
		return { kind: "clarify" as const };
	if (
		!hit ||
		cards.length > 64 ||
		!shown(hit.card) ||
		withheldAnswer(known.get(hit.card.id)?.facts, hit.card.options.indexOf(hit.choice.option)) ||
		(hit.card.approval && hit.card.approval.terms.expiresMs <= now)
	)
		return { kind: "refresh" as const };
	const { card, choice } = hit;
	if (choice.cap) {
		const action = card.approval?.terms.action;
		if (card.approval?.option !== choice.option || action?.op !== "spend")
			return { kind: "clarify" as const };
		if (action.currency !== choice.cap.currency) return { kind: "currency_mismatch" as const };
		if (action.amountMinor > choice.cap.amountMinor) return { kind: "cap_below_price" as const };
	}
	if (answerId && binding)
		tx.run("INSERT OR IGNORE INTO executive_answer_requests VALUES(?,?)", answerId, binding);
	const terms = {
		...(roomSeat ? { roomSeat } : {}),
		decisionId: card.id,
		expectedVersion: card.version,
		option: choice.option,
		optionIndex: card.options.indexOf(choice.option),
		constraints: card.approval,
		displayedDigest: decisionViewRef(scope, card).digest,
		...(choice.cap ? { cap: choice.cap } : {}),
	};
	return {
		kind: "matched",
		terms,
		objective: {
			operation: "decision_answer",
			target: card.id,
			payloadDigest: sha256Hex(canonicalJson({ scope, terms })),
		},
	};
}

export const RoomEventOffer = Schema.Struct({
	profileDigest: Schema.optionalKey(Digest),
	thread: Schema.String,
	epoch: Schema.optionalKey(PositiveInt),
	room: Schema.Boolean,
	id: Key,
	source: Key,
	group: Key,
	subject: Schema.String,
	severity: Severity,
	offerDigest: Digest,
	externalId: Schema.String,
	excerpt: Schema.String.check(Schema.isMaxLength(2048)),
	evidenceDigest: Digest,
	verification: Schema.Literals(["hub", "host", "none"]),
	verifierSignature: Schema.optionalKey(
		Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/u)),
	),
	signature: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
	facts: Schema.optionalKey(RoomEventFacts),
	triage: Schema.optionalKey(RoomEventTriage),
});
type EventOffer = typeof RoomEventOffer.Type;
function sourceEnvelope(scope: string, offer: EventOffer) {
	return {
		scope,
		source: offer.source,
		occurrence: offer.externalId,
		group: offer.group,
		subject: offer.subject,
		severity: offer.severity,
		evidenceDigest: offer.evidenceDigest,
		excerpt: offer.excerpt,
		profileDigest: offer.profileDigest ?? null,
	};
}
export function webhookAttestation(scope: string, host: string, offer: EventOffer) {
	return [
		"hudson/webhook/v1",
		host,
		offer.verification,
		offer.id,
		offer.offerDigest,
		sourceEnvelope(scope, offer),
		...(offer.facts || offer.triage
			? [{ facts: offer.facts ?? null, triage: offer.triage ?? null }]
			: []),
	];
}
export function admitRoomOffer(
	tx: SqliteSyncTx,
	scope: string,
	host: string,
	offer: EventOffer,
	now: number,
	verifierKey: P256PublicJwk | undefined,
) {
	const seat = tx.get<{ thread: string; generation: number; epoch: number }>(
		"SELECT p.thread_id AS thread,p.generation,m.epoch FROM executive_principals p JOIN mission_placements m ON m.thread_id=p.thread_id WHERE p.active=1 AND p.scope=? AND p.role=? AND (? OR p.thread_id=?) AND m.host_id=? AND NOT EXISTS(SELECT 1 FROM seat_changes c WHERE c.scope=p.scope AND c.seat=p.seat_id) ORDER BY p.seat_id LIMIT 1",
		scope,
		frontRole(scope),
		Number(offer.room),
		offer.thread,
		host,
	);
	if (!seat) {
		if (
			offer.room ||
			tx.get(
				"SELECT 1 FROM executive_principals WHERE scope=? AND thread_id=? AND role IN ('chief','manager')",
				scope,
				offer.thread,
			)
		)
			throw new RefusalSignal("wrong_seat");
		return { handled: false };
	}
	if (offer.epoch !== undefined && seat.epoch !== offer.epoch)
		throw new RefusalSignal("stale_version");
	const attestation = webhookAttestation(scope, host, offer);
	let verified = false;
	if (offer.verification !== "none" || offer.verifierSignature) {
		if (
			offer.verification === "none" ||
			!verifierKey ||
			!offer.verifierSignature ||
			!p256Verify(
				verifierKey,
				canonicalBytes(attestation),
				base64UrlDecode(offer.verifierSignature),
				"raw",
			)
		)
			throw new RefusalSignal("invalid_grant");
		verified = true;
	}
	const key = sourceKey(tx, offer.source);
	if (
		offer.signature ||
		key ||
		tx.get("SELECT 1 FROM executive_source_revocations WHERE source=? LIMIT 1", offer.source)
	) {
		if (!offer.signature || !key || !signedBy(key, sourceEnvelope(scope, offer), offer.signature))
			throw new RefusalSignal("invalid_grant");
		verified = true;
	}
	const boundProfile = tx.get<{ profile: string }>(
		"SELECT profile FROM signal_profiles WHERE source=?",
		offer.source,
	);
	if (
		(offer.profileDigest || boundProfile) &&
		(!boundProfile || offer.profileDigest !== sha256Hex(boundProfile.profile))
	)
		return { handled: true, disposition: "stale_profile" };
	const filtered = admitSignal(
		tx,
		scope,
		"webhook",
		{
			source: offer.source,
			occurrence: offer.externalId,
			fingerprint: offer.group,
			excerpt: offer.excerpt,
			...(offer.profileDigest ? { profileDigest: offer.profileDigest } : {}),
			severity: offer.severity,
			subject: offer.subject,
			evidence: offer.evidenceDigest,
			verified,
			emergency: verified && offer.severity === 5,
		},
		now,
	);
	if (filtered) {
		if (offer.verifierSignature)
			tx.run(
				"INSERT OR IGNORE INTO webhook_attestations VALUES(?,?,?,?)",
				filtered.id,
				host,
				canonicalJson(attestation),
				offer.verifierSignature,
			);
		executiveWakeTick(tx, scope, now);
		return { handled: true };
	}
	const eventId = sha256Hex(canonicalJson([scope, offer.source, offer.id]));
	const placed = placeWithRules(tx, offer, now);
	const payload = {
		id: offer.id,
		source: offer.source,
		group: offer.group,
		severity: offer.severity,
		subject: offer.subject,
		verified,
		externalId: offer.externalId,
		excerpt: offer.excerpt,
		evidenceDigest: offer.evidenceDigest,
		offerDigest: offer.offerDigest,
		verification: offer.signature ? "source" : offer.verification,
		...(offer.facts ? { facts: offer.facts } : {}),
		...(placed.triage ? { triage: placed.triage } : {}),
	};
	ingestOnce(tx, {
		targetId: wakeTarget(scope),
		eventId,
		route: seat,
		sourceId: offer.source,
		externalId: offer.externalId,
		fingerprint: placed.fingerprint,
		severity: placed.severity,
		urgency: placed.urgency,
		muted: placed.muted,
		subject: offer.subject,
		excerpt: offer.excerpt,
		receivedAt: now,
		payload,
		verifiedEmergency: verified && placed.severity === 5,
	});
	executiveWakeTick(tx, scope, now);
	return { handled: true };
}
const AgentReport = Schema.Struct({
	reportId: Schema.String.check(Schema.isPattern(/^[a-z2-7]{26}$/u)),
	origin: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
	author: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	external_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
	title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
	severity: Schema.optionalKey(Severity),
	url: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
	kind: Schema.Literals([
		"observation",
		"project.blocked",
		"project.decision_needed",
		"project.incident",
		"project.milestone",
	]),
});
const reportSource = (scope: string) => {
	const digits = sha256Hex(canonicalJson(["hudson/agent-report-source/v1", scope]));
	return `src_${[...digits.slice(0, 26)].map((c, i) => CROCKFORD_ULID[parseInt(c, 16) % (i === 0 ? 8 : 32)]).join("")}`;
};
export function recordAgentReport(tx: SqliteSyncTx, scope: string, raw: unknown, now: number) {
	const report = Schema.decodeUnknownOption(AgentReport)(raw, { onExcessProperty: "error" });
	if (report._tag === "None") throw new RefusalSignal("invalid_args");
	const r = report.value;
	const seat = tx.get<{ thread: string; generation: number }>(
		"SELECT p.thread_id AS thread,p.generation FROM executive_principals p WHERE p.active=1 AND p.scope=? AND p.role=? AND NOT EXISTS(SELECT 1 FROM seat_changes c WHERE c.scope=p.scope AND c.seat=p.seat_id) ORDER BY p.seat_id LIMIT 1",
		scope,
		frontRole(scope),
	);
	if (!seat) throw new RefusalSignal("wrong_seat");
	const source = reportSource(scope);
	const eventId = sha256Hex(canonicalJson(["hudson/agent-report/v1", scope, r.reportId]));
	const severity = r.severity ?? (r.kind === "project.incident" ? 4 : 3);
	const facts: RoomEventFacts = {
		provider: "agent_report",
		type: r.kind,
		sourceKind: "control",
		provenance: "agent",
		entity: r.origin,
		actor: r.author,
		typed: { ...(r.url ? { url: r.url } : {}), origin: r.origin },
	};
	const offer = { source, group: `${r.origin}:${r.external_id}`, severity, facts };
	const placed = placeWithRules(tx, offer, now);
	const outcome = ingestOnce(tx, {
		targetId: wakeTarget(scope),
		eventId,
		route: seat,
		sourceId: source,
		externalId: `${r.origin}:${r.external_id}`,
		fingerprint: placed.fingerprint,
		severity: placed.severity,
		urgency: placed.urgency,
		muted: placed.muted,
		subject: r.title,
		excerpt: `${r.author} reported ${r.kind}${r.url ? ` (${r.url})` : ""}`,
		receivedAt: now,
		payload: { id: eventId, source, group: offer.group, severity, subject: r.title, facts },
		verifiedEmergency: false,
	});
	if (!outcome.deduplicated) executiveWakeTick(tx, scope, now);
	const receipt = tx.get<{ event_id: string; group_id: string; occurred_at: number }>(
		"SELECT event_id,group_id,received_at AS occurred_at FROM ingested_events WHERE event_id=?",
		outcome.eventId,
	);
	if (!receipt) throw new Error("Missing stored agent observation");
	return receipt;
}
export function roomWakes(
	tx: SqliteSyncTx,
	scope: string,
	host: string,
	now: number,
	ack?: { batch: string; thread: string; generation: number },
) {
	if (!homeActive(tx, scope)) return { wakes: [] };
	const wakes = tx.all<{
		batch: string;
		thread: string;
		generation: number;
		epoch: number;
		body: string;
		class: string;
	}>(
		`SELECT DISTINCT n.id AS batch,r.thread,r.generation,p.epoch,CASE WHEN n.class='escalation' AND NOT EXISTS(SELECT 1 FROM json_each(n.audience) a,json_each(s.audience) b WHERE b.value<>'owner' AND a.value IN ('*',b.value)) THEN json_object('missionId',json_extract(n.body,'$.missionId'),'generation',json_extract(n.body,'$.generation'),'reason',json_extract(n.body,'$.reason'),'detail','Owner decision pending') WHEN EXISTS(SELECT 1 FROM signal_notice_routes sr WHERE sr.notice=n.id) THEN json_object('class',n.class,'evidence',json_extract(n.body,'$.evidence'),'eventCount',json_extract(n.body,'$.eventCount'),'reason',json_extract(n.body,'$.reason'),'options',json_extract(n.body,'$.options'),'recommendation',json_extract(n.body,'$.recommendation')) ELSE n.body END AS body,n.class FROM (SELECT w.batch_id AS notice,x.thread,x.generation FROM executive_offer_routes x JOIN ingested_events e ON e.event_id=x.event_id JOIN wake_items w ON w.seq=e.seq UNION ALL SELECT notice,thread,generation FROM signal_notice_routes UNION ALL SELECT id,thread,seat_generation FROM executive_escalations WHERE published=1) r JOIN executive_room_notices n ON n.id=r.notice JOIN mission_placements p ON p.thread_id=r.thread JOIN executive_principals s ON s.thread_id=r.thread AND s.active=1 AND s.generation=r.generation AND s.scope=? WHERE p.host_id=? AND (n.class='alert' OR (NOT EXISTS(SELECT 1 FROM executive_presence WHERE expires_ms>?) AND NOT EXISTS(SELECT 1 FROM executive_question_window q WHERE q.started_ms+(SELECT question_ms FROM executive_room_settings WHERE id=1)>? AND (n.class<>'escalation' OR q.started_ms>n.created_ms)))) AND NOT EXISTS(
			SELECT 1 FROM signal_occurrences o JOIN signal_profiles f USING(source)
			WHERE o.notice=n.id AND NOT EXISTS(
				SELECT 1 FROM json_each(s.audience) a,json_each(o.audience) admitted,json_each(f.profile,'$.audience') current
				WHERE a.value<>'owner' AND admitted.value IN ('*',a.value) AND current.value IN ('*',a.value)
			)
		) AND NOT EXISTS(SELECT 1 FROM executive_offer_deliveries d WHERE d.batch=n.id AND d.thread=r.thread AND d.generation=r.generation) AND NOT EXISTS(SELECT 1 FROM seat_changes c WHERE c.scope=s.scope AND c.seat=s.seat_id) ORDER BY n.class='alert' DESC,n.id LIMIT 16`,
		scope,
		host,
		now,
		now,
	);
	wakes.push(...managerWakes(tx, scope, host, now));
	if (
		ack &&
		wakes.some(
			(w) => w.batch === ack.batch && w.thread === ack.thread && w.generation === ack.generation,
		)
	)
		tx.run(
			"INSERT OR IGNORE INTO executive_offer_deliveries VALUES(?,?,?)",
			ack.batch,
			ack.thread,
			ack.generation,
		);
	return { wakes };
}
export function openCarrierDecisions(
	tx: SqliteSyncTx,
	scope: string,
	host: string,
	after: string,
	now: number,
) {
	const rows = tx.all<
		DecisionRow & {
			thread: string;
			epoch: number;
			generation: number;
			version: number;
			updated_at: number;
			cursor: string;
		}
	>(
		"SELECT p.thread_id AS thread,m.epoch,p.generation,d.*,p.thread_id||'/'||d.id AS cursor FROM decisions d JOIN executive_principals p ON p.scope=? AND p.active=1 AND p.role=? JOIN mission_placements m ON m.thread_id=p.thread_id WHERE d.state='open' AND d.authority='owner' AND m.host_id=? AND p.thread_id||'/'||d.id>? AND NOT EXISTS(SELECT 1 FROM seat_changes c WHERE c.scope=p.scope AND c.seat=p.seat_id) ORDER BY cursor LIMIT 8",
		scope,
		frontRole(scope),
		host,
		after,
	);
	let cursor = "";
	if (rows.length === 8) {
		const eighth = rows[7];
		if (!eighth) throw new Error("Expected 8th row in openCarrierDecisions");
		cursor = eighth.cursor;
	}
	return {
		cursor,
		cards: rows.flatMap((r) => {
			const { card } = shownDecision(tx, scope, r, now);
			return card && (!card.approval || card.approval.terms.expiresMs > now)
				? [
						{
							seat: { thread: r.thread, host, epoch: r.epoch, generation: r.generation },
							scope,
							card,
							createdAt: r.updated_at,
						},
					]
				: [];
		}),
	};
}

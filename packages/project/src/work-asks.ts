import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import { settleDirection, settleFollow } from "./directions.ts";
import { RefusalSignal } from "./refusals.ts";

const CONFIRM_WITHIN_MS = 14 * 86_400_000;
const RETRY_MAX_MS = 30_000;
const SCAN_LIMIT = 500;

export interface AskRow {
	readonly id: string;
	readonly side: "asked" | "received";
	readonly peer_scope: string;
	readonly mission_id: string;
	readonly mission_name: string;
	readonly asker_mission: string | null;
	readonly asker_name: string;
	readonly question: string;
	readonly starts: string | null;
	readonly starts_name: string | null;
	readonly state: "open" | "closed" | "ended";
	readonly holds: number | null;
	readonly answer: string | null;
	readonly revision: number;
	readonly shared: number;
	readonly told: number;
	readonly expires_ms: number;
	readonly attempts: number;
}

export interface AskedWork {
	readonly missionId: string;
	readonly generation: number;
	readonly threadId: string;
	readonly title: string;
	readonly state: string;
	readonly outcome: string | null;
	readonly summary: string | null;
	readonly updatedAt: number;
}

interface WorkRow {
	readonly id: string;
	readonly generation: number;
	readonly thread: string;
	readonly state: string;
	readonly brief: string | null;
	readonly updated: number;
	readonly settlement: string | null;
	readonly held: number;
}

const clip = (text: string, limit: number) =>
	text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
export const workTitle = (brief: string) => clip(brief.trim().split("\n", 1)[0]?.trim() ?? "", 80);
export const askId = (cause: string) => `ask_${sha256Hex(cause).slice(0, 16)}`;

const FIELDS =
	"SELECT m.id,m.generation,m.mission_thread_id AS thread,m.state,json_extract(m.brief_json,'$.brief') AS brief,m.updated_ms AS updated,(SELECT s.payload_json FROM mission_settlements s JOIN mission_outbox o USING(event_key) WHERE o.mission_id=m.id AND o.generation=m.generation LIMIT 1) AS settlement,EXISTS(SELECT 1 FROM work_asks a WHERE a.side='asked' AND a.starts=m.id AND a.state='open') AS held FROM missions m WHERE m.current=1";
const WORK = `${FIELDS} AND EXISTS(SELECT 1 FROM json_each(m.audience) a,json_each(?) r WHERE r.value<>'owner' AND a.value IN ('*',r.value))`;

const workOf = (row: WorkRow): AskedWork => {
	const settled = row.settlement
		? (JSON.parse(row.settlement) as { outcome?: string; outcome_summary?: string })
		: {};
	return {
		missionId: row.id,
		generation: row.generation,
		threadId: row.thread,
		title: workTitle(row.brief ?? "Mission"),
		state:
			row.state === "settled"
				? "finished"
				: row.state === "cancelled"
					? "stopped"
					: row.held
						? "not started"
						: "working",
		outcome: settled.outcome ?? null,
		summary: settled.outcome_summary ?? null,
		updatedAt: row.updated,
	};
};

export const isLive = (work: AskedWork) => work.state === "working" || work.state === "not started";

const words = (text: string) => text.toLocaleLowerCase("en").match(/[\p{L}\p{N}]+/gu) ?? [];

export function findWork(
	tx: SqliteReadSyncTx,
	audience: readonly string[],
	project: string,
	query: string,
): readonly AskedWork[] {
	const wanted = words(query);
	const named = words(project);
	return tx
		.all<WorkRow>(
			`${WORK} AND m.state<>'superseded' ORDER BY m.updated_ms DESC,m.id LIMIT ?`,
			canonicalJson(audience),
			SCAN_LIMIT,
		)
		.filter((row) => {
			if (wanted.length === 0) return true;
			const text = words(`${row.brief ?? ""} ${row.settlement ? workOf(row).summary : ""}`);
			return wanted.every((word) =>
				[...text, ...named].some((candidate) => candidate.startsWith(word)),
			);
		})
		.map(workOf);
}

export function lookAtWork(
	tx: SqliteReadSyncTx,
	audience: readonly string[],
	missionId: string,
): AskedWork | undefined {
	const row = tx.get<WorkRow>(`${WORK} AND m.id=?`, canonicalJson(audience), missionId);
	return row && workOf(row);
}

export function workNow(tx: SqliteReadSyncTx, missionId: string): AskedWork | undefined {
	const row = tx.get<WorkRow>(`${FIELDS} AND m.id=?`, missionId);
	return row && workOf(row);
}

export function waitsFor(
	tx: SqliteReadSyncTx,
	missionId: string,
): readonly { readonly scope: string; readonly missionId: string }[] {
	return tx.all<{ scope: string; missionId: string }>(
		"SELECT peer_scope AS scope,mission_id AS missionId FROM work_asks WHERE side='asked' AND state='open' AND ? IN (asker_mission,starts) ORDER BY id LIMIT 16",
		missionId,
	);
}

export function openAsk(
	tx: SqliteSyncTx,
	ask: Pick<
		AskRow,
		| "asker_mission"
		| "asker_name"
		| "id"
		| "mission_id"
		| "mission_name"
		| "peer_scope"
		| "question"
		| "side"
		| "starts"
		| "starts_name"
	> & { readonly expires_ms?: number },
	now: number,
): void {
	tx.run(
		"INSERT INTO work_asks(id,side,peer_scope,mission_id,mission_name,asker_mission,asker_name,question,starts,starts_name,created_ms,expires_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
		ask.id,
		ask.side,
		ask.peer_scope,
		ask.mission_id,
		ask.mission_name,
		ask.asker_mission,
		ask.asker_name,
		ask.question,
		ask.starts,
		ask.starts_name,
		now,
		ask.expires_ms ?? now + CONFIRM_WITHIN_MS,
	);
}

export const frontName = (tx: SqliteReadSyncTx, scope: string) =>
	scope.startsWith("acct_")
		? "the chief of staff"
		: `the project manager of ${tx.get<{ name: string }>("SELECT name FROM project_meta WHERE id=?", scope)?.name ?? "another project"}`;

export function holdStart(
	tx: SqliteSyncTx,
	scope: string,
	mission: {
		readonly missionId: string;
		readonly brief: string;
		readonly when?: {
			readonly missionId: string;
			readonly projectId?: string;
			readonly question: string;
		};
	},
	now: number,
): { readonly waiting?: { readonly askId: string } } {
	const { brief, missionId, when } = mission;
	if (!when) return {};
	const id = askId(missionId);
	openAsk(
		tx,
		{
			id,
			side: "asked",
			peer_scope: when.projectId ?? scope,
			mission_id: when.missionId,
			mission_name: "",
			asker_mission: null,
			asker_name: frontName(tx, scope),
			question: when.question,
			starts: missionId,
			starts_name: workTitle(brief),
		},
		now,
	);
	return { waiting: { askId: id } };
}

export const readAsk = (tx: SqliteReadSyncTx, id: string, side: AskRow["side"]) =>
	tx.get<AskRow>("SELECT * FROM work_asks WHERE id=? AND side=?", id, side);

function startNow(tx: SqliteSyncTx, ask: AskRow, confirmed: string, now: number): void {
	if (!ask.starts) return;
	const confirm = (json: string) => canonicalJson({ ...JSON.parse(json), confirmed });
	const mission = tx.get<{ brief_json: string }>(
		"SELECT brief_json FROM missions WHERE id=? AND current=1 AND state='reserved'",
		ask.starts,
	);
	if (!mission) return;
	tx.run(
		"UPDATE missions SET brief_json=?,revision=revision+1,updated_ms=? WHERE id=? AND current=1",
		confirm(mission.brief_json),
		now,
		ask.starts,
	);
	for (const row of tx.all<{ event_key: string; payload_json: string }>(
		"SELECT event_key,payload_json FROM mission_outbox WHERE mission_id=? AND kind='dispatch' AND state='ready'",
		ask.starts,
	)) {
		const payload = confirm(row.payload_json);
		tx.run(
			"UPDATE mission_outbox SET payload_json=?,digest=? WHERE event_key=?",
			payload,
			sha256Hex(payload),
			row.event_key,
		);
	}
}

// invariant(mission-control-15): the answer that satisfies a condition closes it in the same transaction that lets the work start, so a repeated or late answer can never start it twice.
export function recordAnswer(
	tx: SqliteSyncTx,
	ask: AskRow,
	given: {
		readonly answer: string;
		readonly holds: boolean | null;
		readonly final: boolean;
		readonly revision: number;
	},
	now: number,
): boolean {
	if (ask.state !== "open" || given.revision <= ask.revision) return false;
	const done = ask.starts ? given.holds === true : true;
	const state = given.final && ask.side === "received" ? "ended" : done ? "closed" : "open";
	tx.run(
		"UPDATE work_asks SET answer=?,holds=?,revision=?,state=?,due_ms=0,attempts=0 WHERE id=? AND side=?",
		given.answer,
		given.holds === null ? null : Number(given.holds),
		given.revision,
		state,
		ask.id,
		ask.side,
	);
	if (ask.side === "asked") {
		settleFollow(tx, ask.id, "open", given.final ? "unanswered" : "answered", now);
		settleDirection(tx, ask.id, given, now);
		if (done) startNow(tx, ask, given.answer, now);
	}
	return true;
}

const close = "UPDATE work_asks SET state='closed',due_ms=0,attempts=0 WHERE state='open' AND";

export const closeAsk = (tx: SqliteSyncTx, id: string, side: AskRow["side"]) =>
	tx.run(`${close} id=? AND side=?`, id, side).changes > 0;

export function closeHeldStart(tx: SqliteSyncTx, missionId: string): void {
	tx.run(`${close} side='asked' AND starts=?`, missionId);
}

export function stopWaiting(tx: SqliteSyncTx, ask: AskRow, now: number, note?: string): boolean {
	if (!closeAsk(tx, ask.id, "asked")) return false;
	settleFollow(tx, ask.id, "open", note ? "unanswered" : "dropped", now);
	if (note)
		tx.run(
			"UPDATE work_asks SET answer=?,holds=NULL,revision=revision+1 WHERE id=? AND side='asked'",
			note,
			ask.id,
		);
	if (ask.starts)
		tx.run(
			"UPDATE missions SET state='cancelled',revision=revision+1,updated_ms=? WHERE id=? AND current=1 AND state='reserved'",
			now,
			ask.starts,
		);
	return true;
}

const WANTED =
	"SELECT 1 FROM missions m WHERE m.id=coalesce(a.starts,a.asker_mission) AND m.current=1 AND (m.state='reserved' OR (a.starts IS NULL AND m.state IN ('running','waiting')))";

export const stillWanted = (tx: SqliteReadSyncTx, ask: AskRow) =>
	tx.get(
		`SELECT 1 FROM work_asks a WHERE a.id=? AND a.side='asked' AND (coalesce(a.starts,a.asker_mission) IS NULL OR EXISTS(${WANTED}))`,
		ask.id,
	) !== undefined;

export const settleStep = (
	tx: SqliteSyncTx,
	ask: Pick<AskRow, "id" | "side">,
	step: "shared" | "told",
	value: number,
) =>
	tx.run(
		`UPDATE work_asks SET ${step}=?,attempts=0,due_ms=0 WHERE id=? AND side=?`,
		value,
		ask.id,
		ask.side,
	);

export const postponeAsk = (tx: SqliteSyncTx, ask: AskRow, now: number) =>
	tx.run(
		"UPDATE work_asks SET attempts=attempts+1,due_ms=? WHERE id=? AND side=?",
		now + Math.min(RETRY_MAX_MS, 500 * 2 ** Math.min(ask.attempts, 6)),
		ask.id,
		ask.side,
	);

const ASKED = `a.side='asked' AND (a.told<a.revision OR a.shared<CASE a.state WHEN 'open' THEN 1 ELSE 2 END OR (a.state='open' AND (a.expires_ms<=? OR (coalesce(a.starts,a.asker_mission) IS NOT NULL AND NOT EXISTS(${WANTED})))))`;
const RECEIVED =
	"a.side='received' AND (a.shared<a.revision OR (a.state='open' AND EXISTS(SELECT 1 FROM missions m WHERE m.id=a.mission_id AND m.current=1 AND (m.generation<>a.told OR m.state IN ('settled','cancelled')))))";

export const dueAsks = (tx: SqliteReadSyncTx, now: number) =>
	tx.all<AskRow>(
		`SELECT * FROM work_asks a WHERE a.due_ms<=? AND ((${ASKED}) OR (${RECEIVED})) ORDER BY a.created_ms,a.id,a.side LIMIT 64`,
		now,
		now,
	);

export const nextAskAt = (tx: SqliteReadSyncTx, now: number) =>
	tx.get<{ at: number | null }>(
		"SELECT min(at) AS at FROM (SELECT due_ms AS at FROM work_asks WHERE due_ms>? UNION ALL SELECT expires_ms FROM work_asks WHERE side='asked' AND state='open' AND expires_ms>?)",
		now,
		now,
	)?.at ?? null;

interface StandingDeliveryRow {
	readonly delivery_id: string;
	readonly seat_id: string;
	readonly thread_id: string;
	readonly artifact_digest: string | null;
	readonly summary: string | null;
	readonly acknowledged: number;
	readonly acknowledged_by: string | null;
	readonly acknowledged_ms: number | null;
	readonly settled_ms: number;
}

function ensureStandingDeliveriesTable(tx: SqliteSyncTx): void {
	tx.run(
		"CREATE TABLE IF NOT EXISTS standing_deliveries(delivery_id TEXT PRIMARY KEY,seat_id TEXT NOT NULL,thread_id TEXT NOT NULL,artifact_digest TEXT,summary TEXT,acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged IN (0,1)),acknowledged_by TEXT,acknowledged_ms INTEGER,settled_ms INTEGER NOT NULL) STRICT",
	);
	tx.run(
		"CREATE INDEX IF NOT EXISTS idx_standing_deliveries_seat ON standing_deliveries(seat_id,settled_ms DESC)",
	);
}

export function mintStandingDelivery(
	tx: SqliteSyncTx,
	seatId: string,
	threadId: string,
	artifactDigest: string | undefined,
	summary: string | undefined,
	nowMs: number,
): { readonly deliveryId: string; readonly seatId: string; readonly threadId: string } {
	ensureStandingDeliveriesTable(tx);
	const deliveryId = crypto.randomUUID();
	tx.run(
		"INSERT INTO standing_deliveries(delivery_id,seat_id,thread_id,artifact_digest,summary,acknowledged,acknowledged_by,acknowledged_ms,settled_ms) VALUES(?,?,?,?,?,0,NULL,NULL,?)",
		deliveryId,
		seatId,
		threadId,
		artifactDigest ?? null,
		summary ?? null,
		nowMs,
	);
	return { deliveryId, seatId, threadId };
}

function latestStandingDelivery(
	tx: SqliteReadSyncTx,
	seatId: string,
): StandingDeliveryRow | undefined {
	if (
		tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='standing_deliveries'") ===
		undefined
	)
		return undefined;
	return tx.get<StandingDeliveryRow>(
		"SELECT * FROM standing_deliveries WHERE seat_id=? ORDER BY settled_ms DESC, rowid DESC LIMIT 1",
		seatId,
	);
}

function getStandingDelivery(
	tx: SqliteReadSyncTx,
	deliveryId: string,
): StandingDeliveryRow | undefined {
	if (
		tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='standing_deliveries'") ===
		undefined
	)
		return undefined;
	return tx.get<StandingDeliveryRow>(
		"SELECT * FROM standing_deliveries WHERE delivery_id=?",
		deliveryId,
	);
}

export function acknowledge(
	tx: SqliteSyncTx,
	input: {
		readonly deliveryId: string;
		readonly seatId?: string;
		readonly acknowledgedBy?: string;
		readonly nowMs: number;
	},
): {
	readonly acknowledged: true;
	readonly deliveryId: string;
	readonly seatId: string;
	readonly acknowledgedAt: number;
} {
	ensureStandingDeliveriesTable(tx);
	const row = getStandingDelivery(tx, input.deliveryId);
	if (!row || (input.seatId !== undefined && row.seat_id !== input.seatId)) {
		throw new RefusalSignal("stale_version", {
			detail: `Delivery ${input.deliveryId} does not exist for this specialist.`,
		});
	}
	const latest = latestStandingDelivery(tx, row.seat_id);
	if (!latest || latest.delivery_id !== input.deliveryId || row.acknowledged === 1) {
		throw new RefusalSignal("stale_version", {
			detail: `Delivery ${input.deliveryId} is stale or already acknowledged.`,
		});
	}
	const updated = tx.run(
		"UPDATE standing_deliveries SET acknowledged=1, acknowledged_by=?, acknowledged_ms=? WHERE delivery_id=? AND acknowledged=0",
		input.acknowledgedBy ?? "supervisor",
		input.nowMs,
		input.deliveryId,
	).changes;
	if (updated !== 1) {
		throw new RefusalSignal("stale_version", {
			detail: `Delivery ${input.deliveryId} could not be acknowledged.`,
		});
	}
	return {
		acknowledged: true,
		deliveryId: row.delivery_id,
		seatId: row.seat_id,
		acknowledgedAt: input.nowMs,
	};
}

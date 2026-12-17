import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import { directionOf, directionText, followOf } from "./directions.ts";
import { readPlace } from "./leading.ts";
import { RefusalSignal } from "./refusals.ts";
import { type AskedWork, askId, isLive, openAsk, workNow } from "./work-asks.ts";

const refuse = (detail: string): never => {
	throw new RefusalSignal("invalid_args", { detail });
};

const liveTeam = (tx: SqliteReadSyncTx, id: string | null, gone: string): AskedWork => {
	const team = id === null ? undefined : workNow(tx, id);
	return team && isLive(team) ? team : refuse(gone);
};

function placeAndTeam(tx: SqliteReadSyncTx, scope: string, placeId: string, now: number) {
	const place = readPlace(tx, scope, placeId, now) ?? refuse("This place is no longer available.");
	return {
		place,
		team: liveTeam(
			tx,
			place.missionId,
			"Nobody is working on this place right now. Ask your product manager to start again.",
		),
	};
}

// invariant(mission-control-17): a direction is one explicit act of the owner about one place. It goes to that place's own orchestrator, once, and names nothing else.
export function sendDirection(
	tx: SqliteSyncTx,
	scope: string,
	input: {
		readonly placeId: string;
		readonly goal: string;
		readonly evidence: string;
	},
	cause: string,
	now: number,
): void {
	const id = askId(cause);
	if (directionOf(tx, id)) return;
	const { place, team } = placeAndTeam(tx, scope, input.placeId, now);
	const { goal: before = null, limits = [] } = place.purpose;
	if (before === input.goal) refuse("That is already what this place is for.");
	const waiting = tx.get(
		"SELECT 1 FROM directions WHERE place_id=? AND state='sent'",
		input.placeId,
	);
	if (waiting) refuse("The team is still taking on your last change. Wait for their answer first.");
	const keep = canonicalJson(limits);
	const row = { before_goal: before, goal: input.goal, keep_json: keep, evidence: input.evidence };
	openAsk(
		tx,
		{
			id,
			side: "asked",
			peer_scope: scope,
			mission_id: team.missionId,
			mission_name: team.title,
			asker_mission: null,
			asker_name: "the owner",
			question: directionText(place.path.join(" / "), row),
			starts: null,
			starts_name: null,
		},
		now,
	);
	tx.run(
		"INSERT INTO directions(ask_id,place_id,before_goal,goal,keep_json,evidence,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,?)",
		id,
		input.placeId,
		before,
		input.goal,
		keep,
		input.evidence,
		now,
		now,
	);
}

// invariant(mission-control-17): when the owner takes a question to another team, the reply goes to the team that needs it as well, once. The question stays open in the owner's brief until that has happened.
export function askOtherTeam(
	tx: SqliteSyncTx,
	scope: string,
	input: {
		readonly placeId: string;
		readonly missionId: string;
		readonly question: string;
		readonly dueMs: number | null;
	},
	cause: string,
	now: number,
): void {
	const id = askId(cause);
	if (followOf(tx, id)) return;
	const { team } = placeAndTeam(tx, scope, input.placeId, now);
	const other = liveTeam(tx, input.missionId, "That team has already finished.");
	if (other.missionId === team.missionId)
		refuse("That is the team already on this place. Talk it through with them.");
	openAsk(
		tx,
		{
			id,
			side: "asked",
			peer_scope: scope,
			mission_id: other.missionId,
			mission_name: other.title,
			asker_mission: team.missionId,
			asker_name: team.title,
			question: input.question,
			starts: null,
			starts_name: null,
		},
		now,
	);
	tx.run(
		"INSERT INTO follows(ask_id,place_id,due_ms,created_ms,updated_ms) VALUES(?,?,?,?,?)",
		id,
		input.placeId,
		input.dueMs,
		now,
		now,
	);
}

export const otherTeams = (
	tx: SqliteReadSyncTx,
	missionId: string | null,
): readonly { readonly missionId: string; readonly title: string }[] =>
	tx
		.all<{ id: string }>(
			"SELECT id FROM missions WHERE current=1 AND state IN ('running','waiting') AND id IS NOT ? ORDER BY updated_ms DESC,id LIMIT 40",
			missionId,
		)
		.flatMap(({ id }) => {
			const work = workNow(tx, id);
			return work && isLive(work) ? [{ missionId: id, title: work.title }] : [];
		});

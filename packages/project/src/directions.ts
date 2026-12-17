import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import { RefusalSignal } from "./refusals.ts";

const QUESTION_LIMIT = 1024;

interface DirectionRow {
	readonly ask_id: string;
	readonly place_id: string;
	readonly before_goal: string | null;
	readonly goal: string;
	readonly keep_json: string;
	readonly evidence: string;
	readonly state: "sent" | "taken" | "refused" | "unanswered";
	readonly detail: string;
	readonly created_ms: number;
	readonly updated_ms: number;
}

export const directionOf = (tx: SqliteReadSyncTx, askId: string) =>
	tx.get<DirectionRow>("SELECT * FROM directions WHERE ask_id=?", askId);

export function directionText(
	place: string,
	row: Omit<DirectionRow, "ask_id" | "place_id" | "state" | "detail" | "created_ms" | "updated_ms">,
): string {
	const keep = JSON.parse(row.keep_json) as readonly string[];
	const text = (limits: string) =>
		[
			`The owner changed what “${place}” is for.`,
			row.before_goal ? `Before: ${row.before_goal}` : "",
			`Now: ${row.goal}`,
			limits,
			row.evidence ? `What they want to see next: ${row.evidence}` : "",
		]
			.filter(Boolean)
			.join("\n");
	const whole = text(keep.length > 0 ? `Still has to stay within: ${keep.join("; ")}` : "");
	const short = text(keep.length > 0 ? "Its limits stay as they are." : "");
	const said = whole.length > QUESTION_LIMIT ? short : whole;
	if (said.length > QUESTION_LIMIT)
		throw new RefusalSignal("invalid_args", { detail: "Make the goal shorter." });
	return said;
}

// invariant(mission-control-17): what a place is for changes in the same transaction that records the team taking it on. Until then the old goal stands, and a team that cannot take it on says why.
export function settleDirection(
	tx: SqliteSyncTx,
	askId: string,
	given: { readonly answer: string; readonly holds: boolean | null },
	now: number,
): void {
	const row = directionOf(tx, askId);
	if (row?.state !== "sent") return;
	const state = given.holds === null ? "unanswered" : given.holds ? "taken" : "refused";
	tx.run(
		"UPDATE directions SET state=?,detail=?,updated_ms=? WHERE ask_id=?",
		state,
		given.answer,
		now,
		askId,
	);
	if (state !== "taken") return;
	const place = tx.get<{ body_json: string }>(
		"SELECT body_json FROM places WHERE id=?",
		row.place_id,
	);
	if (!place) return;
	tx.run(
		"UPDATE places SET body_json=?,revision=revision+1,updated_ms=? WHERE id=?",
		canonicalJson({ ...JSON.parse(place.body_json), goal: row.goal }),
		now,
		row.place_id,
	);
}

interface FollowRow {
	readonly ask_id: string;
	readonly place_id: string;
	readonly due_ms: number | null;
	readonly created_ms: number;
	readonly updated_ms: number;
	readonly question: string;
	readonly asked: string;
	readonly answer: string | null;
	readonly state: "open" | "answered" | "passed" | "late" | "unanswered" | "dropped";
}

export const followOf = (tx: SqliteReadSyncTx, askId: string) =>
	tx.get("SELECT 1 FROM follows WHERE ask_id=?", askId) !== undefined;

export const settleFollow = (
	tx: SqliteSyncTx,
	askId: string,
	from: FollowRow["state"],
	to: FollowRow["state"],
	now: number,
) =>
	tx.run(
		"UPDATE follows SET state=?,updated_ms=? WHERE ask_id=? AND state=?",
		to,
		now,
		askId,
		from,
	);

export const followsOf = (tx: SqliteReadSyncTx, placeId: string | null) =>
	tx.all<FollowRow>(
		"SELECT f.*,a.question,a.mission_name AS asked,a.answer FROM follows f JOIN work_asks a ON a.id=f.ask_id AND a.side='asked' WHERE ? IS NULL OR f.place_id=? ORDER BY f.created_ms DESC,f.ask_id LIMIT 40",
		placeId,
		placeId,
	);

export const directionsOf = (tx: SqliteReadSyncTx, placeId: string | null) =>
	tx.all<DirectionRow & { readonly reached: number }>(
		"SELECT d.*,EXISTS(SELECT 1 FROM work_asks r WHERE r.id=d.ask_id AND r.side='received' AND r.told>0) AS reached FROM directions d WHERE ? IS NULL OR d.place_id=? ORDER BY d.created_ms DESC,d.ask_id LIMIT 40",
		placeId,
		placeId,
	);

const REACHED = {
	answered: "It has not reached the team that needs it yet.",
	passed: "The team that needs it has it.",
	late: "The team that needed it had already finished.",
};

export interface OwnerNews {
	readonly id: string;
	readonly placeId: string;
	readonly kind: "progress" | "learned" | "gap";
	readonly text: string;
	readonly updatedAt: number;
}

// invariant(mission-control-17): what became of the owner's own direction or question is told from the record of it, so nobody has to remember to report back and nothing is told twice.
export function ownerNews(
	tx: SqliteReadSyncTx,
	placeId: string | null,
	now: number,
): readonly OwnerNews[] {
	const taken = directionsOf(tx, placeId).flatMap((row): OwnerNews[] =>
		row.state === "sent"
			? []
			: [
					{
						id: `direction-${row.ask_id}`,
						placeId: row.place_id,
						kind: row.state === "taken" ? "progress" : "gap",
						text:
							row.state === "taken"
								? `The team took on your change: ${row.goal}`
								: `The team did not take on your change: ${row.goal} ${row.detail}`,
						updatedAt: row.updated_ms,
					},
				],
	);
	const asked = followsOf(tx, placeId).flatMap((row): OwnerNews[] => {
		const news = (kind: OwnerNews["kind"], state: string, text: string, updatedAt: number) => [
			{ id: `follow-${state}-${row.ask_id}`, placeId: row.place_id, kind, text, updatedAt },
		];
		if (row.state === "open")
			return row.due_ms !== null && row.due_ms <= now
				? news(
						"gap",
						"due",
						`You are still waiting for “${row.asked}”: ${row.question}`,
						row.due_ms,
					)
				: [];
		if (row.state === "dropped" || row.state === "unanswered")
			return news(
				"gap",
				"unanswered",
				row.state === "dropped"
					? `Your question to “${row.asked}” was dropped, because the team that needed the answer has finished: ${row.question}`
					: (row.answer ?? ""),
				row.updated_ms,
			);
		return news("learned", "answered", `${row.answer} ${REACHED[row.state]}`, row.updated_ms);
	});
	return [...taken, ...asked];
}

import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { InstructionWords } from "@hudson/protocol/decision-view";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { decisionCardOf } from "./decision-cards.ts";
import { RefusalSignal } from "./refusals.ts";

const readBody = Schema.decodeUnknownSync(Schema.fromJsonString(InstructionWords));
const LIVE = new Set(["reserved", "running", "waiting"]);
const USES = 20;

interface InstructionRow {
	readonly id: string;
	readonly version: number;
	readonly body_json: string;
	readonly ended_ms: number | null;
	readonly created_ms: number;
	readonly updated_ms: number;
}
export interface InstructionUse {
	readonly instructionId: string;
	readonly words: string;
	readonly because: string;
	readonly refused: boolean;
	readonly active: boolean;
}
interface SettledDecision {
	readonly id: string;
	readonly question: string;
	readonly answered_option: string | null;
	readonly updated_at: number;
}

const refuse = (detail: string): never => {
	throw new RefusalSignal("invalid_decision", { detail });
};

const rowOf = (tx: SqliteReadSyncTx, id: string) =>
	tx.get<InstructionRow>("SELECT * FROM owner_instructions WHERE id=?", id);

const missionOf = (tx: SqliteReadSyncTx, id: string) =>
	tx.get<{ state: string; name: string }>(
		"SELECT state,coalesce(json_extract(brief_json,'$.brief'),'Mission') AS name FROM missions WHERE id=? AND current=1",
		id,
	);
const nameOf = (name: string) => name.split("\n", 1)[0]?.slice(0, 160) || "Mission";

export const untilName = (tx: SqliteReadSyncTx, { until }: InstructionWords): string | null => {
	const mission = until && "mission" in until ? missionOf(tx, until.mission) : undefined;
	return mission ? nameOf(mission.name) : null;
};

function endOf(tx: SqliteReadSyncTx, row: InstructionRow, now: number): string | null {
	if (row.ended_ms !== null) return "The owner ended this instruction.";
	const { until } = readBody(row.body_json);
	if (until === null) return null;
	if ("at" in until) return until.at <= now ? "This instruction has run out." : null;
	const mission = missionOf(tx, until.mission);
	return mission && LIVE.has(mission.state)
		? null
		: "This instruction ended when the work it was for finished.";
}

function keepVersion(
	tx: SqliteSyncTx,
	id: string,
	version: number,
	body: InstructionWords,
	now: number,
) {
	tx.run(
		"INSERT INTO owner_instruction_versions(instruction_id,version,body_json,created_ms) VALUES(?,?,?,?)",
		id,
		version,
		canonicalJson(body),
		now,
	);
}

function checked(tx: SqliteReadSyncTx, body: InstructionWords, now: number): InstructionWords {
	const { until } = body;
	if (until && "at" in until && until.at <= now) refuse("Choose an end that is still to come.");
	if (until && "mission" in until && !LIVE.has(missionOf(tx, until.mission)?.state ?? ""))
		refuse("That work has already finished.");
	return body;
}

// invariant(mission-control-16): an instruction exists only because the owner wrote it or agreed to these exact words. Answering the same way several times never creates one.
export function saveInstruction(
	tx: SqliteSyncTx,
	input: { readonly instructionId: string | null; readonly version: number },
	body: InstructionWords,
	cause: string,
	now: number,
): string {
	const id = input.instructionId ?? `ins_${sha256Hex(cause).slice(0, 12)}`;
	const row = rowOf(tx, id);
	const json = canonicalJson(checked(tx, body, now));
	if (row?.body_json === json && row.ended_ms === null) return id;
	if (input.instructionId === null) {
		if (row) return id;
		tx.run(
			"INSERT INTO owner_instructions(id,version,body_json,created_ms,updated_ms) VALUES(?,1,?,?,?)",
			id,
			json,
			now,
			now,
		);
		keepVersion(tx, id, 1, body, now);
		return id;
	}
	if (row?.version !== input.version)
		throw new RefusalSignal("stale_version", {
			detail: "This instruction changed since you opened it.",
		});
	tx.run(
		"UPDATE owner_instructions SET version=version+1,body_json=?,ended_ms=NULL,updated_ms=? WHERE id=?",
		json,
		now,
		id,
	);
	keepVersion(tx, id, row.version + 1, body, now);
	return id;
}

export const endInstruction = (tx: SqliteSyncTx, id: string, now: number) =>
	tx.run(
		"UPDATE owner_instructions SET ended_ms=?,updated_ms=? WHERE id=? AND ended_ms IS NULL",
		now,
		now,
		id,
	).changes > 0;

export function acceptInstruction(
	tx: SqliteSyncTx,
	decision: { readonly id: string; readonly options_json: string },
	answer: string,
	now: number,
): void {
	const view = decisionCardOf(tx, decision.id)?.view;
	const [accept] = JSON.parse(decision.options_json) as readonly string[];
	if (view?.kind !== "instruction" || answer !== accept) return;
	const { except, example, until, words } = view;
	saveInstruction(
		tx,
		{ instructionId: null, version: 0 },
		{ except, example, until, words },
		decision.id,
		now,
	);
}

interface SettledBy {
	readonly instruction: string;
	readonly option: number;
	readonly because: string;
}

// invariant(mission-control-16): Home checks the instruction again in the transaction that settles the question. One that ended, belongs elsewhere or would approve a release or an outside effect settles nothing, and the manager has to ask.
export function settleByInstruction(
	tx: SqliteSyncTx,
	decision: {
		readonly id: string;
		readonly state: string;
		readonly options_json: string;
		readonly effect_approval: string | null;
	},
	given: SettledBy,
	blocked: string | undefined,
	now: number,
) {
	const row = rowOf(tx, given.instruction);
	if (!row) return refuse("There is no such instruction in this project. Ask the owner.");
	const options = JSON.parse(decision.options_json) as readonly string[];
	const answer = options[given.option] ?? refuse("option has to be a position in options.");
	const already = tx.get<{ instruction_id: string }>(
		"SELECT instruction_id FROM instruction_uses WHERE decision_id=?",
		decision.id,
	);
	if (decision.state !== "open")
		return already?.instruction_id === row.id
			? { answer, instruction: row.id }
			: refuse("This question is already closed.");
	const ended = endOf(tx, row, now);
	if (ended) refuse(`${ended} Ask the owner.`);
	const kind = decisionCardOf(tx, decision.id)?.view?.kind;
	if (decision.effect_approval !== null || kind === "release" || kind === "instruction")
		refuse(
			"An instruction never approves a release, a payment, a message or another instruction. Ask the owner.",
		);
	if (blocked) refuse(`${blocked} Ask the owner.`);
	if (given.because.trim() === "") refuse("Say in because why the instruction covers this.");
	tx.run(
		"INSERT INTO instruction_uses(decision_id,instruction_id,version,because,created_ms) VALUES(?,?,?,?,?)",
		decision.id,
		row.id,
		row.version,
		given.because.trim().slice(0, 600),
		now,
	);
	tx.run(
		"UPDATE decisions SET state='answered',answered_option=?,answered_by=?,answered_at=?,version=version+1,updated_at=? WHERE id=?",
		answer,
		`instruction:${row.id}@${row.version}`,
		now,
		now,
		decision.id,
	);
	return { answer, instruction: row.id };
}

export function instructionUse(
	tx: SqliteReadSyncTx,
	decisionId: string,
	now: number,
): InstructionUse | null {
	const use = tx.get<{ instruction_id: string; because: string; refused: number; body: string }>(
		"SELECT u.instruction_id,u.because,u.refused,v.body_json AS body FROM instruction_uses u JOIN owner_instruction_versions v ON v.instruction_id=u.instruction_id AND v.version=u.version WHERE u.decision_id=?",
		decisionId,
	);
	const row = use && rowOf(tx, use.instruction_id);
	return use && row
		? {
				instructionId: row.id,
				words: readBody(use.body).words,
				because: use.because,
				refused: use.refused === 1,
				active: endOf(tx, row, now) === null,
			}
		: null;
}

export function refuseUse(tx: SqliteSyncTx, decisionId: string): SettledDecision | null {
	const { changes } = tx.run(
		"UPDATE instruction_uses SET refused=1 WHERE decision_id=? AND refused=0",
		decisionId,
	);
	return changes === 0
		? null
		: (tx.get<SettledDecision>(
				"SELECT id,question,answered_option,updated_at FROM decisions WHERE id=?",
				decisionId,
			) ?? null);
}

export function readInstructions(tx: SqliteReadSyncTx, now: number) {
	return tx
		.all<InstructionRow>(
			"SELECT * FROM owner_instructions ORDER BY ended_ms IS NOT NULL,updated_ms DESC,id LIMIT 60",
		)
		.map((row) => {
			const body = readBody(row.body_json);
			return {
				instructionId: row.id,
				version: row.version,
				...body,
				untilName: untilName(tx, body),
				active: endOf(tx, row, now) === null,
				at: row.updated_ms,
				uses: tx
					.all<SettledDecision & { refused: number }>(
						"SELECT d.id,d.question,d.answered_option,d.updated_at,u.refused FROM instruction_uses u JOIN decisions d ON d.id=u.decision_id WHERE u.instruction_id=? ORDER BY u.created_ms DESC,d.id LIMIT ?",
						row.id,
						USES,
					)
					.map((use) => ({
						decisionId: use.id,
						question: use.question,
						answer: use.answered_option ?? "",
						refused: use.refused === 1,
						at: use.updated_at,
					})),
			};
		});
}

export const activeInstructions = (tx: SqliteReadSyncTx, now: number) =>
	readInstructions(tx, now)
		.filter(({ active }) => active)
		.map(({ example, except, instructionId, words }) => ({
			instruction: instructionId,
			words,
			example,
			except,
		}));

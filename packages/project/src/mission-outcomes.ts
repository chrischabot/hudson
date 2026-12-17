import { MissionOutcomeEvidence } from "@hudson/protocol/executive";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";

export function missionMemberOutcomes(tx: SqliteReadSyncTx, mission: string, generation: number) {
	const rows = tx.all<{ refusal: string | null } & Record<string, unknown>>(
		"SELECT * FROM (SELECT b.generation,m.child_run_id AS run,coalesce(m.terminal_state,'superseded') AS outcome,(SELECT reason FROM mission_member_refusals r WHERE r.barrier=b.id AND r.run=m.child_run_id) AS refusal,m.receipt_digest AS evidenceDigest FROM barriers b JOIN barrier_members m ON m.barrier_id=b.id WHERE b.mission_id=? AND b.generation<=? AND (b.generation<? OR m.terminal_state IS NOT NULL) ORDER BY b.generation DESC,m.child_run_id DESC LIMIT 64) ORDER BY generation,run",
		mission,
		generation,
		generation,
	);
	return Schema.decodeUnknownSync(Schema.Array(MissionOutcomeEvidence))(
		rows.map(({ refusal, ...r }) => (refusal ? { ...r, refusal } : r)),
	);
}

const STOPPED: Readonly<Record<string, string>> = {
	turn_limit: "It reached its step limit before it finished.",
	no_model: "No model was available for it.",
	aborted: "It was stopped before it finished.",
	interrupted: "It was stopped before it finished.",
	restart_limit: "It kept failing after restarts.",
};

export const plainSummary = (summary: string): string =>
	STOPPED[summary] ??
	(/^[a-z]+(?:_[a-z]+)*$/u.test(summary) ? "It stopped before it finished." : summary);

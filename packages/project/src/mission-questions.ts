import type { SqliteSyncTx } from "@hudson/store/sqlite";

// invariant(AD-34): an answer wakes the exact task that asked. When that task is not waiting yet, the answer is kept so the next wait returns at once.
export function routeQuestion(
	tx: SqliteSyncTx,
	mission: { readonly id: string; readonly generation: number },
	b: { readonly id: string; readonly parent_thread_id: string; readonly parent_task_id: number },
	member: { readonly child_thread_id: string; readonly child_run_id: string },
	recipient: string,
	taskId: number | undefined,
): { readonly waitId: string; readonly targetTask: number | undefined } {
	let waitId = b.id,
		targetTask: number | undefined;
	if (recipient === b.parent_thread_id) {
		targetTask = b.parent_task_id;
		if (taskId)
			tx.run(
				"INSERT INTO mission_questions(mission_id,generation,child_thread_id,child_run_id,task_id) VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET task_id=excluded.task_id,answered=0,consumed=0",
				mission.id,
				mission.generation,
				member.child_thread_id,
				member.child_run_id,
				taskId,
			);
	} else {
		const question = tx.get<{ task_id: number }>(
			"SELECT task_id FROM mission_questions WHERE mission_id=? AND generation=? AND child_thread_id=? AND child_run_id=? AND answered=0",
			mission.id,
			mission.generation,
			member.child_thread_id,
			member.child_run_id,
		);
		if (question) {
			const sleeper = tx.get<{ id: string }>(
				"SELECT * FROM barriers WHERE mission_id=? AND generation=? AND parent_thread_id=? AND parent_task_id=? AND state='waiting' AND mode='sleep' ORDER BY rowid DESC LIMIT 1",
				mission.id,
				mission.generation,
				recipient,
				question.task_id,
			);
			targetTask = question.task_id;
			if (sleeper) {
				tx.run("UPDATE barriers SET state='satisfied',revision=revision+1 WHERE id=?", sleeper.id);
				waitId = sleeper.id;
			}
			tx.run(
				"UPDATE mission_questions SET answered=1,consumed=? WHERE mission_id=? AND generation=? AND child_thread_id=? AND child_run_id=?",
				sleeper ? 1 : 0,
				mission.id,
				mission.generation,
				member.child_thread_id,
				member.child_run_id,
			);
		}
	}
	return { waitId, targetTask };
}

// invariant(mission-control-15): a coordinator that prepares its result is awake. A pause that a message cut short would otherwise hold the result back until its deadline.
export const endSleep = (
	tx: SqliteSyncTx,
	mission: {
		readonly id: string;
		readonly generation: number;
		readonly mission_thread_id: string;
	},
) =>
	tx.run(
		"UPDATE barriers SET state='satisfied',revision=revision+1 WHERE mission_id=? AND generation=? AND parent_thread_id=? AND mode='sleep' AND state='waiting'",
		mission.id,
		mission.generation,
		mission.mission_thread_id,
	);

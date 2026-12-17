import { canonicalJson } from "@hudson/protocol/canonical";
import type { JournalOp, ThreadTaskRow } from "@hudson/store/journal";
import type { SubmissionEnvelope } from "./types.ts";

const WAIT = "mission_wait";
export const missionWaitKey = (missionId: string, generation: number, barrierId: string) =>
	canonicalJson([WAIT, missionId, generation, barrierId]);

// invariant(AD-34): a message for a turn that already ended is not a wake. It takes the ordinary path, or it would be recorded and never read.
export function missionWakeOf(
	{ data, sender }: SubmissionEnvelope,
	activeTurnId: number | undefined,
): { readonly taskId: number; readonly key: string } | undefined {
	if (
		sender?.kind !== "service" ||
		(data?.kind !== "wake" && data?.kind !== "input") ||
		typeof data.missionId !== "string" ||
		typeof data.generation !== "number" ||
		typeof data.barrierId !== "string" ||
		typeof data.parentTaskId !== "number" ||
		(data.kind === "input" && (data.toParent !== true || activeTurnId !== data.parentTaskId))
	)
		return undefined;
	return {
		taskId: data.parentTaskId,
		key: missionWaitKey(data.missionId, data.generation, data.barrierId),
	};
}

export function endMissionWait(
	turn: Pick<ThreadTaskRow, "id" | "phase" | "status" | "wake_key">,
	nowMs: number,
): readonly JournalOp[] {
	if (turn.status !== "sleeping" || !turn.wake_key?.startsWith(`["${WAIT}"`)) return [];
	return [
		{
			_tag: "TransitionTask",
			taskId: turn.id,
			expectedStatus: "sleeping",
			status: "queued",
			phase: turn.phase,
			wakeAtMs: null,
			wakeKey: null,
			updatedMs: nowMs,
		},
	];
}

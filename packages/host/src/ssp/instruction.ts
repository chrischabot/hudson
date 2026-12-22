import {
	endInstruction,
	readInstructions,
	refuseUse,
	saveInstruction,
} from "@hudson/project/instructions";
import { otherTeams } from "@hudson/project/owner-asks";
import type { InstructionWords } from "@hudson/protocol/decision-view";
import type { SspParams } from "@hudson/protocol/ssp";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { type FencedWriteTx, makeCustodyAuthority } from "../custody-authority.ts";
import { contracted, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";
import { frontThread, homeRefusal, tellFront } from "./front.ts";

const spelled = (id: string, { example, except, words }: InstructionWords) =>
	`From now on: ${words}\nFor example: ${example}\nStill ask me when: ${except}\n\nInstruction ${id}. Settle questions it clearly covers with settledBy in decision_propose.`;

export const makeInstructionHandlers = (deps: SspDeps): SspHandlers => {
	const { missionHome } = deps;
	const custody = makeCustodyAuthority(missionHome);
	const all = (tx: SqliteReadSyncTx, now: number) => ({
		instructions: readInstructions(tx, now),
		missions: otherTeams(tx, null),
	});
	const changed = (call: SspCall, scope: string, work: (tx: FencedWriteTx) => string | null) =>
		Effect.gen(function* () {
			const { front, result, said } = yield* custody
				.withHomeWrite(scope, "owner_instruction", (tx) => ({
					said: work(tx),
					front: frontThread(tx, scope),
					result: all(tx, call.nowMs),
				}))
				.pipe(Effect.mapError((error) => homeRefusal(error as Parameters<typeof homeRefusal>[0])));
			deps.onMissionWake?.(scope);
			if (said) yield* tellFront(deps, front, `${call.reqId}:tell`, said);
			return result;
		});
	return {
		"instruction.list": contracted((call) => {
			const { scope } = call.params as SspParams<"instruction.list">;
			return missionHome
				.maintenanceConnection(scope, (db) => db.readQueryOnly((tx) => all(tx, call.nowMs)))
				.pipe(Effect.mapError(homeRefusal));
		}),
		"instruction.save": contracted((call) => {
			const { body, instructionId, scope, version } = call.params as SspParams<"instruction.save">;
			return changed(call, scope, (tx) => {
				const at = { instructionId, version };
				return spelled(saveInstruction(tx, at, body, call.reqId, call.nowMs), body);
			});
		}),
		"instruction.end": contracted((call) => {
			const { instructionId, scope } = call.params as SspParams<"instruction.end">;
			return changed(call, scope, (tx) => {
				endInstruction(tx, instructionId, call.nowMs);
				const ended = readInstructions(tx, call.nowMs).find(
					(entry) => entry.instructionId === instructionId,
				);
				return ended ? `Ask me again from now on. This no longer holds: ${ended.words}` : null;
			});
		}),
		"instruction.refuse": contracted((call) => {
			const { decisionId, scope } = call.params as SspParams<"instruction.refuse">;
			return changed(call, scope, (tx) => {
				const settled = refuseUse(tx, decisionId);
				return settled
					? `My instruction didn’t cover “${settled.question}”. Don’t rely on “${settled.answered_option}”. Ask me that one.`
					: null;
			});
		}),
	};
};

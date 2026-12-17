import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

const MAX_WAIT_MS = 60_000;

export const makeSshHandlers = (deps: SspDeps): SspHandlers => {
	const prompts = deps.environment.fleet.prompts;
	return {
		"host.prompt.list": ownerOnly(({ params }) =>
			prompts
				.list(
					typeof params.waitMs === "number" && Number.isFinite(params.waitMs)
						? Math.min(Math.max(0, params.waitMs), MAX_WAIT_MS)
						: 0,
				)
				.pipe(Effect.map((pending) => ({ prompts: pending }))),
		),
		"host.prompt.answer": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const promptId = params.promptId;
				const answer = params.answer;
				const decline = params.decline === true;
				if (
					typeof promptId !== "string" ||
					promptId.length === 0 ||
					(decline ? answer !== undefined : typeof answer !== "string")
				)
					return yield* new HostCallError({
						code: "invalid",
						message: "host.prompt.answer needs a promptId and either an answer or decline: true",
					});
				yield* prompts.answer(promptId, decline ? null : (answer as string));
				return { promptId, answered: !decline };
			}),
		),
	};
};

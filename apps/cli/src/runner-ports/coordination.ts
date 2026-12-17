import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { RunnerPortContext, RunnerPortMount } from "./context.ts";
import { makeOrdinaryCoordination, missionTurn } from "./ordinary-coordination.ts";
import { reviewPlan } from "./plan-review.ts";
import { makeOwnerQuestions } from "./questions.ts";

const Strings = Schema.Array(Schema.String);

export const mountCoordinationPorts: RunnerPortMount = (context) => {
	const { assignmentWritePaths, broker, deny, journal, workspace } = context;
	const askOwner = makeOwnerQuestions(broker);
	const ordinary = makeOrdinaryCoordination(context);
	const coordinate: RunnerPortContext["applyCoordination"] = (name, args, ctx) =>
		context.executiveSeat
			? context.applyCoordination(name, args, ctx)
			: journal
					.read((tx) => missionTurn(tx, ctx.taskId)?.assignment !== undefined)
					.pipe(
						Effect.orElseSucceed(() => false),
						Effect.flatMap((bound) =>
							bound ? context.applyCoordination(name, args, ctx) : ordinary(name, args, ctx),
						),
					);
	return {
		ordinaryHelpers: !context.executiveSeat,
		threads: coordinate,
		coordination: (name, args, ctx) =>
			name === "submit_plan"
				? reviewPlan(context, args, ctx)
				: name === "request_user_input"
					? askOwner(args, ctx)
					: coordinate(name, args, ctx),
		...(assignmentWritePaths
			? {
					recordEffectProgress: (name, ctx) =>
						coordinate("effect_completed", { name }, ctx).pipe(Effect.asVoid),
					authorizeEffect: (name, ctx) =>
						coordinate("authorize_effect", { name }, ctx).pipe(Effect.asVoid),
					workspace: {
						workspaceRoot: workspace,
						writePaths: assignmentWritePaths,
						authorizePath: (path, ctx) =>
							Effect.gen(function* () {
								const check = yield* coordinate("authorize_effect", { name: "apply_patch" }, ctx);
								const delegated = Schema.decodeUnknownOption(Strings)(
									check.structured.delegatedPaths,
								);
								if (
									Option.isNone(delegated) ||
									delegated.value.some(
										(root) =>
											!root ||
											path === root ||
											path.startsWith(`${root}/`) ||
											root.startsWith(`${path}/`),
									)
								)
									return yield* deny("apply_patch", "An active child owns this path.");
							}),
					},
				}
			: {}),
	};
};

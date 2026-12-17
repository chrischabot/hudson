import type { UtilityError } from "@hudson/inference/types";
import type { PictureRequest, UtilityInferenceServiceShape } from "@hudson/inference/utility";
import type { InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import { TITLE_INSTRUCTION, TITLE_SCHEMA } from "./thread-title.ts";

type Thread = typeof ThreadId.Type;
type Profile = typeof InferenceProfileId.Type;

export function makeHostUtilities(deps: {
	readonly resolveProfile: (requested: string | undefined) => Effect.Effect<Profile, UtilityError>;
	readonly utilityFor: (
		id: Profile,
		scope: { readonly threadId?: Thread; readonly family?: string },
	) => Effect.Effect<UtilityInferenceServiceShape, UtilityError>;
}) {
	const title = (input: {
		readonly threadId: Thread;
		readonly profileId?: string;
		readonly firstInput: string;
		readonly firstAnswer: string;
		readonly family?: string;
	}) =>
		Effect.gen(function* () {
			const id = yield* deps.resolveProfile(input.profileId);
			const utility = yield* deps.utilityFor(id, {
				threadId: input.threadId,
				...(input.family ? { family: input.family } : {}),
			});
			const result = yield* utility.complete<{ title: string }>({
				purpose: "title",
				formatName: "thread_title",
				schema: TITLE_SCHEMA,
				threadId: input.threadId,
				cacheKey: "util:title",
				messages: [
					{ role: "system", content: TITLE_INSTRUCTION },
					{
						role: "user",
						content: [
							{
								type: "input_json",
								data: { firstInput: input.firstInput, firstAnswer: input.firstAnswer },
							},
						],
					},
				],
			});
			return Array.from(result.output.title.trim().replace(/\s+/gu, " ")).slice(0, 60).join("");
		});
	const picture = (
		input: PictureRequest & { readonly threadId: Thread; readonly profileId?: string },
	) =>
		deps.resolveProfile(input.profileId).pipe(
			Effect.flatMap((id) => deps.utilityFor(id, { threadId: input.threadId })),
			Effect.mapError(({ message }) => ({ message, unsent: true })),
			Effect.flatMap((utility) =>
				utility.picture(input).pipe(Effect.mapError(({ message }) => ({ message, unsent: false }))),
			),
		);
	return { picture, title };
}

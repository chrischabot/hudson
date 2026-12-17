import type { RegisteredTool, ToolExecutionContext, ToolExecutionError } from "@hudson/agent/types";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";

const RETURN_TOOLS = new Set(["mission_artifact_read", "mission_artifact_publish"]);

type Coordinate = (
	tool: string,
	args: Record<string, unknown>,
	ctx: Pick<ToolExecutionContext, "callId" | "taskId">,
) => Effect.Effect<
	{ readonly content: readonly { readonly type: "text"; readonly text: string }[] },
	ToolExecutionError
>;

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

const policy = {
	namespace: "executive",
	deferred: false,
	readOnly: false,
	replay: "keyed",
} as const;

// invariant(mission-control-11): an outside agent in a mission can read its inputs, return its result, give its verdict and ask its coordinator. It gets none of Hudson's memory, accounts or coordination tools.
export function missionWorkerTools(input: {
	readonly reviewer: boolean;
	readonly journal: ThreadJournalService;
	readonly returns: readonly RegisteredTool[];
	readonly coordinate: Coordinate;
}): readonly RegisteredTool[] {
	return [
		...input.returns.filter(
			(tool) =>
				RETURN_TOOLS.has(tool.name) &&
				!(input.reviewer && tool.name === "mission_artifact_publish"),
		),
		...(input.reviewer ? input.returns.filter((tool) => tool.name === "work_review") : []),
		{
			name: "ask_coordinator",
			description:
				"Ask the coordinator one question you cannot settle yourself, then end your turn. The answer arrives as your next message.",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: { question: { type: "string", maxLength: 1000 } },
				required: ["question"],
			},
			policy,
			execute: (args, ctx) =>
				Effect.gen(function* () {
					yield* input.coordinate(
						"send_input",
						{ target: "parent", message: String(args.question ?? "") },
						ctx,
					);
					yield* input.journal
						.commitBatch(
							[
								{
									_tag: "AppendEntry",
									conversationId: ctx.conversationId,
									kind: "notice",
									byTaskId: ctx.taskId,
									payloadJson: JSON.stringify({ kind: "hudson.mission_question" }),
								},
							],
							() => undefined,
						)
						.pipe(Effect.orDie);
					return text("Asked. End your turn now; the answer arrives as your next message.");
				}),
		},
	];
}

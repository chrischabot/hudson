import {
	type ToolExecutionContext,
	ToolExecutionError,
	type ToolExecutionResult,
} from "@hudson/agent/types";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { RunnerBrokerAccess } from "./context.ts";
import { interactionIdFor } from "./policy-ids.ts";

const TOOL = "request_user_input";
const Text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));

const Question = Schema.Struct({
	id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,39}$/u)),
	header: Text(12),
	question: Text(400),
	multi_select: Schema.optionalKey(Schema.Boolean),
	allow_freeform: Schema.optionalKey(Schema.Boolean),
	placeholder: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
	options: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				label: Text(48),
				description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
			}),
		).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
	),
});
type Question = typeof Question.Type;

const Ask = Schema.Struct({
	questions: Schema.Array(Question).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
	context: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(600))),
	wait: Schema.optionalKey(Schema.Boolean),
	urgency: Schema.optionalKey(Schema.Literals(["blocking", "soon", "whenever"])),
});

const record = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

const fail = (code: "invalid_arguments" | "unavailable", message: string) =>
	new ToolExecutionError({ code, toolName: TOOL, message });

const answered = (
	interactionId: string,
	questions: readonly Question[],
	resolution: Record<string, unknown>,
): ToolExecutionResult => {
	const given = record(resolution.answers);
	const reply = typeof resolution.text === "string" ? resolution.text : undefined;
	const answers = questions.map((q, index) => {
		const answer = record(given[q.id]);
		const selected = Array.isArray(answer.selected)
			? answer.selected.filter((s): s is string => typeof s === "string")
			: [];
		const text = typeof answer.text === "string" ? answer.text : index === 0 ? reply : undefined;
		return { id: q.id, selected, ...(text !== undefined ? { text } : {}) };
	});
	const lines = answers.map((a, index) => {
		const said = [...a.selected, ...(a.text !== undefined ? [a.text] : [])];
		return `${questions[index]?.header}: ${said.length > 0 ? said.join(", ") : "(no answer)"}`;
	});
	return {
		content: [{ type: "text", text: `The owner answered.\n${lines.join("\n")}` }],
		structured: { status: "answered", interactionId, answers },
	};
};

export const makeOwnerQuestions =
	(broker: RunnerBrokerAccess | undefined) =>
	(
		args: Record<string, unknown>,
		ctx: ToolExecutionContext,
	): Effect.Effect<ToolExecutionResult, ToolExecutionError> =>
		Effect.gen(function* () {
			const ask = yield* Schema.decodeUnknownEffect(Ask)(args, { onExcessProperty: "error" }).pipe(
				Effect.mapError((error) => fail("invalid_arguments", error.message)),
			);
			if (ctx.resumed?.payload.kind === "question")
				return answered(ctx.resumed.interactionId, ask.questions, ctx.resumed.resolution);
			if (new Set(ask.questions.map((q) => q.id)).size !== ask.questions.length)
				return yield* fail("invalid_arguments", "Each question needs a distinct id.");
			if (
				ask.questions.some(
					(q) =>
						q.options !== undefined &&
						new Set(q.options.map((o) => o.label.toLowerCase())).size !== q.options.length,
				)
			)
				return yield* fail("invalid_arguments", "A question's option labels must be distinct.");
			if (!broker)
				return yield* fail("unavailable", "The host cannot be reached to ask the owner.");
			const interactionId = interactionIdFor(broker.threadId, `${ctx.callId}\0question`);
			const first = ask.questions[0] as Question;
			const payload = {
				kind: "question",
				title: ask.questions.length === 1 ? first.question : first.header,
				...(ask.context !== undefined ? { body: ask.context } : {}),
				urgency: ask.urgency ?? (ask.wait === false ? "soon" : "blocking"),
				questions: ask.questions,
			};
			const requested = yield* broker.ask("interaction.request", {
				interaction: { id: interactionId, threadId: broker.threadId, status: "open", payload },
			});
			if (Option.isNone(requested))
				return yield* fail("unavailable", "The host cannot be reached to ask the owner.");
			if (ask.wait === false) {
				return {
					content: [
						{
							type: "text",
							text: `Question opened non-blocking (${interactionId}). Continue working; use await to wait for the owner's answer.`,
						},
					],
					structured: { status: "open", waiting: false, interactionId },
				};
			}
			return {
				content: [{ type: "text", text: "Waiting for the owner's answer." }],
				structured: { status: "asked", interactionId },
				park: { interactionId, payload },
			};
		});

import { type RegisteredTool, ToolExecutionError } from "@hudson/agent/types";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const NotifyArgs = Schema.Struct({
	urgency: Schema.Literals(["routine", "important", "urgent"]),
	markdown: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	fold_key: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))),
	link: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))),
});

const Receipt = Schema.Struct({
	status: Schema.String,
	result: Schema.optionalKey(
		Schema.Struct({ noticeId: Schema.String, disposition: Schema.String }),
	),
});

const DISPOSITIONS: Readonly<Record<string, string>> = {
	sent: "sent to the owner",
	held: "held until the owner's quiet hours end",
	logged: "kept for the owner's next briefing",
	folded: "folded into a recent notice on the same subject",
	demoted: "kept for the owner's next briefing because urgent notices are rate limited",
};

export const makeNotifyTool = (input: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly ask: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<Option.Option<unknown>>;
}): RegisteredTool => ({
	name: "notify",
	description:
		"Notify owner without waiting (routine=briefing, important=after quiet hours, urgent=interrupt; fold_key dedups).",
	parameters: {
		type: "object",
		properties: {
			urgency: { type: "string", enum: ["routine", "important", "urgent"] },
			markdown: { type: "string" },
			fold_key: { type: "string" },
			link: { type: "string" },
		},
		required: ["urgency", "markdown"],
		additionalProperties: false,
	},
	policy: {
		namespace: "notify",
		replay: "idempotent",
		readOnly: false,
		untrusted: false,
		deferred: true,
		tags: ["owner", "notice", "notification", "channel"],
		signature:
			"notify(args: { urgency: 'routine' | 'important' | 'urgent'; markdown: string; fold_key?: string; link?: string }): Promise<NoticeReceipt>;",
	},
	execute: (args, ctx) =>
		Effect.gen(function* () {
			const fail = (code: "invalid_arguments" | "unavailable" | "failed", message: string) =>
				new ToolExecutionError({ code, toolName: "notify", message });
			const notice = yield* Schema.decodeUnknownEffect(NotifyArgs)(args).pipe(
				Effect.mapError((error) => fail("invalid_arguments", error.message)),
			);
			const createdMs = yield* input.journal
				.read((tx) => tx.getTask(ctx.taskId)?.created_ms)
				.pipe(Effect.mapError((error) => fail("failed", error.message)));
			const requestId = yield* deriveUuidv7ForCause(
				createdMs ?? 0,
				"hudson/agent-notice/v1",
				input.threadId,
				String(ctx.taskId),
				ctx.callId,
			).pipe(Effect.mapError((error) => fail("failed", error.message)));
			const reply = yield* input.ask("agent.notify", {
				requestId,
				taskId: String(ctx.taskId),
				toolCallId: ctx.callId,
				input: notice,
			});
			const receipt = Option.flatMap(reply, Schema.decodeUnknownOption(Receipt));
			if (Option.isNone(receipt) || receipt.value.result === undefined)
				return yield* fail("unavailable", "The host did not accept the notice.");
			const { noticeId, disposition } = receipt.value.result;
			const outcome =
				disposition === "logged" && notice.urgency !== "routine"
					? "on its way to the owner now"
					: (DISPOSITIONS[disposition] ?? disposition);
			return {
				content: [
					{
						type: "text" as const,
						text: `Notice ${noticeId} ${outcome}.`,
					},
				],
				structured: { noticeId, disposition },
			};
		}),
});

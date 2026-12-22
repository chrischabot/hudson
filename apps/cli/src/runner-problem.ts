import { type RegisteredTool, ToolExecutionError } from "@hudson/agent/types";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const ProblemArgs = Schema.Struct({
	category: Schema.Literals([
		"missing_file",
		"credential",
		"tool_bug",
		"environment",
		"task_ambiguity",
		"other",
	]),
	summary: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(400))),
	tool_name: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(128)))),
	details: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(4_000)))),
	blocking: Schema.optionalKey(Schema.Boolean),
});

export const makeProblemReportTool = (input: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly authorize?: () => Effect.Effect<boolean>;
}): RegisteredTool => ({
	name: "report_problem",
	description:
		"Log a task, tool, credential, or environment problem non-blockingly for harness diagnostics and unattended audit.",
	parameters: {
		type: "object",
		properties: {
			category: {
				type: "string",
				enum: ["missing_file", "credential", "tool_bug", "environment", "task_ambiguity", "other"],
			},
			summary: { type: "string" },
			tool_name: { type: "string" },
			details: { type: "string" },
			blocking: { type: "boolean" },
		},
		required: ["category", "summary"],
		additionalProperties: false,
	},
	policy: {
		namespace: "notify",
		replay: "idempotent",
		readOnly: false,
		untrusted: false,
		deferred: true,
		tags: ["problem", "bug", "friction", "diagnostic", "unattended"],
		signature:
			"report_problem(args: { category: 'missing_file' | 'credential' | 'tool_bug' | 'environment' | 'task_ambiguity' | 'other'; summary: string; tool_name?: string; details?: string; blocking?: boolean }): Promise<ProblemReceipt>;",
	},
	execute: (args, ctx) =>
		Effect.gen(function* () {
			const fail = (code: "denied" | "invalid_arguments" | "failed", message: string) =>
				new ToolExecutionError({ code, toolName: "report_problem", message });
			if (input.authorize && !(yield* input.authorize())) {
				return yield* fail("denied", "Principal authority revoked or unavailable.");
			}
			const activeOk = yield* input.journal
				.read((tx) => {
					const meta = tx.getMeta();
					const taskRow = tx.getTask(ctx.taskId);
					return (
						meta.placement_state === "active" &&
						taskRow !== undefined &&
						taskRow.abort_requested !== 1
					);
				})
				.pipe(Effect.mapError((error) => fail("failed", error.message)));
			if (!activeOk) {
				return yield* fail("denied", "Thread placement or task is no longer active.");
			}
			const report = yield* Schema.decodeUnknownEffect(ProblemArgs)(args, {
				onExcessProperty: "error",
			}).pipe(Effect.mapError((error) => fail("invalid_arguments", error.message)));
			const nowMs = yield* Clock.currentTimeMillis;
			const reportedAtIso = new Date(nowMs).toISOString();
			const payload = {
				v: 1,
				kind: "harness_problem",
				threadId: input.threadId,
				taskId: ctx.taskId,
				callId: ctx.callId,
				category: report.category,
				summary: report.summary,
				...(report.tool_name !== undefined ? { toolName: report.tool_name } : {}),
				...(report.details !== undefined ? { details: report.details } : {}),
				blocking: report.blocking === true,
				reportedAtIso,
			};
			const committed = yield* input.journal
				.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: ctx.conversationId,
							kind: "notice",
							turnId: ctx.taskId,
							byTaskId: ctx.taskId,
							createdMs: nowMs,
							payloadJson: JSON.stringify(payload),
							searchText: `harness_problem:${report.category}:${report.summary}`,
						},
					],
					(applied) => {
						const appended = applied.outcomes.find(
							(o): o is Extract<typeof o, { readonly _tag: "AppendEntry" }> =>
								o._tag === "AppendEntry",
						);
						return appended?.entryId ?? 0;
					},
				)
				.pipe(Effect.mapError((error) => fail("failed", error.message)));
			if (committed._tag === "PartialPrefix") {
				return yield* fail("failed", committed.reason.message);
			}
			const reportId = `prob_${committed.value}`;
			return {
				content: [
					{
						type: "text",
						text: `Recorded problem ${reportId} (${report.category}${report.blocking ? ", blocking" : ""}): ${report.summary}`,
					},
				],
				structured: {
					reportId,
					entryId: committed.value,
					category: report.category,
					blocking: report.blocking === true,
					reportedAtIso,
				},
			};
		}),
});

import type { ToolExecutionContext, ToolExecutionResult } from "@hudson/agent/types";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { RunnerPortContext } from "./context.ts";
import { interactionIdFor } from "./policy-ids.ts";

const text = (limit: number) =>
	Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(limit));
const Proposal = Schema.Struct({
	title: text(160),
	markdown: text(65536),
	summary: Schema.optionalKey(text(2000)),
	assumptions: Schema.optionalKey(Schema.Array(text(2000)).check(Schema.isMaxLength(50))),
	steps: Schema.Array(text(2000)).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});

export const reviewPlan = (
	context: RunnerPortContext,
	args: Record<string, unknown>,
	ctx: ToolExecutionContext,
) =>
	Effect.gen(function* () {
		const error = (code: "unavailable" | "invalid_arguments" | "failed", message: string) =>
			new context.ToolExecutionError({ code, toolName: "submit_plan", message });
		const proposal = yield* Schema.decodeUnknownEffect(Proposal)(args).pipe(
			Effect.mapError((e) => error("invalid_arguments", e.message)),
		);
		const { broker, journal } = context;
		if (!broker)
			return yield* error("unavailable", "The host is offline. Reconnect to request plan review.");
		const interactionId = interactionIdFor(
			broker.threadId,
			`${ctx.taskId}\0${ctx.callId}\0plan_review`,
		);
		if (ctx.resumed) {
			const { resolution, payload } = ctx.resumed;
			if (
				ctx.resumed.interactionId !== interactionId ||
				payload.kind !== "plan_review" ||
				resolution.kind !== "plan_review"
			)
				return yield* error("failed", "This answer belongs to another plan.");
			const feedback = typeof resolution.feedback === "string" ? resolution.feedback : undefined;
			const outcome = resolution.outcome;
			const revision = payload.planRevision;
			if (resolution.planRevision !== revision && outcome !== "declined")
				return yield* error("failed", "The reviewed plan revision has changed.");
			const status =
				outcome === "approve"
					? "approved"
					: outcome === "request_changes"
						? "changes requested"
						: outcome === "reject"
							? "rejected"
							: "declined";
			return {
				content: [
					{
						type: "text",
						text: `Plan revision ${revision} was ${status}.${feedback ? `\n${feedback}` : ""}`,
					},
				],
				structured: {
					interactionId,
					planRevision: revision,
					outcome,
					...(feedback !== undefined ? { feedback } : {}),
				},
			} satisfies ToolExecutionResult;
		}
		const revision = yield* journal
			.read(
				(tx) =>
					(tx.get<{ n: number }>(
						"SELECT COUNT(*) AS n FROM thread_interactions WHERE conversation_id=? AND kind='plan_review' AND id<>?",
						ctx.conversationId,
						interactionId,
					)?.n ?? 0) + 1,
			)
			.pipe(Effect.mapError(() => error("failed", "The previous plan reviews could not be read.")));
		const body = [
			proposal.summary,
			proposal.markdown,
			...(proposal.assumptions?.length
				? ["Assumptions", proposal.assumptions.map((s) => `• ${s}`).join("\n")]
				: []),
			"Steps",
			proposal.steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
		]
			.filter(Boolean)
			.join("\n\n");
		const payload = {
			kind: "plan_review",
			title: proposal.title,
			body,
			urgency: "blocking",
			planRevision: revision,
			plan: { ...proposal, revision },
		};
		const asked = yield* broker.ask("interaction.request", {
			interaction: { id: interactionId, threadId: broker.threadId, status: "open", payload },
		});
		if (Option.isNone(asked))
			return yield* error("unavailable", "The host could not open the plan for review.");
		return {
			content: [{ type: "text", text: "Waiting for plan review." }],
			structured: { interactionId, planRevision: revision, status: "proposed" },
			park: { interactionId, payload },
		} satisfies ToolExecutionResult;
	});

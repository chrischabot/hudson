import { ExecutiveAnswer } from "@hudson/protocol/decisions-executive";
import { OwnerSubmissionRef } from "@hudson/protocol/executive";
import { mintUuidv7 } from "@hudson/shared/identity";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { LocalSspCallHandler } from "./session.ts";

const Hits = Schema.Struct({
	result: Schema.Struct({
		hits: Schema.Array(
			Schema.Struct({
				objective: Schema.optionalKey(Schema.Struct({ payloadDigest: Schema.String })),
				submission: Schema.optionalKey(OwnerSubmissionRef),
			}),
		),
	}),
});
export function awaitSubmission(
	search: Effect.Effect<unknown, HostCallError>,
	payloadDigest: string,
	failure: () => HostCallError,
	spacing: Duration.Input,
	times: number,
) {
	return search.pipe(
		Effect.flatMap(Schema.decodeUnknownEffect(Hits)),
		Effect.flatMap((found) => {
			const ref = found.result.hits.find(
				(h) => h.objective?.payloadDigest === payloadDigest && h.submission,
			)?.submission;
			return ref ? Effect.succeed(ref) : Effect.fail(failure());
		}),
		Effect.retry({ times, schedule: Schedule.spaced(spacing) }),
		Effect.mapError(failure),
	);
}
const Matched = Schema.Struct({
	terms: Schema.Record(Schema.String, Schema.Json),
	objective: Schema.Struct({
		operation: Schema.Literal("decision_answer"),
		target: Schema.String,
		payloadDigest: Schema.String,
	}),
});
export function answerInlineDecision(
	dispatch: LocalSspCallHandler,
	req: Parameters<LocalSspCallHandler>[0],
	requestId: string,
	submitChannel?: (objective: {
		operation: string;
		target: string;
		payloadDigest: string;
	}) => Effect.Effect<Record<string, unknown>, HostCallError>,
) {
	return Effect.gen(function* () {
		const denied = () =>
			new HostCallError({
				code: "forbidden",
				message: "A verified owner and the displayed decision are required.",
			});
		if (!req.isOwnerSocket) return yield* denied();
		const input = yield* Schema.decodeUnknownEffect(ExecutiveAnswer)(req.params, {
			onExcessProperty: "error",
		}).pipe(Effect.mapError(denied));
		if (input.thread !== input.seat.thread) return yield* denied();
		const call = (method: string, params: unknown, id?: string) =>
			Effect.flatMap(id !== undefined ? Effect.succeed(id) : mintUuidv7, (requestId) =>
				dispatch({ ...req, method, params, requestId }),
			);
		const op = (op: string, args: unknown, id?: string) =>
			call("project.op", { projectId: input.scope, op, args }, id);
		const { result: match } = yield* Schema.decodeUnknownEffect(
			Schema.Struct({ result: Schema.Record(Schema.String, Schema.Json) }),
		)(
			yield* op("room_match", { ...input.reply, roomSeat: input.seat, answerRequest: requestId }),
		).pipe(Effect.mapError(denied));
		if (match.kind !== "matched") return match;
		const { terms, objective } = yield* Schema.decodeUnknownEffect(Matched)(match).pipe(
			Effect.mapError(denied),
		);
		const delivery = yield* submitChannel
			? submitChannel(objective)
			: call(
					"thread.submit",
					{
						thread: input.thread,
						text: input.reply.text,
						data: { objective, historyAudience: ["owner"] },
					},
					requestId,
				);
		const ref = yield* awaitSubmission(
			Effect.suspend(() =>
				op("history_search", { threadId: input.thread, query: input.reply.text.slice(0, 256) }),
			),
			objective.payloadDigest,
			() =>
				new HostCallError({
					code: "unavailable",
					message: "Signed answer is awaiting admission.",
				}),
			"40 millis",
			250,
		);
		const answer = (yield* op(
			"decision_answer",
			{ ...terms, owner_submission_ref: ref },
			`answer:${requestId}`,
		)) as { status?: string };
		return {
			...(delivery as Record<string, unknown>),
			submission: ref,
			decision: input.reply.displayed.find((r) => r.id === objective.target),
			kind: answer.status === "applied" ? "answered" : "refresh",
		};
	});
}

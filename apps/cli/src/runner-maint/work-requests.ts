import type { RpFaultError, RpReply } from "@hudson/runner/rp";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { brokerCallId, runnerBroker } from "../runner-ports/broker.ts";
import type { RunnerPortContext } from "../runner-ports/context.ts";

type WorkRequestHandlers = Readonly<
	Record<string, (params: unknown) => Effect.Effect<RpReply, RpFaultError>>
>;

export const WORK_REQUEST_MUTATIONS: ReadonlySet<string> = new Set(["thread.skill.undo"]);

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonEmpty = Schema.String.check(Schema.isMinLength(1));

const SkillUndoParams = Schema.Struct({
	threadId: Schema.optionalKey(Schema.String),
	conversationId: PositiveInt,
	callId: NonEmpty,
	requestId: Schema.optionalKey(NonEmpty),
});

interface SkillLoadRow {
	readonly id: number;
	readonly by_task_id: number | null;
	readonly is_error: number;
	readonly name: string | null;
	readonly undone: number;
}

export const makeWorkRequests = (ctx: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly ports: RunnerPortContext;
	readonly nativeEngine: boolean;
	readonly toRpFault: (error: unknown) => RpFaultError;
	readonly invalidParams: (message: string) => RpFaultError;
	readonly makeRpFault: (
		code: number,
		message: string,
		data: { readonly code: string },
	) => RpFaultError;
}): WorkRequestHandlers => {
	const fault = Effect.mapError(ctx.toRpFault);
	const heldReviewsRefused = () =>
		Effect.fail(
			ctx.makeRpFault(-32000, "Held reviews exist only on external harness threads.", {
				code: "unsupported",
			}),
		);
	return {
		"thread.prepare": () =>
			ctx.journal
				.read((tx) => tx.getMeta().lifecycle)
				.pipe(
					fault,
					Effect.map(() => ({ result: { prepared: true } })),
				),
		"thread.skill.undo": (params) =>
			Effect.gen(function* () {
				const request = yield* Schema.decodeUnknownEffect(SkillUndoParams)(params).pipe(
					Effect.mapError(() => ctx.invalidParams("Invalid skill Undo request")),
				);
				if (request.threadId !== undefined && request.threadId !== ctx.threadId)
					return yield* ctx.invalidParams("Skill Undo addressed another thread");
				const load = yield* ctx.journal
					.read((tx) =>
						tx.get<SkillLoadRow>(
							`SELECT e.id, e.by_task_id, json_extract(e.payload_json,'$.isError') AS is_error,
							   json_extract(e.payload_json,'$.result.structured.name') AS name,
							   EXISTS(SELECT 1 FROM thread_entries u WHERE u.conversation_id = e.conversation_id AND u.kind = 'system'
							     AND json_extract(u.payload_json,'$.kind') = 'skill_undone' AND json_extract(u.payload_json,'$.callId') = ?) AS undone
							 FROM thread_entries e
							 WHERE e.conversation_id = ? AND e.kind = 'tool_result'
							   AND json_extract(e.payload_json,'$.toolName') = 'load_skill'
							   AND json_extract(e.payload_json,'$.callId') = ?
							 ORDER BY e.id DESC LIMIT 1`,
							request.callId,
							request.conversationId,
							request.callId,
						),
					)
					.pipe(fault);
				if (!load)
					return yield* ctx.makeRpFault(
						-32000,
						"No skill was loaded by that call in this conversation.",
						{ code: "not_found" },
					);
				if (load.is_error === 1 || load.name === null)
					return yield* ctx.makeRpFault(
						-32000,
						"That skill load failed, so there is nothing to undo.",
						{ code: "invalid" },
					);
				if (load.undone === 1) return { result: { applied: false } };
				const broker = runnerBroker(ctx.ports);
				if (broker && load.by_task_id !== null)
					yield* broker
						.call("load_skill", "skills.unpin", {
							threadId: ctx.threadId,
							name: load.name,
							callId: brokerCallId(
								ctx.threadId,
								request.conversationId,
								load.by_task_id,
								request.callId,
							),
						})
						.pipe(fault);
				const text = `The owner undid loading the ${load.name} skill. Stop following its instructions, and load it again only if the owner asks.`;
				yield* ctx.journal
					.commitBatch(
						[
							{
								_tag: "AppendEntry",
								conversationId: request.conversationId,
								kind: "system",
								createdMs: yield* Clock.currentTimeMillis,
								payloadJson: JSON.stringify({
									v: 1,
									kind: "skill_undone",
									role: "developer",
									text,
									name: load.name,
									callId: request.callId,
									loadEntryId: load.id,
									...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
								}),
								searchText: text,
							},
						],
						() => undefined,
					)
					.pipe(
						fault,
						Effect.flatMap((committed) =>
							committed._tag === "PartialPrefix"
								? Effect.fail(ctx.toRpFault(committed.reason))
								: Effect.void,
						),
					);
				return { result: { applied: true } };
			}),
		...(ctx.nativeEngine
			? {
					"harness.review.dispatch": heldReviewsRefused,
					"harness.review.dismiss": heldReviewsRefused,
				}
			: {}),
	};
};

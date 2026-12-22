import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import {
	ExecutiveAnswer,
	extractSynchronousSubmitReceipt,
} from "@hudson/protocol/decisions-executive";
import { OwnerSubmissionRef } from "@hudson/protocol/executive";
import { mintUuidv7 } from "@hudson/shared/identity";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import type { LocalSspCallHandler } from "./session.ts";
import type { SspDeps } from "./ssp/context.ts";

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
function awaitSubmission(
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

function lookupPlacedSubmissionReceipt(
	directoryPath: string,
	requestId: string,
): { readonly entryId: number; readonly submissionDigest: string } | undefined {
	const dbPath = join(directoryPath, "thread.sqlite");
	if (!existsSync(dbPath)) return undefined;
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true, create: false });
		const row = db
			.query<{ readonly entryId: number; readonly payloadJson: string }, [string]>(
				`SELECT s.placed_entry_id AS entryId, s.payload_json AS payloadJson
				 FROM thread_submissions s
				 JOIN thread_entries e ON e.id = s.placed_entry_id AND e.conversation_id = s.conversation_id
				 WHERE s.request_id = ? AND s.status IN ('placed', 'settled') AND s.placed_entry_id > 0
				 ORDER BY s.id DESC LIMIT 1`,
			)
			.get(requestId);
		if (!row) return undefined;
		return { entryId: row.entryId, submissionDigest: sha256Hex(row.payloadJson) };
	} catch {
		return undefined;
	} finally {
		db?.close();
	}
}

export function awaitPlacedSubmissionReceipt(
	deps: Pick<SspDeps, "store" | "deliveries" | "rpListener" | "options">,
	input: {
		readonly method: string;
		readonly threadId: string;
		readonly directoryPath: string;
		readonly requestId: string;
		readonly deliveryId: string;
		readonly deliveryState: string;
		readonly nowMs: number;
	},
): Effect.Effect<{ readonly entryId: number; readonly submissionDigest: string } | undefined> {
	return Effect.gen(function* () {
		const hasRunner = deps.rpListener.getConnectionForThread(input.threadId) !== undefined;
		const canDispatch =
			hasRunner ||
			deps.options.autoSpawnRunners !== false ||
			deps.options.onDispatchDelivery !== undefined;
		if (input.method === "thread.submit" && input.deliveryState === "pending" && canDispatch) {
			const dispatchable = yield* deps.store
				.read((tx) => {
					const row = tx.get<{
						readonly project_id: string | null;
						readonly lifecycle: string;
						readonly placement_state: string;
						readonly retry_after_ms: number | null;
					}>(
						"SELECT project_id, lifecycle, placement_state, retry_after_ms FROM threads WHERE thread_id = ?",
						input.threadId,
					);
					if (!row) return false;
					if (
						row.placement_state !== "here" ||
						(row.lifecycle !== "active" &&
							row.lifecycle !== "live" &&
							row.lifecycle !== "parked") ||
						(row.retry_after_ms !== null && row.retry_after_ms > input.nowMs)
					) {
						return false;
					}
					const suspended =
						tx.get<{ readonly cnt: number }>(
							`SELECT COUNT(*) AS cnt FROM suspensions
							 WHERE (scope = 'host' AND target = '*' AND reason <> 'disk_pressure')
								OR (scope = 'thread' AND target = ?)
								OR (? IS NOT NULL AND scope = 'project' AND target = ?)`,
							input.threadId,
							row.project_id,
							row.project_id,
						)?.cnt ?? 0;
					return suspended === 0;
				})
				.pipe(Effect.orElseSucceed(() => false));
			if (dispatchable) {
				yield* deps.deliveries
					.awaitSettled(input.deliveryId, input.threadId, 8_000)
					.pipe(Effect.ignore);
			}
		}
		return lookupPlacedSubmissionReceipt(input.directoryPath, input.requestId);
	});
}

export function resolveInlineSubmissionRef(
	threadId: string,
	delivery: unknown,
	fallbackSearch: Effect.Effect<unknown, HostCallError>,
	payloadDigest: string,
	failure: () => HostCallError,
	spacing: Duration.Input = "40 millis",
	times = 250,
): Effect.Effect<typeof OwnerSubmissionRef.Type, HostCallError> {
	const syncRef = extractSynchronousSubmitReceipt(delivery, threadId);
	if (syncRef !== null) return Effect.succeed(syncRef);
	return awaitSubmission(fallbackSearch, payloadDigest, failure, spacing, times);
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
		const ref = yield* resolveInlineSubmissionRef(
			input.thread,
			delivery,
			Effect.suspend(() =>
				op("history_search", { threadId: input.thread, query: input.reply.text.slice(0, 256) }),
			),
			objective.payloadDigest,
			() =>
				new HostCallError({
					code: "unavailable",
					message: "Signed answer is awaiting admission.",
				}),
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

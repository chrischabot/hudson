import { rpMethodTable } from "@hudson/protocol/rp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { RpCall, RpDaemonDispatcherDeps, RpHandlers } from "./context.ts";

type Method = "changeWatch.register" | "changeWatch.sweep" | "changeWatch.input";

type Watch = {
	readonly conversation_id: number;
	readonly generation: number;
	readonly active: number;
	readonly request_id: string;
	readonly woke_request_id: string | null;
};

const decode = (method: Method, params: unknown) => {
	const descriptor = rpMethodTable[method];
	if (!descriptor) {
		return Effect.fail(
			new HostCallError({ code: "invalid", message: `Unknown RP method: ${method}` }),
		);
	}
	return Schema.decodeUnknownEffect(descriptor.params as Schema.Decoder<unknown, never>)(
		params,
	).pipe(
		Effect.map(
			(value) =>
				value as {
					readonly conversationId: number;
					readonly repositoryId: string;
					readonly number: number;
					readonly requestId: string;
					readonly generation?: number;
					readonly active?: boolean;
					readonly text?: string;
				},
		),
		Effect.mapError((error) => new HostCallError({ code: "invalid", message: error.message })),
	);
};

export const makeChangeWatchHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const fenced = (call: RpCall) =>
		deps.store
			.read((tx) =>
				tx.get<{ readonly placement_epoch: number }>(
					"SELECT t.placement_epoch FROM threads t JOIN runners r ON r.thread_id=t.thread_id WHERE t.thread_id=? AND r.runner_instance_id=? AND r.state='connected' AND t.placement_epoch=? AND t.placement_state='here'",
					call.threadId,
					call.runnerInstanceId,
					call.placementEpoch,
				),
			)
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.flatMap((row) =>
					row
						? Effect.succeed(row.placement_epoch)
						: Effect.fail(
								new HostCallError({
									code: "fenced",
									message: "This runner no longer holds the thread, so the watch was not changed.",
								}),
							),
				),
			);
	const current = (threadId: string, repositoryId: string, number: number) =>
		deps.store
			.read((tx) =>
				tx.get<Watch>(
					"SELECT conversation_id,generation,active,request_id,woke_request_id FROM change_watches WHERE thread_id=? AND repository_id=? AND number=?",
					threadId,
					repositoryId,
					number,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));

	return {
		"changeWatch.register": (call) =>
			Effect.gen(function* () {
				const params = yield* decode("changeWatch.register", call.params);
				yield* fenced(call);
				const active = yield* deps.store
					.write((tx, at) => {
						const row = tx.get<Watch>(
							"SELECT conversation_id,generation,active,request_id,woke_request_id FROM change_watches WHERE thread_id=? AND repository_id=? AND number=?",
							call.threadId,
							params.repositoryId,
							params.number,
						);
						// invariant(rp changeWatch.register): a toggle from an older generation never overrides a newer one, so a replayed enable cannot revive a watch the thread turned off.
						if (
							row &&
							(row.generation > (params.generation ?? 0) || row.request_id === params.requestId)
						)
							return row.active === 1;
						tx.run(
							"INSERT INTO change_watches(thread_id,repository_id,number,conversation_id,generation,active,request_id,swept_ms,woke_request_id,updated_ms) VALUES(?,?,?,?,?,?,?,NULL,NULL,?) ON CONFLICT(thread_id,repository_id,number) DO UPDATE SET conversation_id=excluded.conversation_id,generation=excluded.generation,active=excluded.active,request_id=excluded.request_id,woke_request_id=NULL,updated_ms=excluded.updated_ms",
							call.threadId,
							params.repositoryId,
							params.number,
							params.conversationId,
							params.generation ?? 0,
							params.active === true ? 1 : 0,
							params.requestId,
							at,
						);
						return params.active === true;
					})
					.pipe(Effect.mapError(mapStoreErr));
				return { active };
			}),
		"changeWatch.sweep": (call) =>
			Effect.gen(function* () {
				const params = yield* decode("changeWatch.sweep", call.params);
				yield* fenced(call);
				const active = yield* deps.store
					.write((tx, at) => {
						const changed = tx.run(
							"UPDATE change_watches SET swept_ms=?,updated_ms=? WHERE thread_id=? AND repository_id=? AND number=? AND active=1",
							at,
							at,
							call.threadId,
							params.repositoryId,
							params.number,
						);
						return changed.changes > 0;
					})
					.pipe(Effect.mapError(mapStoreErr));
				return { active };
			}),
		"changeWatch.input": (call) =>
			Effect.gen(function* () {
				const params = yield* decode("changeWatch.input", call.params);
				const epoch = yield* fenced(call);
				const row = yield* current(call.threadId, params.repositoryId, params.number);
				if (!row || (row.active !== 1 && row.woke_request_id !== params.requestId))
					return { active: false };
				yield* deps.deliveries
					.admitWake({
						threadId: call.threadId,
						causeDomain: "change-watch",
						causeParts: [params.repositoryId, String(params.number), params.requestId],
						payload: {
							content: [{ type: "text", text: params.text ?? "" }],
							data: {
								kind: "change_watch",
								repositoryId: params.repositoryId,
								number: params.number,
							},
							uploads: [],
							whenBusy: "followUp",
							conversationId: row.conversation_id,
						},
						placementEpoch: epoch,
					})
					.pipe(Effect.mapError(mapStoreErr));
				yield* deps.store
					.write((tx, at) =>
						tx.run(
							"UPDATE change_watches SET active=0,woke_request_id=?,updated_ms=? WHERE thread_id=? AND repository_id=? AND number=? AND generation=?",
							params.requestId,
							at,
							call.threadId,
							params.repositoryId,
							params.number,
							row.generation,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				deps.onDeliveryAdmitted?.();
				return { active: false };
			}),
	};
};

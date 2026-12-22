import { canonicalJson } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { RunnerWake } from "../runners.ts";
import type { RpDaemonDispatcherDeps, RpHandler, RpHandlers } from "./context.ts";

export const makeRunnerHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => {
	const lastPublishedHeadByThread = new Map<string, number>();
	const runnerSummary: RpHandler = ({ method, params, nowMs, threadId }) =>
		Effect.gen(function* () {
			if (!threadId) {
				return yield* Effect.fail(
					new HostCallError({ code: "invalid", message: `${method} requires threadId` }),
				);
			}
			const summaryObj = asRecord(params.summary ?? params);
			const updated = yield* deps.store
				.write((tx, txNowMs) => {
					const title = typeof summaryObj.title === "string" ? summaryObj.title : null;
					const lastEntryId =
						typeof summaryObj.lastEntryId === "number" &&
						Number.isSafeInteger(summaryObj.lastEntryId)
							? summaryObj.lastEntryId
							: null;
					tx.run(
						`UPDATE threads
								 SET summary_json = ?,
								     title = CASE WHEN title_source = 'none' THEN COALESCE(?, title) ELSE title END,
								     last_entry_id = COALESCE(?, last_entry_id),
								     summary_rev = summary_rev + 1,
								     updated_ms = ?
								 WHERE thread_id = ?`,
						canonicalJson(summaryObj),
						title,
						lastEntryId,
						txNowMs,
						threadId,
					);
					return tx.get<{ readonly summary_rev: number }>(
						"SELECT summary_rev FROM threads WHERE thread_id = ?",
						threadId,
					);
				})
				.pipe(Effect.mapError(mapStoreErr));
			deps.publisher.publish(
				`thread:${threadId}`,
				{ kind: "thread.summary", threadId, summary: summaryObj },
				{ nowMs },
			);
			deps.publisher.publish(
				"host:threads",
				{ kind: "thread.summary", threadId, summaryRev: updated?.summary_rev ?? 1 },
				{ nowMs },
			);
			return { ok: true, threadId, summaryRev: updated?.summary_rev ?? 1 };
		});
	return {
		"runner.heartbeat": ({ params, nowMs, runnerInstanceId }) =>
			Effect.gen(function* () {
				if (runnerInstanceId.length > 0) {
					yield* deps.store
						.write((tx, txNowMs) => {
							tx.run(
								"UPDATE runners SET updated_ms = ? WHERE runner_instance_id = ?",
								txNowMs,
								runnerInstanceId,
							);
							tx.run(
								`INSERT INTO kv(key, value_json, revision, updated_ms)
									 VALUES(?, ?, 1, ?)
									 ON CONFLICT(key) DO UPDATE SET
									   value_json = excluded.value_json,
									   revision = kv.revision + 1,
									   updated_ms = excluded.updated_ms`,
								`runner_heartbeat:${runnerInstanceId}`,
								canonicalJson({ ...params, recordedAtMs: txNowMs }),
								txNowMs,
							);
						})
						.pipe(Effect.mapError(mapStoreErr));
				}
				return { ok: true, recordedAtMs: nowMs };
			}),
		"runner.unloading": ({ params, threadId, runnerInstanceId }) =>
			Effect.gen(function* () {
				if (runnerInstanceId.length > 0) {
					yield* deps.store
						.write((tx, txNowMs) => {
							tx.run(
								"UPDATE runners SET state = 'draining', updated_ms = ? WHERE runner_instance_id = ?",
								txNowMs,
								runnerInstanceId,
							);
							if (threadId.length > 0) {
								tx.run(
									`INSERT INTO kv(key, value_json, revision, updated_ms)
										 VALUES(?, ?, 1, ?)
										 ON CONFLICT(key) DO UPDATE SET
										   value_json = excluded.value_json,
										   revision = kv.revision + 1,
										   updated_ms = excluded.updated_ms`,
									`runner_unloading:${threadId}`,
									canonicalJson({ ...params, runnerInstanceId, updatedAtMs: txNowMs }),
									txNowMs,
								);
							}
						})
						.pipe(Effect.mapError(mapStoreErr));
				}
				return { ok: true };
			}),
		"runner.summary": runnerSummary,
		"runner.wake": ({ params, nowMs, threadId, runnerInstanceId, placementEpoch }) =>
			Effect.gen(function* () {
				if (threadId) {
					const wake = yield* Schema.decodeUnknownEffect(RunnerWake)(params.wake).pipe(
						Effect.mapError(
							() => new HostCallError({ code: "invalid", message: "Invalid runner wake deadline" }),
						),
					);
					yield* deps.store
						.write((tx, at) => {
							const active = tx.get(
								"SELECT 1 FROM threads t JOIN runners r ON r.thread_id=t.thread_id WHERE r.runner_instance_id=? AND r.state='connected' AND r.writer_epoch=t.writer_epoch AND t.placement_epoch=? AND t.placement_state='here'",
								runnerInstanceId,
								placementEpoch,
							);
							if (!active)
								throw new HostCallError({ code: "fenced", message: "Runner wake is stale" });
							tx.run(
								"INSERT INTO runner_deadlines(thread_id,placement_epoch,wake_at_ms) VALUES(?,?,?) ON CONFLICT(thread_id) DO UPDATE SET placement_epoch=excluded.placement_epoch,wake_at_ms=excluded.wake_at_ms",
								threadId,
								placementEpoch,
								wake.active ? (wake.at ?? null) : null,
							);
							tx.run(
								"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_ms=excluded.updated_ms,revision=kv.revision+1",
								`thread_wake:${threadId}`,
								canonicalJson({ ...params, updatedAtMs: at }),
								at,
							);
						})
						.pipe(Effect.mapError(mapStoreErr));
					deps.publisher.publish(
						`thread:${threadId}`,
						{ kind: "runner.wake", threadId, ...params },
						{ nowMs },
					);
					if (!wake.active) {
						deps.onDeliveryAdmitted?.();
					}
				}
				return { ok: true };
			}),
		"runner.update": ({ params, body, nowMs, threadId }) =>
			Effect.sync(() => {
				if (threadId) {
					const convId = typeof params.conversationId === "number" ? params.conversationId : 1;
					const meta = { kind: "runner.update", threadId, conversationId: convId, ...params };
					const payload = body.byteLength > 0 ? body : meta;
					deps.publisher.publish(`conversation:${threadId}:${convId}`, payload, { nowMs });
					deps.publisher.publish(`thread.live:${threadId}`, meta, { nowMs });
					const cursor = asRecord(params.cursor);
					const head =
						typeof cursor.head === "number" && Number.isSafeInteger(cursor.head)
							? cursor.head
							: undefined;
					const prevHead = lastPublishedHeadByThread.get(threadId) ?? -1;
					const headAdvanced = head !== undefined && head > prevHead;
					if (headAdvanced) lastPublishedHeadByThread.set(threadId, head);
					if (params.class !== "live" || headAdvanced) {
						deps.publisher.publish(`thread:${threadId}`, meta, { nowMs });
					}
				}
				return { ok: true };
			}),
		"placement.check": ({ threadId }) =>
			Effect.gen(function* () {
				if (!threadId) {
					return yield* Effect.fail(
						new HostCallError({ code: "invalid", message: "placement.check requires threadId" }),
					);
				}
				const row = yield* deps.store
					.read((tx) => ({
						thread: tx.get<{
							readonly placement_epoch: number;
							readonly placement_state: string;
							readonly host_id: string;
						}>(
							"SELECT placement_epoch, placement_state, host_id FROM threads WHERE thread_id = ?",
							threadId,
						),
						placement: tx.get<{
							readonly placement_epoch: number;
							readonly state: string;
							readonly host_id: string;
						}>(
							"SELECT placement_epoch, state, host_id FROM placements WHERE thread_id = ?",
							threadId,
						),
					}))
					.pipe(Effect.mapError(mapStoreErr));
				if (!row.thread) {
					return yield* Effect.fail(
						new HostCallError({
							code: "unknown_thread",
							message: `Thread ${threadId} not found`,
						}),
					);
				}
				return {
					generation: row.thread.placement_epoch,
					state: row.thread.placement_state,
					...(row.placement !== undefined
						? {
								arbiter: {
									epoch: row.placement.placement_epoch,
									state: row.placement.state,
									hostId: row.placement.host_id,
								},
							}
						: {}),
				};
			}),
	};
};

import { canonicalJson } from "@hudson/protocol/canonical";
import type { HarnessKind } from "@hudson/protocol/harness-models";
import { InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import type { SspParams } from "@hudson/protocol/ssp";
import type { SqlValue } from "@hudson/shared/sql";
import { threadSummaryFromHostRow } from "@hudson/shared/thread-summary";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { resolveHarnessPlacement } from "../environments.ts";
import { HostCallError } from "../errors.ts";
import { admittedHarnesses } from "../harness-auth.ts";
import { awaitPlacedSubmissionReceipt } from "../inline-decisions.ts";
import { refuseToolChange } from "../native-seats.ts";
import { kvPrefixBounds } from "../store.ts";
import { stageThreadUploads } from "./blob.ts";
import {
	contracted,
	ownerOnly,
	type SspDeps,
	type SspHandler,
	type SspHandlers,
} from "./context.ts";
import { placeThread, wakeThreadSandbox } from "./environments.ts";
import { callThreadRunner } from "./runner-call.ts";
import { decodeSspParams } from "./settings.ts";
import { forkThread } from "./thread-fork.ts";
import {
	resolveThreadDirectory,
	transcriptText,
	validateSafeThreadId,
} from "./thread-lifecycle.ts";

declare const PauseReleaseBrand: unique symbol;
type PauseReleaseWitness = {
	readonly [PauseReleaseBrand]: true;
	readonly threadId: string;
	readonly placementEpoch: number;
	readonly hostStopEpoch: number;
	readonly threadStopEpoch: number;
};

const LIFTABLE_THREAD_SUSPENSIONS = new Set(["suspended", "crash_loop", "user"]);

export const makeThreadHandlers = (deps: SspDeps): SspHandlers => {
	const {
		deliveries,
		identity,
		inference,
		layout,
		options,
		publisher,
		removal,
		rpListener,
		runners,
		store,
		triggerDeliveryWake,
	} = deps;
	const summarize = (where: string, order: string, limit: number, ...binds: SqlValue[]) =>
		store
			.read((tx) => {
				const rows = tx.all<Record<string, unknown>>(
					`SELECT *, updated_ms / 60000 AS sort_minute FROM threads WHERE lifecycle != 'deleted' AND ${where} ORDER BY ${order} LIMIT ?`,
					...binds,
					limit + 1,
				);
				const page = rows.slice(0, limit);
				const interactions =
					page.length > 0
						? tx.all<{ readonly key: string; readonly value_json: string }>(
								"SELECT key, value_json FROM kv WHERE key IN (SELECT 'interactions:' || value FROM json_each(?))",
								JSON.stringify(page.map((row) => String(row.thread_id))),
							)
						: [];
				return { rows, page, interactions };
			})
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.map(({ rows, page, interactions }) => {
					const open = new Map<string, unknown[]>();
					for (const { key, value_json } of interactions)
						open.set(
							key.slice("interactions:".length),
							Object.values(asRecord(JSON.parse(value_json))).filter(
								(record) => asRecord(record).status === "open",
							),
						);
					return {
						more: rows.length > limit,
						last: page.at(-1),
						threads: page.flatMap(
							(row) =>
								threadSummaryFromHostRow(row, identity.hostId, open.get(String(row.thread_id))) ??
								[],
						),
					};
				}),
			);
	const threadList: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const {
				limit = 100,
				lifecycle,
				projectId,
			} = (yield* decodeSspParams("thread.list", params)) as {
				limit?: number;
				lifecycle?: string;
				projectId?: string;
			};
			const { threads } = yield* summarize(
				"(? IS NULL OR project_id = ?) AND (? IS NULL OR lifecycle = ?)",
				"pinned DESC, updated_ms DESC",
				Math.min(500, limit),
				projectId ?? null,
				projectId ?? null,
				lifecycle ?? null,
				lifecycle ?? null,
			);
			return { threads, nextCursor: null };
		});
	const directoryPage: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const { limit = 50, before } = (yield* decodeSspParams("directory.page", params)) as {
				limit?: number;
				before?: { sortMinute: number; threadId: string };
			};
			const page = yield* summarize(
				"(? IS NULL OR updated_ms / 60000 < ? OR (updated_ms / 60000 = ? AND thread_id < ?))",
				"sort_minute DESC, thread_id DESC",
				limit,
				before?.sortMinute ?? null,
				before?.sortMinute ?? null,
				before?.sortMinute ?? null,
				before?.threadId ?? null,
			);
			const remaining = page.more
				? yield* store
						.read(
							(tx) =>
								tx.get<{ readonly n: number }>(
									"SELECT COUNT(*) AS n FROM threads WHERE lifecycle != 'deleted' AND (updated_ms / 60000 < ? OR (updated_ms / 60000 = ? AND thread_id < ?))",
									Number(page.last?.sort_minute),
									Number(page.last?.sort_minute),
									String(page.last?.thread_id),
								)?.n ?? 0,
						)
						.pipe(Effect.mapError(mapStoreErr))
				: 0;
			return {
				threads: page.threads,
				remaining,
				...(page.more && page.last
					? {
							before: {
								sortMinute: Number(page.last.sort_minute),
								threadId: String(page.last.thread_id),
							},
						}
					: {}),
			};
		});
	const threadCreate: SspHandler = contracted(({ req, params, nowMs, reqId }) =>
		Effect.gen(function* () {
			const create = params as SspParams<"thread.create">;
			const threadId = create.threadId ?? `thr_${generateDaemonUlid(nowMs)}`;
			const kind = create.kind ?? "direct";
			const role = create.role ?? "assistant";
			const requestedHarness: HarnessKind = create.harness ?? "native";
			const placementRole =
				kind === "chief"
					? "chief"
					: kind === "project"
						? "manager"
						: kind === "errand"
							? "errand"
							: "direct";
			let externalBinary: string | undefined;
			if (requestedHarness !== "native") {
				const admitted =
					requestedHarness === "codex" &&
					create.inferenceProfileId !== undefined &&
					(yield* inference.hasSubscription(InferenceProfileId.make(create.inferenceProfileId)));
				const placement = yield* resolveHarnessPlacement({
					requested: requestedHarness,
					role: placementRole,
					discovered: yield* admittedHarnesses(options.harnessDiscoveryOptions, admitted),
				});
				externalBinary = placement.executablePath ?? undefined;
			}
			const title = create.title ?? "";
			const accountId = create.accountId ?? null;
			const projectId = create.projectId ?? null;
			const staffId = create.staffId ?? null;
			const modelId = create.modelId ?? null;
			const { dirPath, threadsRoot } = yield* resolveThreadDirectory(
				layout.threadsDir,
				threadId,
				params.directoryPath,
				req.isOwnerSocket,
			);
			const placed = yield* placeThread(deps, {
				threadId,
				params,
				directory: dirPath,
				requestId: reqId,
			});
			if (placed.kind === "remote") return placed.result;
			yield* Effect.try({
				try: () => ensurePrivateDirectorySync(dirPath, { recursive: true, stopAt: threadsRoot }),
				catch: (error) =>
					new HostCallError({
						code: "invalid",
						message: error instanceof Error ? error.message : String(error),
					}),
			});
			const created = yield* store
				.write(
					(tx, txNowMs) => {
						tx.run(
							`INSERT INTO threads (thread_id, account_id, project_id, staff_id, kind, lifecycle, title, title_source, role, harness, model_id, directory_path, placement_state, placement_epoch, writer_epoch, host_id, moved_to_host_id, active_conversation_id, last_entry_id, pinned, pin_order_key, summary_rev, published_rev, interactive_score, crash_count, crash_window_start_ms, retry_after_ms, summary_json, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?, 'live', ?, ?, ?, ?, ?, ?, 'here', 1, 0, ?, NULL, 1, 0, 0, NULL, 1, 0, 0, 0, NULL, NULL, '{}', ?, ?)`,
							threadId,
							accountId,
							projectId,
							staffId,
							kind,
							title,
							title.length > 0 ? "user" : "none",
							role,
							requestedHarness,
							modelId,
							dirPath,
							identity.hostId,
							txNowMs,
							txNowMs,
						);
						tx.run(
							`INSERT INTO placements (
													thread_id, account_id, host_id, placement_epoch, writer_epoch,
													state, migration_id, peer_host_id, snapshot_digest, deadline_ms,
													arbiter_json, updated_ms
												) VALUES (?, ?, ?, 1, 0, 'settled', NULL, NULL, NULL, NULL, '{}', ?)`,
							threadId,
							accountId,
							identity.hostId,
							txNowMs,
						);
						const resolvedProfileId =
							create.inferenceProfileId !== undefined
								? create.inferenceProfileId
								: tx.get<{ id: string | null }>(
										`SELECT json_extract(p.value_json,'$.profileId') AS id
										 FROM kv p
										 LEFT JOIN kv s ON s.key = 'inference_profile_settings:' || json_extract(p.value_json,'$.profileId')
										 WHERE p.key >= ? AND p.key < ?
										   AND json_extract(p.value_json,'$.connection') = 'connected'
										   AND json_extract(p.value_json,'$.planUsage') = 'enabled'
										 ORDER BY CASE WHEN json_extract(s.value_json,'$.defaultProfile') = 1 THEN 0 ELSE 1 END, p.updated_ms DESC
										 LIMIT 1`,
										...kvPrefixBounds("inference_profile:"),
									)?.id;
						tx.run(
							"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?)",
							`runner_launch:${threadId}`,
							JSON.stringify({
								initialize: { kind, role, title, accountId, projectId, staffId },
								...(externalBinary ? { externalBinary } : {}),
								...(placed.toolsRoute ? { toolsRoute: placed.toolsRoute } : {}),
								...(create.harnessProfileId !== undefined
									? { harnessProfileId: create.harnessProfileId }
									: {}),
								...(typeof resolvedProfileId === "string" ? { profileId: resolvedProfileId } : {}),
							}),
							txNowMs,
						);
						return tx.get<Record<string, unknown>>(
							"SELECT * FROM threads WHERE thread_id = ?",
							threadId,
						);
					},
					{ priority: "priority" },
				)
				.pipe(Effect.mapError(mapStoreErr));
			publisher.publish(
				"host:threads",
				{ kind: "thread.created", threadId, thread: created },
				{ nowMs },
			);
			return { threadId, hostId: identity.hostId, placementEpoch: 1, thread: created };
		}),
	);
	const admitThreadInput: SspHandler = ({ req, params, nowMs, reqId }) =>
		Effect.gen(function* () {
			const threadId = String(params.thread ?? params.threadId ?? "");
			if (!threadId)
				return yield* Effect.fail(
					new HostCallError({ code: "invalid", message: `${req.method} requires threadId` }),
				);
			const threadRow = yield* store
				.read((tx) =>
					tx.get<{ readonly placement_epoch: number; readonly directory_path: string }>(
						"SELECT placement_epoch, directory_path FROM threads WHERE thread_id = ?",
						threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (!threadRow) {
				return yield* Effect.fail(
					new HostCallError({
						code: "unknown_thread",
						message: `Thread ${threadId} not found`,
					}),
				);
			}
			yield* wakeThreadSandbox(deps, threadId);
			const uploads = yield* stageThreadUploads(deps, threadRow.directory_path, params.attachments);
			const whenBusy =
				req.method === "thread.steer"
					? "steer"
					: req.method === "thread.followUp"
						? "followUp"
						: params.whenBusy === "steer"
							? "steer"
							: "followUp";
			const admitted = yield* deliveries
				.admit({
					threadId,
					requestId: reqId,
					kind: req.method === "message.deliver" ? "message" : "input",
					sender: {
						type: "device",
						id: identity.principalId,
						...(req.isOwnerSocket ? { localOwner: true } : {}),
					},
					payload: {
						content: Array.isArray(params.content)
							? params.content
							: typeof params.text === "string"
								? [{ type: "text", text: params.text }]
								: [],
						data: {
							...asRecord(params.data),
							settlementReceipt: params.receipt === "settled",
						},
						uploads,
						whenBusy,
						...(typeof params.conversationId === "number"
							? { conversationId: params.conversationId }
							: {}),
					},
					placementEpoch: threadRow.placement_epoch,
					interactive: true,
				})
				.pipe(Effect.mapError(mapStoreErr));
			triggerDeliveryWake();
			publisher.publish(
				`thread:${threadId}`,
				{
					kind: "delivery.admitted",
					threadId,
					deliveryId: admitted.delivery.delivery_id,
					requestId: reqId,
					duplicate: admitted.duplicate,
				},
				{ nowMs },
			);
			const placed = yield* awaitPlacedSubmissionReceipt(deps, {
				method: req.method,
				threadId,
				directoryPath: threadRow.directory_path,
				requestId: reqId,
				deliveryId: admitted.delivery.delivery_id,
				deliveryState: admitted.delivery.state,
				nowMs,
			});
			return {
				threadId,
				deliveryId: admitted.delivery.delivery_id,
				submissionId: admitted.delivery.delivery_id,
				duplicate: admitted.duplicate,
				state: placed !== undefined ? "settled" : admitted.delivery.state,
				...(placed !== undefined ? placed : {}),
			};
		});
	const threadSubmit = contracted(admitThreadInput);
	const relay =
		(method: string, threadKey = "threadId"): SspHandler =>
		({ params, reqId }) =>
			callThreadRunner(deps, String(params[threadKey] ?? ""), method, {
				...params,
				requestId: reqId,
			});
	const continueThread = (
		call: Parameters<SspHandler>[0],
		threadId: string,
		emptyResult: boolean,
	) =>
		Effect.gen(function* () {
			const preflight = yield* store
				.read((tx) => {
					const row = tx.get<{
						readonly placement_state: string;
						readonly placement_epoch: number;
						readonly project_id: string | null;
						readonly lifecycle: string;
					}>(
						"SELECT placement_state, placement_epoch, project_id, lifecycle FROM threads WHERE thread_id = ?",
						threadId,
					);
					if (!row || row.lifecycle === "deleted" || row.placement_state !== "here") {
						return {
							ok: false as const,
							code: "unknown_thread" as const,
							message: "Thread is unavailable here",
						};
					}
					const threadSuspensions = tx
						.all<{ readonly reason: string }>(
							"SELECT reason FROM suspensions WHERE scope = 'thread' AND target = ?",
							threadId,
						)
						.map((r) => r.reason);
					if (threadSuspensions.includes("damaged")) {
						return {
							ok: false as const,
							code: "fenced" as const,
							message: "Thread is quarantined (damaged)",
						};
					}
					if (
						tx.get(
							"SELECT 1 FROM suspensions WHERE scope = 'host' AND target = '*' AND reason <> 'disk_pressure' LIMIT 1",
						) ||
						(row.project_id !== null &&
							tx.get(
								"SELECT 1 FROM suspensions WHERE scope = 'project' AND target = ? LIMIT 1",
								row.project_id,
							))
					) {
						return {
							ok: false as const,
							code: "fenced" as const,
							message: "Host or project is suspended",
						};
					}
					const nonLiftable = threadSuspensions.filter((r) => !LIFTABLE_THREAD_SUSPENSIONS.has(r));
					if (nonLiftable.length > 0 && nonLiftable.length === threadSuspensions.length) {
						return {
							ok: false as const,
							code: "fenced" as const,
							message: `Thread is suspended (${nonLiftable[0]})`,
						};
					}
					const hostStopEpoch =
						tx.get<{ readonly revision: number }>(
							"SELECT revision FROM kv WHERE key = 'host:stop_epoch'",
						)?.revision ?? 0;
					const threadStopEpoch =
						tx.get<{ readonly revision: number }>(
							"SELECT revision FROM kv WHERE key = ?",
							`thread_stop_epoch:${threadId}`,
						)?.revision ?? 0;
					return {
						ok: true as const,
						placementEpoch: row.placement_epoch,
						hostStopEpoch,
						threadStopEpoch,
					};
				})
				.pipe(Effect.mapError(mapStoreErr));
			if (!preflight.ok) {
				return yield* Effect.fail(
					new HostCallError({ code: preflight.code, message: preflight.message }),
				);
			}
			const runnerResult = yield* callThreadRunner(deps, threadId, "thread.continue", {
				requestId: call.reqId,
			});
			const witness = {
				threadId,
				placementEpoch: preflight.placementEpoch,
				hostStopEpoch: preflight.hostStopEpoch,
				threadStopEpoch: preflight.threadStopEpoch,
			} as PauseReleaseWitness;
			const releasedDeliveries = yield* store
				.write((tx, txNowMs) => {
					const row = tx.get<{
						readonly placement_state: string;
						readonly placement_epoch: number;
						readonly project_id: string | null;
						readonly lifecycle: string;
					}>(
						"SELECT placement_state, placement_epoch, project_id, lifecycle FROM threads WHERE thread_id = ?",
						witness.threadId,
					);
					if (
						!row ||
						row.lifecycle === "deleted" ||
						row.placement_state !== "here" ||
						row.placement_epoch !== witness.placementEpoch
					) {
						throw new HostCallError({
							code: "stale_owner",
							message: "Thread placement changed during thread.continue",
						});
					}
					const liveHostEpoch =
						tx.get<{ readonly revision: number }>(
							"SELECT revision FROM kv WHERE key = 'host:stop_epoch'",
						)?.revision ?? 0;
					const liveThreadEpoch =
						tx.get<{ readonly revision: number }>(
							"SELECT revision FROM kv WHERE key = ?",
							`thread_stop_epoch:${witness.threadId}`,
						)?.revision ?? 0;
					if (
						liveHostEpoch !== witness.hostStopEpoch ||
						liveThreadEpoch !== witness.threadStopEpoch
					) {
						throw new HostCallError({
							code: "fenced",
							message: "Stop epoch superseded during thread.continue",
						});
					}
					if (
						tx.get(
							"SELECT 1 FROM suspensions WHERE scope = 'thread' AND target = ? AND reason = 'damaged' LIMIT 1",
							witness.threadId,
						) ||
						tx.get(
							"SELECT 1 FROM suspensions WHERE scope = 'host' AND target = '*' AND reason <> 'disk_pressure' LIMIT 1",
						) ||
						(row.project_id !== null &&
							tx.get(
								"SELECT 1 FROM suspensions WHERE scope = 'project' AND target = ? LIMIT 1",
								row.project_id,
							))
					) {
						throw new HostCallError({
							code: "fenced",
							message: "Suspension active during thread.continue",
						});
					}
					tx.run(
						"DELETE FROM suspensions WHERE scope = 'thread' AND target = ? AND reason IN ('suspended', 'crash_loop', 'user')",
						witness.threadId,
					);
					tx.run(
						"UPDATE threads SET retry_after_ms = NULL, crash_count = 0, summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ?",
						txNowMs,
						witness.threadId,
					);
					const remainingPause = tx.get(
						"SELECT 1 FROM suspensions WHERE scope = 'thread' AND target = ? LIMIT 1",
						witness.threadId,
					);
					if (remainingPause) return 0;
					return tx.run(
						"UPDATE deliveries SET state = 'pending', hold_reason = NULL, updated_ms = ? WHERE thread_id = ? AND state = 'held' AND hold_reason = 'suspended'",
						txNowMs,
						witness.threadId,
					).changes;
				})
				.pipe(
					Effect.catchTag("HostStoreError", (err) =>
						Effect.fail(err.cause instanceof HostCallError ? err.cause : mapStoreErr(err)),
					),
				);
			if (releasedDeliveries > 0) triggerDeliveryWake();
			return emptyResult ? {} : runnerResult;
		});
	const threadContinue: SspHandler = contracted((call) =>
		continueThread(call, String((call.params as SspParams<"thread.continue">).thread), false),
	);
	const threadResume: SspHandler = contracted((call) =>
		continueThread(call, String((call.params as SspParams<"thread.resume">).threadId), true),
	);
	const threadArchive: SspHandler = contracted(({ req, params, nowMs }) =>
		Effect.gen(function* () {
			const { threadId } = params as SspParams<"thread.archive">;
			const nextLifecycle = req.method === "thread.archive" ? "archived" : "live";
			const changed = yield* store
				.write((tx, txNowMs) => {
					const res = tx.run(
						"UPDATE threads SET lifecycle = ?, summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ?",
						nextLifecycle,
						txNowMs,
						threadId,
					);
					return res.changes > 0;
				})
				.pipe(Effect.mapError(mapStoreErr));
			if (!changed) {
				return yield* Effect.fail(
					new HostCallError({
						code: "unknown_thread",
						message: `Thread ${threadId} not found`,
					}),
				);
			}
			publisher.publish(
				"host:threads",
				{ kind: req.method, threadId, lifecycle: nextLifecycle },
				{ nowMs },
			);
			return { threadId, lifecycle: nextLifecycle };
		}),
	);
	const threadQueueCancel: SspHandler = contracted(({ params }) =>
		Effect.gen(function* () {
			const { threadId, targetRequestId, reason } = params as SspParams<"thread.queue.cancel">;
			const withdrawn = yield* deliveries
				.withdraw({
					threadId,
					requestId: targetRequestId,
					...(reason !== undefined ? { reason } : {}),
				})
				.pipe(Effect.mapError(mapStoreErr));
			return { threadId, requestId: targetRequestId, withdrawn };
		}),
	);
	const threadWithdraw: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const threadId = String(params.thread ?? "");
			const submission = String(params.submission ?? "");
			const delivery = yield* store
				.read((tx) =>
					tx.get<{ request_id: string; state: string }>(
						"SELECT request_id, state FROM deliveries WHERE thread_id = ? AND (delivery_id = ? OR request_id = ?)",
						threadId,
						submission,
						submission,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (!delivery)
				return yield* new HostCallError({
					code: "not_found",
					message: `Submission ${submission} is not on this thread`,
				});
			const withdrawn = yield* deliveries
				.withdraw({ threadId, requestId: delivery.request_id, reason: "withdrawn" })
				.pipe(Effect.mapError(mapStoreErr));
			if (withdrawn) return { status: "withdrawn" };
			return yield* callThreadRunner(deps, threadId, "thread.withdraw", {
				thread: threadId,
				submission: delivery.request_id,
			});
		});
	const threadFork: SspHandler = ({ params, nowMs, reqId }) =>
		forkThread(deps, {
			sourceThreadId: String(params.threadId ?? ""),
			atEntryId: params.atEntryId,
			title: params.title,
			workspace: params.workspace,
			nowMs,
			reqId,
		});
	const threadTitleRegenerate: SspHandler = ({ params, reqId }) =>
		Effect.gen(function* () {
			const threadId = String(params.threadId ?? "");
			const page = asRecord(
				yield* callThreadRunner(deps, threadId, "thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
					limit: 50,
				}),
			);
			const entries = (Array.isArray(page.entries) ? page.entries : []) as {
				kind?: string;
				payload?: unknown;
			}[];
			const firstInput = transcriptText(entries.find((e) => e.kind === "user")?.payload);
			const lastAnswer = transcriptText(entries.findLast((e) => e.kind === "assistant")?.payload);
			if (!firstInput)
				return yield* new HostCallError({
					code: "invalid",
					message: "The thread has no message to title yet",
				});
			const profile = yield* store
				.read(
					(tx) =>
						tx.get<{ profile: string | null }>(
							"SELECT json_extract(value_json, '$.profileId') AS profile FROM kv WHERE key = ?",
							`runner_launch:${threadId}`,
						)?.profile ?? undefined,
				)
				.pipe(Effect.mapError(mapStoreErr));
			const title = yield* inference
				.title({
					threadId: Schema.decodeUnknownSync(ThreadId)(threadId),
					...(profile ? { profileId: profile } : {}),
					firstInput: firstInput.slice(0, 2_000),
					firstAnswer: lastAnswer.slice(0, 2_000),
				})
				.pipe(
					Effect.mapError(
						(error) => new HostCallError({ code: "unavailable", message: error.message }),
					),
				);
			if (title.length === 0)
				return yield* new HostCallError({
					code: "unavailable",
					message: "Title generation returned nothing",
				});
			yield* store
				.write((tx, txNowMs) =>
					tx.run(
						"UPDATE threads SET title = ?, title_source = 'generated', summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ?",
						title,
						txNowMs,
						threadId,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			publisher.publish("host:threads", { kind: "thread.renamed", threadId, title }, {});
			return { task: reqId, title };
		});
	const threadConfigure: SspHandler = ({ req, params, reqId }) =>
		Effect.gen(function* () {
			const threadId = String(params.threadId ?? "");
			const model = typeof params.model === "string" ? params.model : null;
			const effort = typeof params.effort === "string" ? params.effort : null;
			const harness = typeof params.harness === "string" ? params.harness : null;
			const profileId = Schema.is(InferenceProfileId)(params.profileId) ? params.profileId : null;
			const rawCodemode = params.codemode as { readonly enabled?: unknown } | undefined;
			const codemodeEnabled =
				typeof rawCodemode?.enabled === "boolean" ? rawCodemode.enabled : null;
			if (harness !== null)
				yield* store
					.read((tx) => refuseToolChange(tx, threadId, harness))
					.pipe(Effect.mapError(mapStoreErr));
			let externalBinary: string | null = null;
			if (harness !== null && harness !== "native") {
				const broker =
					harness === "codex" &&
					Schema.is(InferenceProfileId)(params.profileId) &&
					(yield* inference.hasSubscription(params.profileId));
				const placement = yield* resolveHarnessPlacement({
					requested: harness as HarnessKind,
					role: "direct",
					discovered: yield* admittedHarnesses(options.harnessDiscoveryOptions, broker),
				});
				externalBinary = placement.executablePath;
			}
			const changed = yield* store
				.write((tx, txNowMs) => {
					const res = tx.run(
						"UPDATE threads SET model_id = COALESCE(?, model_id), harness = COALESCE(?, harness), summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ?",
						model,
						harness,
						txNowMs,
						threadId,
					);
					if (res.changes > 0) {
						const launch = tx.get<{ value_json: string }>(
							"SELECT value_json FROM kv WHERE key = ?",
							`runner_launch:${threadId}`,
						);
						const prior: Record<string, unknown> = launch ? JSON.parse(launch.value_json) : {};
						const { agent: _agent, externalBinary: _binary, ...kept } = prior;
						tx.run(
							"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms",
							`runner_launch:${threadId}`,
							JSON.stringify({
								...(harness === null ? prior : kept),
								...(effort !== null ? { thinkingLevel: effort } : {}),
								...(profileId !== null ? { profileId } : {}),
								...(codemodeEnabled !== null ? { codemodeEnabled } : {}),
								...(harness !== null && externalBinary ? { externalBinary } : {}),
							}),
							txNowMs,
						);
					}
					return res.changes > 0;
				})
				.pipe(Effect.mapError(mapStoreErr));
			if (!changed)
				return yield* new HostCallError({
					code: "unknown_thread",
					message: `Thread ${threadId} not found`,
				});
			if (harness !== null) {
				const live = rpListener.getConnectionForThread(threadId);
				if (live)
					yield* live
						.call("runner.unload", { requestId: reqId, reason: "harness_switch" })
						.pipe(Effect.ignore);
				return { appliesAt: "next_load" };
			}
			const conn = rpListener.getConnectionForThread(threadId);
			if (!conn) return { appliesAt: harness || profileId ? "next_load" : "next_turn" };
			const { profileId: _profile, ...forwarded } = params;
			return (yield* conn.call(
				req.method === "thread.setInference" ? "thread.configure" : req.method,
				{
					...forwarded,
					requestId: reqId,
				},
			)).result;
		});
	const threadEntries: SspHandler = ({ params }) =>
		callThreadRunner(deps, String(params.thread), "thread.entries", params);
	return {
		"thread.entries": ownerOnly(contracted(threadEntries)),
		"thread.list": threadList,
		"directory.page": directoryPage,
		"thread.get": contracted(({ params }) =>
			Effect.gen(function* () {
				const { threadId } = params as SspParams<"thread.get">;
				const data = yield* store
					.read((tx) => ({
						thread: tx.get<Record<string, unknown>>(
							"SELECT * FROM threads WHERE thread_id = ?",
							threadId,
						),
						placement: tx.get<Record<string, unknown>>(
							"SELECT * FROM placements WHERE thread_id = ?",
							threadId,
						),
						pendingCount:
							tx.get<{ readonly c: number }>(
								"SELECT COUNT(*) AS c FROM deliveries WHERE thread_id = ? AND state IN ('pending', 'handed')",
								threadId,
							)?.c ?? 0,
						recovery: tx.get<{ readonly value_json: string }>(
							"SELECT value_json FROM kv WHERE key = ?",
							`recovery_receipt:${threadId}`,
						)?.value_json,
					}))
					.pipe(Effect.mapError(mapStoreErr));
				if (!data.thread) {
					return yield* Effect.fail(
						new HostCallError({
							code: "unknown_thread",
							message: `Thread ${threadId} not found`,
						}),
					);
				}
				const activeRunner = yield* runners
					.getActiveRunner(threadId)
					.pipe(Effect.mapError(mapStoreErr));
				return {
					thread: data.thread,
					placement: data.placement ?? null,
					activeRunner: activeRunner ?? null,
					pendingCount: data.pendingCount,
					recovery: data.recovery === undefined ? null : JSON.parse(data.recovery),
				};
			}),
		),
		"thread.create": threadCreate,
		"harness.thread.create": threadCreate,
		"thread.submit": threadSubmit,
		"thread.send": threadSubmit,
		"thread.steer": threadSubmit,
		"thread.followUp": threadSubmit,
		"message.deliver": admitThreadInput,
		"thread.interrupt": ({ params, reqId }) =>
			Effect.gen(function* () {
				const { thread: threadId, queue } = (yield* decodeSspParams(
					"thread.interrupt",
					params,
				)) as { thread: string; queue: "keep" | "withdraw" };
				const threadRow = yield* store
					.read((tx) =>
						tx.get<{ readonly placement_epoch: number }>(
							"SELECT placement_epoch FROM threads WHERE thread_id = ?",
							threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!threadRow)
					return yield* Effect.fail(
						new HostCallError({ code: "unknown_thread", message: `Thread ${threadId} not found` }),
					);
				const admitted = yield* deliveries
					.admit({
						threadId,
						requestId: reqId,
						kind: "abort",
						sender: { type: "device", id: identity.principalId },
						payload: { by: { type: "device", id: identity.principalId }, queue },
						placementEpoch: threadRow.placement_epoch,
						interactive: true,
					})
					.pipe(Effect.mapError(mapStoreErr));
				triggerDeliveryWake();
				return { status: "queued", deliveryId: admitted.delivery.delivery_id };
			}),
		"thread.continue": threadContinue,
		"thread.resume": threadResume,
		"thread.archive": threadArchive,
		"thread.unarchive": threadArchive,
		"thread.delete": ({ params, nowMs, reqId }) =>
			Effect.gen(function* () {
				const threadId = yield* validateSafeThreadId(params.threadId);
				if (
					params.placementEpoch !== undefined &&
					(typeof params.placementEpoch !== "number" ||
						!Number.isSafeInteger(params.placementEpoch) ||
						params.placementEpoch < 0)
				)
					return yield* Effect.fail(
						new HostCallError({ code: "invalid", message: "Invalid placementEpoch" }),
					);
				const threadRow = yield* store
					.read((tx) =>
						tx.get<{ readonly placement_epoch: number }>(
							"SELECT placement_epoch FROM threads WHERE thread_id = ?",
							threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!threadRow)
					return yield* Effect.fail(
						new HostCallError({ code: "unknown_thread", message: `Thread ${threadId} not found` }),
					);
				const expectedPlacementEpoch =
					typeof params.placementEpoch === "number"
						? params.placementEpoch
						: threadRow.placement_epoch;
				const receipt = yield* removal.deleteThread({
					requestId: reqId,
					threadId,
					expectedPlacementEpoch,
					drainWriter: () =>
						runners
							.fenceThread(threadId, Number.MAX_SAFE_INTEGER)
							.pipe(Effect.mapError(mapStoreErr)),
					publishTombstone: (tid, epoch) =>
						Effect.sync(() =>
							publisher.publish(
								"host:threads",
								{ kind: "thread.deleted", threadId: tid, placementEpoch: epoch },
								{ nowMs },
							),
						),
				});
				return { task: reqId, ...receipt };
			}),
		"thread.pin": contracted(({ params, nowMs }) =>
			Effect.gen(function* () {
				const { threadId, pinned, pinOrderKey: requestedKey } = params as SspParams<"thread.pin">;
				const pinOrderKey = requestedKey ?? (pinned ? String(nowMs) : null);
				const changed = yield* store
					.write(
						(tx, txNowMs) =>
							tx.run(
								"UPDATE threads SET pinned = ?, pin_order_key = ?, summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ?",
								pinned ? 1 : 0,
								pinOrderKey,
								txNowMs,
								threadId,
							).changes > 0,
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!changed)
					return yield* Effect.fail(
						new HostCallError({ code: "unknown_thread", message: `Thread ${threadId} not found` }),
					);
				publisher.publish(
					"host:threads",
					{ kind: "thread.pinned", threadId, pinned, pinOrderKey },
					{ nowMs },
				);
				return { threadId, pinned, pinOrderKey };
			}),
		),
		"thread.rename": contracted(({ params, nowMs }) =>
			Effect.gen(function* () {
				const { threadId, title } = params as SspParams<"thread.rename">;
				const changed = yield* store
					.write(
						(tx, txNowMs) =>
							tx.run(
								"UPDATE threads SET title = ?, title_source = 'user', summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ?",
								title,
								txNowMs,
								threadId,
							).changes > 0,
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!changed)
					return yield* Effect.fail(
						new HostCallError({ code: "unknown_thread", message: `Thread ${threadId} not found` }),
					);
				publisher.publish("host:threads", { kind: "thread.renamed", threadId, title }, { nowMs });
				return { threadId, title };
			}),
		),
		"thread.visit": ({ params, nowMs }) =>
			Effect.gen(function* () {
				const threadId = String(params.threadId ?? "");
				if (!threadId)
					return yield* Effect.fail(
						new HostCallError({ code: "invalid", message: "thread.visit requires threadId" }),
					);
				const visitedAtMs =
					typeof params.at === "number" && Number.isSafeInteger(params.at) ? params.at : nowMs;
				yield* store
					.write((tx, txNowMs) => {
						const row = tx.get<{ readonly summary_json: string }>(
							"SELECT summary_json FROM threads WHERE thread_id = ?",
							threadId,
						);
						if (!row) return;
						let parsed: Record<string, unknown> = {};
						try {
							parsed = asRecord(JSON.parse(row.summary_json));
						} catch {}
						parsed.lastVisitedMs = visitedAtMs;
						tx.run(
							"UPDATE threads SET summary_json = ?, updated_ms = ? WHERE thread_id = ?",
							canonicalJson(parsed),
							txNowMs,
							threadId,
						);
					})
					.pipe(Effect.mapError(mapStoreErr));
				return { ok: true, threadId, lastVisitedMs: visitedAtMs };
			}),
		"thread.queue.list": contracted(({ params }) =>
			Effect.gen(function* () {
				const { threadId } = params as SspParams<"thread.queue.list">;
				const queued = yield* deliveries
					.listForThread(threadId, { states: ["pending", "held"] })
					.pipe(Effect.mapError(mapStoreErr));
				return { threadId, items: queued };
			}),
		),
		"thread.queue.cancel": threadQueueCancel,
		"thread.queue.withdraw": threadQueueCancel,
		"thread.queue.edit": contracted(({ req, params, nowMs, reqId }) =>
			Effect.gen(function* () {
				const edit = params as SspParams<"thread.queue.edit">;
				const withdrawn = yield* threadWithdraw({
					req,
					params: { thread: edit.threadId, submission: edit.submission },
					nowMs,
					reqId,
				});
				const status = String(asRecord(withdrawn).status ?? "");
				if (status !== "withdrawn") {
					return { ok: false, status: status || "already_placed" };
				}
				if (edit.text === undefined && edit.content === undefined) {
					return { ok: true, status: "withdrawn" };
				}
				const nextReqId = edit.newRequestId ?? reqId;
				const submitted = yield* admitThreadInput({
					req,
					params: {
						thread: edit.threadId,
						...(edit.text !== undefined ? { text: edit.text } : {}),
						...(edit.content !== undefined ? { content: edit.content } : {}),
						...(edit.whenBusy !== undefined ? { whenBusy: edit.whenBusy } : {}),
						...(edit.attachments !== undefined ? { attachments: edit.attachments } : {}),
					},
					nowMs,
					reqId: nextReqId,
				});
				return { ok: true, status: "edited", requestId: nextReqId, submitted };
			}),
		),
		"thread.withdraw": threadWithdraw,
		"thread.tool.stop": relay("thread.tool.stop"),
		"thread.rewind": relay("thread.rewind"),
		"thread.compact": relay("thread.compact"),
		"thread.timers.list": relay("thread.timers.list"),
		"thread.timers.control": relay("thread.timers.control"),
		"thread.rewind.preview": relay("thread.rewind.preview"),
		"thread.fork": threadFork,
		"thread.title.regenerate": threadTitleRegenerate,
		"thread.configure": threadConfigure,
		"thread.setInference": ({ params, ...call }) =>
			threadConfigure({
				...call,
				params: { threadId: params.threadId, ...asRecord(params.pending) },
			}),
		"thread.search": ({ params, reqId, ...call }) =>
			typeof params.threadId === "string"
				? relay("thread.search")({ params, reqId, ...call })
				: Effect.gen(function* () {
						const query = String(params.query ?? "").toLowerCase();
						const rows = yield* store
							.read((tx) =>
								tx.all<{ thread_id: string; title: string }>(
									"SELECT thread_id, title FROM threads WHERE lifecycle != 'deleted' ORDER BY updated_ms DESC",
								),
							)
							.pipe(Effect.mapError(mapStoreErr));
						const limit = typeof params.limit === "number" ? params.limit : 20;
						const matched = rows.filter((row) => row.title.toLowerCase().includes(query));
						return {
							hits: matched.slice(0, limit).map((row) => ({
								threadId: row.thread_id,
								entryId: 0,
								conversationId: "active",
								kind: "title",
								snippet: row.title,
							})),
							hasMore: matched.length > limit,
						};
					}),
	};
};

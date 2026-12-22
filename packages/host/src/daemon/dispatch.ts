import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { RpDeliverResult } from "@hudson/protocol/rp";
import { StoreLockHeld } from "@hudson/store/sqlite";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { getRunAdmissionForStore, type RunAdmissionService, wakeIdleLoop } from "../admission.ts";
import { asRecord, generateDaemonUlid, utf8Encoder } from "../call-support.ts";
import type { DeliveryLedgerService } from "../deliveries.ts";
import type { ExecutionEnvironmentService } from "../environments.ts";
import { getErrorRouterForStore } from "../error-router.ts";
import type { HostStoreError } from "../errors.ts";
import type { GatewayOutageMonitorService } from "../gateway-outage-monitor.ts";
import type { HostIdentityRecord } from "../identity.ts";
import { missionPhase } from "../mission-phase.ts";
import type { PowerInhibitorService } from "../power-inhibitor.ts";
import type { RpSocketListenerHandle, RunnerSupervisorService } from "../runners.ts";
import type { HostSchedulerService } from "../scheduler.ts";
import type { ChannelPublisherService } from "../session.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { DaemonMounts } from "./primitives.ts";
import type { DaemonRuntimeHandle, DaemonRuntimeOptions } from "./types.ts";
import type { DaemonWakes } from "./wakes.ts";

const ensureInProcessRunnerRow = (
	store: HostStoreWorkerService,
	identity: HostIdentityRecord,
	version: string,
	threadId: string,
	placementEpoch: number,
): Effect.Effect<string, HostStoreError> =>
	store.write((tx, txNowMs) => {
		const existing = tx.get<{ readonly runner_instance_id: string }>(
			`SELECT runner_instance_id FROM runners
			 WHERE thread_id = ? AND state IN ('spawning', 'connected', 'detached')
			 ORDER BY started_ms DESC LIMIT 1`,
			threadId,
		);
		if (existing) return existing.runner_instance_id;
		const runnerId = `rnr_${generateDaemonUlid(txNowMs)}`;
		const secretHash = hexEncode(sha256(utf8Encoder.encode(`inproc:${runnerId}`)));
		tx.run(
			`INSERT INTO runners(
				runner_instance_id, thread_id, mode, pid, boot_id, process_start,
				writer_epoch, placement_epoch, secret_hash, state, release_version,
				started_ms, detached_ms, updated_ms
			) VALUES(?, ?, 'work', ?, ?, ?, 1, ?, ?, 'connected', ?, ?, NULL, ?)`,
			runnerId,
			threadId,
			identity.pid,
			identity.bootId,
			identity.processStart,
			placementEpoch,
			secretHash,
			version,
			txNowMs,
			txNowMs,
		);
		return runnerId;
	});

// invariant(mission-control-11): only Home's current assignment can speak to an outside agent as its mission. What a sender says about itself never counts.
const activeAssignment = (store: HostStoreWorkerService, threadId: string) =>
	store
		.read((tx) =>
			tx.get<{ mission_id: string; generation: number }>(
				"SELECT mission_id,generation FROM host_mission_assignments WHERE thread_id=? AND active=1 ORDER BY generation DESC LIMIT 1",
				threadId,
			),
		)
		.pipe(Effect.orElseSucceed(() => undefined));

export const makeDeliveryDispatcher =
	({
		store,
		identity,
		version,
		environment,
		rpListener,
		deliveries,
		publisher,
		runners,
		admission,
		gatewayOutageMonitor,
		powerInhibitor,
		options,
		wakes,
	}: {
		readonly store: HostStoreWorkerService;
		readonly identity: HostIdentityRecord;
		readonly version: string;
		readonly environment: ExecutionEnvironmentService;
		readonly rpListener: RpSocketListenerHandle;
		readonly deliveries: DeliveryLedgerService;
		readonly publisher: ChannelPublisherService;
		readonly runners: RunnerSupervisorService;
		readonly admission?: RunAdmissionService;
		readonly gatewayOutageMonitor?: GatewayOutageMonitorService;
		readonly powerInhibitor?: PowerInhibitorService;
		readonly options: DaemonRuntimeOptions;
		readonly wakes: DaemonWakes;
	}): DaemonRuntimeHandle["dispatchPendingDeliveriesOnce"] =>
	() =>
		Effect.gen(function* () {
			if (wakes.isShutdown()) return 0;
			const errorRouter = getErrorRouterForStore(store, { deliveries, publisher });
			const admissionService = admission ?? getRunAdmissionForStore(store, options.admissionConfig);
			const heldSlots = admissionService.activeSlots();
			if (heldSlots.length > 0) {
				const activeSet = yield* store
					.read((tx) => {
						const placeholders = heldSlots.map(() => "?").join(", ");
						return new Set(
							tx
								.all<{ readonly thread_id: string }>(
									`SELECT thread_id FROM runners WHERE thread_id IN (${placeholders}) AND state IN ('spawning', 'connected', 'detached')`,
									...heldSlots.map((s) => s.threadId),
								)
								.map((r) => r.thread_id),
						);
					})
					.pipe(Effect.orElseSucceed(() => new Set<string>()));
				for (const slot of heldSlots) {
					if (!activeSet.has(slot.threadId)) {
						yield* admissionService.releaseSlot(slot.threadId);
					}
				}
			}

			const candidates = yield* admissionService
				.selectCandidates()
				.pipe(Effect.orElseSucceed(() => []));

			if (candidates.length === 0) {
				if (powerInhibitor)
					yield* powerInhibitor.syncAdmission(admissionService).pipe(Effect.ignore);
				return 0;
			}
			let dispatchedCount = 0;
			const canAutoSpawn = options.autoSpawnRunners !== false;

			for (const candidate of candidates.slice(0, 32)) {
				if (wakes.isShutdown()) break;
				const item = {
					thread_id: candidate.threadId,
					placement_epoch: candidate.placementEpoch,
					directory_path: candidate.directoryPath ?? "",
				};
				const conn = rpListener.getConnectionForThread(item.thread_id);
				const boundRunner = conn?.getRunnerInfo();
				if (conn && boundRunner) {
					const admitted = yield* admissionService
						.tryAdmit({ ...candidate, slotFreeOnly: true }, () => Effect.void)
						.pipe(
							Effect.orElseSucceed(() => ({ admitted: false as const, reason: "store_error" })),
						);
					if (!admitted.admitted) continue;
					yield* environment.sandboxes.wake(item.thread_id).pipe(Effect.ignore);
					const claimed = yield* deliveries
						.claimPendingForRunner({
							threadId: item.thread_id,
							runnerInstanceId: boundRunner.runnerInstanceId,
							placementEpoch: item.placement_epoch,
							limit: 16,
						})
						.pipe(Effect.orElseSucceed(() => []));
					if (claimed.length === 0) continue;
					const assignment = yield* activeAssignment(store, item.thread_id);
					const wireDeliveries = claimed.map((row) => {
						const { mission: _claimed, ...rawSender } = asRecord(JSON.parse(row.sender_json));
						const validSenderTypes = new Set([
							"device",
							"channel",
							"thread",
							"service",
							"scheduler",
							"unknown",
						]);
						const rawType = typeof rawSender.type === "string" ? rawSender.type : undefined;
						const senderType =
							rawType && validSenderTypes.has(rawType)
								? rawType
								: rawSender.origin === "channel"
									? "channel"
									: rawSender.origin === "event"
										? "service"
										: "unknown";
						const senderId =
							typeof rawSender.id === "string"
								? rawSender.id
								: typeof rawSender.senderId === "string"
									? rawSender.senderId
									: typeof rawSender.bindingId === "string"
										? rawSender.bindingId
										: typeof rawSender.sourceId === "string"
											? rawSender.sourceId
											: identity.principalId;
						const normalizedSender: Record<string, unknown> = {
							...rawSender,
							type: senderType,
							id: senderId,
						};
						const parsedPayload = JSON.parse(row.payload_json) as unknown;
						const data = asRecord(asRecord(parsedPayload).data);
						if (
							assignment &&
							(senderType === "service" || senderType === "thread") &&
							data.missionId === assignment.mission_id &&
							data.generation === assignment.generation
						)
							normalizedSender.mission = assignment.mission_id;
						let normalizedPayload: unknown = parsedPayload;
						if (row.kind === "input" || row.kind === "wake" || row.kind === "message") {
							const payloadObj = asRecord(parsedPayload);
							const hasContent = Array.isArray(payloadObj.content);
							const hasData =
								payloadObj.data !== null &&
								typeof payloadObj.data === "object" &&
								!Array.isArray(payloadObj.data);
							const hasUploads = Array.isArray(payloadObj.uploads);
							const hasWhenBusy =
								payloadObj.whenBusy === "steer" || payloadObj.whenBusy === "followUp";
							if (!hasContent || !hasData || !hasUploads || !hasWhenBusy) {
								const fallbackText =
									typeof payloadObj.envelope === "string"
										? payloadObj.envelope
										: typeof payloadObj.text === "string"
											? payloadObj.text
											: undefined;
								normalizedPayload = {
									content: hasContent
										? payloadObj.content
										: fallbackText !== undefined
											? [{ type: "text", text: fallbackText }]
											: [],
									data: hasData ? payloadObj.data : payloadObj,
									uploads: hasUploads ? payloadObj.uploads : [],
									whenBusy: hasWhenBusy ? payloadObj.whenBusy : "followUp",
									...(typeof payloadObj.conversationId === "number" &&
									Number.isSafeInteger(payloadObj.conversationId) &&
									payloadObj.conversationId >= 0
										? { conversationId: payloadObj.conversationId }
										: {}),
								};
							}
						}
						return {
							requestId: row.request_id,
							kind: row.kind,
							sender: normalizedSender,
							...(asRecord(asRecord(parsedPayload).data).settlementReceipt === true
								? { receipt: "settled" }
								: {}),
							payload: normalizedPayload,
						};
					});
					const settlement = wireDeliveries.find(
						(row) => asRecord(asRecord(row.payload).data).kind === "settlement",
					);
					if (settlement) yield* missionPhase("before:runner-delivery", settlement.requestId);
					const rpcExit = yield* Effect.exit(
						conn.call("thread.deliver", { deliveries: wireDeliveries }),
					);
					if (settlement && Exit.isSuccess(rpcExit))
						yield* missionPhase("after:runner-delivery", settlement.requestId);
					const nowMs = yield* Clock.currentTimeMillis;
					if (rpcExit._tag === "Success") {
						if (gatewayOutageMonitor && options.inferenceBaseURL) {
							yield* gatewayOutageMonitor
								.recordSuccess(options.inferenceBaseURL)
								.pipe(Effect.ignore);
						}
						const resultsRaw = asRecord(rpcExit.value.result).results;
						const resultsArr = Array.isArray(resultsRaw) ? resultsRaw : [];
						const decodeRpDeliverResult = Schema.decodeUnknownExit(RpDeliverResult);
						// invariant(RP/1 P1-3): only settle deliveries whose receipt decodes against the strict RP/1 RpDeliverResult schema; reclaim partial or missing receipts back to pending.
						const unackedDeliveryIds: string[] = [];
						for (let idx = 0; idx < claimed.length; idx++) {
							const row = claimed[idx];
							if (!row) continue;
							const rawRes = resultsArr[idx];
							const decoded = decodeRpDeliverResult(rawRes);
							if (Exit.isFailure(decoded)) {
								unackedDeliveryIds.push(row.delivery_id);
								continue;
							}
							const resRec = decoded.value;
							if ("kind" in resRec && resRec.kind !== row.kind) {
								unackedDeliveryIds.push(row.delivery_id);
								continue;
							}
							yield* deliveries
								.settle({
									deliveryId: row.delivery_id,
									runnerInstanceId: boundRunner.runnerInstanceId,
									result: resRec,
								})
								.pipe(Effect.ignore);
							dispatchedCount += 1;
							publisher.publish(
								`thread:${item.thread_id}`,
								{
									kind: "delivery.settled",
									threadId: item.thread_id,
									deliveryId: row.delivery_id,
									requestId: row.request_id,
									result: resRec,
								},
								{ nowMs },
							);
						}
						if (unackedDeliveryIds.length > 0) {
							yield* store
								.write((tx, txNowMs) => {
									for (const unackedId of unackedDeliveryIds) {
										tx.run(
											`UPDATE deliveries
											 SET state = 'pending', runner_instance_id = NULL, handed_ms = NULL, updated_ms = ?
											 WHERE delivery_id = ? AND state = 'handed'`,
											txNowMs,
											unackedId,
										);
									}
								})
								.pipe(Effect.ignore);
						}
					} else {
						const failure = Cause.squash(rpcExit.cause);
						const failureMessage = failure instanceof Error ? failure.message : String(failure);
						if (gatewayOutageMonitor && options.inferenceBaseURL) {
							yield* gatewayOutageMonitor
								.recordFailure({
									baseUrl: options.inferenceBaseURL,
									threadId: item.thread_id,
									message: failureMessage,
								})
								.pipe(Effect.ignore);
						}
						yield* errorRouter
							.reportThreadFailure({
								threadId: item.thread_id,
								category: "delivery",
								source: "daemon.dispatch.deliver",
								message: failureMessage,
							})
							.pipe(Effect.ignore);
						yield* deliveries
							.reclaimHandedForRunner(boundRunner.runnerInstanceId)
							.pipe(Effect.ignore);
					}
					continue;
				}

				if (options.onDispatchDelivery !== undefined) {
					const admitted = yield* admissionService
						.tryAdmit(candidate, () => Effect.void)
						.pipe(
							Effect.orElseSucceed(() => ({ admitted: false as const, reason: "store_error" })),
						);
					if (!admitted.admitted) continue;
					yield* environment.sandboxes.wake(item.thread_id).pipe(Effect.ignore);
					const handler = options.onDispatchDelivery;
					const runnerId = yield* ensureInProcessRunnerRow(
						store,
						identity,
						version,
						item.thread_id,
						item.placement_epoch,
					).pipe(Effect.orElseSucceed(() => undefined));
					if (!runnerId) {
						yield* admissionService.releaseSlot(item.thread_id);
						continue;
					}
					const claimed = yield* deliveries
						.claimPendingForRunner({
							threadId: item.thread_id,
							runnerInstanceId: runnerId,
							placementEpoch: item.placement_epoch,
							limit: 16,
						})
						.pipe(Effect.orElseSucceed(() => []));
					for (const row of claimed) {
						const execExit = yield* Effect.exit(handler(row));
						const nowMs = yield* Clock.currentTimeMillis;
						if (execExit._tag === "Success") {
							yield* deliveries
								.settle({
									deliveryId: row.delivery_id,
									runnerInstanceId: runnerId,
									result: execExit.value ?? { ok: true },
								})
								.pipe(Effect.ignore);
							dispatchedCount += 1;
							publisher.publish(
								`thread:${item.thread_id}`,
								{
									kind: "delivery.settled",
									threadId: item.thread_id,
									deliveryId: row.delivery_id,
									requestId: row.request_id,
									result: execExit.value ?? { ok: true },
								},
								{ nowMs },
							);
						} else {
							const execFailure = Cause.squash(execExit.cause);
							yield* store
								.write((tx, txNowMs) => {
									tx.run(
										`UPDATE deliveries
									 SET state = 'pending', runner_instance_id = NULL, handed_ms = NULL, updated_ms = ?
									 WHERE delivery_id = ? AND state = 'handed'`,
										txNowMs,
										row.delivery_id,
									);
								})
								.pipe(Effect.ignore);
							publisher.publish(
								`thread:${item.thread_id}`,
								{
									kind: "delivery.failed",
									threadId: item.thread_id,
									deliveryId: row.delivery_id,
									requestId: row.request_id,
								},
								{ nowMs },
							);
							yield* errorRouter
								.reportThreadFailure({
									threadId: item.thread_id,
									category: "runner",
									source: "daemon.dispatch.handler",
									message: execFailure instanceof Error ? execFailure.message : String(execFailure),
								})
								.pipe(Effect.ignore);
						}
					}
					yield* admissionService.releaseSlot(item.thread_id);
					continue;
				}

				if (canAutoSpawn) {
					yield* admissionService
						.tryAdmit(candidate, () =>
							Effect.gen(function* () {
								if (yield* StoreLockHeld) {
									return yield* Effect.fail(new Error("Refusing runner spawn while StoreLockHeld"));
								}
								yield* environment.sandboxes.wake(item.thread_id).pipe(Effect.ignore);
								yield* runners.ensureRunner({
									threadId: item.thread_id,
									mode: "work",
									placementEpoch: item.placement_epoch,
									directoryPath: item.directory_path,
								});
							}),
						)
						.pipe(Effect.ignore);
				}
			}
			if (powerInhibitor) yield* powerInhibitor.syncAdmission(admissionService).pipe(Effect.ignore);
			wakeIdleLoop(store);
			return dispatchedCount;
		});

export const makeSchedulerTickRunner =
	({
		store,
		scheduler,
		mounts,
		deliveries,
		publisher,
		wakes,
	}: {
		readonly store: HostStoreWorkerService;
		readonly scheduler: HostSchedulerService;
		readonly mounts: DaemonMounts;
		readonly deliveries: DeliveryLedgerService;
		readonly publisher: ChannelPublisherService;
		readonly wakes: DaemonWakes;
	}): DaemonRuntimeHandle["runSchedulerTickOnce"] =>
	() =>
		Effect.gen(function* () {
			if (wakes.isShutdown()) return 0;
			const errorRouter = getErrorRouterForStore(store, { deliveries, publisher });
			const tickRes = yield* scheduler.tick().pipe(
				Effect.orElseSucceed(() => ({
					firedDeadlines: 0,
					reservedOccurrences: [],
					sleepWakeDetected: null,
				})),
			);
			let admittedCount = 0;
			const nowMs = yield* Clock.currentTimeMillis;
			for (const occ of tickRes.reservedOccurrences) {
				const payloadRec = asRecord(occ.payload);
				const explicitTid =
					typeof payloadRec.threadId === "string" && payloadRec.threadId.length > 0
						? payloadRec.threadId
						: undefined;
				const mountedJob = mounts.getJob(occ.jobName);
				if (mountedJob) {
					yield* mountedJob(occ.payload).pipe(
						Effect.tapError((err) =>
							explicitTid
								? errorRouter.reportThreadFailure({
										threadId: explicitTid,
										category: "scheduler",
										source: `daemon.scheduler.${occ.jobName}`,
										message: err instanceof Error ? err.message : String(err),
									})
								: Effect.logWarning(`Scheduled job ${occ.jobName} failed: ${String(err)}`),
						),
						Effect.ignore,
					);
				}
				const targetThreadResult = yield* store
					.read((tx) => {
						if (explicitTid) {
							return tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
								`SELECT thread_id, placement_epoch FROM threads
								 WHERE thread_id = ? AND placement_state = 'here'`,
								explicitTid,
							);
						}
						const schedRow = tx.get<{ readonly owner_kind: string; readonly owner_id: string }>(
							"SELECT owner_kind, owner_id FROM host_schedules WHERE schedule_id = ?",
							occ.scheduleId,
						);
						if (schedRow?.owner_kind === "thread") {
							return tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
								`SELECT thread_id, placement_epoch FROM threads
								 WHERE thread_id = ? AND placement_state = 'here'`,
								schedRow.owner_id,
							);
						}
						if (schedRow?.owner_kind === "project") {
							return tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
								`SELECT thread_id, placement_epoch FROM threads
								 WHERE project_id = ? AND placement_state = 'here'
								 ORDER BY updated_ms DESC LIMIT 1`,
								schedRow.owner_id,
							);
						}
						return tx.get<{ readonly thread_id: string; readonly placement_epoch: number }>(
							`SELECT thread_id, placement_epoch FROM threads
							 WHERE kind = 'chief' AND placement_state = 'here'
							 ORDER BY updated_ms DESC LIMIT 1`,
						);
					})
					.pipe(Effect.result);

				if (targetThreadResult._tag === "Failure") {
					yield* scheduler
						.recordOccurrenceRetry(occ.runKey, undefined, {
							tag: targetThreadResult.failure._tag,
							code: targetThreadResult.failure.code,
							message: targetThreadResult.failure.message,
						})
						.pipe(Effect.ignore);
					continue;
				}

				const targetThread = targetThreadResult.success;
				if (targetThread) {
					const admitted = yield* deliveries
						.admitWake({
							threadId: targetThread.thread_id,
							causeDomain: "schedule",
							causeParts: [occ.scheduleId, String(occ.slotMs)],
							payload: {
								content: [],
								data: {
									scheduleId: occ.scheduleId,
									jobName: occ.jobName,
									slotMs: occ.slotMs,
									runKey: occ.runKey,
									payload: occ.payload,
								},
								uploads: [],
								whenBusy: "followUp",
							},
							placementEpoch: targetThread.placement_epoch,
						})
						.pipe(Effect.result);
					if (admitted._tag === "Success") {
						admittedCount += 1;
						wakes.delivery.trigger();
						yield* scheduler
							.markOccurrenceDone(occ.runKey, {
								admitted: true,
								deliveryId: admitted.success.delivery.delivery_id,
								threadId: targetThread.thread_id,
							})
							.pipe(Effect.ignore);
						publisher.publish(
							`thread:${targetThread.thread_id}`,
							{
								kind: "schedule.fired",
								scheduleId: occ.scheduleId,
								runKey: occ.runKey,
								deliveryId: admitted.success.delivery.delivery_id,
							},
							{ nowMs },
						);
						continue;
					}
					const admitErr = admitted.failure;
					const permanent =
						admitErr._tag === "HostCallError" &&
						(admitErr.code === "unknown_thread" ||
							admitErr.code === "invalid" ||
							admitErr.code === "idempotency_conflict" ||
							admitErr.code === "moved" ||
							admitErr.code === "not_found" ||
							admitErr.code === "unsupported");
					if (permanent) {
						yield* scheduler
							.markOccurrenceFailed(occ.runKey, {
								tag: admitErr._tag,
								code: admitErr.code,
								message: admitErr.message,
							})
							.pipe(Effect.ignore);
					} else {
						yield* scheduler
							.recordOccurrenceRetry(occ.runKey, undefined, {
								tag: admitErr._tag,
								code: admitErr.code,
								message: admitErr.message,
							})
							.pipe(Effect.ignore);
						yield* errorRouter
							.reportThreadFailure({
								threadId: targetThread.thread_id,
								category: "scheduler",
								source: `daemon.scheduler.${occ.jobName}`,
								message: admitErr.message,
							})
							.pipe(Effect.ignore);
					}
					continue;
				}
				yield* scheduler.markOccurrenceDone(occ.runKey, { handled: true }).pipe(Effect.ignore);
			}
			return admittedCount;
		});

import { lstatSync, rmSync } from "node:fs";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { SspParams } from "@hudson/protocol/ssp";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { generateDaemonUlid, mapStoreErr, utf8Encoder } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { hostStillHalted } from "./account-halt.ts";
import { contracted, type SspDeps, type SspHandler, type SspHandlers } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

export const makeHostHandlers = (deps: SspDeps): SspHandlers => {
	const {
		admission,
		broker,
		calls,
		control,
		daemonInstanceId,
		discoverHarnesses,
		identity,
		layout,
		options,
		publisher,
		removal,
		runners,
		shutdownFn,
		store,
		triggerDeliveryWake,
		version,
	} = deps;
	const hostHalt: SspHandler = contracted(
		({ params, nowMs, reqId }) =>
			Effect.gen(function* () {
				const reason = (params as SspParams<"host.halt">).reason ?? "owner_halt";
				admission.setDraining(true);
				yield* runners.stopAllForShutdown().pipe(Effect.mapError(mapStoreErr));
				yield* broker.stop();
				yield* store
					.write(
						(tx, txNowMs) => {
							tx.run(
								`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
											 VALUES('host', '*', 'halted', ?, 1, ?, ?)
											 ON CONFLICT(scope, target, reason) DO UPDATE SET
											   detail_json = excluded.detail_json,
											   revision = suspensions.revision + 1,
											   updated_ms = excluded.updated_ms`,
								canonicalJson({ reason, requestId: reqId }),
								txNowMs,
								txNowMs,
							);
							tx.run(
								`INSERT INTO kv(key, value_json, revision, updated_ms)
						 VALUES('host:stop_epoch', '1', 1, ?)
						 ON CONFLICT(key) DO UPDATE SET
						   value_json = CAST(kv.revision + 1 AS TEXT),
						   revision = kv.revision + 1,
						   updated_ms = excluded.updated_ms`,
								txNowMs,
							);
						},
						{ durable: true },
					)
					.pipe(Effect.mapError(mapStoreErr));
				publisher.publish("host:control", { halted: true, reason }, { nowMs });
				return { halted: true, reason };
			}),
		store,
	);
	const hostPause: SspHandler = contracted(
		({ req, params, reqId }) =>
			Effect.gen(function* () {
				const reason = typeof params.reason === "string" ? params.reason : req.method;
				admission.setDraining(true);
				yield* store
					.write((tx, txNowMs) => {
						tx.run(
							`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
											 VALUES('host', '*', 'paused', ?, 1, ?, ?)
											 ON CONFLICT(scope, target, reason) DO UPDATE SET
											   detail_json = excluded.detail_json,
											   revision = suspensions.revision + 1,
											   updated_ms = excluded.updated_ms`,
							canonicalJson({ reason, requestId: reqId }),
							txNowMs,
							txNowMs,
						);
						tx.run(
							`INSERT INTO kv(key, value_json, revision, updated_ms)
						 VALUES('host:stop_epoch', '1', 1, ?)
						 ON CONFLICT(key) DO UPDATE SET
						   value_json = CAST(kv.revision + 1 AS TEXT),
						   revision = kv.revision + 1,
						   updated_ms = excluded.updated_ms`,
							txNowMs,
						);
					})
					.pipe(Effect.mapError(mapStoreErr));
				return { ok: true, paused: true, reason };
			}),
		store,
	);
	const hostDrain: SspHandler = contracted(
		({ params, nowMs, reqId }) =>
			Effect.gen(function* () {
				const p = params as SspParams<"host.drain">;
				const reason = p.reason ?? "owner_drain";
				const toHost = p.toHost;
				control.beginDrain({ reason, ...(toHost !== undefined ? { toHost } : {}), nowMs });
				admission.setDraining(true);
				yield* store
					.write(
						(tx, txNowMs) => {
							tx.run(
								`INSERT INTO suspensions(scope, target, reason, detail_json, revision, created_ms, updated_ms)
											 VALUES('host', '*', 'paused', ?, 1, ?, ?)
											 ON CONFLICT(scope, target, reason) DO UPDATE SET
											   detail_json = excluded.detail_json,
											   revision = suspensions.revision + 1,
											   updated_ms = excluded.updated_ms`,
								canonicalJson({ reason, toHost: toHost ?? null, draining: true, requestId: reqId }),
								txNowMs,
								txNowMs,
							);
							tx.run(
								`INSERT INTO kv(key, value_json, revision, updated_ms)
						 VALUES('host:stop_epoch', '1', 1, ?)
						 ON CONFLICT(key) DO UPDATE SET
						   value_json = CAST(kv.revision + 1 AS TEXT),
						   revision = kv.revision + 1,
						   updated_ms = excluded.updated_ms`,
								txNowMs,
							);
						},
						{ durable: true },
					)
					.pipe(Effect.mapError(mapStoreErr));
				const listed = yield* runners.listRunners().pipe(Effect.mapError(mapStoreErr));
				const activeRunners = listed.filter((r) => r.state !== "exited").length;
				publisher.publish(
					"host:control",
					{ draining: true, paused: true, reason, toHost: toHost ?? null },
					{ nowMs },
				);
				return {
					draining: true,
					paused: true,
					reason,
					toHost: toHost ?? null,
					activeRunners,
				};
			}),
		store,
	);
	const hostResume: SspHandler = contracted(
		() =>
			Effect.gen(function* () {
				control.clearDrain();
				yield* store
					.write((tx) => {
						tx.run(
							"DELETE FROM suspensions WHERE scope = 'host' AND target = '*' AND reason IN ('paused', 'halted')",
						);
					})
					.pipe(Effect.mapError(mapStoreErr));
				const held = yield* hostStillHalted(store);
				admission.setDraining(held);
				if (!held) yield* runners.readmitAfterHalt();
				triggerDeliveryWake();
				return { ok: true, paused: false, halted: false };
			}),
		store,
	);
	return {
		"host.status": contracted(
			() =>
				Effect.gen(function* () {
					const activeRunners = yield* runners.listRunners().pipe(Effect.mapError(mapStoreErr));
					const suspensions = yield* store
						.read((tx) =>
							tx.all<Record<string, unknown>>("SELECT * FROM suspensions WHERE scope = 'host'"),
						)
						.pipe(Effect.mapError(mapStoreErr));
					return {
						hostId: identity.hostId,
						principalId: identity.principalId,
						daemonInstanceId,
						version,
						epoch: identity.sspEpoch,
						activeCalls: calls.activeCount,
						activeRunners: activeRunners.filter((r) => r.state !== "exited").length,
						suspensions,
						publisher: publisher.stats(),
						store: store.metrics(),
					};
				}),
			store,
		),
		"host.identity": contracted(
			() =>
				Effect.sync(() => {
					return {
						hostId: identity.hostId,
						principalId: identity.principalId,
						signingPublicJwk: identity.signingPublicJwk,
						signingKeyThumbprint: identity.signingKeyThumbprint,
						kxPublicJwk: identity.kxPublicJwk,
						ed25519PublicKeyPem: identity.ed25519PublicKeyPem,
						x25519PublicKeyB64: identity.x25519PublicKeyB64,
						sspEpoch: identity.sspEpoch,
						createdAtMs: identity.createdAtMs,
					};
				}),
			store,
		),
		"host.addresses": () =>
			Effect.sync(() => {
				return {
					addresses: [...(deps.nativeCarriers?.lanAddresses ?? [])],
					hostId: identity.hostId,
					daemonSock: layout.daemonSock,
					ownerSock: layout.ownerSock,
					runnerSock: layout.runnerSock,
					brokerSock: layout.brokerSock,
					...(options.edgeUplink !== undefined
						? { controlOrigin: options.edgeUplink.controlOrigin }
						: {}),
				};
			}),
		"host.config.apply": ({ params }) =>
			Effect.gen(function* () {
				const decoded = yield* decodeSspParams("host.config.apply", params);
				return yield* new HostCallError({
					code: "unavailable",
					message: `This host has no hub configuration channel to fetch configuration revision ${String(decoded.revision)} from.`,
				});
			}),
		"host.halt": hostHalt,
		"host.pause": hostPause,
		"host.drain": hostDrain,
		"host.resume": hostResume,
		"host.remove": contracted(
			({ req, params, nowMs, reqId }) =>
				Effect.gen(function* () {
					if (!req.isOwnerSocket) {
						return yield* Effect.fail(
							new HostCallError({
								code: "forbidden",
								message: "host.remove requires private owner.sock authority",
							}),
						);
					}
					const remove = params as SspParams<"host.remove">;
					const dryRun = remove.dryRun === true;
					const confirmLiveThreads = remove.confirmLiveThreads === true;
					const purgeData = remove.purgeData === true;
					const liveRows = yield* store
						.read((tx) =>
							tx.all<{ readonly thread_id: string }>(
								"SELECT thread_id FROM threads WHERE lifecycle IN ('active', 'live')",
							),
						)
						.pipe(Effect.mapError(mapStoreErr));
					const liveThreadIds = liveRows.map((r) => r.thread_id);
					const candidatePaths = [
						layout.serviceJson,
						layout.daemonJson,
						layout.threadsDir,
						layout.blobsDir,
						layout.trashDir,
						layout.quarantineDir,
						layout.exportsDir,
						...(purgeData ? [layout.identityJson] : []),
					].filter((p) => lstatSync(p, { throwIfNoEntry: false }) !== undefined);

					if (dryRun) {
						return {
							authorizedBy: "owner.sock",
							dryRun: true,
							executed: false,
							hostId: identity.hostId,
							liveThreadIds,
							pathsToRemove: candidatePaths,
						};
					}
					if (liveThreadIds.length > 0 && !confirmLiveThreads) {
						return yield* Effect.fail(
							new HostCallError({
								code: "invalid",
								message: `Refusing host.remove with ${liveThreadIds.length} live thread(s) without confirmLiveThreads`,
							}),
						);
					}

					// invariant(P2-22/P1-8/UJ-22): record removal_journal in_progress before filesystem cleanup, verify every path is removed without swallowing errors, and write completed only after cleanup succeeds.
					const removalId = `rmh_${generateDaemonUlid(nowMs)}`;
					const reqDigest = hexEncode(
						sha256(
							utf8Encoder.encode(
								canonicalJson({
									hostId: identity.hostId,
									confirmLiveThreads,
									purgeData,
								}),
							),
						),
					);
					const priorRunners = yield* runners.listRunners().pipe(Effect.mapError(mapStoreErr));
					const stoppedRunners = priorRunners.filter((r) => r.state !== "exited").length;
					yield* runners.stopAllForShutdown().pipe(Effect.mapError(mapStoreErr));
					yield* broker.stop();
					yield* store
						.write(
							(tx, txNowMs) => {
								tx.run(
									`INSERT OR REPLACE INTO removal_journal(
													removal_id, kind, target_id, request_id, request_digest, placement_epoch,
													state, trash_path, purge_after_ms, receipt_json, created_ms, updated_ms
												) VALUES(?, 'host_remove', ?, ?, ?, NULL, 'draining', NULL, NULL, ?, ?, ?)`,
									removalId,
									identity.hostId,
									reqId,
									reqDigest,
									canonicalJson({
										hostId: identity.hostId,
										liveThreadIds,
										candidatePaths,
										stoppedRunners,
									}),
									txNowMs,
									txNowMs,
								);
								tx.run(
									"UPDATE threads SET lifecycle = 'deleted', updated_ms = ? WHERE lifecycle != 'deleted'",
									txNowMs,
								);
								tx.run(
									"UPDATE deliveries SET state = 'withdrawn', updated_ms = ? WHERE state IN ('received', 'held', 'pending', 'handed')",
									txNowMs,
								);
							},
							{ priority: "priority" },
						)
						.pipe(Effect.mapError(mapStoreErr));

					const removedPaths: string[] = [];
					const failedPaths: Array<{ readonly path: string; readonly error: string }> = [];
					for (const p of candidatePaths) {
						try {
							rmSync(p, { recursive: true, force: true });
							if (lstatSync(p, { throwIfNoEntry: false }) !== undefined) {
								failedPaths.push({ path: p, error: "Path still exists after removal" });
							} else {
								removedPaths.push(p);
							}
						} catch (err) {
							failedPaths.push({
								path: p,
								error: err instanceof Error ? err.message : String(err),
							});
						}
					}
					if (failedPaths.length > 0) {
						yield* store
							.write(
								(tx, txNowMs) => {
									tx.run(
										`UPDATE removal_journal
													 SET state = 'failed', receipt_json = ?, updated_ms = ?
													 WHERE removal_id = ?`,
										canonicalJson({
											hostId: identity.hostId,
											liveThreadIds,
											removedPaths,
											failedPaths,
											stoppedRunners,
										}),
										txNowMs,
										removalId,
									);
								},
								{ priority: "priority" },
							)
							.pipe(Effect.mapError(mapStoreErr));
						return yield* Effect.fail(
							new HostCallError({
								code: "unavailable",
								message: `host.remove failed to clean ${failedPaths.length} path(s): ${failedPaths.map((f) => `${f.path} (${f.error})`).join(", ")}`,
							}),
						);
					}
					yield* store
						.write(
							(tx, txNowMs) => {
								tx.run(
									`UPDATE removal_journal
												 SET state = 'completed', receipt_json = ?, updated_ms = ?
												 WHERE removal_id = ?`,
									canonicalJson({
										hostId: identity.hostId,
										liveThreadIds,
										removedPaths,
										stoppedRunners,
									}),
									txNowMs,
									removalId,
								);
							},
							{ priority: "priority" },
						)
						.pipe(Effect.mapError(mapStoreErr));
					if (remove.shutdownAfterReply !== false) {
						control.requestShutdown("uninstall");
						void Effect.runPromise(
							Effect.sleep(Duration.millis(20)).pipe(
								Effect.andThen(shutdownFn("uninstall")),
								Effect.ignore,
							),
						);
					}
					return {
						authorizedBy: "owner.sock",
						executed: true,
						removalId,
						hostId: identity.hostId,
						liveThreadIds,
						stoppedRunners,
						removedPaths,
					};
				}),
			store,
		),
		"host.removal.inspect": () =>
			Effect.gen(function* () {
				return yield* removal.uninstall({ dryRun: true });
			}),
		"host.removal.prepare": ({ nowMs }) =>
			Effect.gen(function* () {
				const plan = yield* removal.uninstall({ dryRun: true });
				yield* store
					.setKv("host:removal_prepared", {
						preparedAtMs: nowMs,
						hostId: identity.hostId,
						plan,
					})
					.pipe(Effect.mapError(mapStoreErr));
				return { ok: true, prepared: true, plan };
			}),
		"host.power": () =>
			Effect.gen(function* () {
				return yield* admission.powerInhibitorState();
			}),
		"host.env.refresh": ({ nowMs }) =>
			Effect.sync(() => {
				const harnesses = discoverHarnesses();
				return { ok: true, harnesses, refreshedAtMs: nowMs };
			}),
		"host.update": () => deps.releases.check(),
	};
};

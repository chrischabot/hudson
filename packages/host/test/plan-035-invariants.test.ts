import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAgentConnections } from "@hudson/host/agent-connections";
import { makeHostMissions } from "@hudson/host/mission-runtime";
import { makeCatalogueService, webFetchToCatalogueHttp } from "@hudson/inference";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import {
	ensureHostLayoutSync,
	kvPrefixBounds,
	loadOrCreateHostIdentity,
	makeDeliveryLedger,
	makeOrchestrationBridge,
	openHostStoreWorker,
	startDaemonRuntime,
} from "../src/index.ts";

function makeTempHome(prefix: string): { readonly root: string; readonly home: string } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(root, 0o700);
	const home = join(root, "home");
	mkdirSync(home, { mode: 0o700 });
	return { root, home };
}

interface OwnerSspClient {
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
	) => Promise<
		| { readonly ok: true; readonly result: unknown }
		| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
	>;
	readonly close: () => void;
}

function connectOwnerSsp(socketPath: string, authToken: string): Promise<OwnerSspClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder();
		const socket = connect(socketPath);
		let nextId = 1;
		const pending = new Map<
			number,
			(
				res:
					| { readonly ok: true; readonly result: unknown }
					| {
							readonly ok: false;
							readonly error: { readonly code: string; readonly message: string };
					  },
			) => void
		>();

		socket.on("error", rejectClient);
		socket.on("connect", () => {
			socket.write(
				encodeFramedEnvelope({
					t: "hello",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					role: "client",
					auth: authToken,
					features: [],
					compression: [],
					calls: sspSessionDefaults.calls,
					limits: sspSessionDefaults.limits,
					time: Date.now(),
				}),
			);
		});
		socket.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			decoder.push(bytes, (rawFrame) => {
				const env = decodeEnvelope(rawFrame);
				const hdr = env.header as Record<string, unknown>;
				if (hdr.t === "hello.ack") {
					resolveClient({
						call: (method, params = {}) =>
							new Promise((resolveCall) => {
								const id = nextId++;
								pending.set(id, resolveCall);
								socket.write(
									encodeFramedEnvelope({
										t: "call",
										id,
										method,
										params,
										requestId: Effect.runSync(mintUuidv7),
									}),
								);
							}),
						close: () => {
							socket.end();
						},
					});
					return;
				}
				if (hdr.t === "res" && typeof hdr.id === "number") {
					const cb = pending.get(hdr.id);
					if (cb) {
						pending.delete(hdr.id);
						if (hdr.ok === true) {
							cb({ ok: true, result: hdr.result });
						} else {
							const err = (hdr.error ?? {}) as Record<string, unknown>;
							cb({
								ok: false,
								error: {
									code: String(err.code ?? "unavailable"),
									message: String(err.message ?? "SSP call failed"),
								},
							});
						}
					}
					return;
				}
				if (hdr.t === "bye") {
					rejectClient(new Error(`SSP bye: ${String(hdr.reason)}`));
				}
			});
		});
	});
}

describe("plan-035 invariants", () => {
	test("EXPLAIN QUERY PLAN uses primary key bounds and indexes without temp B-trees", async () => {
		const { root, home } = makeTempHome("hudson-p035-eqp-");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const store = yield* openHostStoreWorker({ databasePath: join(home, "host.sqlite") });
						const plans = yield* store.read((tx) => ({
							kvRange: tx
								.all<{ readonly detail: string }>(
									"EXPLAIN QUERY PLAN SELECT key, value_json FROM kv WHERE key >= ? AND key < ?",
									...kvPrefixBounds("interactions:"),
								)
								.map((row) => row.detail)
								.join(" | "),
							threadList: tx
								.all<{ readonly detail: string }>(
									`EXPLAIN QUERY PLAN SELECT *, updated_ms / 60000 AS sort_minute FROM threads
									 WHERE lifecycle != 'deleted' AND (? IS NULL OR project_id = ?) AND (? IS NULL OR lifecycle = ?)
									 ORDER BY pinned DESC, updated_ms DESC LIMIT ?`,
									null,
									null,
									null,
									null,
									20,
								)
								.map((row) => row.detail)
								.join(" | "),
							directoryPage: tx
								.all<{ readonly detail: string }>(
									`EXPLAIN QUERY PLAN SELECT *, updated_ms / 60000 AS sort_minute FROM threads
									 WHERE lifecycle != 'deleted'
									   AND (? IS NULL OR updated_ms / 60000 < ? OR (updated_ms / 60000 = ? AND thread_id < ?))
									 ORDER BY sort_minute DESC, thread_id DESC LIMIT ?`,
									null,
									null,
									null,
									null,
									50,
								)
								.map((row) => row.detail)
								.join(" | "),
							claimTerminals: tx
								.all<{ readonly detail: string }>(
									`EXPLAIN QUERY PLAN SELECT * FROM host_mission_terminals s
									 WHERE EXISTS(SELECT 1 FROM threads t WHERE t.thread_id=s.thread_id AND t.placement_state='here' AND t.placement_epoch=s.epoch)
									   AND state='ready' AND due_ms<=? ORDER BY due_ms,request_id LIMIT 16`,
									1_000,
								)
								.map((row) => row.detail)
								.join(" | "),
							claimReports: tx
								.all<{ readonly detail: string }>(
									`EXPLAIN QUERY PLAN SELECT * FROM host_mission_reports s
									 WHERE EXISTS(SELECT 1 FROM threads t WHERE t.thread_id=s.thread_id AND t.placement_state='here' AND t.placement_epoch=s.epoch)
									   AND state='ready' AND due_ms<=? ORDER BY due_ms,request_id LIMIT 16`,
									1_000,
								)
								.map((row) => row.detail)
								.join(" | "),
							movesTick: tx
								.all<{ readonly detail: string }>(
									`EXPLAIN QUERY PLAN SELECT * FROM host_mission_moves
									 WHERE source=? AND (state IN ('preparing','sending','released','cancelling') OR (state='cancelled' AND last_error IS NOT NULL)) AND due_ms<=?
									 ORDER BY due_ms LIMIT 4`,
									"host_p035",
									1_000,
								)
								.map((row) => row.detail)
								.join(" | "),
						}));

						expect(plans.kvRange).toContain("SEARCH kv USING PRIMARY KEY");
						expect(plans.kvRange).not.toContain("SCAN kv");
						expect(plans.threadList).toContain("idx_threads_active_pinned_updated");
						expect(plans.threadList).not.toContain("TEMP B-TREE");
						expect(plans.directoryPage).toContain("idx_threads_active_updated_id");
						expect(plans.directoryPage).not.toContain("TEMP B-TREE");
						expect(plans.claimTerminals).toContain("idx_host_mission_terminals_due");
						expect(plans.claimTerminals).not.toContain("TEMP B-TREE");
						expect(plans.claimReports).toContain("idx_host_mission_reports_due");
						expect(plans.claimReports).not.toContain("TEMP B-TREE");
						expect(plans.movesTick).toContain("idx_host_mission_moves_due");
						expect(plans.movesTick).not.toContain("TEMP B-TREE");
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("thread.list and directory.page return accurate attention counts for paginated threads", async () => {
		const { root, home } = makeTempHome("hudson-p035-thr-");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const daemon = yield* startDaemonRuntime({
							homePath: home,
							version: "1.0.0",
							autoSpawnRunners: false,
							sspWebSocket: false,
						});
						const client = yield* Effect.acquireRelease(
							Effect.promise(() =>
								connectOwnerSsp(daemon.discovery.ownerSock, daemon.discovery.ownerToken ?? ""),
							),
							(c) => Effect.sync(() => c.close()),
						);

						const ids: string[] = [];
						for (const title of ["first", "second", "third"]) {
							const created = yield* Effect.promise(() => client.call("thread.create", { title }));
							expect(created.ok).toBe(true);
							const threadId = (
								created as {
									readonly ok: true;
									readonly result: { readonly threadId: string };
								}
							).result.threadId;
							ids.push(threadId);
						}
						const [firstId, secondId, thirdId] = ids;
						if (!firstId || !secondId || !thirdId) {
							throw new Error("Expected 3 created thread IDs");
						}

						yield* daemon.store.write((tx) => {
							tx.run("UPDATE threads SET updated_ms = 600000 WHERE thread_id = ?", firstId);
							tx.run("UPDATE threads SET updated_ms = 500000 WHERE thread_id = ?", secondId);
							tx.run("UPDATE threads SET updated_ms = 400000 WHERE thread_id = ?", thirdId);
						});

						yield* daemon.store.setKv(`interactions:${firstId}`, {
							int_1: {
								id: "int_1",
								status: "open",
								updatedAtMs: 100,
								payload: { kind: "approval" },
							},
							int_2: {
								id: "int_2",
								status: "answered",
								updatedAtMs: 101,
								payload: { kind: "question" },
							},
						});
						yield* daemon.store.setKv(`interactions:${secondId}`, {
							int_3: {
								id: "int_3",
								status: "open",
								updatedAtMs: 200,
								payload: { kind: "question" },
							},
							int_4: {
								id: "int_4",
								status: "open",
								updatedAtMs: 201,
								payload: { kind: "question" },
							},
						});
						yield* daemon.store.setKv("interactions:thr_p035_orphan", {
							int_5: {
								id: "int_5",
								status: "open",
								updatedAtMs: 300,
								payload: { kind: "approval" },
							},
						});

						const page1 = yield* Effect.promise(() =>
							client.call("directory.page", { hostId: daemon.identity.hostId, limit: 2 }),
						);
						expect(page1.ok).toBe(true);
						const p1 = (
							page1 as {
								readonly ok: true;
								readonly result: {
									readonly threads: readonly {
										readonly threadId: string;
										readonly attention: { readonly approvals: number; readonly questions: number };
									}[];
									readonly remaining: number;
									readonly before?: { readonly sortMinute: number; readonly threadId: string };
								};
							}
						).result;
						expect(p1.threads).toHaveLength(2);
						expect(p1.remaining).toBe(1);
						expect(p1.threads[0]?.threadId).toBe(firstId);
						expect(p1.threads[0]?.attention.approvals).toBe(1);
						expect(p1.threads[0]?.attention.questions).toBe(0);
						expect(p1.threads[1]?.threadId).toBe(secondId);
						expect(p1.threads[1]?.attention.questions).toBe(2);

						const page2 = yield* Effect.promise(() =>
							client.call("directory.page", {
								hostId: daemon.identity.hostId,
								limit: 2,
								before: p1.before,
							}),
						);
						expect(page2.ok).toBe(true);
						const p2 = (
							page2 as {
								readonly ok: true;
								readonly result: {
									readonly threads: readonly {
										readonly threadId: string;
										readonly attention: { readonly approvals: number; readonly questions: number };
									}[];
									readonly remaining: number;
								};
							}
						).result;
						expect(p2.threads).toHaveLength(1);
						expect(p2.remaining).toBe(0);
						expect(p2.threads[0]?.threadId).toBe(thirdId);
						expect(p2.threads[0]?.attention.approvals).toBe(0);
						expect(p2.threads[0]?.attention.questions).toBe(0);

						const listRes = yield* Effect.promise(() => client.call("thread.list", { limit: 2 }));
						expect(listRes.ok).toBe(true);
						const listed = (
							listRes as {
								readonly ok: true;
								readonly result: {
									readonly threads: readonly {
										readonly threadId: string;
										readonly attention: { readonly approvals: number; readonly questions: number };
									}[];
								};
							}
						).result;
						expect(listed.threads).toHaveLength(2);
						expect(listed.threads[0]?.attention.approvals).toBe(1);
						expect(listed.threads[1]?.attention.questions).toBe(2);

						const emptyRes = yield* Effect.promise(() =>
							client.call("thread.list", { lifecycle: "archived" }),
						);
						expect(emptyRes.ok).toBe(true);
						expect(
							(emptyRes as { readonly ok: true; readonly result: { readonly threads: unknown[] } })
								.result.threads,
						).toEqual([]);
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("idle daemon commits < 2 txns/sec and dispatches wakes in < 500ms", async () => {
		const { root, home } = makeTempHome("hudson-p035-idle-");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						let deliveryWake = yield* Deferred.make<number>();
						let scheduleWake = yield* Deferred.make<number>();
						const daemon = yield* startDaemonRuntime({
							homePath: home,
							version: "1.0.0",
							autoSpawnRunners: false,
							sspWebSocket: false,
							onDispatchDelivery: (delivery) =>
								Effect.sync(() => {
									const at = Date.now();
									if (delivery.kind === "input") {
										Deferred.doneUnsafe(deliveryWake, Exit.succeed(at));
									}
									if (delivery.kind === "wake" && delivery.request_id.startsWith("wake_")) {
										Deferred.doneUnsafe(scheduleWake, Exit.succeed(at));
									}
								}),
						});

						yield* Effect.sleep("100 millis");
						const commitsBefore = daemon.store.metrics().commits;
						yield* Effect.sleep("2 seconds");
						const commitsAfter = daemon.store.metrics().commits;
						const commitsPerSec = (commitsAfter - commitsBefore) / 2;
						expect(commitsPerSec).toBeLessThan(2);

						const client = yield* Effect.acquireRelease(
							Effect.promise(() =>
								connectOwnerSsp(daemon.discovery.ownerSock, daemon.discovery.ownerToken ?? ""),
							),
							(c) => Effect.sync(() => c.close()),
						);
						const threadId = "thr_p035_wake_01";
						const created = yield* Effect.promise(() =>
							client.call("thread.create", { threadId, title: "Wake responsiveness" }),
						);
						expect(created.ok).toBe(true);

						deliveryWake = yield* Deferred.make<number>();
						const admitStartedAt = Date.now();
						const submitted = yield* Effect.promise(() =>
							client.call("thread.submit", { threadId, text: "ping" }),
						);
						expect(submitted.ok).toBe(true);
						const deliveryDispatchedAt = yield* Effect.raceFirst(
							Deferred.await(deliveryWake),
							Effect.sleep("1500 millis").pipe(Effect.as(-1)),
						);
						expect(deliveryDispatchedAt).toBeGreaterThan(0);
						expect(deliveryDispatchedAt - admitStartedAt).toBeLessThan(500);

						scheduleWake = yield* Deferred.make<number>();
						const scheduleStartedAt = Date.now();
						const scheduled = yield* Effect.promise(() =>
							client.call("schedule.create", {
								scheduleId: "sch_p035_wake_01",
								ownerKind: "thread",
								ownerId: threadId,
								jobName: "wake_now",
								spec: { at: new Date(scheduleStartedAt + 20).toISOString() },
								exact: true,
								payload: { threadId },
							}),
						);
						expect(scheduled.ok).toBe(true);
						const scheduleDispatchedAt = yield* Effect.raceFirst(
							Deferred.await(scheduleWake),
							Effect.sleep("1500 millis").pipe(Effect.as(-1)),
						);
						expect(scheduleDispatchedAt).toBeGreaterThan(0);
						expect(scheduleDispatchedAt - scheduleStartedAt).toBeLessThan(500);
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("idle enrolled project DB evicts within RcMap idleTimeToLive and reopens on demand", async () => {
		const { root, home } = makeTempHome("hudson-p035-rcmap-");
		const projectId = "proj_01J9MANT000000000000000051";
		const opsThreadId = "thr_01J9MANT000000000000000051";
		const pmThreadId = "thr_01J9MANT000000000000000052";
		const profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
		const isProjectDbOpen = (): boolean =>
			execFileSync("lsof", ["-Fn", "-p", String(process.pid)], { encoding: "utf8" }).includes(
				`${projectId}.sqlite`,
			);
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const daemon = yield* startDaemonRuntime({
							homePath: home,
							version: "1.0.0",
							autoSpawnRunners: false,
							sspWebSocket: false,
							projectDbIdleTtlMs: 400,
						});
						const client = yield* Effect.acquireRelease(
							Effect.promise(() =>
								connectOwnerSsp(daemon.discovery.ownerSock, daemon.discovery.ownerToken ?? ""),
							),
							(c) => Effect.sync(() => c.close()),
						);

						const configured = yield* Effect.promise(() =>
							client.call("mission.network.configure", {
								projectId,
								profileId,
								homeHostId: daemon.identity.hostId,
								ops: { threadId: opsThreadId, hostId: daemon.identity.hostId, epoch: 1 },
								peers: [],
							}),
						);
						expect(configured.ok).toBe(true);

						const initialized = yield* Effect.promise(() =>
							client.call("project.op", {
								projectId,
								op: "project_init",
								args: { name: "Idle eviction check", goal: "Verify RcMap eviction" },
							}),
						);
						expect(initialized.ok).toBe(true);

						const opsCreated = yield* Effect.promise(() =>
							client.call("thread.create", {
								threadId: opsThreadId,
								projectId,
								role: "ops",
								inferenceProfileId: profileId,
							}),
						);
						expect(opsCreated.ok).toBe(true);

						const pmCreated = yield* Effect.promise(() =>
							client.call("thread.create", {
								threadId: pmThreadId,
								projectId,
								kind: "project",
								role: "project-manager",
								inferenceProfileId: profileId,
							}),
						);
						expect(pmCreated.ok).toBe(true);

						const principalSet = yield* Effect.promise(() =>
							client.call("project.op", {
								projectId,
								op: "executive_principal_set",
								args: {
									role: "manager",
									threadId: pmThreadId,
									audience: ["owner", "manager"],
									placement: { hostId: daemon.identity.hostId, epoch: 1 },
								},
							}),
						);
						expect(principalSet.ok).toBe(true);

						expect(isProjectDbOpen()).toBe(true);

						const commitsBeforeIdle = daemon.store.metrics().commits;
						const idleStarted = Date.now();
						while (isProjectDbOpen() && Date.now() - idleStarted < 10_000) {
							yield* Effect.sleep("50 millis");
						}
						const elapsedSec = Math.max((Date.now() - idleStarted) / 1000, 0.4);
						const commitsAfterIdle = daemon.store.metrics().commits;
						expect((commitsAfterIdle - commitsBeforeIdle) / elapsedSec).toBeLessThan(4);
						expect(isProjectDbOpen()).toBe(false);

						const readAfterEviction = yield* Effect.promise(() =>
							client.call("project.read", { projectId, view: "missions" }),
						);
						expect(readAfterEviction.ok).toBe(true);
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("stale forgetRetries entries are pruned on peer removal and project home transfer without 40 Hz spin", async () => {
		const { root, home } = makeTempHome("hudson-p035-forget-");
		const homeA = join(home, "host-a");
		const homeB = join(home, "host-b");
		const projectId = "proj_01J9MANT000000000000000061";
		const opsThreadId = "thr_01J9MANT000000000000000061";
		const profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
		const openMissions = (homeDir: string) =>
			Effect.gen(function* () {
				const { layout } = ensureHostLayoutSync(homeDir);
				const identity = yield* loadOrCreateHostIdentity(layout);
				const store = yield* openHostStoreWorker({ databasePath: layout.hostDb });
				const catalogue = yield* makeCatalogueService({
					db: store.sqlExecutor,
					http: webFetchToCatalogueHttp(fetch),
					userAgent: "hudson/1.0.0",
					credential: () => Effect.succeed(undefined),
				});
				const deliveries = makeDeliveryLedger(store);
				const orchestration = makeOrchestrationBridge(store, deliveries);
				const missions = yield* makeHostMissions(
					layout,
					identity,
					"1.0.0",
					store,
					catalogue,
					orchestration,
					makeAgentConnections({
						home: homeDir,
						hostId: identity.hostId,
						store,
						options: { env: {} },
						codexBroker: Effect.succeed(false),
					}),
					() => Effect.void,
					() => Effect.void,
					() => Effect.void,
				);
				return { layout, identity, store, missions };
			});
		const assertNoPastDue = async (
			missions: Effect.Success<ReturnType<typeof openMissions>>["missions"],
		) => {
			for (let i = 0; i < 5; i++) {
				await Effect.runPromise(missions.tick());
				const nextDue = await Effect.runPromise(missions.nextDueMs());
				if (nextDue !== null) {
					expect(nextDue - Date.now()).toBeGreaterThan(5_000);
				}
				await Effect.runPromise(Effect.sleep("30 millis"));
			}
		};
		const waitForForgetDue = async (
			missions: Effect.Success<ReturnType<typeof openMissions>>["missions"],
		) => {
			const deadline = Date.now() + 3_000;
			while (Date.now() < deadline) {
				const nextDue = await Effect.runPromise(missions.nextDueMs());
				if (nextDue !== null && nextDue - Date.now() < 6_000) return nextDue;
				await Effect.runPromise(Effect.sleep("25 millis"));
			}
			return await Effect.runPromise(missions.nextDueMs());
		};
		try {
			const scopeA = Effect.runSync(Scope.make());
			const scopeB = Effect.runSync(Scope.make());
			try {
				const hostA = await Effect.runPromise(openMissions(homeA).pipe(Scope.provide(scopeA)));
				const hostB = await Effect.runPromise(openMissions(homeB).pipe(Scope.provide(scopeB)));
				const peerB = {
					hostId: hostB.identity.hostId,
					socketPath: hostB.missions.network.socketPath,
					publicKey: hostB.identity.signingPublicJwk,
				};

				await Effect.runPromise(
					hostA.missions.network.enroll({
						projectId,
						profileId,
						homeHostId: hostA.identity.hostId,
						peers: [peerB],
					}),
				);
				const initOutcome = await Effect.runPromise(
					hostA.missions.home.apply({
						projectId,
						op: "project_init",
						args: { name: "Forget Retry Pruning", goal: "Prevent 40 Hz spin" },
						owner: true,
						requestId: Effect.runSync(mintUuidv7),
					}),
				);
				expect(initOutcome.status).toBe("applied");

				await Effect.runPromise(Scope.close(scopeB, Exit.void));

				await Effect.runPromise(
					hostA.missions.home.maintenanceConnection(projectId, (db) =>
						db.writeImmediate((tx) => {
							tx.run(
								"INSERT OR IGNORE INTO mem_source_tombstones VALUES(?,?,?,?,?,?,?,?)",
								projectId,
								opsThreadId,
								1,
								"digest_01",
								0,
								10,
								"mem_01",
								Date.now(),
							);
						}),
					),
				);

				await Effect.runPromise(hostA.missions.tick());
				const backoffDue = await waitForForgetDue(hostA.missions);
				expect(backoffDue).not.toBeNull();
				expect((backoffDue ?? 0) - Date.now()).toBeLessThan(5_500);

				await Effect.runPromise(Effect.sleep("550 millis"));
				await Effect.runPromise(
					hostA.missions.network.enroll({
						projectId,
						profileId,
						homeHostId: hostA.identity.hostId,
						peers: [],
					}),
				);
				await assertNoPastDue(hostA.missions);

				await Effect.runPromise(
					hostA.missions.network.enroll({
						projectId,
						profileId,
						homeHostId: hostA.identity.hostId,
						peers: [peerB],
					}),
				);
				hostA.missions.markHomeDirty(projectId);
				await Effect.runPromise(hostA.missions.tick());
				const backoffKvMove = await waitForForgetDue(hostA.missions);
				expect(backoffKvMove).not.toBeNull();
				expect((backoffKvMove ?? 0) - Date.now()).toBeLessThan(5_500);

				await Effect.runPromise(Effect.sleep("550 millis"));
				await Effect.runPromise(
					hostA.missions.network.enroll({
						projectId,
						profileId,
						homeHostId: hostB.identity.hostId,
						homeEpoch: 2,
						peers: [peerB],
					}),
				);
				await assertNoPastDue(hostA.missions);

				await Effect.runPromise(
					hostA.missions.network.enroll({
						projectId,
						profileId,
						homeHostId: hostA.identity.hostId,
						peers: [peerB],
					}),
				);
				hostA.missions.markHomeDirty(projectId);
				await Effect.runPromise(hostA.missions.tick());
				const backoffAgain = await waitForForgetDue(hostA.missions);
				expect(backoffAgain).not.toBeNull();
				expect((backoffAgain ?? 0) - Date.now()).toBeLessThan(5_500);

				await Effect.runPromise(Effect.sleep("550 millis"));
				await Effect.runPromise(
					hostA.missions.home.maintenanceConnection(projectId, (db) =>
						db.writeImmediate((tx) => {
							tx.run(
								"UPDATE project_meta SET home_host_id=?, home_epoch=2 WHERE id=?",
								hostB.identity.hostId,
								projectId,
							);
						}),
					),
				);
				await Effect.runPromise(hostA.missions.tick());
				await Effect.runPromise(Effect.sleep("100 millis"));
				await assertNoPastDue(hostA.missions);
			} finally {
				await Effect.runPromise(Scope.close(scopeA, Exit.void)).catch(() => {});
				await Effect.runPromise(Scope.close(scopeB, Exit.void)).catch(() => {});
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);
});

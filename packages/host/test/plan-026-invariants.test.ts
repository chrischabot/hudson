import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalBytes } from "@hudson/protocol/canonical";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { InferenceProfileId, ProjectId, RequestId, ThreadId } from "@hudson/protocol/ids";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError, startDaemonRuntime } from "../src/index.ts";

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

function daemonOpts(homePath: string) {
	return {
		homePath,
		version: "1.0.0",
		autoSpawnRunners: false,
		reconcileIntervalMs: 60_000,
		diskPressureIntervalMs: 60_000,
		deliveryPollIntervalMs: 60_000,
		schedulerIntervalMs: 60_000,
		sspWebSocket: false as const,
	};
}

describe("plan-026 invariants", () => {
	test("inference updateProfile propagates not_found, concurrent updateSettings merges keys, and closed store fails closed", async () => {
		const { root, home } = makeTempHome("hudson-p026-inf-");
		const profileId = Schema.decodeUnknownSync(InferenceProfileId)(
			"prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
		);
		const missingId = Schema.decodeUnknownSync(InferenceProfileId)(
			"prof_bbbbbbbbbbbbbbbbbbbbbbbbbb",
		);
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const daemon = yield* startDaemonRuntime(daemonOpts(home));

						const missingErr = yield* Effect.flip(
							daemon.inference.updateProfile(missingId, (current) => current),
						);
						expect(missingErr).toBeInstanceOf(HostCallError);
						expect(missingErr.code).toBe("not_found");

						yield* Effect.all(
							[
								daemon.inference.updateSettings(profileId, (c) => ({ ...c, label: "Alpha" })),
								daemon.inference.updateSettings(profileId, (c) => ({ ...c, pacing: false })),
								daemon.inference.updateSettings(profileId, (c) => ({
									...c,
									maxConcurrentRuns: 4,
								})),
								daemon.inference.updateSettings(profileId, (c) => ({
									...c,
									defaultProfile: true,
								})),
								daemon.inference.updateSettings(profileId, (c) => ({
									...c,
									backgroundConsentVersion: 1,
								})),
							],
							{ concurrency: "unbounded" },
						);

						const merged = yield* daemon.inference.settings(profileId);
						expect(merged).toMatchObject({
							label: "Alpha",
							pacing: false,
							maxConcurrentRuns: 4,
							defaultProfile: true,
							backgroundConsentVersion: 1,
						});

						yield* daemon.store.close;

						expect(yield* daemon.inference.fenced(profileId)).toBe(true);

						const capsErr = yield* Effect.flip(daemon.inference.budgetCaps);
						expect(capsErr).toBeInstanceOf(HostCallError);
						expect(capsErr.code).toBe("unavailable");

						const settingsReadErr = yield* Effect.flip(daemon.inference.settings(profileId));
						expect(settingsReadErr).toBeInstanceOf(HostCallError);
						expect(settingsReadErr.code).toBe("unavailable");

						const settingsWriteErr = yield* Effect.flip(
							daemon.inference.updateSettings(profileId, (c) => ({ ...c, label: "Wiped" })),
						);
						expect(settingsWriteErr).toBeInstanceOf(HostCallError);
						expect(settingsWriteErr.code).toBe("unavailable");

						const reqId = Schema.decodeUnknownSync(RequestId)(yield* mintUuidv7);
						const govErr = yield* Effect.flip(
							Effect.scoped(
								daemon.inference.governor.acquireLease({
									requestId: reqId,
									profileId,
									priority: "background",
									backgroundConsentVersion: 1,
								}),
							),
						);
						expect(govErr.code).toBe("budget_exceeded");

						const capResult = yield* daemon.inference.capacity.acquire(
							{
								requestId: reqId,
								profileId,
								priority: "interactive",
							},
							{
								runnerInstanceId: "r-p026-test",
								threadId: "thr_01J9MANT000000000000000900",
								isClosed: () => false,
								notify: () => Effect.void,
							},
						);
						expect(capResult).toEqual({ denied: "auth_required", detail: "signed_out" });
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const reopened = yield* startDaemonRuntime(daemonOpts(home));
						const persisted = yield* reopened.inference.settings(profileId);
						expect(persisted).toMatchObject({
							label: "Alpha",
							pacing: false,
							maxConcurrentRuns: 4,
							defaultProfile: true,
							backgroundConsentVersion: 1,
						});
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reserved schedule occurrences replay across daemon restart and transient admitWake refusal", async () => {
		const { root, home } = makeTempHome("hudson-p026-sched-");
		const threadId = Schema.decodeUnknownSync(ThreadId)("thr_01J9MANT000000000000000901");
		const scheduleId = "sch_p026_replay_01";
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const daemon1 = yield* startDaemonRuntime(daemonOpts(home));
						const client = yield* Effect.acquireRelease(
							Effect.promise(() =>
								connectOwnerSsp(daemon1.discovery.ownerSock, daemon1.discovery.ownerToken ?? ""),
							),
							(c) => Effect.sync(() => c.close()),
						);
						const created = yield* Effect.promise(() =>
							client.call("thread.create", { threadId, title: "Schedule replay" }),
						);
						expect(created.ok).toBe(true);

						const dueAtIso = new Date(Date.now() + 20).toISOString();
						const scheduled = yield* Effect.promise(() =>
							client.call("schedule.create", {
								scheduleId,
								ownerKind: "thread",
								ownerId: threadId,
								jobName: "wake_replay",
								spec: { at: dueAtIso },
								exact: true,
								payload: { threadId },
							}),
						);
						expect(scheduled.ok).toBe(true);

						yield* Effect.sleep(35);
						const reserved = yield* daemon1.scheduler.collectDueOccurrences();
						expect(reserved).toHaveLength(1);
						expect(reserved[0]?.scheduleId).toBe(scheduleId);
						expect(reserved[0]?.jobName).toBe("wake_replay");
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const daemon2 = yield* startDaemonRuntime(daemonOpts(home));

						yield* daemon2.store.write((tx) => {
							tx.run("UPDATE placements SET state = 'migrating' WHERE thread_id = ?", threadId);
						});
						const blockedCount = yield* daemon2.runSchedulerTickOnce();
						expect(blockedCount).toBe(0);

						const deliveriesWhileBlocked = yield* daemon2.deliveries.listForThread(threadId);
						expect(deliveriesWhileBlocked).toHaveLength(0);

						const runWhileBlocked = yield* daemon2.store.read((tx) =>
							tx.get<{ readonly state: string; readonly attempts: number }>(
								"SELECT state, attempts FROM host_schedule_runs WHERE schedule_id = ?",
								scheduleId,
							),
						);
						expect(runWhileBlocked).toEqual({ state: "reserved", attempts: 1 });

						const blockedCount2 = yield* daemon2.runSchedulerTickOnce();
						expect(blockedCount2).toBe(0);

						const runAfterSecondFail = yield* daemon2.store.read((tx) =>
							tx.get<{ readonly state: string; readonly attempts: number }>(
								"SELECT state, attempts FROM host_schedule_runs WHERE schedule_id = ?",
								scheduleId,
							),
						);
						expect(runAfterSecondFail).toEqual({ state: "reserved", attempts: 2 });

						yield* daemon2.store.write((tx) => {
							tx.run("UPDATE placements SET state = 'settled' WHERE thread_id = ?", threadId);
						});
						const skippedWhileBackedOff = yield* daemon2.runSchedulerTickOnce();
						expect(skippedWhileBackedOff).toBe(0);
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const daemon3 = yield* startDaemonRuntime(daemonOpts(home));
						expect((yield* daemon3.scheduler.listReservedOccurrences()).length).toBe(1);
						const replayedCount = yield* daemon3.runSchedulerTickOnce();
						expect(replayedCount).toBe(1);

						const deliveriesAfterReplay = yield* daemon3.deliveries.listForThread(threadId);
						expect(deliveriesAfterReplay).toHaveLength(1);
						expect(deliveriesAfterReplay[0]?.kind).toBe("wake");

						const runAfterReplay = yield* daemon3.store.read((tx) =>
							tx.get<{ readonly state: string; readonly next_retry_ms: number | null }>(
								"SELECT state, next_retry_ms FROM host_schedule_runs WHERE schedule_id = ?",
								scheduleId,
							),
						);
						expect(runAfterReplay).toEqual({ state: "done", next_retry_ms: null });

						const secondTickCount = yield* daemon3.runSchedulerTickOnce();
						expect(secondTickCount).toBe(0);
						expect(yield* daemon3.deliveries.listForThread(threadId)).toHaveLength(1);
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("mission-move and home-maintenance unwrap HostCallError fenced refusals from store.write", async () => {
		const { root: rootA, home: homeA } = makeTempHome("hudson-p026-move-a-");
		const { root: rootB, home: homeB } = makeTempHome("hudson-p026-move-b-");
		const projectId = Schema.decodeUnknownSync(ProjectId)("proj_01J9MANT000000000000000902");
		const profileId = Schema.decodeUnknownSync(InferenceProfileId)(
			"prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
		);
		const threadId = Schema.decodeUnknownSync(ThreadId)("thr_01J9MANT000000000000000902");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const daemonA = yield* startDaemonRuntime(daemonOpts(homeA));
						const daemonB = yield* startDaemonRuntime(daemonOpts(homeB));
						const clientA = yield* Effect.acquireRelease(
							Effect.promise(() =>
								connectOwnerSsp(daemonA.discovery.ownerSock, daemonA.discovery.ownerToken ?? ""),
							),
							(c) => Effect.sync(() => c.close()),
						);
						const clientB = yield* Effect.acquireRelease(
							Effect.promise(() =>
								connectOwnerSsp(daemonB.discovery.ownerSock, daemonB.discovery.ownerToken ?? ""),
							),
							(c) => Effect.sync(() => c.close()),
						);

						const peerA = {
							hostId: daemonA.identity.hostId,
							publicKey: daemonA.identity.signingPublicJwk,
							socketPath: join(homeA, "mission.sock"),
						};
						const peerB = {
							hostId: daemonB.identity.hostId,
							publicKey: daemonB.identity.signingPublicJwk,
							socketPath: join(homeB, "mission.sock"),
						};
						expect(
							(yield* Effect.promise(() =>
								clientA.call("mission.network.configure", {
									projectId,
									profileId,
									homeHostId: daemonA.identity.hostId,
									peers: [peerB],
								}),
							)).ok,
						).toBe(true);
						expect(
							(yield* Effect.promise(() =>
								clientB.call("mission.network.configure", {
									projectId,
									profileId,
									homeHostId: daemonA.identity.hostId,
									peers: [peerA],
								}),
							)).ok,
						).toBe(true);

						const threadRes = yield* Effect.promise(() =>
							clientA.call("thread.create", {
								threadId,
								projectId,
								title: "Move fenced unwrap",
							}),
						);
						expect(threadRes.ok).toBe(true);

						const migrationId = yield* mintUuidv7;
						yield* daemonA.store.write((tx) => {
							tx.run(
								"INSERT INTO host_mission_moves(id, project, thread, source, target, epoch, state, exclusions) VALUES(?, ?, ?, ?, ?, 1, 'preparing', ?)",
								migrationId,
								projectId,
								threadId,
								daemonA.identity.hostId,
								daemonB.identity.hostId,
								'["a"]',
							);
						});

						const moveRes = yield* Effect.promise(() =>
							clientA.call("thread.move", {
								threadId,
								destinationHostId: daemonB.identity.hostId,
								migrationId,
								excludedSecretPaths: ["b"],
							}),
						);
						expect(moveRes.ok).toBe(false);
						if (!moveRes.ok) {
							expect(moveRes.error.code).toBe("fenced");
						}

						const claimId = yield* mintUuidv7;
						yield* daemonB.store.setKv(`recovery_state:${projectId}`, {
							pending: [],
							claimed: claimId,
						});

						const message = {
							source: daemonA.identity.hostId,
							target: daemonB.identity.hostId,
							project: projectId,
							action: "home-checkpoint-begin",
							body: { request: yield* mintUuidv7 },
							nonce: yield* mintUuidv7,
							expires: (yield* Effect.sync(() => Date.now())) + 30_000,
						};
						const signature = base64UrlEncode(
							daemonA.identity.signEs256(canonicalBytes(["hudson/mission/request", message])),
						);
						const peerRes = yield* Effect.promise(() =>
							fetch("http://localhost/mission", {
								unix: join(homeB, "mission.sock"),
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({ message, signature }),
							}),
						);
						expect(peerRes.status).toBe(403);
					}),
				),
			);
		} finally {
			rmSync(rootA, { recursive: true, force: true });
			rmSync(rootB, { recursive: true, force: true });
		}
	});
});

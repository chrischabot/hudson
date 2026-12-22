import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { ScheduleEngine, ScheduleEngineLive } from "@hudson/events/schedule";
import { getRunAdmissionForStore } from "@hudson/host/admission";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { openHostStoreWorker } from "@hudson/host/store";
import { runCoordinatorSweep } from "@hudson/project";
import { openProjectDatabase } from "@hudson/project/storage";
import type { ScheduleId } from "@hudson/protocol/ids";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const tempRoots: string[] = [];
const makeTempRoot = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

test("host.pause/halt writes target='*', blocks dispatch, and thread.continue preserves damaged quarantine while releasing suspended deliveries", async () => {
	await using clean = new AsyncDisposableStack();
	let providerCalls = 0;
	const { endpoint } = startResponses(() => {
		providerCalls += 1;
		return "Dispatched answer.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadSuspended = "thr_01J9MANT000000000000000931";
	const threadDamaged = "thr_01J9MANT000000000000000932";
	await host.call("thread.create", {
		threadId: threadSuspended,
		title: "Suspended thread",
		inferenceProfileId: profileId,
	});
	await host.call("thread.create", {
		threadId: threadDamaged,
		title: "Damaged thread",
		inferenceProfileId: profileId,
	});

	await host.call("host.pause", { reason: "maintenance" });
	const hostDbRead = new Database(join(host.home, "host.sqlite"), { readonly: true });
	try {
		const hostSusp = hostDbRead
			.query<{ readonly scope: string; readonly target: string; readonly reason: string }, []>(
				"SELECT scope, target, reason FROM suspensions WHERE scope = 'host'",
			)
			.all();
		expect(hostSusp).toEqual([{ scope: "host", target: "*", reason: "paused" }]);
	} finally {
		hostDbRead.close();
	}

	await host.call("thread.submit", { threadId: threadSuspended, text: "Hold while paused" });
	await until(async () => {
		const db = new Database(join(host.home, "host.sqlite"), { readonly: true });
		db.run("PRAGMA busy_timeout = 5000");
		try {
			const row = db
				.query<{ readonly n: number }, [string]>(
					"SELECT count(*) AS n FROM deliveries WHERE thread_id = ?",
				)
				.get(threadSuspended);
			return (row?.n ?? 0) >= 1 ? true : undefined;
		} finally {
			db.close();
		}
	});
	expect(providerCalls).toBe(0);

	await host.call("host.resume", {});
	await until(async () => (providerCalls >= 1 ? true : undefined), 30_000);

	await host.call("thread.submit", { threadId: threadDamaged, text: "Seed thread.sqlite" });
	await until(async () => (providerCalls >= 2 ? true : undefined), 30_000);
	await host.call("thread.suspend", { threadId: threadDamaged });
	await until(async () => {
		try {
			await host.call("thread.continue", { thread: threadDamaged });
			return true;
		} catch {
			return undefined;
		}
	}, 30_000);
	writeFileSync(join(host.home, "threads", threadDamaged, "thread.sqlite"), "CORRUPT_HEADER");
	rmSync(join(host.home, "threads", threadDamaged, "thread.sqlite-wal"), { force: true });
	rmSync(join(host.home, "threads", threadDamaged, "thread.sqlite-shm"), { force: true });
	await host.call("thread.submit", { threadId: threadDamaged, text: "Trigger damage quarantine" });
	await until(async () => {
		const db = new Database(join(host.home, "host.sqlite"), { readonly: true });
		db.run("PRAGMA busy_timeout = 5000");
		try {
			const row = db
				.query<{ readonly placement_state: string }, [string]>(
					"SELECT placement_state FROM threads WHERE thread_id = ?",
				)
				.get(threadDamaged);
			return row?.placement_state === "quarantined" ? true : undefined;
		} finally {
			db.close();
		}
	});

	await host.call("host.pause", { reason: "hold_before_suspend" });
	await host.call("thread.submit", { threadId: threadSuspended, text: "Released delivery" });
	await host.call("thread.suspend", { threadId: threadSuspended });
	await host.call("host.resume", {});
	await until(async () => {
		const db = new Database(join(host.home, "host.sqlite"), { readonly: true });
		db.run("PRAGMA busy_timeout = 5000");
		try {
			const row = db
				.query<{ readonly n: number }, [string]>(
					"SELECT count(*) AS n FROM deliveries WHERE thread_id = ? AND state = 'held' AND hold_reason = 'suspended'",
				)
				.get(threadSuspended);
			return (row?.n ?? 0) >= 1 ? true : undefined;
		} finally {
			db.close();
		}
	});

	await expect(host.call("thread.continue", { thread: threadDamaged })).rejects.toThrow();
	const hostDbVerify = new Database(join(host.home, "host.sqlite"), { readonly: true });
	hostDbVerify.run("PRAGMA busy_timeout = 5000");
	try {
		const damagedStillThere = hostDbVerify
			.query<{ readonly placement_state: string }, [string]>(
				"SELECT placement_state FROM threads WHERE thread_id = ?",
			)
			.get(threadDamaged);
		expect(damagedStillThere?.placement_state).toBe("quarantined");
	} finally {
		hostDbVerify.close();
	}

	await until(async () => {
		try {
			await host.call("thread.continue", { thread: threadSuspended });
			return true;
		} catch {
			return undefined;
		}
	}, 30_000);
	await until(async () => (providerCalls >= 3 ? true : undefined), 30_000);
	const hostDbAfterContinue = new Database(join(host.home, "host.sqlite"), { readonly: true });
	hostDbAfterContinue.run("PRAGMA busy_timeout = 5000");
	try {
		const heldLeft = hostDbAfterContinue
			.query<{ readonly n: number }, [string]>(
				"SELECT count(*) AS n FROM deliveries WHERE thread_id = ? AND state = 'held'",
			)
			.get(threadSuspended);
		expect(heldLeft?.n ?? -1).toBe(0);
	} finally {
		hostDbAfterContinue.close();
	}

	const haltRoot = makeTempRoot("hh-admit-halt-");
	const haltHome = join(haltRoot, "home");
	const candThread = "thr_01J9MANT000000000000000939";
	const dummySpawner = () =>
		Effect.succeed({
			pid: process.pid,
			bootId: "",
			processStart: "",
			exited: new Promise<number>(() => {}),
			stderrTail: () => "",
			kill: () => {},
			isAlive: () => true,
		});

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const rt1 = yield* startDaemonRuntime({
					homePath: haltHome,
					autoSpawnRunners: false,
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
					spawner: dummySpawner,
				});
				const owner1 = openOwnerSocket({
					ownerSock: rt1.discovery.ownerSock,
					ownerToken: rt1.discovery.ownerToken ?? "",
				});
				yield* Effect.promise(() =>
					owner1("thread.create", { threadId: candThread, title: "Cand" }),
				);
				yield* Effect.promise(() => owner1("host.halt", { reason: "maintenance_halt" }));
				yield* Effect.promise(() =>
					owner1("thread.submit", { threadId: candThread, text: "Queued while halted" }),
				);
				yield* rt1.shutdown("stop");
			}),
		),
	);

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const store = yield* openHostStoreWorker({
					databasePath: join(haltHome, "host.sqlite"),
				});
				const admission = getRunAdmissionForStore(store);
				const candidatesWhileHalted = yield* admission.selectCandidates();
				expect(candidatesWhileHalted).toHaveLength(0);
			}),
		),
	);

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const rt2 = yield* startDaemonRuntime({
					homePath: haltHome,
					autoSpawnRunners: false,
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
					spawner: dummySpawner,
				});
				const owner2 = openOwnerSocket({
					ownerSock: rt2.discovery.ownerSock,
					ownerToken: rt2.discovery.ownerToken ?? "",
				});
				yield* Effect.promise(() => owner2("host.resume", {}));
				yield* rt2.shutdown("stop");
			}),
		),
	);

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const store = yield* openHostStoreWorker({
					databasePath: join(haltHome, "host.sqlite"),
				});
				const admission = getRunAdmissionForStore(store);
				const candidatesAfterResume = yield* admission.selectCandidates();
				expect(candidatesAfterResume).toHaveLength(1);
				const candidate = candidatesAfterResume[0];
				if (!candidate) throw new Error("missing candidate");
				const admitted = yield* admission.tryAdmit(candidate, () => Effect.void);
				expect(admitted.admitted).toBe(true);
				yield* admission.releaseSlot(candThread);
			}),
		),
	);
}, 60_000);

test("multi-reader SQLite WAL pool keeps read p99 under 5ms under sustained write load", async () => {
	const root = makeTempRoot("hh-wal-p99-");
	ensurePrivateDirectorySync(root, { recursive: true });
	const dbPath = join(root, "wal-pool.sqlite");

	const latenciesMs = await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const store = yield* openHostStoreWorker({ databasePath: dbPath });
				for (let i = 0; i < 100; i++) {
					yield* store.setKv(`bench:seed:${i}`, `seed-${i}`);
				}

				const writer = Effect.forEach(
					Array.from({ length: 40 }, (_, idx) => idx),
					(idx) => store.setKv(`bench:write:${idx}`, "x".repeat(512)),
					{ concurrency: 1 },
				);

				const readerQueries = Effect.all(
					Array.from({ length: 200 }, (_, idx) =>
						Effect.gen(function* () {
							const t0 = performance.now();
							const row = yield* store.read((tx) =>
								tx.get<{ readonly value_json: string }>(
									"SELECT value_json FROM kv WHERE key = ?",
									`bench:seed:${idx % 100}`,
								),
							);
							expect(row?.value_json).toBe(JSON.stringify(`seed-${idx % 100}`));
							return performance.now() - t0;
						}),
					),
					{ concurrency: 4 },
				);

				const [, samples] = yield* Effect.all([writer, readerQueries], { concurrency: 2 });
				return samples;
			}),
		),
	);

	const sorted = [...latenciesMs].sort((a, b) => a - b);
	const p99 = sorted[Math.floor(sorted.length * 0.99)] ?? 0;
	expect(p99).toBeLessThan(5);
});

test(":00 cron advances strictly monotonically and coordinator sweep catches premature idle workers and workspace overlaps", async () => {
	const tStart = Date.UTC(2026, 11, 20, 11, 59, 0, 0);
	const HOUR = 3_600_000;

	await Effect.runPromise(
		Effect.gen(function* () {
			yield* TestClock.setTime(tStart);
			const sched = yield* ScheduleEngine;

			const exactState = yield* sched.create({
				scheduleId: "sch_exact_00" as ScheduleId,
				spec: { cron: "0 * * * *" },
				timezone: "UTC",
				exact: true,
			});
			expect(exactState.nextDeadlineMs).toBe(Date.UTC(2026, 11, 20, 12, 0, 0, 0));

			let current = exactState;
			for (let hour = 12; hour <= 15; hour++) {
				const expectedSlot = Date.UTC(2026, 11, 20, hour, 0, 0, 0);
				expect(current.nextDeadlineMs).toBe(expectedSlot);
				yield* TestClock.setTime(expectedSlot);
				const rec = yield* sched.recompute(current, "timer");
				expect(rec.due?.slotMs).toBe(expectedSlot);
				current = yield* sched.completeOccurrence(rec.state, expectedSlot);
				expect(current.nextDeadlineMs).toBe(expectedSlot + HOUR);
			}

			yield* TestClock.setTime(Date.UTC(2026, 11, 20, 15, 30, 0, 0));
			const jitteredState = yield* sched.create({
				scheduleId: "sch_jitter_00" as ScheduleId,
				spec: { cron: "0 * * * *" },
				timezone: "UTC",
				exact: false,
				jitterKey: "host-cron-key-1",
			});
			const expectedSlot0 = Date.UTC(2026, 11, 20, 16, 0, 0, 0);
			expect(jitteredState.nextDeadlineMs).toBeGreaterThanOrEqual(expectedSlot0);
			yield* TestClock.setTime((jitteredState.nextDeadlineMs ?? 0) + 1);
			const jitterRec = yield* sched.recompute(jitteredState, "timer");
			expect(jitterRec.due?.slotMs).toBe(expectedSlot0);
			const afterJitterFire = yield* sched.completeOccurrence(jitterRec.state, expectedSlot0);
			expect(afterJitterFire.nextDeadlineMs).toBeGreaterThanOrEqual(
				Date.UTC(2026, 11, 20, 17, 0, 0, 0),
			);
		}).pipe(Effect.provide(ScheduleEngineLive), Effect.provide(TestClock.layer())),
	);

	const root = makeTempRoot("hh-sweep-idle-overlap-");
	const projectDbPath = join(root, "project.sqlite");
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const conn = yield* openProjectDatabase(projectDbPath);
				const baseWorker = {
					hostId: "host_1",
					epoch: 1,
					threadId: "thr_idle_1",
					bindingId: "bind_idle_1",
					kind: "formal_seat" as const,
					runId: "run_idle_1",
					sourceRevision: 1,
					state: "idle" as const,
					hostReachable: true,
					silentForMs: 5_000,
				};
				const sweep1 = yield* runCoordinatorSweep(conn, [baseWorker], 1_760_000_000_000);
				expect(sweep1.incidents.some((i) => i.reason === "worker_premature_idle")).toBe(true);

				const overlapSweep = yield* runCoordinatorSweep(
					conn,
					[
						{
							...baseWorker,
							threadId: "thr_w1",
							bindingId: "bind_w1",
							runId: "run_w1",
							state: "running",
							repoId: "repo_hudson",
							workspaceMode: "independent",
							changedPaths: ["./src/shared.ts"],
						},
						{
							...baseWorker,
							threadId: "thr_w2",
							bindingId: "bind_w2",
							runId: "run_w2",
							state: "running",
							repoId: "repo_hudson",
							workspaceMode: "independent",
							renamedPaths: [{ from: "src/old.ts", to: "src/shared.ts" }],
						},
					],
					1_760_000_001_000,
				);
				expect(overlapSweep.incidents.some((i) => i.reason === "workspace_overlap")).toBe(true);
			}),
		),
	);
});

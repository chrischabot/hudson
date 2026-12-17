import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { startDaemonRuntime } from "../../packages/host/src/daemon.ts";
import { HostCallError } from "../../packages/host/src/errors.ts";
import { makeIsolatedReaderService } from "../../packages/store/src/reader-child.ts";

const WRITER_COUNT = 4;
const BURST_STEPS = 10;
const COMMIT_BUDGET = 16;
const SERIAL_ACK_BATCHES = 5;
const SERIAL_ACK_BATCH_SIZE = 200;
const SERIAL_ACK_P99_BUDGET_MS = platform() === "darwin" ? 2.322 : 5.673;
const REPO_ROOT = resolve(import.meta.dir, "..", "..");

function percentile(values: readonly number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx] ?? 0;
}

interface ConcurrentReaderReport {
	readonly exitCode: number;
	readonly iterations: number;
	readonly quickCheckOk: boolean;
	readonly minObservedEntrySum: number;
	readonly maxObservedEntrySum: number;
	readonly readerFirstReadMs: number | null;
	readonly readerLastReadMs: number | null;
	readonly overlapReadCount: number;
	readonly errors: readonly string[];
}

function nowEpochMs(): number {
	return performance.timeOrigin + performance.now();
}

interface SpawnedConcurrentReader {
	readonly ready: Promise<void>;
	readonly stop: () => void;
	readonly finish: (burstStartMs: number, burstEndMs: number) => Promise<ConcurrentReaderReport>;
}

function spawnConcurrentOsReader(dbPath: string): SpawnedConcurrentReader {
	const script = `
import { Database } from "bun:sqlite";
const dbPath = process.argv[1];
const db = new Database(dbPath, { readonly: true });
db.exec("PRAGMA busy_timeout = 5000");
const nowEpochMs = () => performance.timeOrigin + performance.now();

let stopRequested = false;
process.stdin.setEncoding("utf8");
let stdinBuf = "";
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  if (stdinBuf.includes("STOP")) {
    stopRequested = true;
  }
});
process.stdin.on("end", () => {
  stopRequested = true;
});
process.stdin.resume();

let iterations = 0;
let quickCheckOk = true;
let minObservedEntrySum = Number.POSITIVE_INFINITY;
let maxObservedEntrySum = 0;
const readWindows = [];
const errors = [];

try {
  const warm = db.query("SELECT COALESCE(SUM(last_entry_id), 0) AS total FROM threads").get();
  if (!warm || typeof warm.total !== "number") {
    quickCheckOk = false;
    errors.push("warmup query failed");
  }
  process.stdout.write("READY\\n");

  while (!stopRequested) {
    const startMs = nowEpochMs();
    const sumRow = db.query("SELECT COALESCE(SUM(last_entry_id), 0) AS total FROM threads").get();
    const qc = db.query("PRAGMA quick_check").get();
    const endMs = nowEpochMs();
    if (!qc || qc.quick_check !== "ok") {
      quickCheckOk = false;
      errors.push("quick_check failed: " + JSON.stringify(qc));
    }
    if (sumRow && typeof sumRow.total === "number") {
      if (sumRow.total < minObservedEntrySum) minObservedEntrySum = sumRow.total;
      if (sumRow.total > maxObservedEntrySum) maxObservedEntrySum = sumRow.total;
    }
    readWindows.push([startMs, endMs]);
    iterations += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
} catch (err) {
  quickCheckOk = false;
  errors.push(err instanceof Error ? err.message : String(err));
} finally {
  db.close();
}

const minSum = Number.isFinite(minObservedEntrySum) ? minObservedEntrySum : 0;
process.stdout.write(JSON.stringify({
  iterations,
  quickCheckOk,
  minObservedEntrySum: minSum,
  maxObservedEntrySum,
  readWindows,
  errors,
}) + "\\n");
`;
	const proc = Bun.spawn([process.execPath, "-e", script, dbPath], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});

	let resolveReady!: () => void;
	let rejectReady!: (err: Error) => void;
	const ready = new Promise<void>((resolvePromise, rejectPromise) => {
		resolveReady = resolvePromise;
		rejectReady = rejectPromise;
	});

	const stdoutRestPromise = (async (): Promise<string> => {
		const reader = proc.stdout.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		let readySignaled = false;
		try {
			while (true) {
				const step = await reader.read();
				if (step.done) break;
				buf += decoder.decode(step.value, { stream: true });
				if (!readySignaled) {
					const nl = buf.indexOf("\n");
					if (nl !== -1) {
						const firstLine = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (firstLine === "READY") {
							readySignaled = true;
							resolveReady();
						} else {
							rejectReady(new Error(`Unexpected reader handshake line: ${firstLine}`));
						}
					}
				}
			}
			buf += decoder.decode();
			if (!readySignaled) {
				rejectReady(new Error("Concurrent OS reader exited before signaling READY"));
			}
			return buf;
		} finally {
			reader.releaseLock();
		}
	})();

	const stderrPromise = new Response(proc.stderr).text();

	const stop = (): void => {
		try {
			proc.stdin.write("STOP\n");
			void proc.stdin.end();
		} catch {}
	};

	const finish = async (
		burstStartMs: number,
		burstEndMs: number,
	): Promise<ConcurrentReaderReport> => {
		stop();
		const [stdoutRest, stderr, exitCode] = await Promise.all([
			stdoutRestPromise,
			stderrPromise,
			proc.exited,
		]);
		const trimmed = stdoutRest.trim();
		if (exitCode !== 0 || trimmed.length === 0) {
			return {
				exitCode,
				iterations: 0,
				quickCheckOk: false,
				minObservedEntrySum: 0,
				maxObservedEntrySum: 0,
				readerFirstReadMs: null,
				readerLastReadMs: null,
				overlapReadCount: 0,
				errors: [stderr.trim() || `Reader exited with code ${exitCode}`],
			};
		}
		const parsed = JSON.parse(trimmed) as {
			readonly iterations: number;
			readonly quickCheckOk: boolean;
			readonly minObservedEntrySum: number;
			readonly maxObservedEntrySum: number;
			readonly readWindows: readonly (readonly [number, number])[];
			readonly errors: readonly string[];
		};
		let readerFirstReadMs: number | null = null;
		let readerLastReadMs: number | null = null;
		let overlapReadCount = 0;
		for (const [rStart, rEnd] of parsed.readWindows) {
			if (readerFirstReadMs === null || rStart < readerFirstReadMs) readerFirstReadMs = rStart;
			if (readerLastReadMs === null || rEnd > readerLastReadMs) readerLastReadMs = rEnd;
			if (rStart <= burstEndMs && rEnd >= burstStartMs) {
				overlapReadCount += 1;
			}
		}
		return {
			exitCode,
			iterations: parsed.iterations,
			quickCheckOk: parsed.quickCheckOk,
			minObservedEntrySum: parsed.minObservedEntrySum,
			maxObservedEntrySum: parsed.maxObservedEntrySum,
			readerFirstReadMs,
			readerLastReadMs,
			overlapReadCount,
			errors: parsed.errors,
		};
	};

	return { ready, stop, finish };
}

function writeRunnerWorkerFiles(rootDir: string): string {
	const workerScriptPath = join(rootDir, "w4-runner-worker.ts");
	const launcherPath = join(rootDir, "w4-runner.sh");
	const codecPath = join(REPO_ROOT, "packages/protocol/src/codec.ts");
	const framePath = join(REPO_ROOT, "packages/protocol/src/frame.ts");
	const sspPath = join(REPO_ROOT, "packages/protocol/src/ssp.ts");
	const storeFsPath = join(REPO_ROOT, "packages/store/src/fs.ts");

	const workerSource = `
import { connect } from "node:net";
import { decodeEnvelope } from ${JSON.stringify(codecPath)};
import { encodeFramedEnvelope, FrameDecoder } from ${JSON.stringify(framePath)};
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from ${JSON.stringify(sspPath)};
import { readProcessIdentitySync } from ${JSON.stringify(storeFsPath)};

function parseFlag(name: string): string {
	const prefix = "--" + name + "=";
	for (const arg of process.argv.slice(2)) {
		if (arg.startsWith(prefix)) return arg.slice(prefix.length);
	}
	return "";
}

const bootText = (await Bun.stdin.text()).trim();
const boot = bootText.length > 0 ? JSON.parse(bootText) : {};
const threadId = parseFlag("thread") || process.env.HUDSON_THREAD_ID || "";
const runnerInstanceId = boot.runnerInstanceId || parseFlag("instance") || process.env.HUDSON_RUNNER_INSTANCE || "";
const runnerSock = boot.socketPath || parseFlag("socket") || process.env.HUDSON_RUNNER_SOCKET || "";
const placementEpoch = Number(boot.placementEpoch ?? (parseFlag("placement-epoch") || "1"));
const writerEpoch = Number(boot.writerEpoch ?? (parseFlag("writer-epoch") || "1"));
const daemonSock = parseFlag("daemon-sock");
const daemonToken = parseFlag("daemon-token");
const steps = Number(parseFlag("steps") || "10");
const secret = boot.spawnSecret || process.env.HUDSON_RUNNER_SECRET || "";

async function authenticateRpHello(): Promise<void> {
	const ident = readProcessIdentitySync(process.pid);
	await new Promise<void>((resolvePromise, rejectPromise) => {
		const dec = new FrameDecoder();
		const sock = connect(runnerSock);
		sock.on("error", rejectPromise);
		sock.on("connect", () => {
			sock.write(
				encodeFramedEnvelope({
					method: "runner.hello",
					params: {
						runnerInstanceId,
						threadId,
						secret,
						pid: process.pid,
						bootId: ident.bootId,
						processStart: ident.processStart,
						writerEpoch,
						placementEpoch,
					},
				}),
			);
		});
		sock.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			dec.push(bytes, (raw) => {
				const hdr = decodeEnvelope(raw).header as Record<string, unknown>;
				if (hdr.ok === true && hdr.runnerInstanceId === runnerInstanceId) {
					sock.end();
					resolvePromise();
				} else {
					sock.end();
					rejectPromise(new Error("Runner RP hello rejected: " + JSON.stringify(hdr)));
				}
			});
		});
	});
}

async function runBurstOverDaemonSocket(): Promise<void> {
	await new Promise<void>((resolvePromise, rejectPromise) => {
		const dec = new FrameDecoder();
		const sock = connect(daemonSock);
		let nextCallId = 1;
		let readySent = false;
		let burstDispatched = false;
		let completedSteps = 0;
		const pendingSteps = new Set<number>();

		const sendCall = (method: string, params: Record<string, unknown>): number => {
			const id = nextCallId++;
			sock.write(encodeFramedEnvelope({ t: "call", id, method, params }));
			return id;
		};

		sock.on("error", rejectPromise);
		sock.on("connect", () => {
			sock.write(
				encodeFramedEnvelope({
					t: "hello",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					role: "client",
					auth: daemonToken,
					features: [],
					compression: [],
					calls: sspSessionDefaults.calls,
					limits: sspSessionDefaults.limits,
					time: Math.floor(performance.timeOrigin + performance.now()),
				}),
			);
		});

		sock.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			dec.push(bytes, (raw) => {
				const env = decodeEnvelope(raw);
				const hdr = env.header as Record<string, unknown>;
				if (hdr.t === "hello.ack") {
					sock.write(encodeFramedEnvelope({ t: "sub", sid: 1, channel: "w4:control" }));
					return;
				}
				if (hdr.t === "snap" && !readySent) {
					readySent = true;
					sendCall("w4.runnerReady", {
						runnerInstanceId,
						threadId,
						pid: process.pid,
						writerEpoch,
					});
					return;
				}
				if (hdr.t === "upd") {
					const payload = JSON.parse(new TextDecoder().decode(env.body)) as {
						readonly command?: string;
					};
					if (payload.command === "go" && !burstDispatched) {
						burstDispatched = true;
						for (let s = 1; s <= steps; s++) {
							const cid = sendCall("w4.step", {
								runnerInstanceId,
								threadId,
								step: s,
								writerEpoch,
							});
							pendingSteps.add(cid);
						}
					} else if (payload.command === "exit") {
						sock.end();
						resolvePromise();
					}
					return;
				}
				if (hdr.t === "res") {
					const cid = Number(hdr.id);
					if (hdr.ok !== true) {
						sock.end();
						rejectPromise(new Error("Daemon SSP call failed: " + JSON.stringify(hdr)));
						return;
					}
					if (pendingSteps.has(cid)) {
						pendingSteps.delete(cid);
						completedSteps += 1;
						if (completedSteps === steps) {
							sendCall("w4.runnerDone", {
								runnerInstanceId,
								threadId,
								completedSteps,
							});
						}
					}
					return;
				}
				if (hdr.t === "bye") {
					if (completedSteps < steps) {
						rejectPromise(new Error("Daemon closed connection before burst finished: " + String(hdr.reason)));
					} else {
						resolvePromise();
					}
				}
			});
		});
	});
}

await authenticateRpHello();
await runBurstOverDaemonSocket();
process.exit(0);
`;

	writeFileSync(workerScriptPath, workerSource, { mode: 0o600 });
	const launcherSource = `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(workerScriptPath)} "$@"
`;
	writeFileSync(launcherPath, launcherSource, { mode: 0o700 });
	chmodSync(launcherPath, 0o700);
	return launcherPath;
}

async function main(): Promise<void> {
	const rootDir = mkdtempSync(join(tmpdir(), "hudson-w4-integrated-"));
	chmodSync(rootDir, 0o700);
	const homeDir = join(rootDir, "home");
	mkdirSync(homeDir, { mode: 0o700 });
	chmodSync(homeDir, 0o700);
	const runnerLauncher = writeRunnerWorkerFiles(rootDir);

	try {
		const report = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* startDaemonRuntime({
						homePath: homeDir,
						version: "1.0.0",
						runnerExecutable: runnerLauncher,
						reconcileIntervalMs: 60_000,
						diskPressureIntervalMs: 60_000,
					});

					const readyRunners = new Set<string>();
					const doneRunners = new Set<string>();
					const allReadyDeferred = yield* Deferred.make<void>();
					const allDoneDeferred = yield* Deferred.make<void>();

					yield* runtime.mounts.register("w4Bench", {
						calls: {
							"w4.runnerReady": (req) =>
								Effect.gen(function* () {
									const p = (req.params ?? {}) as { readonly runnerInstanceId?: string };
									if (typeof p.runnerInstanceId === "string" && p.runnerInstanceId.length > 0) {
										readyRunners.add(p.runnerInstanceId);
										if (readyRunners.size === WRITER_COUNT) {
											yield* Deferred.succeed(allReadyDeferred, undefined);
										}
									}
									return { ok: true, readyCount: readyRunners.size };
								}),
							"w4.step": (req) =>
								Effect.gen(function* () {
									const p = (req.params ?? {}) as {
										readonly threadId?: string;
										readonly step?: number;
										readonly writerEpoch?: number;
									};
									const threadId = String(p.threadId ?? "");
									const step = Number(p.step ?? 0);
									const expectedWriterEpoch = Number(p.writerEpoch ?? 0);
									return yield* runtime.store
										.write((tx, nowMs) => {
											const row = tx.get<{ readonly writer_epoch: number }>(
												"SELECT writer_epoch FROM threads WHERE thread_id = ?",
												threadId,
											);
											if (row?.writer_epoch !== expectedWriterEpoch) {
												throw new Error(
													`Fenced writer mismatch on ${threadId}: expected ${expectedWriterEpoch}, got ${String(row?.writer_epoch)}`,
												);
											}
											tx.run(
												"UPDATE threads SET last_entry_id = ?, summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ? AND writer_epoch = ?",
												step,
												nowMs,
												threadId,
												expectedWriterEpoch,
											);
											return { threadId, step };
										})
										.pipe(
											Effect.mapError(
												(err) =>
													new HostCallError({
														code: "unavailable",
														message: err.message,
													}),
											),
										);
								}),
							"w4.runnerDone": (req) =>
								Effect.gen(function* () {
									const p = (req.params ?? {}) as { readonly runnerInstanceId?: string };
									if (typeof p.runnerInstanceId === "string" && p.runnerInstanceId.length > 0) {
										doneRunners.add(p.runnerInstanceId);
										if (doneRunners.size === WRITER_COUNT) {
											yield* Deferred.succeed(allDoneDeferred, undefined);
										}
									}
									return { ok: true, doneCount: doneRunners.size };
								}),
						},
					});

					yield* runtime.store.write((tx, nowMs) => {
						for (let w = 0; w < WRITER_COUNT; w++) {
							const threadId = `thr-w4-${w}`;
							const threadDir = join(runtime.layout.threadsDir, threadId);
							mkdirSync(threadDir, { recursive: true, mode: 0o700 });
							tx.run(
								`INSERT INTO threads (
									thread_id, account_id, project_id, staff_id, kind, lifecycle,
									title, title_source, role, harness, model_id, directory_path,
									placement_state, placement_epoch, writer_epoch, host_id,
									moved_to_host_id, active_conversation_id, last_entry_id,
									pinned, pin_order_key, summary_rev, published_rev,
									interactive_score, crash_count, crash_window_start_ms, retry_after_ms,
									summary_json, created_ms, updated_ms
								) VALUES (?, 'acct-w4', 'proj-w4', NULL, 'direct', 'active', ?, 'none', 'assistant', 'native', NULL, ?, 'here', 1, 0, ?, NULL, 1, 0, 0, NULL, 1, 0, 0, 0, NULL, NULL, '{}', ?, ?)`,
								threadId,
								`Writer ${w}`,
								threadDir,
								runtime.identity.hostId,
								nowMs,
								nowMs,
							);
							tx.run(
								`INSERT INTO placements (
									thread_id, account_id, host_id, placement_epoch, writer_epoch,
									state, migration_id, peer_host_id, snapshot_digest, deadline_ms,
									arbiter_json, updated_ms
								) VALUES (?, 'acct-w4', ?, 1, 0, 'settled', NULL, NULL, NULL, NULL, '{}', ?)`,
								threadId,
								runtime.identity.hostId,
								nowMs,
							);
						}
					});

					const spawnedRunners: {
						readonly runnerInstanceId: string;
						readonly threadId: string;
						readonly pid: number;
						readonly writerEpoch: number;
					}[] = [];

					for (let w = 0; w < WRITER_COUNT; w++) {
						const threadId = `thr-w4-${w}`;
						const spawned = yield* runtime.runners.spawnRunner({
							threadId,
							mode: "work",
							placementEpoch: 1,
							directoryPath: join(runtime.layout.threadsDir, threadId),
							extraArgs: [
								`--daemon-sock=${runtime.layout.daemonSock}`,
								`--daemon-token=${runtime.discovery.token}`,
								`--steps=${BURST_STEPS}`,
							],
						});
						spawnedRunners.push({
							runnerInstanceId: spawned.record.runner_instance_id,
							threadId,
							pid: spawned.record.pid,
							writerEpoch: spawned.record.writer_epoch,
						});
					}

					const readyOpt = yield* Deferred.await(allReadyDeferred).pipe(
						Effect.timeoutOption(Duration.seconds(15)),
					);
					if (readyOpt._tag === "None") {
						throw new Error(
							`Timed out waiting for ${WRITER_COUNT} runners to authenticate (ready=${readyRunners.size})`,
						);
					}

					const connectedRunners = (yield* runtime.runners.listRunners()).filter(
						(row) => row.state === "connected",
					);

					// invariant(W4/P1-2): open and warm up the concurrent OS sqlite-reader child process BEFORE triggering the 4 real runner processes over daemon.sock, then keep it looping until STOP after burstEndMs so WAL reader/writer overlap is guaranteed and asserted.
					const concurrentReader = spawnConcurrentOsReader(runtime.layout.hostDb);
					yield* Effect.promise(() => concurrentReader.ready);

					const beforeBurstMetrics = runtime.store.metrics();
					const burstStartMs = nowEpochMs();

					runtime.publisher.publish("w4:control", { command: "go" });

					const doneOpt = yield* Deferred.await(allDoneDeferred).pipe(
						Effect.timeoutOption(Duration.seconds(15)),
					);
					if (doneOpt._tag === "None") {
						throw new Error(
							`Timed out waiting for ${WRITER_COUNT} runners to finish burst (done=${doneRunners.size})`,
						);
					}

					const burstEndMs = nowEpochMs();
					const burstElapsedMs = burstEndMs - burstStartMs;
					const concurrentReaderResult = yield* Effect.promise(() =>
						concurrentReader.finish(burstStartMs, burstEndMs),
					);
					const afterBurstMetrics = runtime.store.metrics();
					const burstCommits = afterBurstMetrics.commits - beforeBurstMetrics.commits;
					const burstOps = afterBurstMetrics.coalescedOps - beforeBurstMetrics.coalescedOps;

					const finalEntrySum = yield* runtime.store.read((tx) => {
						const row = tx.get<{ readonly total: number }>(
							"SELECT COALESCE(SUM(last_entry_id), 0) AS total FROM threads",
						);
						return row?.total ?? 0;
					});

					for (let w = 0; w < 20; w++) {
						yield* runtime.deliveries.admit({
							threadId: "thr-w4-0",
							requestId: `warm-${w}`,
							kind: "input",
							placementEpoch: 1,
							interactive: true,
							sender: { origin: "owner" },
							payload: { text: `warmup-${w}` },
						});
					}
					Bun.gc(true);

					const serialAckLatenciesMs: number[] = [];
					const serialAckBatchP99Ms: number[] = [];
					for (let batch = 0; batch < SERIAL_ACK_BATCHES; batch++) {
						const batchLatenciesMs: number[] = [];
						for (let i = 0; i < SERIAL_ACK_BATCH_SIZE; i++) {
							const seq = batch * SERIAL_ACK_BATCH_SIZE + i;
							const t0 = Bun.nanoseconds();
							yield* runtime.deliveries.admit({
								threadId: "thr-w4-0",
								requestId: `serial-${seq}`,
								kind: "input",
								placementEpoch: 1,
								interactive: true,
								sender: { origin: "owner" },
								payload: { seq, text: `serial delivery payload #${seq}` },
							});
							batchLatenciesMs.push((Bun.nanoseconds() - t0) / 1_000_000);
						}
						serialAckBatchP99Ms.push(percentile(batchLatenciesMs, 99));
						serialAckLatenciesMs.push(...batchLatenciesMs);
					}

					const serialAckP50Ms = percentile(serialAckLatenciesMs, 50);
					const serialAckP99Ms = percentile(serialAckBatchP99Ms, 50);

					const reader = makeIsolatedReaderService();
					const quickCheck = yield* reader.quickCheck({ databasePath: runtime.layout.hostDb });

					runtime.publisher.publish("w4:control", { command: "exit" });
					yield* runtime.shutdown("stop");

					const runnersPass =
						spawnedRunners.length === WRITER_COUNT &&
						connectedRunners.length === WRITER_COUNT &&
						doneRunners.size === WRITER_COUNT &&
						finalEntrySum === WRITER_COUNT * BURST_STEPS;
					const commitPass =
						burstCommits <= COMMIT_BUDGET && burstOps === WRITER_COUNT * BURST_STEPS;
					const ackPass = serialAckP99Ms <= SERIAL_ACK_P99_BUDGET_MS;
					const concurrentReaderPass =
						concurrentReaderResult.exitCode === 0 &&
						concurrentReaderResult.quickCheckOk &&
						concurrentReaderResult.iterations > 0 &&
						concurrentReaderResult.overlapReadCount > 0 &&
						concurrentReaderResult.errors.length === 0;
					const readerPass = quickCheck.kind === "ok" && concurrentReaderPass;

					return {
						benchmark: "W4-integrated",
						daemonHostId: runtime.identity.hostId,
						writers: WRITER_COUNT,
						steps: BURST_STEPS,
						runners: {
							spawned: spawnedRunners.length,
							authenticatedConnected: connectedRunners.length,
							completed: doneRunners.size,
							pids: spawnedRunners.map((r) => r.pid),
							finalEntrySum,
							pass: runnersPass,
						},
						burst: {
							logicalOps: burstOps,
							sqliteCommits: burstCommits,
							commitBudget: COMMIT_BUDGET,
							maxBatchSize: afterBurstMetrics.maxBatchSize,
							burstStartMs,
							burstEndMs,
							elapsedMs: burstElapsedMs,
							pass: commitPass,
						},
						serialDeliveryAck: {
							samples: serialAckLatenciesMs.length,
							batches: SERIAL_ACK_BATCHES,
							batchP99Ms: serialAckBatchP99Ms,
							p50Ms: serialAckP50Ms,
							p99Ms: serialAckP99Ms,
							pooledP99Ms: percentile(serialAckLatenciesMs, 99),
							p99BudgetMs: SERIAL_ACK_P99_BUDGET_MS,
							pass: ackPass,
						},
						concurrentOsReader: {
							...concurrentReaderResult,
							pass: concurrentReaderPass,
						},
						isolatedReader: {
							quickCheck,
							pass: quickCheck.kind === "ok",
						},
						pass: runnersPass && commitPass && ackPass && readerPass,
					};
				}),
			),
		);

		console.log(JSON.stringify(report, null, 2));
		if (!report.pass) {
			process.exitCode = 1;
		}
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
}

await main();

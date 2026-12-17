import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { mintUuidv7 } from "@hudson/shared/identity";
import { openThreadJournal } from "@hudson/store";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
	classifyCatalogueFailure,
	deleteThreadWithRetention,
	ensureHostLayoutSync,
	HostCallError,
	HostRecoveryError,
	makeRunnerSupervisor,
	purgeExpiredTrash,
	quarantineDamagedThread,
	recoverHostCatalogue,
	restoreQuarantinedThread,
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

function startIsolatedHost(home: string) {
	return Effect.gen(function* () {
		const runtime = yield* startDaemonRuntime({
			homePath: home,
			version: "1.0.0",
			autoSpawnRunners: false,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
		});
		const ownerSsp = yield* Effect.acquireRelease(
			Effect.promise(() =>
				connectOwnerSsp(runtime.discovery.ownerSock, runtime.discovery.ownerToken ?? ""),
			),
			(client) => Effect.sync(() => client.close()),
		);
		return { runtime, ownerSsp };
	});
}

describe("Plan 028: recovery sidecars, symlink classification, and deleteThreadWithRetention invariants", () => {
	test("dangling symlink host.sqlite is classified unsafe and refuses recovery", async () => {
		const { root, home } = makeTempHome("hh-028-s-");
		try {
			const { layout } = ensureHostLayoutSync(home);
			symlinkSync(join(root, "does-not-exist.sqlite"), layout.hostDb);

			const classification = await Effect.runPromise(classifyCatalogueFailure(layout.hostDb));
			expect(classification.kind).toBe("unsafe");

			const recoveryExit = await Effect.runPromise(
				Effect.exit(recoverHostCatalogue({ layout, hostId: "host_028_symlink" })),
			);
			expect(Exit.isFailure(recoveryExit)).toBe(true);
			if (Exit.isFailure(recoveryExit)) {
				const err = Cause.squash(recoveryExit.cause);
				expect(err).toBeInstanceOf(HostRecoveryError);
				expect((err as HostRecoveryError).code).toBe("unsafe_path");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("restoreQuarantinedThread clears stale -wal/-shm/-journal sidecars, rejects symlink liveDbPath, and refuses non-quarantined threads without clearing suspensions", async () => {
		const { root, home } = makeTempHome("hh-028-r-");
		try {
			const threadId = "thr_01J9MANT000000000000000601";
			const otherThreadId = "thr_01J9MANT000000000000000602";

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const { runtime, ownerSsp } = yield* startIsolatedHost(home);
						const createdPrimary = yield* Effect.promise(() =>
							ownerSsp.call("thread.create", {
								threadId,
								accountId: "acct_028",
								title: "Plan 028 restore",
							}),
						);
						expect(createdPrimary.ok).toBe(true);
						const createdOther = yield* Effect.promise(() =>
							ownerSsp.call("thread.create", {
								threadId: otherThreadId,
								accountId: "acct_028",
								title: "Plan 028 non-quarantined",
							}),
						);
						expect(createdOther.ok).toBe(true);

						const threadDir = join(runtime.layout.threadsDir, threadId);
						const otherDir = join(runtime.layout.threadsDir, otherThreadId);
						const threadDbPath = join(threadDir, "thread.sqlite");

						yield* Effect.scoped(
							Effect.gen(function* () {
								const journal = yield* openThreadJournal({
									directory: threadDir,
									runner: {
										hostId: runtime.identity.hostId,
										runnerInstanceId: "seed-028",
										runnerVersion: "1.0.0",
									},
									create: true,
									init: {
										threadId,
										accountId: "acct_028",
										kind: "direct",
										lifecycle: "active",
										title: "Plan 028 restore",
										titleSource: "owner",
										role: "assistant",
										compactionProfile: "standard",
										accessJson: JSON.stringify({ mode: "workspace" }),
										hostId: runtime.identity.hostId,
										placementEpoch: 1,
										placementState: "active",
										createdMs: 1_760_000_000_000,
										updatedMs: 1_760_000_000_000,
									},
									skipDirtyPreflight: true,
								});
								const committed = yield* journal.commitBatch(
									[
										{
											_tag: "AppendEntry",
											conversationId: 1,
											kind: "user",
											headEntryId: "self",
											createdMs: 1_760_000_000_100,
											payloadJson: JSON.stringify({ role: "user", text: "clean snapshot row" }),
										},
									],
									(applied) => applied.outcomes,
								);
								expect(committed._tag).toBe("Committed");
								yield* journal.finish;
							}),
						);

						const goodBytes = new Uint8Array(readFileSync(threadDbPath));
						const goodSha = hexEncode(sha256(goodBytes));

						yield* quarantineDamagedThread({
							layout: runtime.layout,
							store: runtime.store,
							expectedPlacementEpoch: 1,
							marker: {
								threadId,
								exitCode: 70,
								reason: "corrupt_btree",
								detectedAtMs: 1_000,
							},
						});

						symlinkSync(join(root, "dangling-live.sqlite"), threadDbPath);
						const symlinkExit = yield* Effect.exit(
							restoreQuarantinedThread({
								layout: runtime.layout,
								store: runtime.store,
								threadId,
								accountId: "acct_028",
								sources: [
									{
										kind: "local",
										sourceId: "snap-1",
										accountId: "acct_028",
										expectedSha256: goodSha,
										parts: [goodBytes],
									},
								],
							}),
						);
						expect(Exit.isFailure(symlinkExit)).toBe(true);
						if (Exit.isFailure(symlinkExit)) {
							const err = Cause.squash(symlinkExit.cause);
							expect(err).toBeInstanceOf(HostRecoveryError);
							expect((err as HostRecoveryError).code).toBe("unsafe_path");
						}
						rmSync(threadDbPath, { force: true });

						writeFileSync(`${threadDbPath}-wal`, "STALE-WAL-GARBAGE");
						writeFileSync(`${threadDbPath}-shm`, "STALE-SHM-GARBAGE");
						writeFileSync(`${threadDbPath}-journal`, "STALE-JOURNAL-GARBAGE");

						const restored = yield* restoreQuarantinedThread({
							layout: runtime.layout,
							store: runtime.store,
							threadId,
							accountId: "acct_028",
							sources: [
								{
									kind: "local",
									sourceId: "snap-1",
									accountId: "acct_028",
									expectedSha256: goodSha,
									parts: [goodBytes],
								},
							],
						});
						expect(restored.placementEpoch).toBe(1);
						expect(lstatSync(`${threadDbPath}-wal`, { throwIfNoEntry: false })).toBeUndefined();
						expect(lstatSync(`${threadDbPath}-shm`, { throwIfNoEntry: false })).toBeUndefined();
						expect(lstatSync(`${threadDbPath}-journal`, { throwIfNoEntry: false })).toBeUndefined();

						yield* Effect.scoped(
							Effect.gen(function* () {
								const verifyJournal = yield* openThreadJournal({
									directory: threadDir,
									runner: {
										hostId: runtime.identity.hostId,
										runnerInstanceId: "verify-028",
										runnerVersion: "1.0.0",
									},
									create: false,
								});
								const entries = yield* verifyJournal.read((tx) => tx.listEntries(1));
								expect(entries).toHaveLength(1);
								expect(JSON.parse(entries[0]?.payload_json ?? "{}")).toEqual({
									role: "user",
									text: "clean snapshot row",
								});
								yield* verifyJournal.finish;
							}),
						);

						const admitted = yield* runtime.deliveries.admit({
							threadId: otherThreadId,
							requestId: "req-hold-028",
							kind: "input",
							placementEpoch: 1,
							sender: { origin: "owner" },
							payload: { text: "keep held" },
						});
						const heldCount = yield* runtime.deliveries.holdPendingForThread(
							otherThreadId,
							"quarantined",
						);
						expect(heldCount).toBe(1);

						const suspensionSupervisor = makeRunnerSupervisor({
							store: runtime.store,
							deliveries: runtime.deliveries,
							runnerExecutable: "/bin/sh",
							runnerSocketPath: runtime.layout.runnerSock,
							releaseVersion: "1.0.0",
							spawner: () =>
								Effect.succeed({
									pid: 41_028,
									bootId: runtime.identity.bootId,
									processStart: "ps-028-1",
									exited: new Promise<number>(() => {}),
									stderrTail: () => "",
									kill: () => {},
									isAlive: () => true,
								}),
						});
						const spawned = yield* suspensionSupervisor.spawnRunner({
							threadId: otherThreadId,
							mode: "work",
							placementEpoch: 1,
							directoryPath: otherDir,
						});
						const exitClassification = yield* suspensionSupervisor.handleRunnerExit(
							spawned.record.runner_instance_id,
							processExitCodes.storageFailure,
							{ damaged: true, reason: "corrupt_btree" },
						);
						expect(exitClassification.kind).toBe("damaged_exit_70");
						expect(exitClassification.suspended).toBe(true);

						const nonQuarantinedExit = yield* Effect.exit(
							restoreQuarantinedThread({
								layout: runtime.layout,
								store: runtime.store,
								threadId: otherThreadId,
								accountId: "acct_028",
								sources: [
									{
										kind: "local",
										sourceId: "snap-2",
										accountId: "acct_028",
										expectedSha256: goodSha,
										parts: [goodBytes],
									},
								],
							}),
						);
						expect(Exit.isFailure(nonQuarantinedExit)).toBe(true);
						if (Exit.isFailure(nonQuarantinedExit)) {
							const err = Cause.squash(nonQuarantinedExit.cause);
							expect(err).toBeInstanceOf(HostRecoveryError);
							expect((err as HostRecoveryError).code).toBe("conflict");
						}

						const suspension = yield* runtime.store.read((tx) =>
							tx.get<{ readonly reason: string }>(
								"SELECT reason FROM suspensions WHERE scope = 'thread' AND target = ?",
								otherThreadId,
							),
						);
						expect(suspension?.reason).toBe("damaged");

						const afterDeliveries = yield* runtime.deliveries.listForThread(otherThreadId);
						expect(afterDeliveries).toHaveLength(1);
						expect(afterDeliveries[0]?.delivery_id).toBe(admitted.delivery.delivery_id);
						expect(afterDeliveries[0]?.state).toBe("held");
						expect(afterDeliveries[0]?.hold_reason).toBe("quarantined");
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("deleteThreadWithRetention supports custom directory_path, suppresses tombstone on drain failure, detects dir swap, and recovers deterministic trashDir on crash retry", async () => {
		const { root, home } = makeTempHome("hh-028-d-");
		try {
			let clockMs = Date.now() + 1_000;
			const manualClock: Clock.Clock = {
				currentTimeMillisUnsafe: () => clockMs,
				currentTimeMillis: Effect.sync(() => clockMs),
				currentTimeNanosUnsafe: () => BigInt(clockMs) * 1_000_000n,
				currentTimeNanos: Effect.sync(() => BigInt(clockMs) * 1_000_000n),
				monotonicTimeNanosUnsafe: () => BigInt(clockMs) * 1_000_000n,
				monotonicTimeNanos: Effect.sync(() => BigInt(clockMs) * 1_000_000n),
				sleep: () => Effect.void,
			};

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const { runtime, ownerSsp } = yield* startIsolatedHost(home);

						const customThreadId = "thr_01J9MANT000000000000000701";
						const customDir = join(runtime.layout.threadsDir, "custom-owner-dir-028");
						const busyThreadId = "thr_01J9MANT000000000000000702";
						const busyDir = join(runtime.layout.threadsDir, busyThreadId);
						const swapThreadId = "thr_01J9MANT000000000000000703";
						const swapDir = join(runtime.layout.threadsDir, swapThreadId);
						const escapeThreadId = "thr_01J9MANT000000000000000704";

						const createdCustom = yield* Effect.promise(() =>
							ownerSsp.call("thread.create", {
								threadId: customThreadId,
								accountId: "acct_028",
								title: "Plan 028 custom",
								directoryPath: customDir,
							}),
						);
						expect(createdCustom.ok).toBe(true);
						const createdBusy = yield* Effect.promise(() =>
							ownerSsp.call("thread.create", {
								threadId: busyThreadId,
								accountId: "acct_028",
								title: "Plan 028 busy",
							}),
						);
						expect(createdBusy.ok).toBe(true);
						const createdSwap = yield* Effect.promise(() =>
							ownerSsp.call("thread.create", {
								threadId: swapThreadId,
								accountId: "acct_028",
								title: "Plan 028 swap",
							}),
						);
						expect(createdSwap.ok).toBe(true);
						const createdEscape = yield* Effect.promise(() =>
							ownerSsp.call("thread.create", {
								threadId: escapeThreadId,
								accountId: "acct_028",
								title: "Plan 028 escape",
							}),
						);
						expect(createdEscape.ok).toBe(true);

						writeFileSync(join(customDir, "sentinel.txt"), "custom-dir-data");
						writeFileSync(join(busyDir, "sentinel.txt"), "busy-dir-data");
						writeFileSync(join(swapDir, "sentinel.txt"), "swap-dir-data");

						// invariant(plan-028): no public API permits directory_path = layout.threadsDir (Plan 005 thread.create rejects it); mutate only this row to verify deleteThreadWithRetention rejects pre-existing escaped paths.
						yield* runtime.store.write((tx) => {
							tx.run(
								"UPDATE threads SET directory_path = ? WHERE thread_id = ?",
								runtime.layout.threadsDir,
								escapeThreadId,
							);
						});

						const escapeExit = yield* Effect.exit(
							deleteThreadWithRetention(runtime.layout, runtime.store, {
								requestId: "req-del-escape",
								threadId: escapeThreadId,
								expectedPlacementEpoch: 1,
							}),
						);
						expect(Exit.isFailure(escapeExit)).toBe(true);
						if (Exit.isFailure(escapeExit)) {
							const err = Cause.squash(escapeExit.cause);
							expect(err).toBeInstanceOf(HostCallError);
							expect((err as HostCallError).code).toBe("invalid");
						}
						expect(existsSync(runtime.layout.threadsDir)).toBe(true);

						let tombstonesOnBusy = 0;
						const busyExit = yield* Effect.exit(
							deleteThreadWithRetention(runtime.layout, runtime.store, {
								requestId: "req-del-crash-retry",
								threadId: busyThreadId,
								expectedPlacementEpoch: 1,
								retentionMs: 1_000,
								drainWriter: () =>
									Effect.fail(new HostCallError({ code: "busy", message: "Writer still busy" })),
								publishTombstone: () =>
									Effect.sync(() => {
										tombstonesOnBusy += 1;
									}),
							}).pipe(Effect.provideService(Clock.Clock, manualClock)),
						);
						expect(Exit.isFailure(busyExit)).toBe(true);
						expect(tombstonesOnBusy).toBe(0);
						expect(existsSync(busyDir)).toBe(true);

						const reservedRow = yield* runtime.store.read((tx) =>
							tx.get<{ readonly state: string; readonly trash_path: string | null }>(
								"SELECT state, trash_path FROM removal_journal WHERE request_id = ?",
								"req-del-crash-retry",
							),
						);
						expect(reservedRow?.state).toBe("reserved");
						expect(reservedRow?.trash_path).toBeDefined();
						const expectedTrashDir = reservedRow?.trash_path ?? "";

						mkdirSync(runtime.layout.trashDir, { recursive: true, mode: 0o700 });
						renameSync(busyDir, expectedTrashDir);

						const mismatchExit = yield* Effect.exit(
							deleteThreadWithRetention(runtime.layout, runtime.store, {
								requestId: "req-del-crash-retry",
								threadId: customThreadId,
								expectedPlacementEpoch: 1,
							}),
						);
						expect(Exit.isFailure(mismatchExit)).toBe(true);
						if (Exit.isFailure(mismatchExit)) {
							const err = Cause.squash(mismatchExit.cause);
							expect(err).toBeInstanceOf(HostCallError);
							expect((err as HostCallError).code).toBe("idempotency_conflict");
						}

						let tombstonesOnRetry = 0;
						const recoveredReceipt = yield* deleteThreadWithRetention(
							runtime.layout,
							runtime.store,
							{
								requestId: "req-del-crash-retry",
								threadId: busyThreadId,
								expectedPlacementEpoch: 1,
								retentionMs: 1_000,
								publishTombstone: () =>
									Effect.sync(() => {
										tombstonesOnRetry += 1;
									}),
							},
						).pipe(Effect.provideService(Clock.Clock, manualClock));
						expect(recoveredReceipt.trashDir).toBe(expectedTrashDir);
						expect(readFileSync(join(expectedTrashDir, "sentinel.txt"), "utf8")).toBe(
							"busy-dir-data",
						);
						expect(tombstonesOnRetry).toBe(1);

						clockMs += 5_000;
						const purged = yield* purgeExpiredTrash(runtime.store).pipe(
							Effect.provideService(Clock.Clock, manualClock),
						);
						expect(purged.some((item) => item.threadId === busyThreadId)).toBe(true);
						expect(existsSync(expectedTrashDir)).toBe(false);

						const afterPurgeReplay = yield* deleteThreadWithRetention(
							runtime.layout,
							runtime.store,
							{
								requestId: "req-del-crash-retry",
								threadId: busyThreadId,
								expectedPlacementEpoch: 1,
							},
						);
						expect(afterPurgeReplay.replayed).toBe(true);

						let tombstonesOnSwap = 0;
						const swapAltDir = join(root, "swapped-away");
						const swapExit = yield* Effect.exit(
							deleteThreadWithRetention(runtime.layout, runtime.store, {
								requestId: "req-del-swap",
								threadId: swapThreadId,
								expectedPlacementEpoch: 1,
								drainWriter: () =>
									Effect.sync(() => {
										renameSync(swapDir, swapAltDir);
										mkdirSync(swapDir, { mode: 0o700 });
										writeFileSync(join(swapDir, "new.txt"), "replacement");
									}),
								publishTombstone: () =>
									Effect.sync(() => {
										tombstonesOnSwap += 1;
									}),
							}),
						);
						expect(Exit.isFailure(swapExit)).toBe(true);
						if (Exit.isFailure(swapExit)) {
							const err = Cause.squash(swapExit.cause);
							expect(err).toBeInstanceOf(HostCallError);
							expect((err as HostCallError).code).toBe("busy");
						}
						expect(tombstonesOnSwap).toBe(0);
						expect(existsSync(join(swapDir, "new.txt"))).toBe(true);

						const customReceipt = yield* deleteThreadWithRetention(runtime.layout, runtime.store, {
							requestId: "req-del-custom",
							threadId: customThreadId,
							expectedPlacementEpoch: 1,
							retentionMs: 500,
						}).pipe(Effect.provideService(Clock.Clock, manualClock));
						expect(existsSync(customDir)).toBe(false);
						expect(readFileSync(join(customReceipt.trashDir, "sentinel.txt"), "utf8")).toBe(
							"custom-dir-data",
						);
						clockMs += 1_000;
						const purgedCustom = yield* purgeExpiredTrash(runtime.store).pipe(
							Effect.provideService(Clock.Clock, manualClock),
						);
						expect(purgedCustom.some((item) => item.threadId === customThreadId)).toBe(true);
						expect(existsSync(customReceipt.trashDir)).toBe(false);
					}),
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

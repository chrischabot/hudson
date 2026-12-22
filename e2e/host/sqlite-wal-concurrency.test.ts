import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sspMethodTable } from "@hudson/protocol/ssp";
import { FORK_OFFER_TTL_MS } from "@hudson/protocol/ssp/thread-fork";
import { openSqliteDatabase } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
	return sorted[idx] ?? 0;
}

test("SQLite multi-reader pool holds read p99 < 5 ms under concurrent durable writes and records lock histograms", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hh-wal-conc-"));
	try {
		const dbPath = join(dir, "wal-concurrency.sqlite");
		const scope = Effect.runSync(Scope.make());
		try {
			const conn = await Effect.runPromise(
				openSqliteDatabase(dbPath, "safe", { create: true }).pipe(Scope.provide(scope)),
			);
			await Effect.runPromise(
				conn.withDurableCommit((tx) => {
					tx.exec(
						"CREATE TABLE IF NOT EXISTS wal_probe(id INTEGER PRIMARY KEY, payload TEXT NOT NULL, updated_ms INTEGER NOT NULL) STRICT, WITHOUT ROWID",
					);
					for (let i = 0; i < 32; i += 1) {
						tx.run(
							"REPLACE INTO wal_probe(id, payload, updated_ms) VALUES(?, ?, ?)",
							i,
							`seed-${i}`,
							1,
						);
					}
				}),
			);

			let writing = true;
			const writerLoop = Effect.runPromise(
				Effect.gen(function* () {
					for (let seq = 0; seq < 60; seq += 1) {
						const now = yield* Clock.currentTimeMillis;
						yield* conn.withDurableCommit((tx) => {
							tx.run(
								"REPLACE INTO wal_probe(id, payload, updated_ms) VALUES(?, ?, ?)",
								seq % 32,
								"w".repeat(512),
								now,
							);
						});
					}
					writing = false;
				}),
			);

			const latenciesMs: number[] = [];
			const readerWorkers = Array.from({ length: 4 }, (_, workerIdx) =>
				Effect.runPromise(
					Effect.gen(function* () {
						let iter = 0;
						while (writing || iter < 30) {
							const t0 = performance.now();
							const count = yield* conn.readQueryOnly(
								(tx) =>
									tx.get<{ readonly c: number }>(
										"SELECT count(*) AS c FROM wal_probe WHERE id >= ?",
										workerIdx,
									)?.c ?? 0,
							);
							latenciesMs.push(performance.now() - t0);
							expect(count).toBeGreaterThan(0);
							iter += 1;
							yield* Effect.yieldNow;
						}
					}),
				),
			);

			await Promise.all([writerLoop, ...readerWorkers]);
			const sorted = [...latenciesMs].sort((a, b) => a - b);
			const p99 = percentile(sorted, 0.99);
			expect(latenciesMs.length).toBeGreaterThanOrEqual(120);
			expect(p99).toBeLessThan(5);

			const cp = await Effect.runPromise(conn.checkpoint("TRUNCATE", { restartLog: true }));
			expect(cp.busy).toBe(0);

			const histograms = conn.lockHistograms();
			expect(histograms.writeWait.count + histograms.writeHold.count).toBeGreaterThan(0);
			expect(histograms.readWait.count).toBeGreaterThan(0);

			await Effect.runPromise(conn.close);
		} finally {
			await Effect.runPromise(Scope.close(scope, Exit.void));
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("every SspMethodContract declares a replay class, host.drain pauses and reports active runners, and thread.forkToHost pulls non-destructively", async () => {
	for (const [method, contract] of Object.entries(sspMethodTable)) {
		expect(["safe", "idempotent_receipt", "unsafe_no_retry"]).toContain(contract.replay);
		expect(method.length).toBeGreaterThan(0);
	}
	expect(sspMethodTable["host.drain"].replay).toBe("idempotent_receipt");
	expect(sspMethodTable["thread.forkToHost"].replay).toBe("idempotent_receipt");
	expect(sspMethodTable["thread.forkToHost.pull"].replay).toBe("safe");

	await using clean = new AsyncDisposableStack();
	let calls = 0;
	const { endpoint } = startResponses(() => {
		calls += 1;
		return `Turn answer ${calls}`;
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const sourceThread = "thr_01J9MANT000000000000000951";
	const targetHostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	await host.call("thread.create", {
		threadId: sourceThread,
		title: "Forkable source thread",
		inferenceProfileId: profileId,
	});
	await host.call("thread.submit", { threadId: sourceThread, text: "First persisted entry" });
	await until(async () => (calls >= 1 ? true : undefined), 30_000);

	const forkReqId = `req-fork-${Bun.randomUUIDv7()}`;
	const forked = (await host.call(
		"thread.forkToHost",
		{
			threadId: sourceThread,
			targetHostId,
			title: "Migrated fork",
			ttlMs: FORK_OFFER_TTL_MS,
		},
		forkReqId,
	)) as {
		readonly offerId: string;
		readonly sourceThreadId: string;
		readonly targetThreadId: string;
		readonly targetHostId: string;
		readonly snapshotDigest: string;
		readonly bytes: number;
		readonly expiresAtMs: number;
		readonly nonDestructive: boolean;
	};
	expect(forked.sourceThreadId).toBe(sourceThread);
	expect(forked.targetHostId).toBe(targetHostId);
	expect(forked.targetThreadId).not.toBe(sourceThread);
	expect(forked.nonDestructive).toBe(true);
	expect(forked.bytes).toBeGreaterThan(0);

	const replayedFork = (await host.call(
		"thread.forkToHost",
		{
			threadId: sourceThread,
			targetHostId,
			title: "Migrated fork",
			ttlMs: FORK_OFFER_TTL_MS,
		},
		forkReqId,
	)) as { readonly offerId: string; readonly targetThreadId: string };
	expect(replayedFork.offerId).toBe(forked.offerId);
	expect(replayedFork.targetThreadId).toBe(forked.targetThreadId);

	const chunks: Uint8Array[] = [];
	let offset = 0;
	for (;;) {
		const pulled = (await host.call("thread.forkToHost.pull", {
			offerId: forked.offerId,
			offset,
			maxBytes: 64 * 1024,
		})) as {
			readonly offerId: string;
			readonly snapshotDigest: string;
			readonly offset: number;
			readonly totalBytes: number;
			readonly eof: boolean;
			readonly chunkBase64: string;
		};
		expect(pulled.offerId).toBe(forked.offerId);
		expect(pulled.snapshotDigest).toBe(forked.snapshotDigest);
		const decoded = Uint8Array.from(Buffer.from(pulled.chunkBase64, "base64"));
		chunks.push(decoded);
		offset += decoded.byteLength;
		if (pulled.eof) break;
	}
	expect(offset).toBe(forked.bytes);
	expect(chunks.length).toBeGreaterThan(0);

	const sourceEntries = (await host.call("thread.entries", {
		thread: sourceThread,
		conversation: "active",
		bodies: "full",
	})) as { readonly entries: readonly unknown[] };
	expect(sourceEntries.entries.length).toBeGreaterThanOrEqual(2);

	const drainReqId = `req-drain-${Bun.randomUUIDv7()}`;
	const drained = (await host.call(
		"host.drain",
		{ reason: "planned_upgrade", toHost: targetHostId },
		drainReqId,
	)) as {
		readonly draining: boolean;
		readonly paused: boolean;
		readonly reason: string;
		readonly toHost: string | null;
		readonly activeRunners: number;
	};
	expect(drained.draining).toBe(true);
	expect(drained.paused).toBe(true);
	expect(drained.reason).toBe("planned_upgrade");
	expect(drained.toHost).toBe(targetHostId);
	expect(drained.activeRunners).toBeGreaterThanOrEqual(0);

	const replayedDrain = (await host.call(
		"host.drain",
		{ reason: "planned_upgrade", toHost: targetHostId },
		drainReqId,
	)) as { readonly draining: boolean; readonly paused: boolean };
	expect(replayedDrain.draining).toBe(true);
	expect(replayedDrain.paused).toBe(true);

	await host.call("host.resume", {});
}, 60_000);

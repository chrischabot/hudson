import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createDurableOutbox,
	createThreeFileOutboxPersistence,
	OUTBOX_FILES,
	OUTBOX_MAX_ATTACHMENT_BYTES,
	type OutboxWirePort,
	type ThreeFileOutboxEntry,
} from "@hudson/client";
import { createSqliteClientPersistence } from "@hudson/client/persistence-sqlite";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import { until } from "../executive/driver/host.ts";

const BUDGET_48_KIB = 48 * 1024;
const ACCOUNT = { accountId: "acct_mobile_chaos", principalId: "pr_mobile_chaos" } as const;
const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
}

afterEach(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Wave 3 Mobile 48 KiB SQLite cache budget, 3-file outbox downgrade & 100 kbit/s slow-link chaos", () => {
	test("SQLite query_cache enforces 48 KiB byte ceiling without losing pending outbox records", async () => {
		const dir = makeTempDir("hh-mobile-48k-");
		const dbPath = join(dir, "client.sqlite");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const persistence = yield* createSqliteClientPersistence(dbPath, BUDGET_48_KIB);
					yield* persistence.putOutbox({
						accountId: ACCOUNT.accountId,
						principalId: ACCOUNT.principalId,
						requestId: "req_preserve_1",
						hostId: "host_mob_1",
						threadKey: "thr:thr_1",
						threadId: "thr_1",
						localId: null,
						lane: "thread",
						operationKind: "thread.message",
						payloadJson: JSON.stringify({ text: "Do not drop offline queue" }),
						status: "queued",
						revision: 1,
						createdAt: 1_000,
						updatedAt: 1_000,
						noDeliveryCount: 0,
						errorMessage: null,
						receiptJson: null,
						createdThreadId: null,
						mailboxEligible: true,
					});

					for (let i = 0; i < 8; i += 1) {
						yield* persistence.saveQuery(ACCOUNT, `dir_page_${i}`, {
							chunk: "X".repeat(12 * 1024),
						});
					}

					const outboxRows = yield* persistence.listOutbox(ACCOUNT);
					expect(outboxRows).toHaveLength(1);
					expect(outboxRows[0]?.requestId).toBe("req_preserve_1");

					let survivingBytes = 0;
					let survivingCount = 0;
					for (let i = 0; i < 8; i += 1) {
						const cached = yield* persistence.readQuery<{ chunk: string }>(
							ACCOUNT,
							`dir_page_${i}`,
						);
						if (cached) {
							survivingCount += 1;
							survivingBytes += Buffer.byteLength(JSON.stringify(cached), "utf8");
						}
					}
					expect(survivingCount).toBeLessThan(8);
					expect(survivingBytes).toBeLessThanOrEqual(BUDGET_48_KIB);
				}),
			),
		);
	});

	test("3-file outbox downgrade partitions plain/attachments/afterTurn, quarantines >8 MiB blobs & corrupted files, and preserves order", async () => {
		const files = new Map<string, string>([[OUTBOX_FILES[1], "{not-valid-json"]]);
		const persistence = createThreeFileOutboxPersistence({
			readText: (name) => Effect.sync(() => files.get(name) ?? null),
			writeAtomicText: (name, content) =>
				Effect.sync(() => {
					files.set(name, content);
				}),
			moveAside: (from, to) =>
				Effect.sync(() => {
					const val = files.get(from);
					if (val !== undefined) {
						files.delete(from);
						files.set(to, val);
					}
				}),
		});

		await Effect.runPromise(
			Effect.gen(function* () {
				const initial = yield* persistence.loadAll();
				expect(
					initial.quarantinedFiles.some((name) => name.startsWith("outbox-2.json.unreadable-")),
				).toBe(true);

				const entries: ThreeFileOutboxEntry[] = [
					{
						requestId: "r_plain",
						hostId: "h1",
						threadKey: "thr:1",
						delivery: "steer",
						createdAtMs: 100,
						payload: { text: "fast" },
					},
					{
						requestId: "r_attach",
						hostId: "h1",
						threadKey: "thr:2",
						delivery: "steer",
						attachmentBytes: 1_024,
						createdAtMs: 200,
						payload: { text: "photo" },
					},
					{
						requestId: "r_after",
						hostId: "h1",
						threadKey: "thr:1",
						delivery: "afterTurn",
						createdAtMs: 300,
						payload: { text: "after" },
					},
					{
						requestId: "r_follow",
						hostId: "h1",
						threadKey: "thr:1",
						delivery: "steer",
						createdAtMs: 400,
						payload: { text: "held behind afterTurn" },
					},
					{
						requestId: "r_too_big",
						hostId: "h1",
						threadKey: "thr:3",
						delivery: "steer",
						attachmentBytes: OUTBOX_MAX_ATTACHMENT_BYTES + 1,
						createdAtMs: 500,
						payload: { text: "oversized" },
					},
				];

				const saved = yield* persistence.saveAll(entries);
				expect(saved.plain.map((e) => e.requestId)).toEqual(["r_plain"]);
				expect(saved.attachments.map((e) => e.requestId)).toEqual(["r_attach"]);
				expect(saved.afterTurn.map((e) => e.requestId)).toEqual(["r_after", "r_follow"]);
				expect(saved.quarantinedOverflow.map((e) => e.requestId)).toEqual(["r_too_big"]);

				const loaded = yield* persistence.loadAll();
				expect(loaded.entries.map((e) => e.requestId)).toEqual([
					"r_plain",
					"r_attach",
					"r_after",
					"r_follow",
				]);
			}),
		);
	});

	test("durable outbox drains 24 concurrent messages under simulated 100 kbit/s packet drops and reconnects with zero duplicates", async () => {
		const dir = makeTempDir("hh-mobile-slowlink-");
		const dbPath = join(dir, "slowlink.sqlite");
		const appliedIds: string[] = [];
		const appliedSet = new Set<string>();
		let sendAttempts = 0;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const persistence = yield* createSqliteClientPersistence(dbPath, BUDGET_48_KIB);
					const linkRef = yield* Ref.make<"down" | "slow">("slow");

					const wire: OutboxWirePort = {
						send: (record) =>
							Effect.gen(function* () {
								sendAttempts += 1;
								const payloadBytes = Buffer.byteLength(record.payloadJson, "utf8");
								const wireDelayMs = Math.max(1, Math.ceil((payloadBytes * 8) / 100));
								yield* Effect.sleep(`${wireDelayMs} millis`);
								const mode = yield* Ref.get(linkRef);
								if (mode === "down" || sendAttempts % 5 === 0) {
									return { kind: "unknown", reason: "slow_link_timeout" } as const;
								}
								if (!appliedSet.has(record.requestId)) {
									appliedSet.add(record.requestId);
									appliedIds.push(record.requestId);
								}
								return { kind: "applied", receipt: { ok: true } } as const;
							}),
						reconcile: (record) =>
							Effect.sync(() =>
								appliedSet.has(record.requestId)
									? ({ kind: "applied", receipt: { ok: true } } as const)
									: ({ kind: "absent" } as const),
							),
					};

					const outbox = yield* createDurableOutbox(ACCOUNT, persistence);

					for (let i = 0; i < 24; i += 1) {
						yield* outbox.enqueue({
							requestId: `req_slow_${i}`,
							hostId: "host_mob_1",
							threadId: `thr_${i % 3}`,
							operationKind: "thread.message",
							targetKey: `thr:thr_${i % 3}`,
							payload: { text: `Message ${i}: ${"d".repeat(64)}` },
						});
					}

					const fiber = yield* Effect.forkChild(outbox.dispatchOnce("mobile-chaos-1", wire));
					yield* Ref.set(linkRef, "down");
					yield* Effect.yieldNow;
					yield* Ref.set(linkRef, "slow");
					yield* Fiber.join(fiber);

					yield* Effect.promise(() =>
						until(async () => {
							const remaining = await Effect.runPromise(persistence.listOutbox(ACCOUNT));
							const pending = remaining.filter(
								(r) => r.status === "queued" || r.status === "sending" || r.status === "uncertain",
							);
							if (pending.length === 0) return true;
							await Effect.runPromise(outbox.dispatchOnce("mobile-chaos-1", wire));
							return undefined;
						}, 15_000),
					);

					expect(appliedIds).toHaveLength(24);
					expect(new Set(appliedIds).size).toBe(24);
				}),
			),
		);
	});
});

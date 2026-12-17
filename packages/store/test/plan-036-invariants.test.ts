import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import { EntryId, ThreadId } from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import { scopedHistory } from "@hudson/store/history";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { makeIsolatedReaderService, openThreadJournal } from "../src/index.ts";

const tempRoots: string[] = [];

afterEach(() => {
	for (let root = tempRoots.pop(); root !== undefined; root = tempRoots.pop()) {
		rmSync(root, { recursive: true, force: true });
	}
});

function makeTempDir(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(root, 0o700);
	tempRoots.push(root);
	return root;
}

describe("Plan 036 scopedHistory & scoped_history_batch invariants", () => {
	test("scopedHistory pushes id predicates into UNION ALL branches, omits unreachable branches, and batches in 1 child process", async () => {
		const root = makeTempDir("hh-plan036-store-");
		const threadDir = join(root, "thread");
		const threadId = Schema.decodeUnknownSync(ThreadId)("thr_01ARZ3NDEKTSV4RRFFQ69G5FAV");
		const scope = "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
		const hostId = "host_01ARZ3NDEKTSV4RRFFQ69G5FAV";
		const reqId = "req-plan036-owner-1";
		const keyPair = generateKeyPairSync("ed25519");
		const publicKeyB64 = keyPair.publicKey
			.export({ type: "spki", format: "der" })
			.toString("base64url");
		const sender = {
			kind: "owner_device",
			humanVerified: true,
			publicKey: publicKeyB64,
		};
		const ownerText = "alpha owner plan036 instruction";
		const subPayload = {
			text: ownerText,
			sender,
			data: {
				roomRequest: reqId,
				historyAudience: ["owner"],
			},
		};
		const sig = sign(null, Buffer.from(canonicalJson(subPayload)), keyPair.privateKey).toString(
			"base64url",
		);

		let ownerEntryId = 0;
		let connectorEntryId = 0;
		let specialistEntryId = 0;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: threadDir,
						runner: {
							hostId,
							runnerInstanceId: "run_01ARZ3NDEKTSV4RRFFQ69G5FAV",
							runnerVersion: "1.0.0-test",
						},
						init: {
							threadId,
							accountId: "acct_01ARZ3NDEKTSV4RRFFQ69G5FAV",
							kind: "direct",
							lifecycle: "active",
							title: "Plan 036 Test",
							titleSource: "auto",
							projectId: scope,
							staffId: null,
							role: "manager",
							compactionProfile: "default",
							accessJson: JSON.stringify({ privacy: "normal" }),
							hostId,
							placementEpoch: 1,
							placementState: "active",
							createdMs: 1_700_000_000_000,
						},
					});
					const subCommit = yield* journal.commitBatch(
						[
							{
								_tag: "SubmitInput",
								requestId: reqId,
								conversationId: 1,
								kind: "input",
								status: "queued",
								payloadJson: JSON.stringify({ ...subPayload, signature: sig }),
								createdMs: 1_700_000_000_000,
							},
						],
						(applied) => applied.outcomes[0],
					);
					expect(subCommit._tag).toBe("Committed");
					const submissionId =
						subCommit._tag === "Committed" && subCommit.value?._tag === "SubmitInput"
							? subCommit.value.submissionId
							: 0;

					const entryCommit = yield* journal.commitBatch(
						[
							{
								_tag: "AppendEntry",
								conversationId: 1,
								kind: "user",
								searchText: ownerText,
								payloadJson: JSON.stringify({ requestId: reqId, text: ownerText }),
							},
							{
								_tag: "AppendEntry",
								conversationId: 1,
								kind: "tool_result",
								payloadJson: JSON.stringify({
									toolName: "connector_read",
									isError: 0,
									result: {
										structured: {
											historyReceipt: {
												text: "beta connector receipt plan036",
												audience: ["owner"],
											},
										},
									},
								}),
							},
							{
								_tag: "AppendEntry",
								conversationId: 1,
								kind: "assistant",
								searchText: "gamma specialist response plan036",
								payloadJson: JSON.stringify({ text: "gamma specialist response plan036" }),
							},
						],
						(applied) => applied.outcomes.map((o) => (o._tag === "AppendEntry" ? o.entryId : 0)),
					);
					ownerEntryId = entryCommit._tag === "Committed" ? (entryCommit.value[0] ?? 0) : 0;
					connectorEntryId = entryCommit._tag === "Committed" ? (entryCommit.value[1] ?? 0) : 0;
					specialistEntryId = entryCommit._tag === "Committed" ? (entryCommit.value[2] ?? 0) : 0;
					expect(ownerEntryId).toBeGreaterThan(0);
					yield* journal.commitBatch(
						[
							{
								_tag: "SettleSubmissions",
								submissionIds: [submissionId],
								status: "placed",
								placedEntryId: ownerEntryId,
								settledMs: 1_700_000_000_001,
							},
						],
						() => true,
					);
					yield* journal.finish;
				}),
			),
		);

		const dbPath = join(threadDir, "thread.sqlite");
		const db = new Database(dbPath);
		try {
			const recorded: { sql: string; details: string[] }[] = [];
			const popPlan = () => {
				const plan = recorded.pop();
				if (plan === undefined) throw new Error("Expected recorded EXPLAIN QUERY PLAN entry");
				return plan;
			};
			const observedDb = new Proxy(db, {
				get(target, prop) {
					if (prop === "query") {
						return (sql: string) => {
							const stmt = target.query(sql);
							if (sql.includes("thread_entries")) {
								const origIterate = stmt.iterate.bind(stmt);
								return new Proxy(stmt, {
									get(sTarget, sProp) {
										if (sProp === "iterate") {
											return (...bindings: SQLQueryBindings[]) => {
												const planRows = target
													.query<{ detail: string }, SQLQueryBindings[]>(
														`EXPLAIN QUERY PLAN ${sql}`,
													)
													.all(...bindings);
												recorded.push({
													sql,
													details: planRows.map((r) => r.detail),
												});
												return origIterate(...(bindings as []));
											};
										}
										const val = Reflect.get(sTarget, sProp);
										return typeof val === "function" ? val.bind(sTarget) : val;
									},
								});
							}
							return stmt;
						};
					}
					const value = Reflect.get(target, prop);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});

			const baseScope = {
				scope,
				threadId,
				hostId,
				epoch: 1,
				recipients: ["owner"],
				owner: true,
				chief: false,
				query: "plan036",
				limit: 10,
				tombstones: [],
			};

			const entryHits = scopedHistory(observedDb, {
				...baseScope,
				entryId: Schema.decodeUnknownSync(EntryId)(ownerEntryId),
				specialistAudience: ["owner"],
			});
			expect(entryHits).toHaveLength(1);
			expect(entryHits[0]?.evidenceClass).toBe("owner");
			const entryPlan = popPlan();
			expect(entryPlan.details.some((d) => d.includes("USING INTEGER PRIMARY KEY"))).toBe(true);
			expect(entryPlan.details.some((d) => d.includes("MERGE (UNION ALL)"))).toBe(true);
			expect(entryPlan.details.some((d) => d.includes("SCAN e"))).toBe(false);
			expect(entryPlan.details.some((d) => d.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(false);

			const beforeHits = scopedHistory(observedDb, {
				...baseScope,
				beforeEntryId: Schema.decodeUnknownSync(EntryId)(specialistEntryId),
			});
			expect(beforeHits.map((h) => h.evidenceClass)).toEqual(["connector", "owner"]);
			const beforePlan = popPlan();
			expect(beforePlan.sql).not.toContain("'specialist'");
			expect(beforePlan.details.some((d) => d.includes("USING INTEGER PRIMARY KEY"))).toBe(true);
			expect(beforePlan.details.some((d) => d.includes("SCAN e"))).toBe(false);
			expect(beforePlan.details.some((d) => d.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(
				false,
			);

			const roomReqHits = scopedHistory(observedDb, {
				...baseScope,
				roomRequest: reqId,
			});
			expect(roomReqHits).toHaveLength(1);
			expect(roomReqHits[0]?.evidenceClass).toBe("owner");
			const roomReqPlan = popPlan();
			expect(roomReqPlan.sql).not.toContain("UNION ALL");
			expect(roomReqPlan.sql).not.toContain("'connector'");
			expect(roomReqPlan.sql).not.toContain("'specialist'");
			expect(roomReqPlan.details.some((d) => d.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(
				false,
			);

			const specHits = scopedHistory(observedDb, {
				...baseScope,
				specialistAudience: ["owner"],
			});
			expect(specHits.map((h) => h.evidenceClass)).toEqual(["specialist", "connector", "owner"]);
			const specPlan = popPlan();
			expect(specPlan.sql).toContain("'specialist'");
			expect(specPlan.details.some((d) => d.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(false);
		} finally {
			db.close();
		}

		const originalSpawn = Bun.spawn;
		let spawnCount = 0;
		Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
			spawnCount++;
			return originalSpawn(...args);
		}) as typeof Bun.spawn;
		try {
			const reply = await Effect.runPromise(
				makeIsolatedReaderService().run({
					operation: "scoped_history_batch",
					databasePath: dbPath,
					scopes: [
						{
							scope,
							threadId,
							hostId,
							epoch: 1,
							recipients: ["owner"],
							owner: true,
							chief: false,
							query: "alpha",
							roomRequest: reqId,
							limit: 4,
							tombstones: [],
						},
						{
							scope,
							threadId,
							hostId,
							epoch: 1,
							recipients: ["owner"],
							owner: true,
							chief: false,
							query: "beta",
							entryId: Schema.decodeUnknownSync(EntryId)(connectorEntryId),
							limit: 4,
							tombstones: [],
						},
						{
							scope,
							threadId,
							hostId,
							epoch: 1,
							recipients: ["owner"],
							owner: true,
							chief: false,
							query: "gamma",
							specialistAudience: ["owner"],
							limit: 4,
							tombstones: [],
						},
					],
				}),
			);
			expect(spawnCount).toBe(1);
			expect(reply.operation).toBe("scoped_history_batch");
			if (reply.operation === "scoped_history_batch") {
				expect(reply.result).toHaveLength(3);
				expect(reply.result[0]?.[0]?.evidenceClass).toBe("owner");
				expect(reply.result[1]?.[0]?.evidenceClass).toBe("connector");
				expect(reply.result[2]?.[0]?.evidenceClass).toBe("specialist");
			}
		} finally {
			Bun.spawn = originalSpawn;
		}
		expect(Effect.runSync(mintUuidv7)).toBeTruthy();
	});
});

import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
	claimWakeBatch,
	enqueueProjectEffectSync,
	explainProjectEffectSelection,
	getIngestedEventById,
	ingestPlacedEvents,
	inspectWakeAccumulation,
	MAX_WAKE_BATCH_ITEMS,
	openProjectHomeScoped,
	type PlacedEventInput,
	runCoordinatorSweep,
	runQuietWakeTick,
	runSyncSavepoint,
	StandingMemoryCache,
	settleWakeBatch,
} from "../../packages/project/src/index.ts";
import {
	forgetHomeMemory,
	maintainHomeMemory,
	writeHomeMemory,
} from "../../packages/project/test/fixtures/memory-home.ts";
import { ProjectId } from "../../packages/protocol/src/ids.ts";

const PROJECT_ID = Schema.decodeSync(ProjectId)("proj_01J1ABCDEFGHJKMNPQRSTVWXYZ");
const FLOOD_EVENT_COUNT = 10_000;
const QUIET_HOURS = 12;

async function main(): Promise<void> {
	const rootDir = mkdtempSync(join(tmpdir(), "hudson-w5-flood-"));
	chmodSync(rootDir, 0o700);
	const workDir = join(rootDir, "home");
	mkdirSync(workDir, { mode: 0o700 });
	chmodSync(workDir, 0o700);
	const dbPath = join(workDir, "w5-project.sqlite");

	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const home = yield* openProjectHomeScoped(dbPath);
					yield* home.apply({
						op: "project_init",
						requestId: Bun.randomUUIDv7(),
						args: { projectId: PROJECT_ID, name: "Flood benchmark" },
						grant: {
							issuer: "hudson:host:benchmark",
							actorId: "owner_1",
							seat: "owner",
							threadId: "thr_01J1ABCDEFGHJKMNPQRSTVWXYZ",
							projectId: PROJECT_ID,
							hostId: "host_primary",
							homeEpoch: 1,
							audience: ["owner"],
							allowedOps: ["project_init"],
						},
					});
					const conn = home.connection;
					const baseTs = Date.UTC(2026, 11, 2, 0, 0, 0);

					const floodEvents: PlacedEventInput[] = new Array(FLOOD_EVENT_COUNT);
					for (let i = 0; i < FLOOD_EVENT_COUNT; i++) {
						floodEvents[i] = {
							eventId: `ev_${String(i).padStart(6, "0")}`,
							targetId: PROJECT_ID,
							sourceId: i % 2 === 0 ? "src_ci" : "src_sentry",
							externalId: `ext_${i}`,
							fingerprint: `fp_${i}`,
							severity: (i === 0 ? 5 : (i % 4) + 1) as 1 | 2 | 3 | 4 | 5,
							subject: `Flood event #${i}`,
							excerpt: `Payload excerpt for distinct event ${i}`,
							payload: { index: i },
							receivedAt: baseTs + Math.floor((i * 59_000) / FLOOD_EVENT_COUNT),
						};
					}

					const ingestStart = performance.now();
					const outcomes = yield* ingestPlacedEvents(conn, floodEvents);
					const ingestMs = performance.now() - ingestStart;

					if (outcomes.length !== FLOOD_EVENT_COUNT) {
						throw new Error(
							`Expected ${FLOOD_EVENT_COUNT} ingested outcomes, got ${outcomes.length}`,
						);
					}

					const preClaimAcc = yield* inspectWakeAccumulation(conn, PROJECT_ID);
					if (preClaimAcc.heldRows !== FLOOD_EVENT_COUNT) {
						throw new Error(
							`Expected ${FLOOD_EVENT_COUNT} held wake_items after ingest, got ${preClaimAcc.heldRows}`,
						);
					}

					const claimStart = performance.now();
					let totalBatches = 0;
					let totalBatchEvents = 0;
					let maxBatchItemCount = 0;
					let firstBatchId = "";
					let firstEstimatedTokens = 0;
					let claimTickMs = baseTs + 60_000;

					while (true) {
						const batch = yield* claimWakeBatch(conn, {
							targetId: PROJECT_ID,
							wakeClass: "routine",
							nowMs: claimTickMs,
						});
						if (batch === null) break;
						if (batch.itemCount > MAX_WAKE_BATCH_ITEMS) {
							throw new Error(
								`Batch itemCount ${batch.itemCount} exceeded limit ${MAX_WAKE_BATCH_ITEMS}`,
							);
						}
						if (
							!batch.renderText.includes("<hudson_wake ") ||
							!batch.renderText.includes("</hudson_wake>")
						) {
							throw new Error("Batch render missing <hudson_wake> envelope");
						}
						const duringBatchAcc = yield* inspectWakeAccumulation(conn, PROJECT_ID);
						if (duringBatchAcc.openBatches !== 1 || duringBatchAcc.pendingLedgerRows !== 1) {
							throw new Error(
								`Expected 1 open batch and 1 pending wake_ledger row while claimed, got ${JSON.stringify(duringBatchAcc)}`,
							);
						}
						if (totalBatches === 0) {
							firstBatchId = batch.batchId;
							firstEstimatedTokens = batch.estimatedTokens;
						}
						totalBatches += 1;
						totalBatchEvents += batch.eventCount;
						if (batch.itemCount > maxBatchItemCount) {
							maxBatchItemCount = batch.itemCount;
						}
						yield* settleWakeBatch(conn, batch.batchId, "done", claimTickMs + 1_000);
						claimTickMs += 2_000;
					}
					const claimMs = performance.now() - claimStart;

					if (totalBatches === 0) {
						throw new Error(
							"Expected at least 1 bounded <hudson_wake> batch after 10,000-event flood",
						);
					}
					if (totalBatchEvents !== FLOOD_EVENT_COUNT) {
						throw new Error(
							`Expected total drained batch eventCount=${FLOOD_EVENT_COUNT}, got ${totalBatchEvents}`,
						);
					}

					const retrieveStart = performance.now();
					let retrievedCount = 0;
					for (let i = 0; i < FLOOD_EVENT_COUNT; i++) {
						const expectedId = `ev_${String(i).padStart(6, "0")}`;
						const row = yield* getIngestedEventById(conn, expectedId);
						if (!row || row.eventId !== expectedId) {
							throw new Error(`Missing independently retrievable event ${expectedId}`);
						}
						retrievedCount += 1;
					}
					const retrieveMs = performance.now() - retrieveStart;

					const soakStart = performance.now();
					let totalSweepChecks = 0;
					let totalResolvedInactiveGroups = 0;
					for (let hour = 1; hour <= QUIET_HOURS; hour++) {
						const tickNow = claimTickMs + hour * 3_600_000;
						const sweep = yield* runCoordinatorSweep(
							conn,
							[
								{
									threadId: "thr_quiet_worker",
									bindingId: "bind_quiet_1",
									kind: "formal_seat",
									runId: null,
									sourceRevision: 1,
									state: "idle",
									hostReachable: true,
									silentForMs: 0,
								},
							],
							tickNow,
						);
						totalSweepChecks += 1;
						if (sweep.wakesTriggered !== 0 || sweep.ownerNoticesTriggered !== 0) {
							throw new Error(`Unexpected sweep wake during quiet hour ${hour}`);
						}
						const tick = yield* runQuietWakeTick(conn, PROJECT_ID, tickNow);
						totalResolvedInactiveGroups += tick.resolvedGroups;
						if (tick.claimed !== null) {
							throw new Error(`Unexpected wake claimed during quiet hour ${hour}`);
						}
						if (
							tick.accumulation.openBatches !== 0 ||
							tick.accumulation.heldRows !== 0 ||
							tick.accumulation.pendingLedgerRows !== 0
						) {
							throw new Error(
								`Quiet soak accumulation detected at hour ${hour}: ${JSON.stringify(tick.accumulation)}`,
							);
						}
					}
					const soakMs = performance.now() - soakStart;
					const finalAcc = yield* inspectWakeAccumulation(conn, PROJECT_ID);

					const cache = new StandingMemoryCache();
					const mem = yield* writeHomeMemory(conn, {
						scope: PROJECT_ID,
						action: "save",
						category: "personal",
						subject: "Private travel note",
						text: "Passport renewal scheduled for January.",
						seat: "owner",
						authority: "owner",
						nowMs: baseTs + 100_000,
					});
					const cacheKey = {
						scope: PROJECT_ID,
						audience: "owner",
						identity: "owner_1",
						includePrivate: true,
						maxBytes: 4096,
					};
					const rMiss = yield* cache.getOrRender(conn, cacheKey, baseTs + 101_000);
					const rHit = yield* cache.getOrRender(conn, cacheKey, baseTs + 102_000);
					if (rMiss.hit || !rHit.hit) {
						throw new Error("Expected standing memory cache miss then hit");
					}
					const forgetRes = yield* forgetHomeMemory(conn, {
						scope: PROJECT_ID,
						entryId: mem.entry.id,
						nowMs: baseTs + 103_000,
						cache,
					});
					const rPostForget = yield* cache.getOrRender(conn, cacheKey, baseTs + 104_000);
					if (rPostForget.hit || rPostForget.rendering.text.includes("Passport renewal")) {
						throw new Error("Hard-forget did not instantly invalidate standing memory cache");
					}
					yield* maintainHomeMemory(conn, PROJECT_ID, { action: "revoke_scope" });
					const scopeRevokedCheck = yield* cache.getOrRender(conn, cacheKey, baseTs + 106_000).pipe(
						Effect.map(() => false),
						Effect.catch(() => Effect.succeed(true)),
					);
					if (!scopeRevokedCheck) {
						throw new Error("Scope revocation did not instantly invalidate standing memory cache");
					}

					yield* runSyncSavepoint(conn, "w5_stage_outbox", (tx) => {
						for (let i = 0; i < 50; i++) {
							enqueueProjectEffectSync(tx, {
								target: `host_${i % 5}`,
								kind: "deliver",
								requestId: `req-w5-${i}`,
								slot: "0",
								payload: { kind: "wake", idx: i },
								opSeq: i + 1,
								nowMs: baseTs + i,
							});
						}
					});

					const planRows = yield* explainProjectEffectSelection(conn, baseTs + 1000, 20);
					const planDetails = planRows.map((r) => r.detail);
					const hasFullTableScan = planDetails.some(
						(d) => /\bSCAN\s+outbox\b/u.test(d) && !d.includes("USING INDEX"),
					);
					if (hasFullTableScan) {
						throw new Error(
							`Full table scan detected in projectEffectSelection: ${planDetails.join(" | ")}`,
						);
					}

					console.log(
						JSON.stringify(
							{
								benchmark: "W5-project-flood-and-quiet-soak",
								flood: {
									ingestedEvents: outcomes.length,
									preClaimHeldWakeItems: preClaimAcc.heldRows,
									ingestMs: Number(ingestMs.toFixed(2)),
									drainBatchesMs: Number(claimMs.toFixed(2)),
									batchesDrained: totalBatches,
									firstBatchId,
									maxBoundedItemCount: maxBatchItemCount,
									totalDrainedEventCount: totalBatchEvents,
									firstBatchEstimatedTokens: firstEstimatedTokens,
									independentlyRetrievedIds: retrievedCount,
									retrieveAllMs: Number(retrieveMs.toFixed(2)),
								},
								quietSoak12h: {
									hours: QUIET_HOURS,
									sweepChecks: totalSweepChecks,
									resolvedInactiveGroups: totalResolvedInactiveGroups,
									soakMs: Number(soakMs.toFixed(2)),
									accumulation: finalAcc,
								},
								standingMemoryCache: {
									cacheStats: cache.stats(),
									hardForgetInvalidated: forgetRes.disposition === "forgotten",
									scopeRevocationInvalidated: scopeRevokedCheck,
								},
								explainProjectEffectSelection: planDetails,
							},
							null,
							2,
						),
					);
				}),
			),
		);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
}

await main();

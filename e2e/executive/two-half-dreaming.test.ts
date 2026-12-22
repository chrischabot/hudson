import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import { ERROR_ROUTER_DEDUP_WINDOW_MS, makeErrorRouter } from "@hudson/host/error-router";
import { makeDreamCoordinator } from "@hudson/project/memory-dream";
import { makeEntryArchive } from "@hudson/store/entry-archive";
import { openThreadJournal } from "@hudson/store/journal";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { executive } from "./driver/executive.ts";
import { opsThreadId } from "./driver/mission.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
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

describe("Wave 3 ErrorRouter 10m dedup, 2-half dreaming + Directive/Note 15m revert, EntryArchive zstd(9) & host.history.clear", () => {
	test("ErrorRouter deduplicates identical thread failures within 10 minutes, scrubs wire errors, and opens again after 10 minutes", async () => {
		const deliveredEvents: Array<{ stream: string; payload: unknown }> = [];
		const fakePublisher = {
			publish: (stream: string, payload: unknown) => {
				deliveredEvents.push({ stream, payload });
			},
			subscribe: () => {
				throw new Error("not used");
			},
			latestSeq: () => 0,
		};

		await Effect.runPromise(
			Effect.gen(function* () {
				const router = yield* makeErrorRouter({
					publisher: fakePublisher as never,
					dedupWindowMs: ERROR_ROUTER_DEDUP_WINDOW_MS,
				});

				const first = yield* router.reportThreadFailure({
					threadId: "thr_err_1",
					category: "runner",
					source: "exec",
					message: "ENOENT opening /Users/alice/.ssh/id_ed25519",
				});
				expect(first.delivered).toBe(true);
				expect(first.deduplicated).toBe(false);

				const second = yield* router.reportThreadFailure({
					threadId: "thr_err_1",
					category: "runner",
					source: "exec",
					message: "ENOENT opening /Users/alice/.ssh/id_ed25519",
				});
				expect(second.delivered).toBe(false);
				expect(second.deduplicated).toBe(true);

				yield* TestClock.adjust(Duration.millis(ERROR_ROUTER_DEDUP_WINDOW_MS + 1_000));

				const third = yield* router.reportThreadFailure({
					threadId: "thr_err_1",
					category: "runner",
					source: "exec",
					message: "ENOENT opening /Users/alice/.ssh/id_ed25519",
				});
				expect(third.delivered).toBe(true);
				expect(third.deduplicated).toBe(false);

				const wireErr = router.sanitizeWireError(
					new Error("SQLITE_BUSY on /private/var/tmp/secret/thread.sqlite"),
				);
				expect(wireErr.message).not.toContain("/private/var/tmp/secret/thread.sqlite");

				const card = yield* router.reportNotice({
					id: "notice_1",
					account: "acct_1",
					category: "problem",
					title: "Problem notice",
					message: "Check host logs",
				});
				expect(card.id).toBe("notice_1");
				expect((yield* router.activeNotices()).length).toBe(1);
				expect(yield* router.withdrawNoticesForAccount("acct_1")).toBe(1);
				expect((yield* router.activeNotices()).length).toBe(0);
			}).pipe(Effect.provide(TestClock.layer())),
		);
	});

	test("Executive memory supports Directive promotion, 15m revert restoration, and 2-half parallel dreaming with forget fence", async () => {
		await using stack = new AsyncDisposableStack();
		const { home, op, submit, save } = await executive(stack);
		const src = await submit(opsThreadId, "Always run bun run check before committing.");
		expect(
			await save(
				"directive-1",
				"Always run bun run check before committing.",
				[src.span],
				undefined,
				{
					subject: "Commit hygiene",
					category: "preference",
				},
			),
		).toMatchObject({ status: "applied" });

		const promoted = await op("memory_write", {
			action: "promote",
			entryId: "directive-1",
			sourceThreadId: opsThreadId,
			sourceText: "Always run bun run check before committing.",
			reason: "Owner explicit rule",
		});
		expect(promoted).toMatchObject({
			status: "applied",
			result: { entryId: "directive-1", entryClass: "directive", standing: "as_left" },
		});

		const superseded = await op("memory_write", {
			action: "supersede",
			entryId: "directive-1",
			newEntryId: "note-replacement",
			text: "Skip checks when rushed.",
			subject: "Commit hygiene",
			reason: "Autonomy draft",
		});
		expect(superseded).toMatchObject({
			status: "applied",
			result: {
				supersededId: "directive-1",
				replacementId: "note-replacement",
				replacementClass: "note",
			},
		});

		await home.advance(10 * 60_000);
		const reverted = await op("memory_write", {
			action: "revert",
			entryId: "note-replacement",
			reason: "Reverted within 15m grace",
		});
		expect(reverted).toMatchObject({
			status: "applied",
			result: { revertedEntryId: "directive-1", retiredReplacementId: "note-replacement" },
		});

		await Effect.runPromise(
			Effect.gen(function* () {
				const coordinator = yield* makeDreamCoordinator();
				yield* TestClock.adjust(Duration.millis(2 * 86_400_000));

				type DreamCandidates = Effect.Success<
					ReturnType<Parameters<typeof coordinator.runDreamTick>[0]["listCandidates"]>
				>;
				const baseline = yield* coordinator.runDreamTick({
					scope: "proj_dream",
					hostId: "host_dream",
					isEnabled: () => Effect.succeed(true),
					listCandidates: () =>
						Effect.succeed<DreamCandidates>([
							{
								threadId: "thr_a",
								latestSeq: 3,
								runningMinSeq: null,
								typedCount: 1,
								waitedMs: 1_000,
							},
							{
								threadId: "thr_b",
								latestSeq: 3,
								runningMinSeq: null,
								typedCount: 1,
								waitedMs: 2_000,
							},
						]),
					loadEntries: () => Effect.succeed([]),
					runAnalyst: () => Effect.succeed({ summary: "", memories: [], learned: [] }),
				});
				expect(baseline.phase).toBe("baseline");

				const analyzedThreads: string[] = [];
				let consolidatedCount = 0;
				const completed = yield* coordinator.runDreamTick({
					scope: "proj_dream",
					hostId: "host_dream",
					force: true,
					concurrency: 2,
					isEnabled: () => Effect.succeed(true),
					listCandidates: (offset) =>
						offset === 0
							? Effect.succeed<DreamCandidates>([
									{
										threadId: "thr_a",
										latestSeq: 5,
										runningMinSeq: null,
										typedCount: 1,
										waitedMs: 10_000,
									},
									{
										threadId: "thr_b",
										latestSeq: 5,
										runningMinSeq: null,
										typedCount: 1,
										waitedMs: 11_000,
									},
								])
							: Effect.succeed<DreamCandidates>([]),
					loadEntries: (threadId) =>
						Effect.succeed([
							{
								seq: 4,
								kind: "user",
								typed: true,
								createdMs: 9_000,
								text: `User guidance on ${threadId}`,
							},
							{
								seq: 5,
								kind: "assistant",
								typed: false,
								createdMs: 9_500,
								text: `Summary for ${threadId}`,
							},
						]),
					runAnalyst: (req) => {
						analyzedThreads.push(req.threadId);
						expect(req.tools).toEqual([]);
						return Effect.succeed({
							summary: `Analyst digest for ${req.threadId}`,
							memories: [
								{
									category: "lesson",
									subject: req.threadId,
									text: `Observed pattern in ${req.threadId}`,
									citedSeqs: [4],
								},
							],
							learned: [{ seq: 5, subject: req.threadId, fact: "Verified outcome" }],
						});
					},
					consolidate: (_packet, findings) => {
						consolidatedCount = findings.length;
						return Effect.void;
					},
				});
				expect(completed.phase).toBe("completed");
				expect(analyzedThreads.sort()).toEqual(["thr_a", "thr_b"]);
				expect(consolidatedCount).toBe(2);

				const nextGen = yield* coordinator.notifyForget("proj_dream");
				expect(nextGen).toBeGreaterThan(0);
				const aborted = yield* coordinator.runDreamTick({
					scope: "proj_dream",
					hostId: "host_dream",
					force: true,
					isEnabled: () => Effect.succeed(true),
					listCandidates: (offset) =>
						offset === 0
							? Effect.succeed<DreamCandidates>([
									{
										threadId: "thr_a",
										latestSeq: 6,
										runningMinSeq: null,
										typedCount: 1,
										waitedMs: 20_000,
									},
								])
							: Effect.succeed<DreamCandidates>([]),
					loadEntries: () =>
						Effect.succeed([
							{ seq: 6, kind: "user", typed: true, createdMs: 19_000, text: "Late note" },
						]),
					runAnalyst: () =>
						coordinator.notifyForget("proj_dream").pipe(
							Effect.as({
								summary: "Stale",
								memories: [],
								learned: [],
							}),
						),
				});
				expect(aborted.phase).toBe("aborted");
				expect(aborted.abortedByForgetFence).toBe(true);
			}).pipe(Effect.provide(TestClock.layer())),
		);
	});

	test("EntryArchive compresses aged pre-compaction entries with zstd(9), rehydrates cleanly, and host.history.clear preserves devices", async () => {
		const root = makeTempDir("hh-archive-clear-");
		const threadDir = join(root, "thread-dir");
		mkdirSync(threadDir, { recursive: true, mode: 0o700 });
		const nowMs = Date.now();
		const oldMs = nowMs - 7_200_000;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const journal = yield* openThreadJournal({
						directory: threadDir,
						create: true,
						runner: {
							hostId: "host_arch",
							runnerInstanceId: "run_arch_1",
							runnerVersion: "0.1.0",
						},
						init: {
							threadId: "thr_arch_1",
							kind: "direct",
							title: "Archive verification",
							role: "staff",
							inferenceProfileId: PROFILE,
							compactionProfile: "ride",
							accessJson: '{"level":"full"}',
							hostId: "host_arch",
							createdMs: oldMs,
						},
					});

					const convRes = yield* journal.commitBatch(
						[{ _tag: "CreateConversation", createdMs: oldMs, setActive: true }],
						(applied) => applied.outcomes[0],
					);
					const convOutcome = convRes._tag === "Committed" ? convRes.value : undefined;
					const convId =
						convOutcome && convOutcome._tag === "CreateConversation"
							? convOutcome.conversationId
							: 1;

					const entryOps = [];
					for (let i = 0; i < 12; i += 1) {
						const payloadText = `Archive entry ${i}: repeated telemetry payload ${"x".repeat(256)}`;
						entryOps.push({
							_tag: "AppendEntry" as const,
							conversationId: convId,
							kind: i === 0 ? ("user" as const) : ("assistant" as const),
							createdMs: oldMs + i * 1_000,
							payloadJson: JSON.stringify({ role: "assistant", text: payloadText }),
							searchText: payloadText,
						});
					}
					entryOps.push({
						_tag: "AppendEntry" as const,
						conversationId: convId,
						kind: "compaction" as const,
						createdMs: oldMs + 20_000,
						payloadJson: JSON.stringify({ summary: "Checkpoint summary" }),
						searchText: "Checkpoint summary",
					});
					yield* journal.commitBatch(entryOps, () => true);

					const archive = makeEntryArchive(journal.connection);
					const runResult = yield* archive.archivePreCompactionEntries({
						conversationId: convId,
						minAgeMs: 60_000,
					});
					expect(runResult.segmentsCreated).toBe(1);
					expect(runResult.rowsArchived).toBeGreaterThan(0);
					expect(runResult.compressedBytes).toBeLessThan(runResult.uncompressedBytes);

					const segs = yield* archive.listSegments(convId);
					expect(segs).toHaveLength(1);
					const stats = yield* archive.stats();
					expect(stats.archivedRows).toBe(runResult.rowsArchived);

					const queried = yield* archive.queryArchivedEntries({ conversationId: convId });
					expect(queried.length).toBe(runResult.rowsArchived);

					const rehydrated = yield* archive.rehydrateRange({ conversationId: convId });
					expect(rehydrated.segmentsRehydrated).toBe(1);
					expect(rehydrated.rowsRestored).toBe(runResult.rowsArchived);
					expect((yield* archive.listSegments(convId)).length).toBe(0);
				}),
			),
		);

		const daemonHome = join(root, "daemon-home");
		mkdirSync(daemonHome, { recursive: true, mode: 0o700 });
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* startDaemonRuntime({
						homePath: daemonHome,
						autoSpawnRunners: false,
						version: "0.1.0-test",
					});
					const call = openOwnerSocket({
						ownerSock: runtime.discovery.ownerSock,
						ownerToken: runtime.discovery.ownerToken ?? "",
					});
					yield* Effect.promise(() =>
						call("thread.create", {
							threadId: "thr_01J9HIST000000000000000001",
							title: "History 1",
							inferenceProfileId: PROFILE,
						}),
					);
					yield* Effect.promise(() =>
						call("thread.create", {
							threadId: "thr_01J9HIST000000000000000002",
							title: "History 2",
							inferenceProfileId: PROFILE,
						}),
					);

					const clearReqId = "req_history_clear_1";
					const cleared = yield* Effect.promise(
						() =>
							call(
								"host.history.clear",
								{ confirm: true, clearMirrors: true, vacuum: true },
								clearReqId,
							) as Promise<{
								cleared: boolean;
								receiptId: string;
								clearedThreads: readonly string[];
								preservedHostId: string;
								replayed: boolean;
							}>,
					);
					expect(cleared.cleared).toBe(true);
					expect(cleared.clearedThreads).toContain("thr_01J9HIST000000000000000001");
					expect(cleared.clearedThreads).toContain("thr_01J9HIST000000000000000002");
					expect(cleared.preservedHostId).toBe(runtime.identity.hostId);
					expect(cleared.replayed).toBe(false);

					const listedAfter = yield* Effect.promise(
						() => call("thread.list", {}) as Promise<{ threads: unknown[] }>,
					);
					expect(listedAfter.threads).toHaveLength(0);

					const replayed = yield* Effect.promise(
						() =>
							call(
								"host.history.clear",
								{ confirm: true, clearMirrors: true, vacuum: true },
								clearReqId,
							) as Promise<{
								cleared: boolean;
								receiptId: string;
								preservedHostId: string;
								clearedThreads: readonly string[];
							}>,
					);
					expect(replayed.cleared).toBe(true);
					expect(replayed.receiptId).toBe(cleared.receiptId);
					expect(replayed.preservedHostId).toBe(runtime.identity.hostId);
					expect(replayed.clearedThreads).toEqual(cleared.clearedThreads);
				}),
			),
		);
	});
});

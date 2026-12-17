import * as Html from "@effect/ui/html/Html";
import * as Story from "@effect/ui/testing/Story";
import * as UiSchema from "@effect/ui/UiSchema";
import {
	auditSsrAndHistoryLeakage,
	type B1LeakageAuditResult,
	createThreadViewData,
	mountHudsonApp,
	renderHudsonAppSsr,
} from "@hudson/app";
import {
	acceptsPublication,
	buildDirectoryList,
	type ClientPersistenceService,
	ComposerError,
	classifyAttachment,
	createComposerQueueActions,
	createComposerService,
	createDepartureJournal,
	createDirectoryPager,
	createDirectoryService,
	createDurableOutbox,
	createFencedHistoryLoader,
	createLinkAccountLatch,
	createListMotion,
	createMemoryStagingPort,
	createSelectionController,
	createVisitSender,
	createVolatileClientPersistence,
	DRAFT_CONFLICT_MESSAGE,
	type HostRecord,
	isMailboxEligible,
	LIST_HOLD_RELEASE_MS,
	LIST_OPEN_AFTER_MOVE_GATE_MS,
	LIST_REORDER_PACE_MS,
	MAILBOX_MAX_PER_HOST,
	movePin,
	REMOTE_REVEAL_DELAY_MS,
	raceCarrierCandidates,
	reviewMessage,
	rowName,
	STREAMING_VISIT_THROTTLE_MS,
	TransportError,
	uploadAttachment,
} from "@hudson/client";
import {
	createBrowserFrameController,
	createMcpAppController,
	createPdfViewerController,
	type ObjectUrlApi,
	type PdfDocumentLike,
} from "@hudson/elements";
import type { HostReach } from "@hudson/shared/conversation";
import { createSplitPanelState, reconcileSplitViewport, SPLIT_PANEL_DEFAULTS } from "@hudson/ui";
import {
	applySplitKeyboard,
	applySplitViewportResize,
	assertProjectReadBeforeWrite,
	BOTTOM_DOCK_MIN_HEIGHT_PX,
	buildQuestionnaireSubmitIntent,
	buildSpaceRefreshSubmission,
	createDurableReceiptCoordinator,
	createHostHistoryAdapter,
	createInMemoryTombstoneStore,
	createMemoryController,
	createOverlayStackPolicy,
	createPanelDockStore,
	createQuestionnaireState,
	createSettingsProbeCoordinator,
	createSplitPanelState as createUiLogicSplitState,
	evaluateShellLayout,
	formatMinorUnits,
	type HostViewportFacts,
	INSPECTOR_MIN_PX,
	MAIN_CONTENT_FLOOR_PX,
	normalizeNullableOverride,
	PANEL_DEFAULT_PARKED_CAP,
	parseDisplayCurrencyToMinorUnits,
	resolveDepartedThreadFallback,
	setQuestionnaireAnswer,
} from "@hudson/ui-logic";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import {
	createBreakUiWorkspaceData,
	M3_34_SHELL_VIEWPORTS,
	makeFixtureThreadSummary,
} from "./fixtures.ts";

interface AcceptanceSuiteReport {
	readonly suiteId: string;
	readonly passed: boolean;
	readonly checks: Readonly<Record<string, boolean>>;
}

export async function runAcceptanceSuite1DirectoryListVisits(): Promise<AcceptanceSuiteReport> {
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const scope = { accountId: "acct-s1", principalId: "prin-s1" };
				const persistence = yield* createVolatileClientPersistence();
				const directory = yield* createDirectoryService();
				const pager = yield* createDirectoryPager();
				const motion = yield* createListMotion();
				const visits = yield* createVisitSender(scope, persistence);

				const hostLocal: HostRecord = {
					hostId: "host-local",
					rev: 1,
					name: "Mac Studio",
					kind: "this-device",
					version: "1.0.0",
					hubOnline: true,
					lastSeenAt: 1_763_424_000_000,
				};
				const hostRemote: HostRecord = {
					hostId: "host-remote",
					rev: 1,
					name: "Linux Rig",
					kind: "linux",
					version: "1.0.0",
					hubOnline: true,
					lastSeenAt: 1_763_424_000_000,
				};

				const threadLocal = makeFixtureThreadSummary({
					threadId: "t-s1-local",
					hostId: "host-local",
					rev: 10,
					title: "Local build",
					activity: {
						kind: "running",
						since: 1_763_424_005_000,
						flags: {
							streaming: true,
							tool: false,
							compacting: false,
							retrying: false,
							needsUser: false,
						},
					},
					placement: { state: "here", arbiter: "settled", epoch: 2 },
					lastActivityAt: 1_763_424_010_000,
				});
				const threadRemoteInitial = makeFixtureThreadSummary({
					threadId: "t-s1-remote",
					hostId: "host-remote",
					rev: 10,
					title: "Remote worker",
					activity: {
						kind: "running",
						since: 1_763_424_006_000,
						flags: {
							streaming: true,
							tool: false,
							compacting: false,
							retrying: false,
							needsUser: false,
						},
					},
					placement: { state: "here", arbiter: "settled", epoch: 2 },
					lastActivityAt: 1_763_424_012_000,
				});

				yield* directory.applyPatch({
					seq: 1,
					hostId: "host-local",
					source: "local",
					hosts: [hostLocal],
					threads: [threadLocal],
				});
				yield* directory.applyPatch({
					seq: 2,
					hostId: "host-remote",
					source: "remote",
					hosts: [hostRemote],
					threads: [threadRemoteInitial],
				});

				const snapBeforeReveal = yield* SubscriptionRef.get(directory.snapshot);
				const remoteDelayedBefore2s = !snapBeforeReveal.threads.has("t-s1-remote");

				yield* TestClock.adjust(Duration.millis(REMOTE_REVEAL_DELAY_MS + 10));
				yield* Effect.yieldNow;
				const snapAfterReveal = yield* SubscriptionRef.get(directory.snapshot);
				const remoteRevealedAfter2s = snapAfterReveal.threads.has("t-s1-remote");

				const basePublished = {
					id: "sb-1",
					kind: "sandbox" as const,
					hostId: "host-local",
					epoch: 2,
					rev: 10,
					record: { state: "ready" },
				};
				const rejectsOlderEpoch = !acceptsPublication(basePublished, {
					...basePublished,
					epoch: 1,
					rev: 99,
				});
				const equalVersionKeeperLossAccepted = acceptsPublication(basePublished, {
					...basePublished,
					keeperLoss: true,
				});

				const pinKeys = new Map<string, string>([
					["p1", "d"],
					["p2", "m"],
					["p3", "t"],
				]);
				const pinWrites = movePin(["p1", "p2", "p3"], "p3", "p2", (id) => pinKeys.get(id) ?? null);
				const movedKey = pinWrites.get("p3") ?? "";
				const pinOrderMinimalAndValid = pinWrites.size === 1 && movedKey > "d" && movedKey < "m";

				const departedFallback = resolveDepartedThreadFallback(
					"t-s1-remote",
					["t-s1-local", "t-s1-remote", "t-s1-next"],
					new Set(["t-s1-local", "t-s1-next"]),
				);
				const remoteDepartureFallbackOk = departedFallback === "/t/t-s1-next";

				const page1 = yield* pager.loadNext("host-local", () =>
					Effect.succeed({
						hostId: "host-local",
						threads: [threadLocal],
						remaining: 1,
						before: { sortMinute: 100, threadId: "t-s1-local" },
					}),
				);
				const unchangedCursorExit = yield* Effect.exit(
					pager.loadNext("host-local", () =>
						Effect.succeed({
							hostId: "host-local",
							threads: [threadLocal],
							remaining: 0,
							before: { sortMinute: 100, threadId: "t-s1-local" },
						}),
					),
				);
				const pagerAdvancesAndRejectsStuckCursor =
					page1.hasMore && Exit.isFailure(unchangedCursorExit);

				const reachByHost = new Map<string, HostReach>([
					["host-local", "reachable"],
					["host-remote", "reachable"],
				]);
				const { model: listModel, statusByThread } = buildDirectoryList(snapAfterReveal, {
					order: "activity",
					workspace: null,
					archived: false,
					reachByHost,
					nowMs: 1_763_424_020_000,
				});
				const lookup = (id: string) => {
					const status = statusByThread.get(id);
					const thread = snapAfterReveal.threads.get(id);
					if (!status || !thread) return undefined;
					return { thread, status };
				};
				yield* motion.apply(listModel, lookup);
				yield* motion.point(true);
				yield* TestClock.adjust(Duration.millis(LIST_HOLD_RELEASE_MS));
				yield* motion.point(false);
				yield* TestClock.adjust(
					Duration.millis(LIST_REORDER_PACE_MS + LIST_OPEN_AFTER_MOVE_GATE_MS),
				);
				const canOpenAfterGate = yield* motion.canOpen("t-s1-local");

				const localStatus = statusByThread.get("t-s1-local");
				const accessibleNameOk =
					localStatus !== undefined &&
					rowName(threadLocal, localStatus, hostLocal.name).includes("Local build");

				yield* visits.setVisibility(false, false);
				const hiddenVisit = yield* visits.recordVisit("host-local", "t-s1-local", "open");
				yield* visits.setVisibility(true, false);
				const unfocusedCompletedVisit = yield* visits.recordVisit(
					"host-local",
					"t-s1-local",
					"completed",
				);
				yield* visits.setVisibility(true, true);
				const markUnreadVisit = yield* visits.recordVisit(
					"host-local",
					"t-s1-local",
					"mark_unread",
				);
				const streamVisit1 = yield* visits.recordVisit("host-local", "t-s1-local", "streaming");
				const streamVisitThrottled = yield* visits.recordVisit(
					"host-local",
					"t-s1-local",
					"streaming",
				);
				yield* TestClock.adjust(Duration.millis(STREAMING_VISIT_THROTTLE_MS + 10));
				const streamVisit2 = yield* visits.recordVisit("host-local", "t-s1-local", "streaming");
				const drainedVisits: string[] = [];
				const drainedCount = yield* visits.drain("win-1", (req) =>
					Effect.sync(() => {
						drainedVisits.push(`${req.threadId}:${req.trigger}`);
					}),
				);
				const visitEligibilityOk =
					!hiddenVisit.accepted &&
					!unfocusedCompletedVisit.accepted &&
					markUnreadVisit.accepted &&
					markUnreadVisit.optimisticVisitedAt === 0 &&
					streamVisit1.accepted &&
					!streamVisitThrottled.accepted &&
					streamVisit2.accepted &&
					drainedCount === 1 &&
					drainedVisits.length === 1;

				const checks: Readonly<Record<string, boolean>> = {
					remoteDelayedBefore2s,
					remoteRevealedAfter2s,
					rejectsOlderEpoch,
					equalVersionKeeperLossAccepted,
					pinOrderMinimalAndValid,
					remoteDepartureFallbackOk,
					pagerAdvancesAndRejectsStuckCursor,
					canOpenAfterGate,
					accessibleNameOk,
					visitEligibilityOk,
				};

				return {
					suiteId: "suite-1-directory-list-visits",
					passed: Object.values(checks).every(Boolean),
					checks,
				};
			}).pipe(Effect.provide(TestClock.layer())),
		),
	);
}

interface RuntimeSqliteLoader {
	readonly createSqliteClientPersistence: (
		path?: string,
	) => Effect.Effect<ClientPersistenceService, unknown, Scope.Scope>;
}

interface RuntimeNodeFs {
	readonly rmSync: (path: string, opts?: { readonly force?: boolean }) => void;
}

interface RuntimeNodeOs {
	readonly tmpdir: () => string;
}

interface RuntimeNodePath {
	readonly join: (...parts: readonly string[]) => string;
}

async function loadSuite2SqliteRuntime(): Promise<{
	readonly createSqliteClientPersistence: RuntimeSqliteLoader["createSqliteClientPersistence"];
	readonly rmSync: RuntimeNodeFs["rmSync"];
	readonly tmpdir: RuntimeNodeOs["tmpdir"];
	readonly join: RuntimeNodePath["join"];
}> {
	// invariant(BP05-Ring5-Closure): load Bun/Node SQLite persistence dynamically so browser bundle closure of apps/workbench stays free of node/bun builtins
	const sqliteSpec = ["@hudson/client", "persistence-sqlite"].join("/");
	const fsSpec = ["node", "fs"].join(":");
	const osSpec = ["node", "os"].join(":");
	const pathSpec = ["node", "path"].join(":");
	const [sqliteMod, fsMod, osMod, pathMod] = (await Promise.all([
		import(sqliteSpec),
		import(fsSpec),
		import(osSpec),
		import(pathSpec),
	])) as [RuntimeSqliteLoader, RuntimeNodeFs, RuntimeNodeOs, RuntimeNodePath];
	return {
		createSqliteClientPersistence: sqliteMod.createSqliteClientPersistence,
		rmSync: fsMod.rmSync,
		tmpdir: osMod.tmpdir,
		join: pathMod.join,
	};
}

export async function runAcceptanceSuite2ComposerHistoryBranchMove(): Promise<AcceptanceSuiteReport> {
	const { createSqliteClientPersistence, rmSync, tmpdir, join } = await loadSuite2SqliteRuntime();
	const tempDbPath = join(tmpdir(), `hudson-workbench-s2-${crypto.randomUUID()}.sqlite`);
	const cleanupTempDb = Effect.sync(() => {
		for (const suffix of ["", "-wal", "-shm"] as const) {
			try {
				rmSync(`${tempDbPath}${suffix}`, { force: true });
			} catch {}
		}
	});

	return Effect.runPromise(
		Effect.gen(function* () {
			const scope = { accountId: "acct-s2", principalId: "prin-s2" };
			let withdrawCount = 0;
			let applyCount = 0;
			let commitReqSendCalls = 0;
			const commitReqId = "req-s2-commit-once";
			const persistedDraftKey = "thr:t-s2-reopen-draft";
			const persistedDraftText = "Durable draft preserved across real SQLite close-and-reopen";
			const receiptTargetKey = "device_prefs:settings:appearance";

			const phase1 = yield* Effect.scoped(
				Effect.gen(function* () {
					const persistence = yield* createSqliteClientPersistence(tempDbPath);
					const outbox = yield* createDurableOutbox(scope, persistence);
					const receipts = yield* createDurableReceiptCoordinator({
						scope,
						persistence,
						outbox,
						initialForeground: { windowId: "win-1", routeHref: "/t/t-s2", draftRevision: 0 },
					});

					const queueActionsBeforeReload = createComposerQueueActions(scope, persistence, {
						withdraw: () =>
							Effect.sync(() => {
								withdrawCount += 1;
							}),
						apply: () =>
							Effect.fail(
								new ComposerError({
									code: "queue_action_failed",
									message: "Simulated window reload after withdraw",
								}),
							),
					});
					const interruptedExit = yield* Effect.exit(
						queueActionsBeforeReload.runAction({
							actionId: "qa-1",
							hostId: "host-local",
							threadKey: "thr:t-s2",
							submissionId: "sub-1",
							kind: "edit",
							payload: { text: "edited prompt" },
						}),
					);

					const composerWinA = yield* createComposerService({
						scope,
						threadKey: "thr:t-s2-draft",
						persistence,
						outbox,
					});
					yield* composerWinA.setText("Draft from Window A");
					yield* composerWinA.flushDraft();
					const composerWinB = yield* createComposerService({
						scope,
						threadKey: "thr:t-s2-draft",
						persistence,
						outbox,
					});
					yield* composerWinB.setText("Overwritten in Window B");
					yield* composerWinB.flushDraft();
					const conflictExit = yield* Effect.exit(
						composerWinA.submit({
							requestId: "req-s2-conflict",
							hostId: "host-local",
							threadId: "t-s2-draft",
						}),
					);
					const crossWindowDraftFencingOk =
						Exit.isFailure(conflictExit) &&
						String(conflictExit.cause).includes(DRAFT_CONFLICT_MESSAGE);

					const persistentComposer = yield* createComposerService({
						scope,
						threadKey: persistedDraftKey,
						persistence,
						outbox,
					});
					yield* persistentComposer.setText(persistedDraftText);
					yield* persistentComposer.flushDraft();

					const assembledReview = yield* reviewMessage(
						"Please address these comments:",
						[
							{
								id: "rc-1",
								bindingId: "bind-1",
								baseSha: "aaaa111",
								headSha: "bbbb222",
								patchHash: "patch-9",
								scope: "working-tree",
								path: "src/app.ts",
								currentPath: "src/app.ts",
								side: "additions",
								startLine: 1,
								endLine: 1,
								rangeLabel: "1-1",
								excerpt: "const x = ```code```;",
								text: "Avoid triple backticks inside raw template.",
							},
						],
						() => Effect.succeed("const x = ```code```;\n"),
					);
					const reviewMessageByteExactOk =
						assembledReview.includes("````\nconst x = ```code```;\n````") &&
						assembledReview.includes("base `aaaa111`, head `bbbb222`");

					const imageClass = classifyAttachment(
						{
							name: "diagram.png",
							sizeBytes: 120_000,
							mediaType: "image/png",
							isRasterImage: true,
						},
						{ count: 0, imageCount: 0, totalImageBytes: 0 },
					);
					const composerImg = yield* createComposerService({
						scope,
						threadKey: "thr:t-s2-img",
						persistence,
						outbox,
					});
					yield* composerImg.setText("Inspect screenshot");
					yield* SubscriptionRef.update(composerImg.draft, (prev) => ({
						...prev,
						attachments: [
							{
								name: "diagram.png",
								sizeBytes: 120_000,
								mediaType: "image/png",
								isRasterImage: true,
							},
						],
					}));
					const submittedImgRecord = yield* composerImg.submit({
						requestId: "req-s2-img",
						hostId: "host-local",
						threadId: "t-s2-img",
						whenBusy: "steer",
					});
					const parsedImgPayload = JSON.parse(submittedImgRecord.payloadJson) as {
						readonly whenBusy?: string;
					};
					const imageForcesFollowUpOk =
						imageClass.accepted &&
						imageClass.forcesWhenBusy === "followUp" &&
						parsedImgPayload.whenBusy === "followUp";

					const uploadBytes = new Uint8Array(130_000);
					for (let i = 0; i < uploadBytes.length; i += 1) {
						uploadBytes[i] = i & 0xff;
					}
					let mismatchTriggered = false;
					let gen2Probed = false;
					const uploadRes = yield* uploadAttachment({
						hostId: "host-local",
						threadKey: "thr:t-s2-img",
						attachmentId: "att-img-1",
						bytes: uploadBytes,
						partBytes: 60_000,
						transport: {
							probe: ({ generation }) => {
								if (generation === 2) gen2Probed = true;
								return Effect.succeed({ offset: generation === 2 ? 60_000 : 0, complete: false });
							},
							writeRange: ({ offset, chunk, generation }) => {
								if (generation === 1 && !mismatchTriggered && offset > 0) {
									mismatchTriggered = true;
									return Effect.succeed({ acceptedOffset: offset, hashMismatch: true });
								}
								return Effect.succeed({ acceptedOffset: offset + chunk.byteLength });
							},
						},
					});
					const uploadGen2RestartAndResumeOk =
						uploadRes.generation === 2 && uploadRes.restarted && mismatchTriggered && gen2Probed;

					let qState = createQuestionnaireState({
						interactionId: "int-s2-1",
						hostId: "host-local",
						threadId: "t-s2",
						steps: [
							{
								id: "step-1",
								title: "Confirm deployment target",
								fields: [
									{
										id: "env",
										label: "Environment",
										kind: "single",
										required: true,
										options: ["staging", "production"],
									},
								],
							},
						],
					});
					qState = setQuestionnaireAnswer(qState, "env", "staging");
					const qIntent = yield* buildQuestionnaireSubmitIntent(qState, "intent-s2-q1");
					const elicitationPacketOk =
						qIntent.operationKind === "interaction.answer" &&
						qIntent.hostId === "host-local" &&
						qIntent.threadId === "t-s2";

					const historyLoader = yield* createFencedHistoryLoader(
						{
							sourceHostId: "host-a",
							placementEpoch: 1,
							conversationId: "conv-s2",
							historyGeneration: 1,
						},
						(req) =>
							Effect.succeed({
								fence: { ...req.fence, historyGeneration: 1 },
								entries: [
									{
										entryId: 10,
										kind: "user",
										createdAt: 1_763_424_000_000,
										text: "branch entry",
									},
								],
								hasMore: false,
							}),
					);
					yield* historyLoader.loadBeforeInclusive(10, 5);
					yield* historyLoader.onRewind(5);
					const staleFenceExit = yield* Effect.exit(historyLoader.loadBeforeInclusive(10, 5));
					yield* historyLoader.updatePlacement("host-b", 2);
					const updatedFence = yield* historyLoader.currentFence();
					const branchMoveAndRewindFencingOk =
						Exit.isFailure(staleFenceExit) &&
						updatedFence.sourceHostId === "host-b" &&
						updatedFence.placementEpoch === 2 &&
						updatedFence.historyGeneration === 2;

					yield* receipts.submitDurableIntent({
						clientIntentId: "intent-s2-sqlite-receipt",
						hostId: "host-local",
						threadId: null,
						operationKind: "mutation",
						targetKey: receiptTargetKey,
						payload: { theme: "dark", fontScale: 1 },
					});

					yield* outbox.enqueue({
						requestId: commitReqId,
						hostId: "host-local",
						threadId: "t-s2-commit",
						operationKind: "thread.message",
						targetKey: "thr:t-s2-commit",
						payload: { text: "Commit exactly once across real SQLite close-and-reopen" },
					});
					yield* outbox.dispatchOnce("win-1", {
						send: (record) =>
							Effect.sync(() => {
								if (record.requestId === commitReqId) {
									commitReqSendCalls += 1;
									return { kind: "unknown" as const, reason: "window-killed-after-host-commit" };
								}
								return { kind: "applied" as const };
							}),
						reconcile: () => Effect.succeed({ kind: "unknown" as const }),
					});

					return {
						interruptedFailed: Exit.isFailure(interruptedExit),
						crossWindowDraftFencingOk,
						reviewMessageByteExactOk,
						imageForcesFollowUpOk,
						uploadGen2RestartAndResumeOk,
						elicitationPacketOk,
						branchMoveAndRewindFencingOk,
					};
				}),
			);

			const phase2 = yield* Effect.scoped(
				Effect.gen(function* () {
					const reopenedPersistence = yield* createSqliteClientPersistence(tempDbPath);
					const reopenedOutbox = yield* createDurableOutbox(scope, reopenedPersistence);
					const reopenedReceipts = yield* createDurableReceiptCoordinator({
						scope,
						persistence: reopenedPersistence,
						outbox: reopenedOutbox,
						initialForeground: { windowId: "win-2", routeHref: "/t/t-s2", draftRevision: 0 },
					});

					const queueActionsAfterReload = createComposerQueueActions(scope, reopenedPersistence, {
						withdraw: () =>
							Effect.sync(() => {
								withdrawCount += 1;
							}),
						apply: () =>
							Effect.sync(() => {
								applyCount += 1;
							}),
					});
					const recovered = yield* queueActionsAfterReload.recoverPending();
					const reopenedDraft = yield* reopenedPersistence.getDraft(scope, persistedDraftKey);
					const rehydratedReceipts = yield* reopenedReceipts.rehydrateModalReceipts(
						"mutation",
						receiptTargetKey,
					);

					yield* reopenedOutbox.dispatchOnce("win-2", {
						send: (record) =>
							Effect.sync(() => {
								if (record.requestId === commitReqId) {
									commitReqSendCalls += 1;
								}
								return { kind: "applied" as const };
							}),
						reconcile: () => Effect.succeed({ kind: "applied" as const, receipt: { seq: 1 } }),
					});
					const receiptAfterReopen = yield* reopenedOutbox.getUiReceipt(
						"thread.message",
						"thr:t-s2-commit",
						commitReqId,
					);

					return {
						recovered,
						draftRecoveredAcrossReopen: reopenedDraft?.text === persistedDraftText,
						receiptsRecoveredAcrossReopen: rehydratedReceipts.length >= 1,
						receiptApplied: receiptAfterReopen?.status === "applied",
					};
				}),
			);

			const reloadMidQueueWithdrawOk =
				phase1.interruptedFailed &&
				phase2.recovered === 1 &&
				withdrawCount === 1 &&
				applyCount === 1;

			const crashReopenSingleHostEffectOk =
				commitReqSendCalls === 1 &&
				phase2.receiptApplied &&
				phase2.draftRecoveredAcrossReopen &&
				phase2.receiptsRecoveredAcrossReopen;

			const checks: Readonly<Record<string, boolean>> = {
				reloadMidQueueWithdrawOk,
				crossWindowDraftFencingOk: phase1.crossWindowDraftFencingOk,
				reviewMessageByteExactOk: phase1.reviewMessageByteExactOk,
				imageForcesFollowUpOk: phase1.imageForcesFollowUpOk,
				uploadGen2RestartAndResumeOk: phase1.uploadGen2RestartAndResumeOk,
				elicitationPacketOk: phase1.elicitationPacketOk,
				branchMoveAndRewindFencingOk: phase1.branchMoveAndRewindFencingOk,
				crashReopenSingleHostEffectOk,
			};

			return {
				suiteId: "suite-2-composer-history-branch-move",
				passed: Object.values(checks).every(Boolean),
				checks,
			};
		}).pipe(Effect.ensuring(cleanupTempDb)),
	);
}

export async function runAcceptanceSuite3WakeLockRevocation(): Promise<AcceptanceSuiteReport> {
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const scopeA = { accountId: "acct-a", principalId: "prin-a" };
				const scopeB = { accountId: "acct-b", principalId: "prin-b" };
				const persistence = yield* createVolatileClientPersistence();
				const directory = yield* createDirectoryService();
				const latchA = yield* createLinkAccountLatch("acct-a");
				const latchB = yield* createLinkAccountLatch("acct-b");
				const outboxA = yield* createDurableOutbox(scopeA, persistence, latchA);
				const outboxB = yield* createDurableOutbox(scopeB, persistence, latchB);

				const racedDirect = yield* raceCarrierCandidates({
					candidates: [
						{ carrier: "lan", address: "192.168.1.50:4433", hostId: "host-a" },
						{ carrier: "hub", address: "wss://hub.hudson.local", hostId: "host-a" },
					],
					hubUplinkLive: true,
					hostHubOnline: true,
					directHeadStartMs: 20,
					perDialTimeoutMs: 500,
					accountLatch: latchA,
					dial: (candidate) =>
						candidate.carrier === "lan"
							? Effect.succeed({
									id: "conn-lan",
									carrier: "lan",
									address: candidate.address,
									hostId: candidate.hostId,
									close: () => Effect.void,
								})
							: Effect.fail(
									new TransportError({ code: "slow", message: "hub slower", retryable: true }),
								),
				});
				const directBeatsHub = racedDirect.carrier === "lan";

				const mailboxPolicyOk =
					isMailboxEligible({ operationKind: "interaction.answer" }) &&
					isMailboxEligible({ operationKind: "thread.interrupt" }) &&
					isMailboxEligible({ operationKind: "thread.message", hasAttachments: false }) &&
					!isMailboxEligible({ operationKind: "thread.message", hasAttachments: true }) &&
					!isMailboxEligible({ operationKind: "thread.create" }) &&
					MAILBOX_MAX_PER_HOST === 64;

				yield* directory.applyPatch({
					seq: 1,
					hostId: "host-revoked",
					source: "local",
					hosts: [
						{
							hostId: "host-revoked",
							rev: 1,
							name: "Revoked Host",
							kind: "linux",
							version: "1.0.0",
							hubOnline: true,
							lastSeenAt: 1_763_424_000_000,
						},
					],
					threads: [
						makeFixtureThreadSummary({
							threadId: "t-revoked",
							hostId: "host-revoked",
							title: "Revoked Thread",
							activity: {
								kind: "running",
								since: 1_763_424_000_000,
								flags: {
									streaming: true,
									tool: false,
									compacting: false,
									retrying: false,
									needsUser: false,
								},
							},
							lastActivityAt: 1_763_424_000_000,
						}),
					],
				});

				yield* outboxA.enqueue({
					requestId: "req-a-1",
					hostId: "host-revoked",
					threadId: "t-a-1",
					operationKind: "thread.message",
					targetKey: "thr:t-a-1",
					payload: { text: "Account A pending message" },
				});
				yield* persistence.putDraft({
					accountId: scopeA.accountId,
					principalId: scopeA.principalId,
					threadKey: "thr:t-a-old",
					text: "Older draft A",
					revision: 1,
					departureGeneration: 1,
					attachmentsJson: "[]",
					reviewCommentsJson: "[]",
					conflictSignature: "sig-old",
					updatedAt: 1_000,
				});
				yield* persistence.putDraft({
					accountId: scopeA.accountId,
					principalId: scopeA.principalId,
					threadKey: "thr:t-a-new",
					text: "Newer draft A",
					revision: 1,
					departureGeneration: 1,
					attachmentsJson: "[]",
					reviewCommentsJson: "[]",
					conflictSignature: "sig-new",
					updatedAt: 2_000,
				});

				yield* outboxB.enqueue({
					requestId: "req-b-1",
					hostId: "host-b",
					threadId: "t-b-1",
					operationKind: "thread.message",
					targetKey: "thr:t-b-1",
					payload: { text: "Account B independent work" },
				});
				yield* persistence.putDraft({
					accountId: scopeB.accountId,
					principalId: scopeB.principalId,
					threadKey: "thr:t-b-1",
					text: "Account B draft",
					revision: 1,
					departureGeneration: 1,
					attachmentsJson: "[]",
					reviewCommentsJson: "[]",
					conflictSignature: "sig-b",
					updatedAt: 3_000,
				});

				yield* latchA.revoke();
				yield* directory.fenceRevokedHost("host-revoked");

				let stalePrincipalSends = 0;
				const revokedDispatchExit = yield* Effect.exit(
					outboxA.dispatchOnce("win-1", {
						send: () =>
							Effect.sync(() => {
								stalePrincipalSends += 1;
								return { kind: "applied" as const };
							}),
						reconcile: () => Effect.succeed({ kind: "absent" as const }),
					}),
				);
				const dirAfterFence = yield* SubscriptionRef.get(directory.snapshot);
				const revocationStopsSendsAndPurgesDir =
					Exit.isFailure(revokedDispatchExit) &&
					stalePrincipalSends === 0 &&
					!dirAfterFence.threads.has("t-revoked");

				const unsentA = yield* persistence.collectUnsentWork(scopeA);
				const sortedUnsentDisclosureOk =
					unsentA.outbox.length === 1 &&
					unsentA.drafts.length === 2 &&
					unsentA.drafts[0]?.threadKey === "thr:t-a-new" &&
					unsentA.drafts[1]?.threadKey === "thr:t-a-old";

				const staging = createMemoryStagingPort();
				const departureJournal = createDepartureJournal(staging, persistence);
				departureJournal.stageSync({
					store: "drafts",
					accountId: scopeA.accountId,
					principalId: scopeA.principalId,
					key: "thr:t-a-staged",
					generation: 1,
					rawBytes: JSON.stringify({ text: "should skip after erase" }),
					stagedAt: 2_500,
				});

				yield* persistence.beginDeviceErase(scopeA, "member_revoked");
				const pendingWipe = yield* persistence.getPendingWipe(scopeA);
				const eraseDone = yield* persistence.finishDeviceErase(scopeA);
				const replayReport = yield* departureJournal.replay(scopeA, "win-2", () => Effect.void);
				const unsentAAfterErase = yield* persistence.collectUnsentWork(scopeA);

				const resumableWipeAndDepartureSkipOk =
					pendingWipe !== null &&
					pendingWipe.completedAt === null &&
					eraseDone &&
					replayReport.skippedErased === 1 &&
					unsentAAfterErase.outbox.length === 0 &&
					unsentAAfterErase.drafts.length === 0;

				let accountBSends = 0;
				yield* outboxB.dispatchOnce("win-2", {
					send: () =>
						Effect.sync(() => {
							accountBSends += 1;
							return { kind: "applied" as const };
						}),
					reconcile: () => Effect.succeed({ kind: "applied" as const }),
				});
				const unsentB = yield* persistence.collectUnsentWork(scopeB);
				const accountBIsolatedAndUnaffected =
					accountBSends === 1 &&
					unsentB.drafts.length === 1 &&
					unsentB.drafts[0]?.text === "Account B draft";

				const checks: Readonly<Record<string, boolean>> = {
					directBeatsHub,
					mailboxPolicyOk,
					revocationStopsSendsAndPurgesDir,
					sortedUnsentDisclosureOk,
					resumableWipeAndDepartureSkipOk,
					accountBIsolatedAndUnaffected,
				};

				return {
					suiteId: "suite-3-wake-lock-revocation",
					passed: Object.values(checks).every(Boolean),
					checks,
				};
			}),
		),
	);
}

interface Suite4Options {
	readonly container: HTMLElement;
	readonly rootDocument: Document;
	readonly targetWindow: Window;
}

export async function runAcceptanceSuite4ElementsViewersShell(
	options: Suite4Options,
): Promise<AcceptanceSuiteReport> {
	const selectionResult = await Effect.runPromise(
		Effect.gen(function* () {
			const sel = yield* createSelectionController();
			yield* sel.setSelection({
				historyGeneration: 1,
				anchor: { entryId: 420, utf16Offset: 10 },
				focus: { entryId: 420, utf16Offset: 10 },
				direction: "forward",
			});
			const extended = yield* sel.extendDrag({ entryId: 120, utf16Offset: 0 }, 300, 512 * 1024);
			const copied = yield* sel.copySelection(() =>
				Effect.succeed({
					entries: [
						{ entryId: 420, text: "End line 420 payload" },
						{ entryId: 120, text: "Start line 120" },
						{ entryId: 250, text: "Middle line 250" },
					],
					holes: [],
				}),
			);
			yield* sel.invalidateGeneration(2);
			const stateAfterInvalidation = yield* SubscriptionRef.get(sel.state);
			return {
				isBackward: extended.selection?.direction === "backward",
				hostTakeoverActive: extended.hostTakeoverActive,
				forwardOrderedCopy: copied.text === "Start line 120\nMiddle line 250\nEnd line 4",
				clearedAfterRewind: stateAfterInvalidation.selection === null,
			};
		}),
	);

	const doc = options.rootDocument;
	const win = options.targetWindow;
	const mounted = await Effect.runPromise(
		mountHudsonApp(options.container, {
			initialHref: "/t/m334_pinned_approval",
			rootDocument: doc,
			workspace: createBreakUiWorkspaceData("demo"),
		}),
	);

	let mcpIframeSurvivedSettings = false;
	let splitResizeAndPendingCancelOk = false;
	let zeroLeaksOnClose = false;

	try {
		const shellViewerHost = mounted.controller.viewerHost;
		const panelDock = mounted.controller.panelDock;
		await Effect.runPromise(
			panelDock.registerKind({
				id: "mcp-app",
				title: "MCP App",
				region: "inspector",
				appliesTo: () => true,
			}),
		);
		await Effect.runPromise(
			panelDock.openOwner("thread/m334_pinned_approval", { kind: "mcp-app", item: "widget-1" }),
		);

		const mcpCtrl = createMcpAppController({
			viewerId: "s4-mcp-1",
			resourceUri: "mcp://hudson/s4-widget",
			title: "Suite 4 MCP App",
			sandboxOrigin: "https://sandbox.hudson.local",
			rootDocument: doc,
			targetWindow: win,
		});
		await mcpCtrl.connect();
		const originalIframe = mcpCtrl.iframe;

		mounted.controller.attachMcpApp(mcpCtrl, "Suite 4 MCP App", "inline", {
			top: 120,
			left: 300,
			width: 520,
			height: 320,
		});
		await Promise.resolve();
		const inlineSlot = shellViewerHost?.get(mcpCtrl.viewerId);
		const inlinePlacedInShellHost =
			shellViewerHost !== undefined &&
			inlineSlot !== undefined &&
			inlineSlot.slotElement.getAttribute("data-shell-placement") === "inline" &&
			mcpCtrl.iframe === originalIframe;

		mounted.controller.setViewerPlacement(mcpCtrl.viewerId, "dock", {
			top: 64,
			left: 960,
			width: 440,
			height: 600,
		});
		await Promise.resolve();
		const dockSlot = shellViewerHost?.get(mcpCtrl.viewerId);
		const dockedInShellHost =
			dockSlot !== undefined &&
			dockSlot.slotElement.getAttribute("data-shell-placement") === "dock" &&
			mcpCtrl.iframe === originalIframe;

		await Effect.runPromise(mounted.controller.openSettings("general", "sidebar-settings-trigger"));
		await Promise.resolve();
		const shellElDuringSettings = options.container.querySelector('[data-slot="hudson-app-shell"]');
		const settingsModalOpened =
			shellElDuringSettings?.getAttribute("data-settings-open") === "true";
		const iframeAliveUnderSettings =
			mcpCtrl.iframe === originalIframe &&
			mcpCtrl.getStats().handshakeCount === 1 &&
			mcpCtrl.getStats().disposeCount === 0;

		await Effect.runPromise(mounted.controller.closeSettings(() => true));
		await Promise.resolve();
		const settingsModalClosed =
			options.container
				.querySelector('[data-slot="hudson-app-shell"]')
				?.getAttribute("data-settings-open") === "false";
		const scopeAfterReturn = await Effect.runPromise(
			panelDock.getScope("thread/m334_pinned_approval"),
		);
		const mcpStatsBeforeClose = mcpCtrl.getStats();

		const closedInShell = mounted.controller.closeViewer(mcpCtrl.viewerId);
		await Promise.resolve();
		const removedFromShellAfterClose =
			closedInShell &&
			mounted.controller.getState().connectedViewers.every((v) => v.id !== mcpCtrl.viewerId) &&
			mcpCtrl.getStats().disposed;

		mcpIframeSurvivedSettings =
			inlinePlacedInShellHost &&
			dockedInShellHost &&
			settingsModalOpened &&
			iframeAliveUnderSettings &&
			settingsModalClosed &&
			mcpCtrl.iframe === originalIframe &&
			mcpStatsBeforeClose.handshakeCount === 1 &&
			mcpStatsBeforeClose.disposeCount === 0 &&
			scopeAfterReturn.tabs.length === 1 &&
			scopeAfterReturn.visible.inspector !== undefined &&
			removedFromShellAfterClose;

		let split = createSplitPanelState(460, 1280, SPLIT_PANEL_DEFAULTS.inspector, false);
		split = reconcileSplitViewport(split, 600, SPLIT_PANEL_DEFAULTS.inspector);
		const clampedDuringNarrow =
			split.collapsedBySpace && split.renderedSizePx === 0 && split.committedSizePx === 460;
		split = reconcileSplitViewport(split, 1280, SPLIT_PANEL_DEFAULTS.inspector);
		const restoredOnWiden = !split.collapsedBySpace && split.renderedSizePx === 460;

		let pdfCancelled = false;
		const pdfDoc: PdfDocumentLike = {
			numPages: 10,
			getPage: async () => ({
				getViewport: ({ scale }) => ({ width: 612 * scale, height: 792 * scale }),
				render: ({ signal }) => {
					let rejectFn: ((reason: unknown) => void) | null = null;
					const promise = new Promise<void>((_resolve, reject) => {
						rejectFn = reject;
					});
					const cancel = () => {
						pdfCancelled = true;
						rejectFn?.(new Error("aborted"));
					};
					signal?.addEventListener("abort", cancel, { once: true });
					return { promise, cancel };
				},
			}),
		};
		const pdfCtrl = createPdfViewerController({
			viewerId: "s4-pdf-1",
			canvas: doc.createElement("canvas"),
		});
		pdfCtrl.setDocument(pdfDoc);
		const pendingPdf = pdfCtrl.renderPage(1);
		await Promise.resolve();
		pdfCtrl.cancelActiveRender();
		await pendingPdf;

		const activeUrls = new Set<string>();
		let urlIdx = 0;
		const urlApi: ObjectUrlApi = {
			createObjectURL: () => {
				urlIdx += 1;
				const u = `blob:s4-${urlIdx}`;
				activeUrls.add(u);
				return u;
			},
			revokeObjectURL: (u) => {
				activeUrls.delete(u);
			},
		};
		const browserCtrl = createBrowserFrameController({
			viewerId: "s4-browser-1",
			canvas: doc.createElement("canvas"),
			urlApi,
			createImageBitmapFn: null,
			createImageElementFn: () => doc.createElement("img"),
		});
		const pendingFrame = browserCtrl.submitFrame(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
		browserCtrl.dispose();
		await pendingFrame;
		pdfCtrl.dispose();

		splitResizeAndPendingCancelOk = clampedDuringNarrow && restoredOnWiden && pdfCancelled;

		const statsList = [
			mcpCtrl.getResourceStats(),
			pdfCtrl.getResourceStats(),
			browserCtrl.getResourceStats(),
		];
		zeroLeaksOnClose =
			activeUrls.size === 0 &&
			statsList.every(
				(s) =>
					s.disposed &&
					s.activeObservers === 0 &&
					s.activeListeners === 0 &&
					s.activeObjectUrls === 0 &&
					s.activeAbortControllers === 0 &&
					s.activeWorkers === 0,
			);
	} finally {
		await Effect.runPromise(mounted.dispose());
	}

	const checks: Readonly<Record<string, boolean>> = {
		reversedSelectionBackward: selectionResult.isBackward,
		reversedSelectionHostTakeover: selectionResult.hostTakeoverActive,
		reversedSelectionForwardCopy: selectionResult.forwardOrderedCopy,
		selectionClearedOnRewind: selectionResult.clearedAfterRewind,
		mcpIframeSurvivedSettings,
		splitResizeAndPendingCancelOk,
		zeroLeaksOnClose,
	};

	return {
		suiteId: "suite-4-elements-viewers-shell",
		passed: Object.values(checks).every(Boolean),
		checks,
	};
}

export async function runAcceptanceSuite5PrefsAccountsAgentsMemory(): Promise<AcceptanceSuiteReport> {
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const unreadProjectExit = yield* Effect.exit(
					assertProjectReadBeforeWrite({
						hasReadProject: false,
						expectedVersion: 1,
						currentVersion: 1,
					}),
				);
				const clearedOverride = normalizeNullableOverride("   ");
				const projectAndAccountDefaultsOk =
					Exit.isFailure(unreadProjectExit) && clearedOverride === null;

				const probeCoord = yield* createSettingsProbeCoordinator("host-a");
				const hostAStarted = yield* Deferred.make<void>();
				const hostABlocker = yield* Deferred.make<void>();
				let hostASignalAborted = false;

				yield* probeCoord.runProbe({
					hostId: "host-a",
					kind: "ToolServerProbe",
					inputs: { server: "mcp-1" },
					execute: (signal) =>
						Effect.gen(function* () {
							signal.addEventListener("abort", () => {
								hostASignalAborted = true;
							});
							yield* Deferred.succeed(hostAStarted, undefined);
							yield* Deferred.await(hostABlocker);
							return { tools: ["stale"] };
						}),
				});
				yield* Deferred.await(hostAStarted);
				yield* probeCoord.setActiveHost("host-b");
				const probeStateAfterSwitch = (yield* SubscriptionRef.get(probeCoord.state)).get(
					"ToolServerProbe",
				);
				yield* probeCoord.runProbe({
					hostId: "host-b",
					kind: "ToolServerProbe",
					inputs: { server: "mcp-2" },
					execute: () => Effect.succeed({ tools: ["fresh-b"] }),
				});
				yield* Effect.yieldNow;
				yield* Effect.yieldNow;
				const probeStateHostB = (yield* SubscriptionRef.get(probeCoord.state)).get(
					"ToolServerProbe",
				);
				const hostSwitchAbortsMcpProbeOk =
					hostASignalAborted &&
					probeStateAfterSwitch?.status === "cancelled" &&
					probeStateHostB?.hostId === "host-b" &&
					probeStateHostB?.status === "ready";

				const jpyMinor = yield* parseDisplayCurrencyToMinorUnits("5000", "JPY");
				const usdMinor = yield* parseDisplayCurrencyToMinorUnits("50.25", "USD");
				const kwdMinor = yield* parseDisplayCurrencyToMinorUnits("12.345", "KWD");
				const clfMinor = yield* parseDisplayCurrencyToMinorUnits("3.1250", "CLF");
				const badJpyExit = yield* Effect.exit(parseDisplayCurrencyToMinorUnits("50.5", "JPY"));
				const iso4217RoundTripOk =
					jpyMinor === 5_000 &&
					formatMinorUnits(jpyMinor, "JPY") === "JPY 5000" &&
					usdMinor === 5_025 &&
					formatMinorUnits(usdMinor, "USD") === "USD 50.25" &&
					kwdMinor === 12_345 &&
					formatMinorUnits(kwdMinor, "KWD") === "KWD 12.345" &&
					clfMinor === 31_250 &&
					formatMinorUnits(clfMinor, "CLF") === "CLF 3.1250" &&
					Exit.isFailure(badJpyExit);

				const ownerCustomPrompt = "Focus exclusively on P0 billing alerts from the last 4h.";
				const preservedPrompt = buildSpaceRefreshSubmission(
					{ title: "Billing", slug: "billing" },
					ownerCustomPrompt,
				);
				const defaultPrompt = buildSpaceRefreshSubmission({ title: "Billing", slug: "billing" });
				const ownerAuthoredTextPreservedOk =
					preservedPrompt === ownerCustomPrompt && defaultPrompt.includes("Billing");

				const tombstoneStore = createInMemoryTombstoneStore();
				const memoryCtrl = yield* createMemoryController([], { tombstoneStore });
				const importBatch = {
					provenance: "chatgpt-export.md",
					lines: [
						{
							lineNumber: 1,
							entry: {
								memoryId: "mem-1",
								subject: "Editor",
								text: "Prefers Bun and strict TypeScript.",
								category: "preference" as const,
								privacy: "normal" as const,
								tags: ["tooling"],
							},
						},
						{
							lineNumber: 2,
							entry: {
								memoryId: "mem-2",
								subject: "Timezone",
								text: "Lives in Amsterdam (CET).",
								category: "profile" as const,
								privacy: "normal" as const,
								tags: ["location"],
							},
						},
						{ lineNumber: 3, error: "Excluded credential-like line" },
					],
				};
				const imp1 = yield* memoryCtrl.importBulk(importBatch);
				const imp2 = yield* memoryCtrl.importBulk(importBatch);
				const edited = yield* memoryCtrl.applyEdit({
					memoryId: "mem-1",
					expectedRevision: 2,
					next: {
						subject: "Editor",
						text: "Prefers Bun, Effect v4, and strict TypeScript.",
						category: "preference",
						privacy: "normal",
						tags: ["tooling", "effect"],
					},
				});
				yield* memoryCtrl.undoApply(edited.undoId);
				const stateAfterUndo = yield* SubscriptionRef.get(memoryCtrl.state);
				const undoRestoredPriorText =
					stateAfterUndo.entries.get("mem-1")?.text === "Prefers Bun and strict TypeScript.";

				const editBeforeForget = yield* memoryCtrl.applyEdit({
					memoryId: "mem-2",
					expectedRevision: 2,
					next: {
						subject: "Timezone",
						text: "Traveling in Tokyo (JST).",
						category: "profile",
						privacy: "normal",
						tags: ["location"],
					},
				});
				yield* memoryCtrl.forgetHard("mem-2");
				const undoForgottenExit = yield* Effect.exit(memoryCtrl.undoApply(editBeforeForget.undoId));
				const editForgottenExit = yield* Effect.exit(
					memoryCtrl.applyEdit({
						memoryId: "mem-2",
						expectedRevision: 0,
						next: {
							subject: "Timezone",
							text: "Resurrection attempt",
							category: "profile",
							privacy: "normal",
							tags: [],
						},
					}),
				);
				const reimportAfterForget = yield* memoryCtrl.importBulk(importBatch);
				const reloadedMemoryCtrl = yield* createMemoryController([], { tombstoneStore });
				const reloadedState = yield* SubscriptionRef.get(reloadedMemoryCtrl.state);
				const memoryHardForgetAndReloadOk =
					imp1.importedCount === 2 &&
					imp1.lineErrors.length === 1 &&
					imp2.importedCount === 2 &&
					undoRestoredPriorText &&
					Exit.isFailure(undoForgottenExit) &&
					Exit.isFailure(editForgottenExit) &&
					reimportAfterForget.skippedTombstoned.includes("mem-2") &&
					reloadedState.tombstonedIds.has("mem-2") &&
					!reloadedState.entries.has("mem-2");

				const checks: Readonly<Record<string, boolean>> = {
					projectAndAccountDefaultsOk,
					hostSwitchAbortsMcpProbeOk,
					iso4217RoundTripOk,
					ownerAuthoredTextPreservedOk,
					memoryHardForgetAndReloadOk,
				};

				return {
					suiteId: "suite-5-prefs-accounts-agents-memory",
					passed: Object.values(checks).every(Boolean),
					checks,
				};
			}),
		),
	);
}

interface B1TransitionAudit {
	readonly transition: string;
	readonly audit: B1LeakageAuditResult;
}

interface B1PrivacyAuditSuiteResult {
	readonly plantedSecrets: readonly string[];
	readonly transitions: readonly B1TransitionAudit[];
	readonly rawWindowHistoryStateInspected: boolean;
	readonly compactPanelPreservedSafeFilter: boolean;
	readonly twoAccountSwitchIsolated: boolean;
	readonly passed: boolean;
}

export async function runB1PrivacyAuditSuite(options: {
	readonly container: HTMLElement;
	readonly rootDocument: Document;
	readonly targetWindow?: Window | undefined;
}): Promise<B1PrivacyAuditSuiteResult> {
	const plantedRowBody = "HUDSON_PLANTED_ROW_BODY_SECRET_9911";
	const plantedDraft = "HUDSON_PLANTED_DRAFT_SECRET_8822";
	const plantedOutbox = "HUDSON_PLANTED_OUTBOX_SECRET_7733";
	const plantedShare = "HUDSON_PLANTED_SHARE_PAYLOAD_6644";
	const plantedAccessToken = "HUDSON_PLANTED_ACCESS_TOKEN_4444";
	const plantedPairingCode = "MNPR-STVW";
	const secretAlpha = "SECRET_ALPHA_ACCOUNT_A_1111";
	const secretBeta = "SECRET_BETA_ACCOUNT_B_2222";

	const plantedSecrets = [
		plantedRowBody,
		plantedDraft,
		plantedOutbox,
		plantedShare,
		plantedAccessToken,
		plantedPairingCode,
		secretAlpha,
		secretBeta,
	] as const;

	const hostWindow =
		options.targetWindow ??
		options.rootDocument.defaultView ??
		(typeof globalThis.window !== "undefined" ? globalThis.window : null);
	const readRawWindowHistoryState = (): unknown => hostWindow?.history?.state ?? null;

	const workspace = createBreakUiWorkspaceData("demo");
	const activeThreadId = workspace.activeThreadId ?? "m334_pinned_approval";
	const baseThread = workspace.threads[activeThreadId];
	const transitions: B1TransitionAudit[] = [];

	const ssrRes = await Effect.runPromise(
		renderHudsonAppSsr({
			initialHref: `/t/${activeThreadId}?text=${encodeURIComponent(plantedShare)}&access_token=${encodeURIComponent(plantedAccessToken)}`,
			workspace: {
				...workspace,
				activeThreadId,
				threads:
					baseThread !== undefined
						? {
								...workspace.threads,
								[activeThreadId]: {
									...baseThread,
									title: `Thread ${plantedRowBody}`,
									composerDraft: `Draft ${plantedDraft}`,
								},
							}
						: workspace.threads,
			},
		}),
	);
	transitions.push({
		transition: "ssr-hydration",
		audit: auditSsrAndHistoryLeakage(
			`${ssrRes.html}\n${ssrRes.serializedState}`,
			ssrRes.historyState,
			plantedSecrets,
		),
	});

	const pairSsr = await Effect.runPromise(
		renderHudsonAppSsr({
			initialHref: "/pair",
			workspace: {
				...workspace,
				pair: { link: plantedPairingCode },
			},
		}),
	);
	transitions.push({
		transition: "pair-ssr",
		audit: auditSsrAndHistoryLeakage(
			`${pairSsr.html}\n${pairSsr.serializedState}`,
			pairSsr.historyState,
			plantedSecrets,
		),
	});

	let rawWindowHistoryStateInspected = false;
	let compactPanelPreservedSafeFilter = false;
	let twoAccountSwitchIsolated = false;

	const mounted = await Effect.runPromise(
		mountHudsonApp(options.container, {
			initialHref: `/t/${activeThreadId}`,
			rootDocument: options.rootDocument,
			viewportFacts: M3_34_SHELL_VIEWPORTS.phone.facts,
			workspace,
		}),
	);
	try {
		await Effect.runPromise(
			mounted.controller.navigate(
				`/chief?text=${encodeURIComponent(plantedShare)}&access_token=${encodeURIComponent(plantedAccessToken)}&filter=open`,
			),
		);
		const rawAfterNav = readRawWindowHistoryState();

		await Effect.runPromise(mounted.controller.openCompactPanel("inspector", "item-1"));
		const rawAfterCompactOpen = readRawWindowHistoryState();
		const panelReturnRaw =
			rawAfterCompactOpen !== null &&
			typeof rawAfterCompactOpen === "object" &&
			"hudsonPanelReturn" in rawAfterCompactOpen
				? (rawAfterCompactOpen as { readonly hudsonPanelReturn?: unknown }).hudsonPanelReturn
				: undefined;
		compactPanelPreservedSafeFilter =
			typeof panelReturnRaw === "string" &&
			panelReturnRaw.includes("filter=open") &&
			!panelReturnRaw.includes(plantedShare) &&
			!panelReturnRaw.includes(plantedAccessToken);

		await Effect.runPromise(mounted.controller.closeCompactPanel());
		const rawAfterCompactClose = readRawWindowHistoryState();

		await Effect.runPromise(mounted.controller.navigate("/projects/proj_wb"));
		const rawAfterProjectNav = readRawWindowHistoryState();

		rawWindowHistoryStateInspected =
			rawAfterNav !== null &&
			rawAfterCompactOpen !== null &&
			rawAfterCompactClose !== null &&
			rawAfterProjectNav !== null;

		transitions.push({
			transition: "early-navigation-and-compact-panel-raw-history",
			audit: auditSsrAndHistoryLeakage(
				`${ssrRes.html}\n${ssrRes.serializedState}`,
				{
					rawAfterNav,
					rawAfterCompactOpen,
					rawAfterCompactClose,
					rawAfterProjectNav,
				},
				plantedSecrets,
			),
		});

		await Effect.runPromise(mounted.controller.back());
		const rawAfterBack = readRawWindowHistoryState();
		await Effect.runPromise(mounted.controller.forward());
		const rawAfterForward = readRawWindowHistoryState();
		transitions.push({
			transition: "back-forward-raw-history",
			audit: auditSsrAndHistoryLeakage(
				`${ssrRes.html}\n${ssrRes.serializedState}`,
				{
					rawAfterBack,
					rawAfterForward,
				},
				plantedSecrets,
			),
		});

		await Effect.runPromise(
			mounted.controller.persistence.putDraft({
				accountId: "acct-default",
				principalId: "prin-default",
				threadKey: `thr:${activeThreadId}`,
				text: `Unsent draft with ${plantedDraft}`,
				revision: 1,
				departureGeneration: 1,
				attachmentsJson: "[]",
				reviewCommentsJson: "[]",
				conflictSignature: "sig-b1",
				updatedAt: 1_763_424_000_000,
			}),
		);
		await Effect.runPromise(
			mounted.controller.outbox.enqueue({
				requestId: "req-b1-offline",
				hostId: "host_mac",
				threadId: activeThreadId,
				operationKind: "thread.message",
				targetKey: `thr:${activeThreadId}`,
				payload: { text: `Offline outbox ${plantedOutbox}`, share: plantedShare },
			}),
		);
		const reloadSsr = await Effect.runPromise(
			renderHudsonAppSsr({
				initialHref: `/t/${activeThreadId}`,
				workspace,
			}),
		);
		transitions.push({
			transition: "offline-reload-with-unsent-draft-and-outbox",
			audit: auditSsrAndHistoryLeakage(
				`${reloadSsr.html}\n${reloadSsr.serializedState}`,
				{
					ssrHistory: reloadSsr.historyState,
					rawWindowHistory: readRawWindowHistoryState(),
				},
				plantedSecrets,
			),
		});
	} finally {
		await Effect.runPromise(mounted.dispose());
	}

	const sharedPersistence = await Effect.runPromise(createVolatileClientPersistence());
	const scopeA = { accountId: "account-A", principalId: "principal-A" };
	const scopeB = { accountId: "account-B", principalId: "principal-B" };

	const baseForAccounts = createBreakUiWorkspaceData("demo");
	const workspaceA = {
		...baseForAccounts,
		scopeKey: `${scopeA.accountId}:${scopeA.principalId}`,
		activeThreadId: "thr-alpha",
		settings: { ...baseForAccounts.settings, accountId: scopeA.accountId },
		threads: {
			"thr-alpha": createThreadViewData({
				threadId: "thr-alpha",
				title: `Alpha Secret Thread ${secretAlpha}`,
				composerDraft: `Alpha draft ${secretAlpha}`,
				rows: [
					{
						kind: "user",
						key: "alpha:1",
						turn: "alpha:1",
						entryId: 1,
						at: 1_763_424_000_000,
						author: { kind: "owner", deviceId: "dev-a", deviceName: "Mac A" },
						text: `Confidential payload ${secretAlpha}`,
						attachments: [],
						status: "placed",
						delivery: "start",
						anchor: true,
					},
				],
			}),
		},
	};
	const workspaceB = {
		...baseForAccounts,
		scopeKey: `${scopeB.accountId}:${scopeB.principalId}`,
		activeThreadId: "thr-beta",
		settings: { ...baseForAccounts.settings, accountId: scopeB.accountId },
		threads: {
			"thr-beta": createThreadViewData({
				threadId: "thr-beta",
				title: `Beta Clean Thread ${secretBeta}`,
				composerDraft: `Beta draft ${secretBeta}`,
				rows: [
					{
						kind: "user",
						key: "beta:1",
						turn: "beta:1",
						entryId: 1,
						at: 1_763_424_010_000,
						author: { kind: "owner", deviceId: "dev-b", deviceName: "Mac B" },
						text: `Account B payload ${secretBeta}`,
						attachments: [],
						status: "placed",
						delivery: "start",
						anchor: true,
					},
				],
			}),
		},
	};

	const containerA = options.rootDocument.createElement("div");
	options.container.appendChild(containerA);
	const appA = await Effect.runPromise(
		mountHudsonApp(containerA, {
			scope: scopeA,
			persistence: sharedPersistence,
			initialHref: "/t/thr-alpha",
			rootDocument: options.rootDocument,
			workspace: workspaceA,
		}),
	);
	try {
		await Effect.runPromise(
			sharedPersistence.putDraft({
				accountId: scopeA.accountId,
				principalId: scopeA.principalId,
				threadKey: "thr:thr-alpha",
				text: `Persisted draft ${secretAlpha}`,
				revision: 1,
				departureGeneration: 1,
				attachmentsJson: "[]",
				reviewCommentsJson: "[]",
				conflictSignature: "sig-alpha",
				updatedAt: 1_763_424_000_000,
			}),
		);
		await Effect.runPromise(
			appA.controller.outbox.enqueue({
				requestId: "req-alpha-switch",
				hostId: "host_mac",
				threadId: "thr-alpha",
				operationKind: "thread.message",
				targetKey: "thr:thr-alpha",
				payload: { text: `Outbox ${secretAlpha}` },
			}),
		);
		await Effect.runPromise(
			appA.controller.navigate(`/t/thr-alpha?text=${encodeURIComponent(secretAlpha)}`),
		);
	} finally {
		await Effect.runPromise(appA.dispose());
		containerA.remove();
	}

	const containerB = options.rootDocument.createElement("div");
	options.container.appendChild(containerB);
	const appB = await Effect.runPromise(
		mountHudsonApp(containerB, {
			scope: scopeB,
			persistence: sharedPersistence,
			initialHref: "/t/thr-beta",
			rootDocument: options.rootDocument,
			workspace: workspaceB,
		}),
	);
	try {
		await Promise.resolve();
		const accountBThreadDom = containerB.innerHTML;
		const accountBRenderedOwnThread = accountBThreadDom.includes(secretBeta);

		await Effect.runPromise(appB.controller.navigate("/settings/account"));
		await Promise.resolve();
		const accountBSettingsDom = containerB.innerHTML;
		const rawHistoryAccountB = readRawWindowHistoryState();
		const unsentB = await Effect.runPromise(sharedPersistence.collectUnsentWork(scopeB));
		const crossScopeDraftLookup = await Effect.runPromise(
			sharedPersistence.getDraft(scopeB, "thr:thr-alpha"),
		);
		const accountBSsr = await Effect.runPromise(
			renderHudsonAppSsr({
				scope: scopeB,
				initialHref: "/settings/account",
				workspace: workspaceB,
			}),
		);

		const accountBSurfacePayload = [
			accountBThreadDom,
			accountBSettingsDom,
			accountBSsr.html,
			accountBSsr.serializedState,
			JSON.stringify({ unsentB, crossScopeDraftLookup }),
		].join("\n");

		const accountSwitchAudit = auditSsrAndHistoryLeakage(
			accountBSurfacePayload,
			{
				rawHistoryAccountB,
				ssrHistoryAccountB: accountBSsr.historyState,
			},
			[secretAlpha],
		);
		twoAccountSwitchIsolated =
			accountBRenderedOwnThread && crossScopeDraftLookup === null && accountSwitchAudit.clean;

		transitions.push({
			transition: "two-account-switch",
			audit: accountSwitchAudit,
		});
	} finally {
		await Effect.runPromise(appB.dispose());
		containerB.remove();
	}

	return {
		plantedSecrets,
		transitions,
		rawWindowHistoryStateInspected,
		compactPanelPreservedSafeFilter,
		twoAccountSwitchIsolated,
		passed:
			rawWindowHistoryStateInspected &&
			compactPanelPreservedSafeFilter &&
			twoAccountSwitchIsolated &&
			transitions.every((t) => t.audit.clean),
	};
}

const ShellLayoutPolicyMsg = UiSchema.TaggedEnum({
	ResizeDesktop1440: {},
	ResizeWeb1024: {},
	ResizeOverlay820: {},
	ResizePhone390: {},
	ToggleKeyboard: {},
	ToggleSidebar: {},
	InspectorMin: {},
	InspectorMax: {},
	InspectorToggle: {},
});

function factsForShellLayoutModel(model: {
	readonly viewportWidthPx: number;
	readonly viewportHeightPx: number;
	readonly keyboardInsetPx: number;
}): HostViewportFacts {
	return {
		viewportWidthPx: model.viewportWidthPx,
		viewportHeightPx: model.viewportHeightPx,
		mainWidthPx: 0,
		coarsePointer: model.viewportWidthPx < 768,
		safeAreaTopPx: 0,
		safeAreaBottomPx: 0,
		safeAreaLeftPx: 0,
		safeAreaRightPx: 0,
		keyboardInsetPx: model.keyboardInsetPx,
		reducedMotion: false,
	};
}

function stepRealShellLayoutPolicy(
	prev: {
		readonly viewportWidthPx: number;
		readonly viewportHeightPx: number;
		readonly keyboardInsetPx: number;
		readonly sidebarOpen: boolean;
		readonly inspectorCommittedPx: number;
		readonly inspectorCollapsed: boolean;
		readonly inspectorPlacement: "docked" | "sheet-side" | "sheet-full";
	},
	patch: {
		readonly viewportWidthPx?: number;
		readonly viewportHeightPx?: number;
		readonly keyboardInsetPx?: number;
		readonly sidebarOpen?: boolean;
		readonly splitKey?: "Home" | "End" | "Enter";
	},
) {
	const viewportWidthPx = patch.viewportWidthPx ?? prev.viewportWidthPx;
	const viewportHeightPx = patch.viewportHeightPx ?? prev.viewportHeightPx;
	const keyboardInsetPx = patch.keyboardInsetPx ?? prev.keyboardInsetPx;
	const sidebarOpen = patch.sidebarOpen ?? prev.sidebarOpen;

	const prevFacts = factsForShellLayoutModel(prev);
	const previousSnap = evaluateShellLayout(prevFacts, null, {
		sidebarOpen: prev.sidebarOpen,
		sidebarPreferredWidthPx: 274,
	});
	const nextFacts = factsForShellLayoutModel({
		viewportWidthPx,
		viewportHeightPx,
		keyboardInsetPx,
	});
	const nextSnap = evaluateShellLayout(
		nextFacts,
		{ ...previousSnap, inspectorPlacement: prev.inspectorPlacement },
		{ sidebarOpen, sidebarPreferredWidthPx: 274 },
	);

	let split = createUiLogicSplitState(
		"inspector",
		prev.inspectorCommittedPx,
		nextSnap.mainAvailableWidthPx,
		prev.inspectorCollapsed,
	);
	if (patch.splitKey !== undefined) {
		const res = applySplitKeyboard(split, patch.splitKey, nextSnap.mainAvailableWidthPx);
		split = res.state;
	} else {
		split = applySplitViewportResize(split, nextSnap.mainAvailableWidthPx);
	}

	return {
		viewportWidthPx,
		viewportHeightPx,
		keyboardInsetPx,
		sidebarOpen,
		widthClass: nextSnap.widthClass,
		sidebarMode: nextSnap.sidebar.mode,
		reservedTrackPx: nextSnap.sidebar.reservedTrackPx,
		mainAvailableWidthPx: nextSnap.mainAvailableWidthPx,
		inspectorPlacement: nextSnap.inspectorPlacement,
		bottomPlacement: nextSnap.bottomPlacement,
		inspectorCommittedPx: split.committedPreferredPx,
		inspectorActualPx: split.actualPx,
		inspectorCollapsed: split.collapsed,
		inspectorTransientClamp: split.transientClamp,
	};
}

const ShellLayoutPolicyStoryMachine = Html.component({
	name: "UiLogicShellLayoutPolicyMachine",
	props: Schema.Struct({}),
	model: Schema.Struct({
		viewportWidthPx: Schema.Number,
		viewportHeightPx: Schema.Number,
		keyboardInsetPx: Schema.Number,
		sidebarOpen: Schema.Boolean,
		widthClass: Schema.Literals(["compact", "medium", "wide"]),
		sidebarMode: Schema.Literals(["reserved-track", "overlay", "compact-sheet"]),
		reservedTrackPx: Schema.Number,
		mainAvailableWidthPx: Schema.Number,
		inspectorPlacement: Schema.Literals(["docked", "sheet-side", "sheet-full"]),
		bottomPlacement: Schema.Literals(["docked", "sheet-bottom"]),
		inspectorCommittedPx: Schema.Number,
		inspectorActualPx: Schema.Number,
		inspectorCollapsed: Schema.Boolean,
		inspectorTransientClamp: Schema.Boolean,
	}),
	message: ShellLayoutPolicyMsg,
}).make({
	init: () =>
		stepRealShellLayoutPolicy(
			{
				viewportWidthPx: 1440,
				viewportHeightPx: 900,
				keyboardInsetPx: 0,
				sidebarOpen: true,
				inspectorCommittedPx: 420,
				inspectorCollapsed: false,
				inspectorPlacement: "docked",
			},
			{},
		),
	update: ($, message) =>
		ShellLayoutPolicyMsg.match(message, {
			ResizeDesktop1440: () =>
				stepRealShellLayoutPolicy($.model, { viewportWidthPx: 1440, viewportHeightPx: 900 }),
			ResizeWeb1024: () =>
				stepRealShellLayoutPolicy($.model, { viewportWidthPx: 1024, viewportHeightPx: 768 }),
			ResizeOverlay820: () =>
				stepRealShellLayoutPolicy($.model, { viewportWidthPx: 820, viewportHeightPx: 768 }),
			ResizePhone390: () =>
				stepRealShellLayoutPolicy($.model, { viewportWidthPx: 390, viewportHeightPx: 844 }),
			ToggleKeyboard: () =>
				stepRealShellLayoutPolicy($.model, {
					keyboardInsetPx: $.model.keyboardInsetPx === 0 ? 460 : 0,
				}),
			ToggleSidebar: () =>
				stepRealShellLayoutPolicy($.model, { sidebarOpen: !$.model.sidebarOpen }),
			InspectorMin: () => stepRealShellLayoutPolicy($.model, { splitKey: "Home" }),
			InspectorMax: () => stepRealShellLayoutPolicy($.model, { splitKey: "End" }),
			InspectorToggle: () => stepRealShellLayoutPolicy($.model, { splitKey: "Enter" }),
		}),
	view: (h, model) =>
		h.div.attrs({
			"data-width-class": model.widthClass,
			"data-sidebar-mode": model.sidebarMode,
			"data-inspector": model.inspectorPlacement,
			"data-bottom": model.bottomPlacement,
		}),
});

const HistoryOverlayDockMsg = UiSchema.TaggedEnum({
	NavigateChiefSensitive: {},
	OpenCompactPanel: {},
	CloseCompactPanel: {},
	OpenDesktopSettings: {},
	CloseDesktopSettings: {},
	PushPaletteOverlay: {},
	DismissTopmostEscape: {},
	DockOpenMcp: {},
	DockParkMcp: {},
	DockCloseMcp: {},
});

const STORY_SENSITIVE_TOKEN = "STORY_B1_SECRET_TOKEN";

function stepRealHistoryOverlayDock(
	prev: {
		readonly baseRoute: "today" | "chief";
		readonly compactPanelOpen: boolean;
		readonly settingsOpen: boolean;
		readonly paletteOverlayOpen: boolean;
		readonly dockState: "closed" | "open" | "parked";
	},
	action:
		| "nav-chief"
		| "open-compact"
		| "close-compact"
		| "open-settings"
		| "close-settings"
		| "push-palette"
		| "dismiss-escape"
		| "dock-open"
		| "dock-park"
		| "dock-close",
) {
	return Effect.runSync(
		Effect.gen(function* () {
			const startHref =
				prev.baseRoute === "chief" ? `/chief?text=${STORY_SENSITIVE_TOKEN}&filter=open` : "/today";
			const history = yield* createHostHistoryAdapter({
				initialHref: startHref,
				desktopSettingsModal: true,
			});
			const overlays = yield* createOverlayStackPolicy();
			const dock = yield* createPanelDockStore();
			yield* dock.registerKind({
				id: "mcp-app",
				title: "MCP App",
				region: "inspector",
				appliesTo: () => true,
			});

			if (prev.compactPanelOpen) {
				yield* history.openCompactPanel("inspector", "w1");
			}
			if (prev.settingsOpen) {
				yield* history.openSettings("/settings/general", "sidebar-settings-trigger");
				yield* overlays.push({
					id: "settings-modal",
					kind: "settings-modal",
					modal: true,
					triggerId: "sidebar-settings-trigger",
					dismissOnEscape: true,
					dismissOnOutsidePress: true,
				});
			}
			if (prev.paletteOverlayOpen) {
				yield* overlays.push({
					id: "command-palette",
					kind: "dialog",
					modal: true,
					triggerId: "palette-trigger",
					dismissOnEscape: true,
					dismissOnOutsidePress: true,
				});
			}
			if (prev.dockState === "open" || prev.dockState === "parked") {
				yield* dock.openOwner("thread/story-1", { kind: "mcp-app", item: "w1" });
				if (prev.dockState === "parked") {
					yield* dock.hideRegion("thread/story-1", "inspector");
				}
			}

			let nextBaseRoute = prev.baseRoute;
			let lastFocusTargetId = "main";

			switch (action) {
				case "nav-chief": {
					nextBaseRoute = "chief";
					yield* history.push(`/chief?text=${STORY_SENSITIVE_TOKEN}&filter=open`);
					yield* overlays.remove("settings-modal");
					break;
				}
				case "open-compact": {
					if (!prev.settingsOpen) {
						yield* history.openCompactPanel("inspector", "w1");
					}
					break;
				}
				case "close-compact": {
					yield* history.closeCompactPanel();
					break;
				}
				case "open-settings": {
					if (!prev.settingsOpen && !prev.compactPanelOpen) {
						yield* history.openSettings("/settings/general", "sidebar-settings-trigger");
						yield* overlays.push({
							id: "settings-modal",
							kind: "settings-modal",
							modal: true,
							triggerId: "sidebar-settings-trigger",
							dismissOnEscape: true,
							dismissOnOutsidePress: true,
						});
					}
					break;
				}
				case "close-settings": {
					const outcome = yield* history.closeSettings((id) => id === "sidebar-settings-trigger");
					if (outcome.closed) {
						lastFocusTargetId = outcome.focusTargetId;
						yield* overlays.remove("settings-modal");
					}
					break;
				}
				case "push-palette": {
					yield* overlays.push({
						id: "command-palette",
						kind: "dialog",
						modal: true,
						triggerId: "palette-trigger",
						dismissOnEscape: true,
						dismissOnOutsidePress: true,
					});
					break;
				}
				case "dismiss-escape": {
					const res = yield* overlays.dismissTopmost(
						"escape",
						(id) => id === "sidebar-settings-trigger" || id === "palette-trigger",
					);
					lastFocusTargetId = res.focusTargetId;
					if (res.dismissed?.id === "settings-modal") {
						yield* history.closeSettings((id) => id === "sidebar-settings-trigger");
					}
					break;
				}
				case "dock-open": {
					yield* dock.openOwner("thread/story-1", { kind: "mcp-app", item: "w1" });
					break;
				}
				case "dock-park": {
					if (prev.dockState === "open") {
						yield* dock.hideRegion("thread/story-1", "inspector");
					}
					break;
				}
				case "dock-close": {
					yield* dock.closeTab("thread/story-1", "inspector");
					break;
				}
			}

			const histSnap = yield* SubscriptionRef.get(history.snapshot);
			const overlayList = yield* SubscriptionRef.get(overlays.entries);
			const dockScope = yield* dock.getScope("thread/story-1");

			const panelReturn = histSnap.current.state.hudsonPanelReturn ?? "";
			const panelReturnLeakedSecret =
				panelReturn.includes(STORY_SENSITIVE_TOKEN) || panelReturn.includes("text=");
			const hasSettingsOverlay = overlayList.some((e) => e.id === "settings-modal");
			const hasPaletteOverlay = overlayList.some((e) => e.id === "command-palette");
			const nextDockState: "closed" | "open" | "parked" =
				dockScope.tabs.length === 0
					? "closed"
					: dockScope.visible.inspector === undefined
						? "parked"
						: "open";

			return {
				baseRoute: nextBaseRoute,
				compactPanelOpen: histSnap.compactPanelOpen,
				settingsOpen: histSnap.settingsOpen && hasSettingsOverlay,
				paletteOverlayOpen: hasPaletteOverlay,
				overlayCount: overlayList.length,
				dockState: nextDockState,
				dockParkedCount: dockScope.parkedViewerKeys.length,
				panelReturnLeakedSecret,
				lastFocusTargetId,
			};
		}),
	);
}

const HistoryOverlayDockStoryMachine = Html.component({
	name: "UiLogicHistoryOverlayDockMachine",
	props: Schema.Struct({}),
	model: Schema.Struct({
		baseRoute: Schema.Literals(["today", "chief"]),
		compactPanelOpen: Schema.Boolean,
		settingsOpen: Schema.Boolean,
		paletteOverlayOpen: Schema.Boolean,
		overlayCount: Schema.Number,
		dockState: Schema.Literals(["closed", "open", "parked"]),
		dockParkedCount: Schema.Number,
		panelReturnLeakedSecret: Schema.Boolean,
		lastFocusTargetId: Schema.String,
	}),
	message: HistoryOverlayDockMsg,
}).make({
	init: () => ({
		baseRoute: "today" as const,
		compactPanelOpen: false,
		settingsOpen: false,
		paletteOverlayOpen: false,
		overlayCount: 0,
		dockState: "closed" as const,
		dockParkedCount: 0,
		panelReturnLeakedSecret: false,
		lastFocusTargetId: "main",
	}),
	update: ($, message) =>
		HistoryOverlayDockMsg.match(message, {
			NavigateChiefSensitive: () => stepRealHistoryOverlayDock($.model, "nav-chief"),
			OpenCompactPanel: () => stepRealHistoryOverlayDock($.model, "open-compact"),
			CloseCompactPanel: () => stepRealHistoryOverlayDock($.model, "close-compact"),
			OpenDesktopSettings: () => stepRealHistoryOverlayDock($.model, "open-settings"),
			CloseDesktopSettings: () => stepRealHistoryOverlayDock($.model, "close-settings"),
			PushPaletteOverlay: () => stepRealHistoryOverlayDock($.model, "push-palette"),
			DismissTopmostEscape: () => stepRealHistoryOverlayDock($.model, "dismiss-escape"),
			DockOpenMcp: () => stepRealHistoryOverlayDock($.model, "dock-open"),
			DockParkMcp: () => stepRealHistoryOverlayDock($.model, "dock-park"),
			DockCloseMcp: () => stepRealHistoryOverlayDock($.model, "dock-close"),
		}),
	view: (h, model) =>
		h.div.attrs({
			"data-route": model.baseRoute,
			"data-settings": model.settingsOpen ? "true" : "false",
			"data-dock": model.dockState,
		}),
});

interface StoryMachineVerificationRecord {
	readonly machineName: string;
	readonly exploreDepth: number;
	readonly exploredStates: number;
	readonly exploredClosed: boolean;
	readonly checkRuns: number;
	readonly passed: boolean;
}

interface EffectUiStoryVerificationReport {
	readonly machines: readonly StoryMachineVerificationRecord[];
	readonly totalExploredStates: number;
	readonly passed: boolean;
}

export async function runEffectUiStoryVerification(): Promise<EffectUiStoryVerificationReport> {
	const layoutDepth = 8;
	const layoutInvariant = (story: {
		readonly model: {
			readonly viewportWidthPx: number;
			readonly viewportHeightPx: number;
			readonly keyboardInsetPx: number;
			readonly sidebarOpen: boolean;
			readonly widthClass: "compact" | "medium" | "wide";
			readonly sidebarMode: "reserved-track" | "overlay" | "compact-sheet";
			readonly reservedTrackPx: number;
			readonly mainAvailableWidthPx: number;
			readonly inspectorPlacement: "docked" | "sheet-side" | "sheet-full";
			readonly bottomPlacement: "docked" | "sheet-bottom";
			readonly inspectorCommittedPx: number;
			readonly inspectorActualPx: number;
			readonly inspectorCollapsed: boolean;
			readonly inspectorTransientClamp: boolean;
		};
	}): boolean => {
		const m = story.model;
		if (m.viewportWidthPx < 768) {
			if (m.widthClass !== "compact") return false;
			if (m.sidebarMode !== "compact-sheet" || m.reservedTrackPx !== 0) return false;
			if (m.inspectorPlacement !== "sheet-full" || m.bottomPlacement !== "sheet-bottom") {
				return false;
			}
		} else if (m.viewportWidthPx <= 848) {
			if (m.sidebarMode !== "overlay" || m.reservedTrackPx !== 0) return false;
		} else {
			if (m.sidebarMode !== "reserved-track") return false;
			if (m.sidebarOpen && m.mainAvailableWidthPx < MAIN_CONTENT_FLOOR_PX) return false;
		}
		if (
			m.viewportWidthPx >= 768 &&
			m.viewportHeightPx - m.keyboardInsetPx < BOTTOM_DOCK_MIN_HEIGHT_PX &&
			m.bottomPlacement !== "sheet-bottom"
		) {
			return false;
		}
		if (m.inspectorCommittedPx < INSPECTOR_MIN_PX) return false;
		if (m.inspectorCollapsed && m.inspectorActualPx !== 0) return false;
		return true;
	};

	const layoutExplored = Story.explore(
		ShellLayoutPolicyStoryMachine,
		{},
		{
			messages: [
				ShellLayoutPolicyMsg.ResizeDesktop1440(),
				ShellLayoutPolicyMsg.ResizeWeb1024(),
				ShellLayoutPolicyMsg.ResizeOverlay820(),
				ShellLayoutPolicyMsg.ResizePhone390(),
				ShellLayoutPolicyMsg.ToggleKeyboard(),
				ShellLayoutPolicyMsg.ToggleSidebar(),
				ShellLayoutPolicyMsg.InspectorMin(),
				ShellLayoutPolicyMsg.InspectorMax(),
				ShellLayoutPolicyMsg.InspectorToggle(),
			],
			invariant: layoutInvariant,
			depth: 8,
		},
	);

	await Effect.runPromise(
		Story.check(
			ShellLayoutPolicyStoryMachine,
			{},
			{
				runs: 40,
				seed: 42_001,
				invariant: layoutInvariant,
			},
		),
	);

	const hodDepth = 8;
	const hodInvariant = (story: {
		readonly model: {
			readonly compactPanelOpen: boolean;
			readonly settingsOpen: boolean;
			readonly paletteOverlayOpen: boolean;
			readonly overlayCount: number;
			readonly dockParkedCount: number;
			readonly panelReturnLeakedSecret: boolean;
			readonly lastFocusTargetId: string;
		};
	}): boolean => {
		const m = story.model;
		if (m.panelReturnLeakedSecret) return false;
		if (m.settingsOpen && m.compactPanelOpen) return false;
		const expectedOverlays = (m.settingsOpen ? 1 : 0) + (m.paletteOverlayOpen ? 1 : 0);
		if (m.overlayCount !== expectedOverlays) return false;
		if (m.dockParkedCount > PANEL_DEFAULT_PARKED_CAP) return false;
		if (m.lastFocusTargetId.length === 0) return false;
		return true;
	};

	const hodExplored = Story.explore(
		HistoryOverlayDockStoryMachine,
		{},
		{
			messages: [
				HistoryOverlayDockMsg.NavigateChiefSensitive(),
				HistoryOverlayDockMsg.OpenCompactPanel(),
				HistoryOverlayDockMsg.CloseCompactPanel(),
				HistoryOverlayDockMsg.OpenDesktopSettings(),
				HistoryOverlayDockMsg.CloseDesktopSettings(),
				HistoryOverlayDockMsg.PushPaletteOverlay(),
				HistoryOverlayDockMsg.DismissTopmostEscape(),
				HistoryOverlayDockMsg.DockOpenMcp(),
				HistoryOverlayDockMsg.DockParkMcp(),
				HistoryOverlayDockMsg.DockCloseMcp(),
			],
			invariant: hodInvariant,
			depth: hodDepth,
		},
	);

	await Effect.runPromise(
		Story.check(
			HistoryOverlayDockStoryMachine,
			{},
			{
				runs: 40,
				seed: 42_002,
				invariant: hodInvariant,
			},
		),
	);

	const machines: readonly StoryMachineVerificationRecord[] = [
		{
			machineName: "UiLogicShellLayoutPolicyMachine",
			exploreDepth: layoutDepth,
			exploredStates: layoutExplored.states,
			exploredClosed: layoutExplored.closed,
			checkRuns: 40,
			passed: layoutExplored.states > 0 && layoutExplored.closed,
		},
		{
			machineName: "UiLogicHistoryOverlayDockMachine",
			exploreDepth: hodDepth,
			exploredStates: hodExplored.states,
			exploredClosed: hodExplored.closed,
			checkRuns: 40,
			passed: hodExplored.states > 0 && hodExplored.closed,
		},
	];

	return {
		machines,
		totalExploredStates: machines.reduce((acc, m) => acc + m.exploredStates, 0),
		passed: machines.every((m) => m.passed),
	};
}

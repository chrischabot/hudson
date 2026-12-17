import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AttentionItemRecord,
	type HostRecord,
	type OutboxWirePort,
	resolveStatus,
	rowName,
	type TranscriptEntry,
} from "@hudson/client";
import { sspMethodTable } from "@hudson/protocol/ssp";
import type { ThreadSummary } from "@hudson/shared/conversation";
import { DEFAULT_KEYBINDINGS } from "@hudson/ui-logic";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import {
	ANSI_ALT_SCREEN_ENTER,
	ANSI_ALT_SCREEN_LEAVE,
	ANSI_BRACKETED_PASTE_OFF,
	ANSI_BRACKETED_PASTE_ON,
	ANSI_CURSOR_HIDE,
	ANSI_CURSOR_SHOW,
	ANSI_MOUSE_DISABLE,
	createHeadlessHudsonTuiApp,
	createHudsonTuiApp,
	createMockTerminalIoPort,
	mountHudsonTuiTest,
	renderTuiFrame,
} from "../src/index.ts";

function makeThread(
	overrides: Partial<ThreadSummary> & { readonly threadId: string; readonly hostId: string },
): ThreadSummary {
	return {
		threadId: overrides.threadId,
		hostId: overrides.hostId,
		rev: overrides.rev ?? 1,
		title: overrides.title ?? "Thread",
		titleSource: overrides.titleSource ?? "user",
		kind: overrides.kind ?? "thread",
		workKind: overrides.workKind ?? "coding",
		access: overrides.access ?? { level: "workspace", additions: [] },
		lifecycle: overrides.lifecycle ?? "live",
		placement: overrides.placement ?? { state: "here", arbiter: "settled", epoch: 1 },
		residency: overrides.residency ?? "loaded",
		activity: overrides.activity ?? { kind: "idle" },
		attention: overrides.attention ?? {
			approvals: 0,
			questions: 0,
			planReviews: 0,
			secrets: 0,
			decisions: 0,
			oldestPendingAt: null,
			nextInteractionId: null,
		},
		container: overrides.container ?? { kind: "ordinary" },
		createdAt: overrides.createdAt ?? 1_000,
		lastInputAt: overrides.lastInputAt ?? null,
		lastActivityAt: overrides.lastActivityAt ?? 1_000,
		latestRun: overrides.latestRun ?? null,
		lastVisitedAt: overrides.lastVisitedAt ?? 0,
		queued: overrides.queued ?? 0,
		activeConversation: overrides.activeConversation ?? "conv_1",
		head: overrides.head ?? 1,
		pinnedAt: overrides.pinnedAt ?? null,
		pinOrderKey: overrides.pinOrderKey ?? null,
		snoozedUntil: overrides.snoozedUntil ?? null,
		settledAt: overrides.settledAt ?? null,
		...(overrides.workspace !== undefined ? { workspace: overrides.workspace } : {}),
	};
}

function makeHost(
	overrides: Partial<HostRecord> & { readonly hostId: string; readonly name: string },
): HostRecord {
	return {
		hostId: overrides.hostId,
		rev: overrides.rev ?? 1,
		name: overrides.name,
		kind: overrides.kind ?? "this-device",
		version: overrides.version ?? "1.4.6",
		hubOnline: overrides.hubOnline ?? true,
		lastSeenAt: overrides.lastSeenAt ?? 2_000,
	};
}

function makeAttention(
	overrides: Partial<AttentionItemRecord> & {
		readonly itemId: string;
		readonly hostId: string;
		readonly title: string;
	},
): AttentionItemRecord {
	return {
		itemId: overrides.itemId,
		rev: overrides.rev ?? 1,
		kind: overrides.kind ?? "approval",
		threadId: overrides.threadId ?? null,
		hostId: overrides.hostId,
		projectId: overrides.projectId ?? null,
		title: overrides.title,
		createdAt: overrides.createdAt ?? 1_000,
		deadline: overrides.deadline ?? null,
		urgency: overrides.urgency ?? "normal",
		state: overrides.state ?? "open",
		...(overrides.isChief !== undefined ? { isChief: overrides.isChief } : {}),
	};
}

describe("@hudson/ui-tui Ring 6A invariants", () => {
	it("shows complete wrapped messages and starts long conversations at the latest message", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { app } = yield* createHeadlessHudsonTuiApp({
						initialSize: { cols: 80, rows: 24 },
					});
					yield* app.selectThread("thread-wrap");
					yield* app.ingestTranscriptEntries("thread-wrap", [
						{
							entryId: 1,
							kind: "user",
							createdAt: 1_000,
							text: "A sentence long enough to wrap around the conversation pane at this terminal width.\nThe second line keeps its ending marker.",
						},
					]);
					const wrapped = yield* renderTuiFrame(app, { width: 80, height: 24 });
					expect(wrapped).toContain("second line keeps its ending marker");
					yield* app.ingestTranscriptEntries(
						"thread-wrap",
						Array.from({ length: 30 }, (_, index) => ({
							entryId: index + 2,
							kind: "user" as const,
							createdAt: 2_000 + index,
							text: `Message number ${index}`,
						})),
					);
					const mounted = yield* mountHudsonTuiTest(app, { width: 80, height: 24 });
					const latest = yield* mounted.render;
					expect(latest).toContain("Message number 29");
					for (let index = 0; index < 15; index++) {
						yield* Effect.promise(() => mounted.setup.mockMouse.scroll(20, 8, "up"));
					}
					const earlier = yield* mounted.render;
					expect(earlier).toContain("ending marker");
				}),
			),
		);
	});

	describe("2. Shared Tier 2 @hudson/ui-logic parity", () => {
		it("preserves all 66 default bindings, M3.34 rowName rows, NeedsYou salver, TwoSidedDepIndex windowed transcript, help view, and strict SSP outbox receipts", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const { app } = yield* createHeadlessHudsonTuiApp({
							initialSize: { cols: 160, rows: 42 },
							platform: "mac",
						});

						expect(DEFAULT_KEYBINDINGS.length).toBe(66);
						const uniqueIds = new Set(DEFAULT_KEYBINDINGS.map((b) => b.id));
						expect(app.commands.commands.length).toBe(uniqueIds.size);
						const cmdSnapshot = app.commands.snapshot();
						expect(cmdSnapshot.desktop.length).toBeGreaterThanOrEqual(66);

						const hostLocal = makeHost({
							hostId: "host_local",
							name: "MacBook Studio",
							kind: "this-device",
						});
						const hostRemote = makeHost({
							hostId: "host_dev",
							name: "Dev Box",
							kind: "linux",
						});
						const threadAlpha = makeThread({
							threadId: "thr_alpha",
							hostId: "host_local",
							title: "Refactor OpenTUI shell",
							activity: {
								kind: "running",
								since: 1_500,
								flags: {
									streaming: true,
									tool: false,
									compacting: false,
									retrying: false,
									needsUser: false,
								},
							},
							lastActivityAt: 2_000,
						});
						const threadBeta = makeThread({
							threadId: "thr_beta",
							hostId: "host_dev",
							title: "Deploy release",
							attention: {
								approvals: 1,
								questions: 0,
								planReviews: 0,
								secrets: 0,
								decisions: 0,
								oldestPendingAt: 1_800,
								nextInteractionId: "int_1",
							},
							lastActivityAt: 2_100,
						});

						yield* app.applyDirectoryPatch({
							seq: 1,
							full: true,
							hosts: [hostLocal, hostRemote],
							projects: [
								{
									projectId: "proj_1",
									rev: 1,
									homeHostId: "host_local",
									name: "Hudson",
									order: "a",
									managerThreadId: "thr_mgr",
									status: "active",
									updatedAt: 2_000,
								},
							],
							threads: [threadAlpha, threadBeta],
							attention: [
								makeAttention({
									itemId: "att_other",
									hostId: "host_local",
									title: "Approve tool command",
									createdAt: 2_000,
								}),
								makeAttention({
									itemId: "att_chief",
									hostId: "host_local",
									title: "Morning briefing",
									isChief: true,
									createdAt: 1_000,
								}),
								makeAttention({
									itemId: "att_proj",
									hostId: "host_local",
									projectId: "proj_1",
									title: "Review PR #42",
									createdAt: 1_500,
								}),
							],
						});

						const rows = yield* app.getDirectoryRows();
						expect(rows.length).toBe(2);
						const alphaRow = rows.find((r) => r.threadId === "thr_alpha");
						const betaRow = rows.find((r) => r.threadId === "thr_beta");
						expect(alphaRow).toBeDefined();
						expect(betaRow).toBeDefined();

						const snapNow = (yield* app.snapshot()).nowMs;
						expect(alphaRow?.rowName).toBe(
							rowName(
								threadAlpha,
								resolveStatus(threadAlpha, "reachable", snapNow),
								"MacBook Studio",
							),
						);
						expect(betaRow?.rowName).toBe(
							rowName(threadBeta, resolveStatus(threadBeta, "reachable", snapNow), "Dev Box"),
						);

						const needsYouGroups = yield* app.getNeedsYouGroups();
						expect(needsYouGroups.map((g) => g.kind)).toEqual(["chief", "project", "other"]);

						yield* app.selectThread("thr_alpha");
						const entries: readonly TranscriptEntry[] = [
							{ entryId: 1, kind: "user", createdAt: 1_000, text: "Run the checks" },
							{
								entryId: 2,
								kind: "tool_call",
								createdAt: 1_100,
								callId: "call_1",
								toolName: "bun_test",
								input: { suite: "ui-tui" },
								openerEntryId: 1,
							},
							{
								entryId: 3,
								kind: "assistant",
								createdAt: 1_200,
								text: "Running suite now",
								streaming: true,
								openerEntryId: 1,
							},
							{
								entryId: 4,
								kind: "tool_result",
								createdAt: 1_500,
								callId: "call_1",
								ok: true,
								summary: "All tests green",
								output: "ok",
							},
							{
								entryId: 5,
								kind: "hudson.run_end",
								createdAt: 1_600,
								openerEntryId: 1,
								outcome: "answered",
								filesChanged: 2,
							},
						];
						yield* app.ingestTranscriptEntries("thr_alpha", entries);

						const windowed = yield* app.getWindowedRows("thr_alpha", {
							startEntryId: 1,
							endEntryId: 3,
						});
						const toolRow = windowed.find((r) => r.key === "tool:call_1");
						expect(toolRow?.kind).toBe("response");
						if (toolRow?.kind === "response") {
							const stepBlock = toolRow.blocks[0];
							expect(stepBlock?.kind).toBe("steps");
							if (stepBlock?.kind === "steps") {
								const toolStep = stepBlock.steps[0];
								expect(toolStep?.kind).toBe("tool");
								if (toolStep?.kind === "tool") {
									expect(toolStep.state).toBe("output-available");
									expect(toolStep.result?.text).toBe("ok");
									expect(toolStep.result?.details).toMatchObject({
										toolSummary: "All tests green",
									});
								}
							}
						}
						const assistantRow = windowed.find((r) => r.key === "resp:3");
						expect(assistantRow?.kind).toBe("response");
						if (assistantRow?.kind === "response") {
							expect(assistantRow.streaming).toBe(false);
							expect(assistantRow.footer?.files.length).toBe(2);
						}

						yield* app.appendStreamingDelta("thr_alpha", "Streaming chunk one ");
						yield* app.appendStreamingDelta("thr_alpha", "and two");

						yield* app.setComposerText("Ship Ring 6A");
						const commit = yield* app.submitComposer({ clientIntentId: "intent-1" });
						expect(commit.deduplicated).toBe(false);
						expect(commit.receipt.status).toBe("queued");

						const decodedParams = Schema.decodeUnknownSync(
							sspMethodTable["thread.submit"].params as Schema.Decoder<unknown, never>,
						)(JSON.parse(commit.record.payloadJson));
						expect(decodedParams).toBeDefined();

						const duplicate = yield* app.submitComposer({
							clientIntentId: "intent-2",
							text: "Ship Ring 6A",
						});
						expect(duplicate.deduplicated).toBe(true);
						expect(duplicate.requestId).toBe(commit.requestId);

						const threadFrame = yield* renderTuiFrame(app, { width: 160, height: 30 });
						expect(threadFrame).toContain("Refactor OpenTUI shell");
						expect(threadFrame).toContain("All tests green");
						expect(threadFrame).toContain("ok");
						expect(threadFrame).toContain("Streaming chunk one and two");
						expect(threadFrame).toContain("Enter send · Esc stop");
						expect(threadFrame).not.toContain("LEADER");

						yield* app.navigate("/needs-you");
						const nyFrame = yield* renderTuiFrame(app, { width: 120, height: 24 });
						expect(nyFrame).toContain("Needs you (3)");
						expect(nyFrame).toContain("Morning briefing");

						yield* app.openHelp();
						const helpFrame = yield* renderTuiFrame(app, { width: 120, height: 24 });
						expect(helpFrame).toContain("Keys and commands");
						expect(helpFrame).toContain("!command");
						expect(helpFrame).toContain("hudson project open");

						yield* app.closeHelp();
						yield* app.openPalette(">Settings");
						const palFrame = yield* renderTuiFrame(app, { width: 120, height: 24 });
						expect(palFrame).toContain("Search");
						expect(palFrame).toContain("Settings");
					}),
				),
			);
		});
	});

	describe("3. Interactive resize across 40x12 -> 100x30 -> 180x50", () => {
		it("updates ShellLayoutPolicy breakpoints cleanly and renders frames at every size without panics", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const { app, io } = yield* createHeadlessHudsonTuiApp({
							initialSize: { cols: 40, rows: 12 },
						});

						yield* app.applyDirectoryPatch({
							seq: 1,
							full: true,
							hosts: [makeHost({ hostId: "host_local", name: "Local" })],
							threads: [
								makeThread({
									threadId: "thr_resize",
									hostId: "host_local",
									title: "Extremely long thread title that must safely truncate on tiny terminals",
								}),
							],
						});
						yield* app.selectThread("thr_resize");

						const mounted = yield* mountHudsonTuiTest(app, { width: 40, height: 12 });

						const snap40 = yield* app.snapshot();
						expect(snap40.dimensions).toEqual({ cols: 40, rows: 12, widthClass: "compact" });
						expect(snap40.layout.widthClass).toBe("compact");
						const frame40 = yield* mounted.render;
						expect(frame40.trimEnd().split("\n")).toHaveLength(12);
						expect(frame40).not.toContain("Session details");

						io.emitResize(100, 30);
						yield* mounted.resize(100, 30);
						const snap100 = yield* app.snapshot();
						expect(snap100.dimensions).toEqual({ cols: 100, rows: 30, widthClass: "medium" });
						expect(snap100.layout.widthClass).toBe("medium");
						const frame100 = yield* mounted.render;
						expect(frame100.trimEnd().split("\n")).toHaveLength(30);
						expect(frame100).toContain("Threads (activity)");
						expect(frame100).not.toContain("Session details");

						io.emitResize(180, 50);
						yield* mounted.resize(180, 50);
						const snap180 = yield* app.snapshot();
						expect(snap180.dimensions).toEqual({ cols: 180, rows: 50, widthClass: "wide" });
						expect(snap180.layout.widthClass).toBe("wide");
						const frame180 = yield* mounted.render;
						expect(frame180.trimEnd().split("\n")).toHaveLength(50);
						expect(frame180).toContain("Threads (activity)");
						expect(frame180).not.toContain("Session details");
						expect(frame180).toContain("Extremely long thread title that must safely truncate");
					}),
				),
			);
		});
	});

	describe("4. PTY takeover suspend/resume and SIGINT/crash terminal restoration", () => {
		it("suspends TUI cleanly during PTY takeover, restores on exit or failure, and guarantees SIGINT restoration", async () => {
			const capturedIo = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const signalsSeen: string[] = [];
						const { app, io } = yield* createHeadlessHudsonTuiApp({
							initialSize: { cols: 120, rows: 36 },
							onSignal: (sig) => {
								signalsSeen.push(sig);
							},
						});

						const initialLifecycle = yield* app.lifecycle.current();
						expect(initialLifecycle.phase).toBe("active");
						expect(initialLifecycle.rawMode).toBe(true);
						expect(initialLifecycle.altScreen).toBe(true);
						expect(initialLifecycle.cursorHidden).toBe(true);
						expect(initialLifecycle.bracketedPaste).toBe(true);
						expect(io.isRawMode()).toBe(true);
						expect(io.writes.join("")).toContain(ANSI_ALT_SCREEN_ENTER);
						expect(io.writes.join("")).toContain(ANSI_CURSOR_HIDE);
						expect(io.writes.join("")).toContain(ANSI_BRACKETED_PASTE_ON);

						const events: string[] = [];
						const childResult = yield* app.runWithPtyTakeover(
							Effect.gen(function* () {
								const during = yield* app.lifecycle.current();
								expect(during.phase).toBe("suspended_pty");
								expect(during.rawMode).toBe(false);
								expect(during.altScreen).toBe(false);
								expect(io.isRawMode()).toBe(false);
								expect(io.isInputPaused()).toBe(true);
								events.push("child_ran");
								io.emitResize(156, 44);
								return "editor-saved";
							}),
							{
								onSuspendRenderer: () => {
									events.push("renderer_suspended");
								},
								onResumeRenderer: () => {
									events.push("renderer_resumed");
								},
							},
						);

						expect(childResult).toBe("editor-saved");
						expect(events).toEqual(["renderer_suspended", "child_ran", "renderer_resumed"]);

						const afterTakeover = yield* app.lifecycle.current();
						expect(afterTakeover.phase).toBe("active");
						expect(afterTakeover.rawMode).toBe(true);
						expect(afterTakeover.altScreen).toBe(true);
						expect(afterTakeover.ptyTakeoverCount).toBe(1);
						expect(afterTakeover.dimensions).toEqual({ cols: 156, rows: 44, widthClass: "wide" });
						expect(io.isRawMode()).toBe(true);
						expect(io.isInputPaused()).toBe(false);

						const failedChildExit = yield* Effect.exit(
							app.runWithPtyTakeover(Effect.fail("pty_child_crashed")),
						);
						expect(Exit.isFailure(failedChildExit)).toBe(true);
						const afterFailure = yield* app.lifecycle.current();
						expect(afterFailure.phase).toBe("active");
						expect(afterFailure.rawMode).toBe(true);
						expect(afterFailure.ptyTakeoverCount).toBe(2);

						io.emitSignal("SIGINT");
						expect(signalsSeen).toEqual(["SIGINT"]);
						const afterSigint = yield* app.lifecycle.current();
						expect(afterSigint.phase).toBe("restored");
						expect(afterSigint.rawMode).toBe(false);
						expect(afterSigint.altScreen).toBe(false);
						expect(afterSigint.cursorHidden).toBe(false);
						expect(afterSigint.bracketedPaste).toBe(false);
						expect(afterSigint.lastSignal).toBe("SIGINT");
						expect(io.isRawMode()).toBe(false);

						const allOutput = io.writes.join("");
						expect(allOutput).toContain(ANSI_MOUSE_DISABLE);
						expect(allOutput).toContain(ANSI_BRACKETED_PASTE_OFF);
						expect(allOutput).toContain(ANSI_CURSOR_SHOW);
						expect(allOutput).toContain(ANSI_ALT_SCREEN_LEAVE);
						return io;
					}),
				),
			);

			expect(capturedIo.activeSignalListeners()).toBe(0);
			expect(capturedIo.activeResizeListeners()).toBe(0);
		});
	});

	describe("5. SQLite election_generation-fenced multi-process lease coordination (W8 6A)", () => {
		it("enforces monotonic election_generation fencing, zero duplicate outbox dispatch, follower takeover, and live tail convergence over a shared on-disk SQLite DB", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const tempDir = yield* Effect.acquireRelease(
							Effect.sync(() => mkdtempSync(join(tmpdir(), "hudson-tui-lease-"))),
							(dir) =>
								Effect.sync(() => {
									rmSync(dir, { recursive: true, force: true });
								}),
						);
						const dbPath = join(tempDir, "hudson-user.sqlite");
						const sharedScope = { accountId: "acct_shared", principalId: "prin_owner" } as const;

						const { app: appA } = yield* createHeadlessHudsonTuiApp({
							scope: sharedScope,
							ownerId: "tui-instance-a",
							sqlitePath: dbPath,
							leaseTtlMs: 5_000,
							initialSize: { cols: 120, rows: 24 },
						});
						const { app: appB } = yield* createHeadlessHudsonTuiApp({
							scope: sharedScope,
							ownerId: "tui-instance-b",
							sqlitePath: dbPath,
							leaseTtlMs: 5_000,
							initialSize: { cols: 120, rows: 24 },
						});

						const leaseA1 = yield* appA.lease.current();
						const leaseB1 = yield* appB.lease.current();
						expect(leaseA1.role).toBe("leader");
						expect(leaseA1.readOnly).toBe(false);
						expect(leaseA1.electionGeneration).toBe(1);
						expect(leaseB1.role).toBe("follower");
						expect(leaseB1.readOnly).toBe(true);
						expect(leaseB1.token).toBeNull();

						const frameA = yield* renderTuiFrame(appA, { width: 120, height: 24 });
						const frameB = yield* renderTuiFrame(appB, { width: 120, height: 24 });
						expect(frameA).toContain("Ctrl+C quit");
						expect(frameA).not.toContain("Read-only");
						expect(frameB).toContain("Read-only: another Hudson window is open");

						const sentIds: string[] = [];
						const wire: OutboxWirePort = {
							send: (record) =>
								Effect.sync(() => {
									sentIds.push(record.requestId);
									return { kind: "applied" as const, receipt: { ok: true } };
								}),
							reconcile: () => Effect.succeed({ kind: "absent" as const }),
						};

						const queuedByFollower = yield* appB.submitComposer({
							threadId: "thr_shared",
							hostId: "host_local",
							text: "Queued from follower TUI",
							clientIntentId: "follower-intent-1",
						});
						expect(queuedByFollower.receipt.status).toBe("queued");

						const followerDispatch = yield* appB.dispatchOutbox(wire);
						expect(followerDispatch.executed).toBe(false);
						expect(followerDispatch.dispatched).toBe(0);
						expect(sentIds.length).toBe(0);

						const leaderDispatch = yield* appA.dispatchOutbox(wire);
						expect(leaderDispatch.executed).toBe(true);
						expect(leaderDispatch.dispatched).toBe(1);
						expect(leaderDispatch.applied).toBe(1);
						expect(sentIds).toEqual([queuedByFollower.requestId]);

						const receiptSeenByFollower = yield* appB.persistence.getUiReceipt(
							sharedScope,
							"thread.message",
							queuedByFollower.receipt.targetKey,
							queuedByFollower.requestId,
						);
						expect(receiptSeenByFollower?.status).toBe("applied");

						const staleFenceA = yield* appA.lease.activeFence();
						expect(staleFenceA).not.toBeNull();
						const genBeforeExpiry = (yield* appA.lease.current()).electionGeneration;
						expect(genBeforeExpiry).toBeGreaterThanOrEqual(2);

						yield* TestClock.adjust(Duration.millis(6_000));

						const leaseB2 = yield* appB.lease.tryAcquire();
						expect(leaseB2.role).toBe("leader");
						expect(leaseB2.readOnly).toBe(false);
						expect(leaseB2.electionGeneration).toBeGreaterThan(genBeforeExpiry);

						const queuedAfterFailover = yield* appA.submitComposer({
							threadId: "thr_shared",
							hostId: "host_local",
							text: "Queued by stale leader A",
							clientIntentId: "stale-a-intent-2",
						});

						if (staleFenceA !== null) {
							const fencedExit = yield* Effect.exit(
								appA.persistence.casOutbox(
									sharedScope,
									queuedAfterFailover.requestId,
									queuedAfterFailover.record.revision,
									{ status: "uncertain" },
									staleFenceA,
								),
							);
							expect(Exit.isFailure(fencedExit)).toBe(true);
							if (Exit.isFailure(fencedExit)) {
								expect(String(fencedExit.cause)).toContain("Lease fence failed");
							}
						}

						const staleRenew = yield* appA.lease.renew();
						expect(staleRenew).toBe(false);
						const demotedA = yield* appA.lease.current();
						expect(demotedA.role).toBe("follower");
						expect(demotedA.readOnly).toBe(true);
						expect(demotedA.fencedCount).toBeGreaterThanOrEqual(1);

						const staleDispatchA = yield* appA.dispatchOutbox(wire);
						expect(staleDispatchA.executed).toBe(false);
						expect(staleDispatchA.dispatched).toBe(0);

						const failoverDispatchB = yield* appB.dispatchOutbox(wire);
						expect(failoverDispatchB.executed).toBe(true);
						expect(failoverDispatchB.dispatched).toBe(1);
						expect(failoverDispatchB.applied).toBe(1);
						expect(sentIds).toEqual([queuedByFollower.requestId, queuedAfterFailover.requestId]);

						yield* appA.selectThread("thr_shared");
						yield* appB.selectThread("thr_shared");
						for (const chunk of ["Converged ", "live ", "tail!"]) {
							yield* appA.appendStreamingDelta("thr_shared", chunk);
							yield* appB.appendStreamingDelta("thr_shared", chunk);
						}
						const tailA = (yield* appA.snapshot()).liveTail;
						const tailB = (yield* appB.snapshot()).liveTail;
						expect(tailA?.text).toBe("Converged live tail!");
						expect(tailB?.text).toBe("Converged live tail!");
						expect(tailA?.chunkCount).toBe(3);
						expect(tailB?.chunkCount).toBe(3);

						const leaseBFinal = yield* SubscriptionRef.get(appB.lease.state);
						expect(leaseBFinal.role).toBe("leader");
						expect(leaseBFinal.electionGeneration).toBeGreaterThan(leaseB2.electionGeneration);
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});

		it("derives distinct default ownerIds for concurrent createHudsonTuiApp instances on the same SQLite DB so the follower stays fenced without stealing generation 2", async () => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const tempDir = yield* Effect.acquireRelease(
							Effect.sync(() => mkdtempSync(join(tmpdir(), "hudson-tui-default-owner-"))),
							(dir) =>
								Effect.sync(() => {
									rmSync(dir, { recursive: true, force: true });
								}),
						);
						const dbPath = join(tempDir, "hudson-shared.sqlite");

						const appA = yield* createHudsonTuiApp({
							sqlitePath: dbPath,
							io: createMockTerminalIoPort({ cols: 120, rows: 24, isTty: true }),
							leaseTtlMs: 5_000,
						});
						const appB = yield* createHudsonTuiApp({
							sqlitePath: dbPath,
							io: createMockTerminalIoPort({ cols: 120, rows: 24, isTty: true }),
							leaseTtlMs: 5_000,
						});

						expect(appA.ownerId).not.toBe(appB.ownerId);
						expect(appA.ownerId).toMatch(/^tui-\d+-[0-9a-f-]{36}$/iu);
						expect(appB.ownerId).toMatch(/^tui-\d+-[0-9a-f-]{36}$/iu);

						const leaseA = yield* appA.lease.current();
						const leaseB = yield* appB.lease.current();
						expect(leaseA.ownerId).toBe(appA.ownerId);
						expect(leaseA.role).toBe("leader");
						expect(leaseA.readOnly).toBe(false);
						expect(leaseA.electionGeneration).toBe(1);

						expect(leaseB.ownerId).toBe(appB.ownerId);
						expect(leaseB.role).toBe("follower");
						expect(leaseB.readOnly).toBe(true);
						expect(leaseB.token).toBeNull();
						expect(leaseB.electionGeneration).toBe(0);

						const retryB = yield* appB.lease.tryAcquire();
						expect(retryB.role).toBe("follower");
						expect(retryB.readOnly).toBe(true);
						expect(retryB.token).toBeNull();
						expect(retryB.electionGeneration).toBe(0);

						expect(yield* appA.lease.verify()).toBe(true);
						const leaseAAfterRetry = yield* appA.lease.current();
						expect(leaseAAfterRetry.role).toBe("leader");
						expect(leaseAAfterRetry.electionGeneration).toBe(1);

						yield* appA.lease.release();
						const promotedB = yield* appB.lease.tryAcquire();
						expect(promotedB.role).toBe("leader");
						expect(promotedB.readOnly).toBe(false);
						expect(promotedB.electionGeneration).toBe(2);
					}),
				).pipe(Effect.provide(TestClock.layer())),
			);
		});
	});
});

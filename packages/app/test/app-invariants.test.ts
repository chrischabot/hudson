import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ClientPersistenceService,
	computeDraftConflictSignature,
	createDurableOutbox,
	createVolatileClientPersistence,
	type DirectorySnapshot,
	type HostRecord,
	HUDSON_USER_IDB_NAME,
	PersistenceError,
	projectRoomPresentations,
	type TranscriptEntry,
} from "@hudson/client";
import { createSqliteClientPersistence } from "@hudson/client/persistence-sqlite";
import {
	createDiffViewerController,
	createMcpAppController,
	createPdfViewerController,
	createTerminalViewerController,
	loadBody,
	type XtermLoaderBundle,
} from "@hudson/elements";
import { openOwnerRoom } from "@hudson/platform/owner-room";
import { type SspMethodName, sspMethodTable } from "@hudson/protocol/ssp";
import type { HostReach, ThreadSummary, TranscriptRow } from "@hudson/shared/conversation";
import {
	createQuestionnaireState,
	SETTINGS_SCREEN_IDS,
	SETTINGS_SCREEN_REGISTRY,
	setQuestionnaireAnswer,
} from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as fc from "fast-check";
import { Window } from "happy-dom";
import {
	auditSsrAndHistoryLeakage,
	bindOwnerRoom,
	createHudsonAppController,
	createLiveThreadProjection,
	createRoomActionRegistry,
	createRowRenderInstrumentation,
	createThreadViewData,
	type HostScreensView,
	mountHudsonApp,
	ownerRoomOptions,
	type RoomExtrasRenderer,
	renderHudsonAppSsr,
} from "../src/index.ts";
import { createMemoryIndexedDb } from "./memory-indexeddb.ts";

async function flushMicrotasks(turns = 8): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Effect.runPromise(Effect.yieldNow);
		await Promise.resolve();
	}
}

async function withHappyDomAsync<T>(
	fn: (win: Window, doc: Document) => Promise<T>,
	winOptions?: { readonly url?: string; readonly width?: number; readonly height?: number },
): Promise<T> {
	const win = new Window({
		url: winOptions?.url ?? "https://hudson.local/",
		width: winOptions?.width ?? 1024,
		height: winOptions?.height ?? 768,
	});
	const keys = [
		"window",
		"document",
		"CSS",
		"HTMLElement",
		"HTMLIFrameElement",
		"Element",
		"Node",
		"SVGElement",
		"HTMLButtonElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"KeyboardEvent",
		"PointerEvent",
		"MouseEvent",
		"FocusEvent",
		"Event",
		"CustomEvent",
		"MessageEvent",
		"ResizeObserver",
		"MutationObserver",
		"DOMParser",
		"Comment",
		"Text",
		"DocumentFragment",
		"requestAnimationFrame",
		"cancelAnimationFrame",
		"getComputedStyle",
		"history",
	] as const;
	const saved = new Map<string, unknown>();
	const globalRecord = globalThis as unknown as Record<string, unknown>;
	const winRecord = win as unknown as Record<string, unknown>;
	let rafSeq = 0;
	const cancelledRaf = new Set<number>();
	for (const key of keys) {
		saved.set(key, globalRecord[key]);
		if (key === "window") {
			globalRecord[key] = win;
		} else if (key === "CSS") {
			globalRecord[key] = winRecord[key] ?? {
				escape: (value: string) => value.replace(/([^\w-])/g, "\\$1"),
			};
		} else if (key === "requestAnimationFrame") {
			globalRecord[key] = (cb: FrameRequestCallback) => {
				const id = ++rafSeq;
				queueMicrotask(() => {
					if (!cancelledRaf.has(id)) {
						cb(0);
					}
				});
				return id;
			};
		} else if (key === "cancelAnimationFrame") {
			globalRecord[key] = (id: number) => {
				cancelledRaf.add(id);
			};
		} else if (winRecord[key] !== undefined) {
			globalRecord[key] = winRecord[key];
		}
	}
	try {
		return await fn(win, win.document as unknown as Document);
	} finally {
		for (const key of keys) {
			globalRecord[key] = saved.get(key);
		}
		await win.happyDOM.close();
	}
}

function makeThreadSummary(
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
	};
}

function makeOpenerRow(index: number, text: string): TranscriptRow {
	return {
		kind: "user",
		key: `turn-${index + 1}`,
		turn: `turn-${index + 1}`,
		at: 1_700_000_000_000 + index,
		entryId: index,
		author: { kind: "owner", deviceId: "dev_owner" },
		text,
		attachments: [],
		status: "placed",
		delivery: "start",
		anchor: true,
	};
}

function makeSettledResponseRow(index: number, text: string): TranscriptRow {
	return {
		kind: "response",
		key: `row-${index}`,
		turn: `turn-${index}`,
		at: 1_700_000_000_000 + index,
		entryId: index,
		model: "gpt-5",
		streaming: false,
		final: true,
		blocks: [
			{
				kind: "text",
				key: `blk-${index}`,
				markdown: text,
				state: "done",
				citations: [],
			},
		],
	};
}

function makeDirectoryFixture(): {
	readonly directory: DirectorySnapshot;
	readonly reachByHost: ReadonlyMap<string, HostReach>;
} {
	const hostMac: HostRecord = {
		hostId: "host_mac",
		rev: 1,
		name: "Studio Mac",
		kind: "this-device",
		version: "1.0.0",
		hubOnline: true,
		lastSeenAt: 1_700_000_000_000,
	};
	const hostContainer: HostRecord = {
		hostId: "host_ctr",
		rev: 1,
		name: "Build Container",
		kind: "container",
		version: "1.0.0",
		hubOnline: true,
		lastSeenAt: 1_700_000_000_000,
		container: { parentHostId: "host_mac", state: "running" },
	};
	const hostOffline: HostRecord = {
		hostId: "host_offline",
		rev: 1,
		name: "Remote Box",
		kind: "linux",
		version: "1.0.0",
		hubOnline: false,
		lastSeenAt: 1_699_999_000_000,
	};

	const threads = new Map<string, ThreadSummary>([
		[
			"thr_pinned",
			makeThreadSummary({
				threadId: "thr_pinned",
				hostId: "host_mac",
				title: "Release checklist",
				pinnedAt: 500,
				pinOrderKey: "a0",
				lastActivityAt: 1_700_000_000_000,
				lastVisitedAt: 1_700_000_000_000,
				attention: {
					approvals: 1,
					questions: 0,
					planReviews: 0,
					secrets: 0,
					decisions: 0,
					oldestPendingAt: 1_699_999_900_000,
					nextInteractionId: "int_1",
				},
			}),
		],
		[
			"thr_unread",
			makeThreadSummary({
				threadId: "thr_unread",
				hostId: "host_ctr",
				title: "Compiler pass",
				lastActivityAt: 1_700_000_000_000,
				lastVisitedAt: 1_699_000_000_000,
				latestRun: {
					requestedAt: 1_699_998_500_000,
					startedAt: 1_699_999_000_000,
					completedAt: 1_700_000_000_000,
					outcome: "answered",
				},
			}),
		],
		[
			"thr_offline",
			makeThreadSummary({
				threadId: "thr_offline",
				hostId: "host_offline",
				title: "Nightly bench",
				lastActivityAt: 1_699_998_000_000,
				lastVisitedAt: 1_699_998_000_000,
			}),
		],
	]);

	const directory: DirectorySnapshot = {
		seq: 3,
		threads,
		hosts: new Map([
			[hostMac.hostId, hostMac],
			[hostContainer.hostId, hostContainer],
			[hostOffline.hostId, hostOffline],
		]),
		projects: new Map(),
		members: new Map(),
		attention: new Map(),
		chief: null,
		published: new Map(),
		freshness: new Map([
			["host_mac", "live"],
			["host_ctr", "live"],
			["host_offline", "cached"],
		]),
		more: new Map(),
		staleHosts: new Set(),
		departedThreads: new Map(),
		quiet: false,
	};

	const reachByHost = new Map<string, HostReach>([
		["host_mac", "reachable"],
		["host_ctr", "reachable"],
		["host_offline", "unreachable"],
	]);

	return { directory, reachByHost };
}

describe("@hudson/app — Ring 5 Wave 5C End-to-End Invariants", () => {
	test("2. B1 SSR & History privacy boundary: zero planted secrets leak into SSR HTML, serialized state, or history.state, then client boot renders rows cleanly", async () => {
		const plantedRowSecret = "SECRET-ROW-BODY-9911-ALPHA";
		const plantedDraftSecret = "SECRET-COMPOSER-DRAFT-8822-BETA";
		const plantedShareSecret = "SECRET-SHARE-PAYLOAD-7733-GAMMA";
		const plantedTitleSecret = "SECRET-SHARE-TITLE-6644-DELTA";
		const plantedSecrets = [
			plantedRowSecret,
			plantedDraftSecret,
			plantedShareSecret,
			plantedTitleSecret,
		];

		const threadData = createThreadViewData({
			threadId: "thr_b1",
			title: "Private discussion",
			rows: [makeSettledResponseRow(1, `Confidential answer: ${plantedRowSecret}`)],
			composerDraft: plantedDraftSecret,
		});

		const threadSsr = await Effect.runPromise(
			renderHudsonAppSsr({
				initialHref: "/t/thr_b1",
				workspace: {
					activeThreadId: "thr_b1",
					threads: { thr_b1: threadData },
				},
			}),
		);
		expect(threadSsr.failures).toHaveLength(0);
		expect(threadSsr.html).toContain('data-b1-placeholder="true"');
		expect(threadSsr.html).toContain('data-ssr-mode="true"');

		const threadAudit = auditSsrAndHistoryLeakage(
			`${threadSsr.html}\n${threadSsr.serializedState}`,
			threadSsr.historyState,
			plantedSecrets,
		);
		expect(threadAudit.clean).toBe(true);
		expect(threadAudit.findings).toHaveLength(0);

		const chiefSsr = await Effect.runPromise(
			renderHudsonAppSsr({
				initialHref: `/chief?text=${encodeURIComponent(plantedShareSecret)}&title=${encodeURIComponent(plantedTitleSecret)}`,
				workspace: {
					threads: { thr_b1: threadData },
				},
			}),
		);
		expect(chiefSsr.failures).toHaveLength(0);
		expect(chiefSsr.html).toContain('data-b1-placeholder="true"');
		const chiefAudit = auditSsrAndHistoryLeakage(
			`${chiefSsr.html}\n${chiefSsr.serializedState}`,
			chiefSsr.historyState,
			plantedSecrets,
		);
		expect(chiefAudit.clean).toBe(true);
		expect(chiefAudit.findings).toHaveLength(0);

		await withHappyDomAsync(async (_win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);
			const ctrl = await Effect.runPromise(
				createHudsonAppController({
					initialHref: "/t/thr_b1",
					ssrMode: true,
					rootDocument: doc,
					workspace: {
						activeThreadId: "thr_b1",
						threads: { thr_b1: threadData },
					},
				}),
			);
			const mounted = await Effect.runPromise(mountHudsonApp(container, { controller: ctrl }));
			await flushMicrotasks();

			expect(container.innerHTML).toContain('data-b1-placeholder="true"');
			expect(container.innerHTML).not.toContain(plantedRowSecret);
			expect(container.innerHTML).not.toContain(plantedDraftSecret);

			await Effect.runPromise(ctrl.hydrateClient());
			await flushMicrotasks();

			expect(container.innerHTML).toContain(plantedRowSecret);
			expect(container.innerHTML).toContain('data-hydrated="true"');

			await Effect.runPromise(mounted.dispose());
			await Effect.runPromise(ctrl.dispose());
		});
	});

	test("3. Zero settled-row re-renders during 200 streaming tokens; legitimate right-side tool_result / run_end invalidation updates only the affected row", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);

			const settledRows: TranscriptRow[] = Array.from({ length: 50 }, (_, idx) =>
				makeSettledResponseRow(idx, `Settled message body #${idx}`),
			);
			const threadData = createThreadViewData({
				threadId: "thr_stream",
				title: "Streaming isolation",
				rows: settledRows,
				running: true,
				scrollerMode: "standard",
			});
			const instrumentation = createRowRenderInstrumentation();

			const mounted = await Effect.runPromise(
				mountHudsonApp(container, {
					initialHref: "/t/thr_stream",
					rootDocument: doc,
					instrumentation,
					workspace: {
						activeThreadId: "thr_stream",
						threads: { thr_stream: threadData },
					},
				}),
			);
			await flushMicrotasks();

			expect(instrumentation.totalRowViews()).toBe(50);
			const baselineCounts = instrumentation.snapshotCounts();
			for (let i = 0; i < 50; i += 1) {
				expect(baselineCounts[`row-${i}`]).toBe(1);
			}

			for (let token = 1; token <= 200; token += 1) {
				mounted.controller.appendStreamingToken("thr_stream", `tok${token} `, {
					rowKey: "tail-live",
					streaming: true,
				});
			}
			await flushMicrotasks();

			expect(instrumentation.totalRowViews()).toBe(50);
			for (let i = 0; i < 50; i += 1) {
				expect(instrumentation.getRowViewCount(`row-${i}`)).toBe(1);
			}
			const liveTailEl = container.querySelector('[data-row-kind="live-tail"]');
			expect(liveTailEl).not.toBeNull();
			const viewport = container.querySelector('[data-slot="message-scroller-viewport"]');
			expect(viewport?.contains(liveTailEl)).toBe(true);
			expect(viewport?.contains(container.querySelector('[data-slot="composer"]'))).toBe(false);
			expect(liveTailEl?.getAttribute("data-token-count")).toBe("200");
			expect(liveTailEl?.textContent).toContain("tok1 ");
			expect(liveTailEl?.textContent).toContain("tok200");

			const updatedRow49: TranscriptRow = {
				kind: "response",
				key: "row-49",
				turn: "turn-49",
				at: 1_700_000_000_049,
				entryId: 49,
				model: "gpt-5",
				streaming: false,
				final: true,
				blocks: [
					{
						kind: "text",
						key: "blk-49",
						markdown: "Settled message body #49 — `run_end` `tool_result` settled",
						state: "done",
						citations: [],
					},
				],
			};
			mounted.controller.invalidateSettledRow("thr_stream", "row-49", updatedRow49);
			await flushMicrotasks();

			expect(instrumentation.getRowViewCount("row-49")).toBe(2);
			expect(instrumentation.totalRowViews()).toBe(51);
			for (let i = 0; i < 49; i += 1) {
				expect(instrumentation.getRowViewCount(`row-${i}`)).toBe(1);
			}
			expect(container.textContent).toContain("run_end");
			expect(container.textContent).toContain("tool_result");
			expect(container.textContent).toContain("settled");

			await Effect.runPromise(mounted.dispose());
		});
	});

	test("Offline composer delivery updates the mounted badge once after reconnect", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			const container = doc.body.appendChild(doc.createElement("div"));
			const mounted = await Effect.runPromise(
				mountHudsonApp(container, {
					initialHref: "/t/inbox",
					rootDocument: doc,
					workspace: {
						threads: {
							inbox: createThreadViewData({
								threadId: "inbox",
								title: "Inbox",
								rows: [],
								composerDraft: "Deliver after reconnect",
							}),
						},
					},
				}),
			);
			try {
				const submit = container.querySelector<HTMLButtonElement>(
					'button[aria-label="Send message"]',
				);
				expect(submit).toBeTruthy();
				submit?.click();
				await flushMicrotasks();
				await Effect.runPromise(mounted.controller.whenIdle());
				await flushMicrotasks();
				const badge = () =>
					container.querySelector('[data-slot="thread-receipt-badge"]')?.textContent;
				expect(badge()).toBe("Queued");
				const [pending] = await Effect.runPromise(mounted.controller.outbox.listPending());
				if (!pending) throw new Error("Offline submission was missing from the outbox");
				expect(pending.payloadJson).toContain("Deliver after reconnect");
				const sent: string[] = [];
				const wire = {
					send: (record: { readonly requestId: string }) =>
						Effect.sync(() => {
							sent.push(record.requestId);
							return { kind: "applied" } as const;
						}),
					reconcile: () => Effect.succeed({ kind: "absent" } as const),
				};
				await Effect.runPromise(mounted.controller.outbox.dispatchOnce("reconnect", wire));
				await flushMicrotasks();
				expect(badge()).toBe("Applied");
				expect(await Effect.runPromise(mounted.controller.outbox.listPending())).toEqual([]);
				await Effect.runPromise(mounted.controller.outbox.dispatchOnce("reconnect", wire));
				expect(sent).toEqual([pending.requestId]);
			} finally {
				await Effect.runPromise(mounted.dispose());
			}
		});
	});

	test("4. Full route coverage, all 15 Settings screens, desktop modal Settings preservation, and compact hudsonPanelReturn", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);
			const { directory, reachByHost } = makeDirectoryFixture();

			const mounted = await Effect.runPromise(
				mountHudsonApp(container, {
					initialHref: "/t/one",
					rootDocument: doc,
					desktopSettingsModal: true,
					workspace: {
						directory,
						reachByHost,
						activeThreadId: "one",
						threads: {
							one: createThreadViewData({
								threadId: "one",
								title: "Thread One",
								rows: [makeSettledResponseRow(1, "Body of thread one")],
							}),
							two: createThreadViewData({
								threadId: "two",
								title: "Thread Two",
								rows: [makeSettledResponseRow(2, "Body of thread two")],
							}),
						},
						hosts: [
							{
								host: Array.from(directory.hosts.values())[0] as HostRecord,
								reach: "reachable",
								directCarrier: "unix",
								halted: false,
							},
						],
					},
				}),
			);
			await flushMicrotasks();

			for (const route of [
				"/t/one",
				"/h/host_mac/t/two",
				"/needs-you",
				"/today",
				"/archive",
				"/p/proj_default",
				"/chief",
				"/hosts",
				"/h/host_mac",
				"/pair",
				"/welcome",
			]) {
				await Effect.runPromise(mounted.controller.navigate(route));
				await flushMicrotasks();
				expect(Boolean(container.querySelector('[data-slot="hudson-main"]'))).toBe(true);
			}

			await Effect.runPromise(mounted.controller.navigate("/t/one"));
			await flushMicrotasks();
			await Effect.runPromise(
				mounted.controller.openSettings("payments", "sidebar-settings-trigger"),
			);
			await flushMicrotasks();

			expect(Boolean(doc.querySelector('[data-slot="desktop-settings-modal-body"]'))).toBe(true);
			expect(
				container.querySelector('[data-slot="hudson-main"]')?.getAttribute("data-route-pathname"),
			).toBe("/t/one");
			expect(Boolean(doc.querySelector('[data-slot="settings-host-required"]'))).toBe(true);

			for (const slug of SETTINGS_SCREEN_IDS) {
				await Effect.runPromise(mounted.controller.openSettings(slug));
				await flushMicrotasks();
				const screenEl = doc.querySelector(`[data-settings-screen="${slug}"]`);
				expect(screenEl).not.toBeNull();
				expect(screenEl?.getAttribute("data-settings-path")).toBe(
					SETTINGS_SCREEN_REGISTRY[slug].path,
				);
			}

			await Effect.runPromise(mounted.controller.navigate("/t/two"));
			await flushMicrotasks();
			expect(
				container.querySelector('[data-slot="hudson-main"]')?.getAttribute("data-route-pathname"),
			).toBe("/t/two");

			await Effect.runPromise(mounted.controller.back());
			await flushMicrotasks();
			expect(mounted.controller.getState().history.settingsOpen).toBe(true);
			expect(mounted.controller.getState().history.background.parsed.pathname).toBe("/t/one");
			expect(mounted.controller.getState().history.settingsTriggerId).toBe(
				"sidebar-settings-trigger",
			);

			const closeOutcome = await Effect.runPromise(
				mounted.controller.closeSettings((id) => id === "sidebar-settings-trigger"),
			);
			await flushMicrotasks();
			expect(closeOutcome.closed).toBe(true);
			expect(closeOutcome.focusTargetId).toBe("sidebar-settings-trigger");
			expect(mounted.controller.getState().history.current.parsed.pathname).toBe("/t/one");

			await Effect.runPromise(
				mounted.controller.setViewport({
					viewportWidthPx: 390,
					viewportHeightPx: 844,
					mainWidthPx: 390,
					coarsePointer: true,
				}),
			);
			await Effect.runPromise(
				mounted.controller.navigate("/chief?text=SECRET_COMPACT_CAPTURE&keep=1"),
			);
			const beforeLen = mounted.controller.getState().history.entries.length;
			await Effect.runPromise(mounted.controller.openCompactPanel("inspector", "diff"));
			expect(mounted.controller.getState().history.entries.length).toBe(beforeLen + 1);
			const panelReturn =
				mounted.controller.getState().history.current.state.hudsonPanelReturn ?? "";
			expect(panelReturn).toBe("/chief?keep=1");
			expect(panelReturn).not.toContain("SECRET_COMPACT_CAPTURE");

			await Effect.runPromise(mounted.controller.openCompactPanel("inspector", "files"));
			expect(mounted.controller.getState().history.entries.length).toBe(beforeLen + 1);

			await Effect.runPromise(mounted.controller.closeCompactPanel());
			await flushMicrotasks();
			expect(mounted.controller.getState().history.compactPanelOpen).toBe(false);
			expect(mounted.controller.getState().history.current.parsed.pathname).toBe("/chief");

			await Effect.runPromise(mounted.dispose());
		});
	});

	test("thread viewer controls update diff and PDF controllers", async () => {
		await withHappyDomAsync(async (_win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);
			const diff = createDiffViewerController({
				viewerId: "diff-controls",
				fileName: "test.ts",
				before: "old",
				after: "new",
				loadEngine: async () => ({}),
			});
			const pdf = createPdfViewerController({ viewerId: "pdf-controls" });
			const mounted = await Effect.runPromise(
				mountHudsonApp(container, {
					initialHref: "/t/viewer-controls",
					rootDocument: doc,
					workspace: {
						threads: {
							"viewer-controls": createThreadViewData({
								threadId: "viewer-controls",
								title: "Viewer controls",
								rows: [],
								activeViewer: {
									kind: "diff",
									viewerId: diff.viewerId,
									fileName: "test.ts",
									before: "old",
									after: "new",
									mode: "unified",
									controller: diff,
								},
							}),
						},
					},
				}),
			);
			await flushMicrotasks();
			const click = (label: string) => {
				const button = Array.from(container.querySelectorAll("button")).find(
					(item) => item.getAttribute("aria-label") === label || item.textContent?.trim() === label,
				);
				expect(button).toBeDefined();
				button?.click();
			};
			click("Split");
			await flushMicrotasks();
			expect(
				container.querySelector('[data-slot="diff-viewer"]')?.getAttribute("data-diff-mode"),
			).toBe("split");
			expect(diff.mode()).toBe("split");
			click("Unified");
			await flushMicrotasks();
			expect(diff.mode()).toBe("unified");
			mounted.controller.updateWorkspace((prev) => {
				const thread = prev.threads["viewer-controls"];
				if (thread === undefined) return prev;
				return {
					...prev,
					threads: {
						...prev.threads,
						"viewer-controls": {
							...thread,
							activeViewer: {
								kind: "pdf",
								viewerId: pdf.viewerId,
								title: "Document",
								page: 1,
								pageCount: 99,
								zoom: 1,
								controller: pdf,
							},
						},
					},
				};
			});
			await flushMicrotasks();
			expect(
				container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.disabled,
			).toBe(true);
			pdf.setDocument({
				numPages: 3,
				getPage: async () => ({
					getViewport: ({ scale }) => ({ width: 100 * scale, height: 100 * scale }),
					render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
				}),
			});
			await flushMicrotasks();
			expect(pdf.getStats().completedRenders).toBeGreaterThan(0);
			expect(container.querySelector('[data-slot="pdf-page-indicator"]')?.textContent).toBe(
				"1 / 3",
			);
			expect(
				container.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]')?.disabled,
			).toBe(true);
			click("Next page");
			await flushMicrotasks();
			expect(container.querySelector('[data-slot="pdf-page-indicator"]')?.textContent).toBe(
				"2 / 3",
			);
			expect(pdf.getStats().currentPage).toBe(2);
			click("Zoom in");
			await flushMicrotasks();
			expect(pdf.getStats().currentZoom).toBe(1.25);
			click("Next page");
			await flushMicrotasks();
			expect(
				container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.disabled,
			).toBe(true);
			expect(pdf.getResourceStats().disposed).toBe(false);
			await Effect.runPromise(mounted.dispose());
		});
	});

	test("5. Shell-root ConnectedViewerHost continuity: McpAppViewer and TerminalViewer survive dock -> park -> maximise -> sheet -> dock and Settings modal without reload or extra init/dispose", async () => {
		await withHappyDomAsync(async (win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);

			const mounted = await Effect.runPromise(
				mountHudsonApp(container, {
					initialHref: "/t/one",
					rootDocument: doc,
					workspace: {
						threads: {
							one: createThreadViewData({
								threadId: "one",
								title: "Viewer host thread",
								rows: [makeSettledResponseRow(1, "Open terminal and MCP app")],
							}),
						},
					},
				}),
			);
			await flushMicrotasks();

			const mcpCtrl = createMcpAppController({
				viewerId: "mcp_live_1",
				resourceUri: "ui://dashboard/live",
				title: "Live Dashboard",
				sandboxOrigin: "https://sandbox.hudson.local",
				rootDocument: doc,
				targetWindow: win as unknown as globalThis.Window,
				loadBridge: async () => ({}),
			});
			await mcpCtrl.connect();

			let termDisposals = 0;
			const inputListeners: Array<(data: string) => void> = [];
			const fakeXtermBundle: XtermLoaderBundle = {
				createTerminal: () => ({
					open: (el) => {
						el.setAttribute("data-xterm-mounted", "true");
					},
					write: () => {},
					loadAddon: () => {},
					onData: (listener) => {
						inputListeners.push(listener);
						return { dispose: () => {} };
					},
					dispose: () => {
						termDisposals += 1;
					},
				}),
				createFitAddon: () => ({ fit: () => {} }),
				createSearchAddon: () => ({ findNext: () => true }),
				createWebLinksAddon: () => ({}),
				createWebglAddon: () => ({ dispose: () => {} }),
			};
			const termCtrl = createTerminalViewerController({
				viewerId: "term_live_1",
				ptyId: "pty_42",
				rootDocument: doc,
				loadBundle: async () => fakeXtermBundle,
			});
			await termCtrl.init();
			termCtrl.write("hudson$ echo ok\nok\n");

			const receivedInputs: string[] = [];
			termCtrl.onInput((chunk) => receivedInputs.push(chunk));

			mounted.controller.attachMcpApp(mcpCtrl, "Live Dashboard", "dock", {
				top: 40,
				left: 800,
				width: 480,
				height: 500,
			});
			mounted.controller.attachTerminal(termCtrl, "Shell PTY", "dock", {
				top: 560,
				left: 280,
				width: 800,
				height: 240,
			});
			await flushMicrotasks();

			const initialIframe = mcpCtrl.iframe;
			const initialTermEl = termCtrl.element;
			expect(container.contains(initialIframe)).toBe(true);
			expect(container.contains(initialTermEl)).toBe(true);

			for (const placement of ["parked", "maximised", "sheet", "dock"] as const) {
				mounted.controller.setViewerPlacement("mcp_live_1", placement);
				mounted.controller.setViewerPlacement("term_live_1", placement);
				await flushMicrotasks();
				expect(container.contains(initialIframe)).toBe(true);
				expect(container.contains(initialTermEl)).toBe(true);
			}

			await Effect.runPromise(mounted.controller.openSettings("appearance"));
			await flushMicrotasks();
			expect(container.contains(initialIframe)).toBe(true);
			expect(container.contains(initialTermEl)).toBe(true);

			await Effect.runPromise(mounted.controller.closeSettings());
			await flushMicrotasks();

			termCtrl.sendInput("ls -la\n");
			expect(receivedInputs).toEqual(["ls -la\n"]);
			expect(termCtrl.getScrollback()).toContain("hudson$ echo ok");
			expect(termCtrl.getInitCount()).toBe(1);
			expect(termCtrl.getResourceStats().disposeCount).toBe(0);
			expect(mcpCtrl.getStats().handshakeCount).toBe(1);
			expect(mcpCtrl.getStats().disposeCount).toBe(0);

			expect(mounted.controller.closeViewer("mcp_live_1")).toBe(true);
			expect(mounted.controller.closeViewer("term_live_1")).toBe(true);
			await flushMicrotasks();

			expect(mcpCtrl.getStats().disposeCount).toBe(1);
			expect(termCtrl.getResourceStats().disposeCount).toBe(1);
			expect(termDisposals).toBe(1);

			await Effect.runPromise(mounted.dispose());
		});
	});

	test("6. Questionnaire and first-thread draft durable outbox submission and receipt reconciliation survive unmount/reopen", async () => {
		const scope = { accountId: "acct_durable", principalId: "prin_owner" };
		const persistence = await Effect.runPromise(createVolatileClientPersistence());

		const ctrlA = await Effect.runPromise(
			createHudsonAppController({
				scope,
				persistence,
				initialHref: "/new",
			}),
		);

		let qState = createQuestionnaireState({
			hostId: "host_mac",
			threadId: "thr_q1",
			interactionId: "int_q1",
			steps: [
				{
					id: "s1",
					title: "Deploy target",
					fields: [{ id: "env", label: "Environment", kind: "text", required: true }],
				},
			],
		});
		qState = setQuestionnaireAnswer(qState, "env", "production");

		const qCommit = await Effect.runPromise(
			ctrlA.submitQuestionnaire(qState, "intent-questionnaire-1"),
		);
		expect(qCommit.receipt.status).toBe("queued");

		const draftText = "Investigate memory regression in runner";
		const conflictSig = computeDraftConflictSignature({
			revision: 1,
			text: draftText,
			attachments: [],
		});
		await Effect.runPromise(
			persistence.putDraft({
				accountId: scope.accountId,
				principalId: scope.principalId,
				threadKey: "_new_",
				text: draftText,
				revision: 1,
				departureGeneration: 0,
				attachmentsJson: "[]",
				reviewCommentsJson: "[]",
				conflictSignature: conflictSig,
				updatedAt: 1_000,
			}),
		);

		const firstCommit = await Effect.runPromise(
			ctrlA.submitFirstThreadDraft({
				clientIntentId: "intent-first-thread-1",
				hostId: "host_mac",
				localId: "local_1",
				draftThreadKey: "_new_",
				draftRevision: 1,
				expectedConflictSignature: conflictSig,
				payload: { text: draftText },
				foreground: {
					windowId: "win-1",
					routeHref: "/new",
					draftRevision: 1,
				},
			}),
		);
		expect(firstCommit.commit.receipt.status).toBe("queued");

		await Effect.runPromise(ctrlA.dispose());

		const outboxReopened = await Effect.runPromise(createDurableOutbox(scope, persistence));
		await Effect.runPromise(
			outboxReopened.observeReceipt({
				requestId: firstCommit.commit.requestId,
				source: "wire",
				status: "applied",
				createdThreadId: "thr_created_42",
			}),
		);

		const ctrlB = await Effect.runPromise(
			createHudsonAppController({
				scope,
				persistence,
				initialHref: "/new",
			}),
		);
		await Effect.runPromise(
			ctrlB.receipts.setForeground({
				windowId: "win-1",
				routeHref: "/new",
				draftRevision: 1,
			}),
		);

		const qRehydrated = await Effect.runPromise(
			ctrlB.rehydrateReceipts("interaction.answer", qCommit.receipt.targetKey),
		);
		expect(qRehydrated.length).toBe(1);
		expect(qRehydrated[0]?.requestId).toBe(qCommit.requestId);
		expect(qRehydrated[0]?.busy).toBe(true);

		const navDecision = await Effect.runPromise(
			ctrlB.resolveFirstThreadOutcome(
				firstCommit.tracked,
				firstCommit.commit.requestId,
				firstCommit.commit.receipt.targetKey,
			),
		);
		expect(navDecision?.action).toBe("navigate");
		if (navDecision?.action === "navigate") {
			expect(navDecision.href).toBe("/t/thr_created_42");
		}
		expect(ctrlB.getState().history.current.parsed.pathname).toBe("/t/thr_created_42");

		await Effect.runPromise(ctrlB.dispose());
	});

	test("7. M3.34 shared rendered-list accessibility parity across Desktop (1440px), Web (1024px), and Phone (390px)", async () => {
		const { directory, reachByHost } = makeDirectoryFixture();
		const viewports = [
			{
				name: "desktop",
				widthPx: 1440,
				heightPx: 900,
				coarsePointer: false,
				expectedSidebarMode: "reserved-track",
			},
			{
				name: "web",
				widthPx: 1024,
				heightPx: 768,
				coarsePointer: false,
				expectedSidebarMode: "reserved-track",
			},
			{
				name: "phone",
				widthPx: 390,
				heightPx: 844,
				coarsePointer: true,
				expectedSidebarMode: "compact-sheet",
			},
		] as const;

		type CapturedRow = {
			readonly threadId: string;
			readonly ariaLabel: string;
			readonly unread: string;
			readonly pinned: string;
			readonly status: string;
		};
		const captures: Record<string, readonly CapturedRow[]> = {};

		for (const vp of viewports) {
			await withHappyDomAsync(async (_win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/today",
						rootDocument: doc,
						viewportFacts: {
							viewportWidthPx: vp.widthPx,
							viewportHeightPx: vp.heightPx,
							mainWidthPx: vp.widthPx >= 849 ? vp.widthPx - 274 : vp.widthPx,
							coarsePointer: vp.coarsePointer,
							safeAreaTopPx: 0,
							safeAreaBottomPx: 0,
							safeAreaLeftPx: 0,
							safeAreaRightPx: 0,
							keyboardInsetPx: 0,
							reducedMotion: false,
						},
						workspace: {
							directory,
							reachByHost,
						},
					}),
				);
				await flushMicrotasks();

				const shellEl = container.querySelector('[data-slot="hudson-app-shell"]');
				expect(shellEl?.getAttribute("data-sidebar-mode")).toBe(vp.expectedSidebarMode);

				const mainList = container.querySelector(
					'[data-slot="hudson-main"] [data-slot="directory-list"]',
				);
				const rowEls = Array.from(mainList?.querySelectorAll('[data-slot="directory-row"]') ?? []);
				expect(rowEls.length).toBe(3);

				captures[vp.name] = rowEls.map((el) => ({
					threadId: el.getAttribute("data-thread-id") ?? "",
					ariaLabel: el.getAttribute("aria-label") ?? "",
					unread: el.getAttribute("data-unread") ?? "",
					pinned: el.getAttribute("data-pinned") ?? "",
					status: el.getAttribute("data-status") ?? "",
				}));

				if (vp.name === "web") {
					await Effect.runPromise(
						mounted.controller.setViewport({
							viewportWidthPx: 800,
							mainWidthPx: 800,
						}),
					);
					await flushMicrotasks();
					expect(
						container
							.querySelector('[data-slot="hudson-app-shell"]')
							?.getAttribute("data-sidebar-mode"),
					).toBe("overlay");
				}

				await Effect.runPromise(mounted.dispose());
			});
		}

		expect(captures.web).toEqual(captures.desktop);
		expect(captures.phone).toEqual(captures.desktop);
		expect(captures.desktop?.[0]).toMatchObject({
			threadId: "thr_pinned",
			pinned: "true",
			status: "input",
		});
		expect(captures.desktop?.find((r) => r.threadId === "thr_unread")).toMatchObject({
			unread: "true",
			pinned: "false",
			status: "done",
		});
		expect(captures.desktop?.find((r) => r.threadId === "thr_offline")).toMatchObject({
			status: "unreachable",
		});
	});

	test("8. P0 DOM callbacks wire directly to DurableOutbox with strict SSP payloads across /new, /t/:id, questionnaire, thread actions, /pair, /hosts, /needs-you, and /settings", async () => {
		const decodeRecordParams = (method: SspMethodName, payloadJson: string): unknown =>
			Schema.decodeUnknownSync(sspMethodTable[method].params as unknown as Schema.Decoder<unknown>)(
				JSON.parse(payloadJson),
			);

		const findButtonByText = (root: ParentNode, label: string): HTMLButtonElement => {
			const match = Array.from(root.querySelectorAll("button")).find(
				(btn) => btn.textContent?.trim() === label,
			);
			expect(match).toBeDefined();
			return match as HTMLButtonElement;
		};

		await withHappyDomAsync(
			async (win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const scope = { accountId: "acct_p0", principalId: "prin_p0" };
				const persistence = await Effect.runPromise(createVolatileClientPersistence());
				const { directory, reachByHost } = makeDirectoryFixture();

				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						scope,
						persistence,
						initialHref: "/new",
						rootDocument: doc,
						workspace: {
							directory,
							reachByHost,
							activeThreadId: "one",
							threads: {
								one: createThreadViewData({
									threadId: "one",
									hostId: "host_mac",
									title: "Primary thread",
									rows: [makeSettledResponseRow(1, "Initial answer")],
									questionnaire: {
										interactionId: "int_q_live",
										questions: [
											{
												id: "env",
												title: "Target environment",
												kind: "text",
												required: true,
											},
										],
										answers: { env: { text: "staging" } },
										stepIndex: 0,
									},
								}),
							},
							hosts: [
								{
									host: Array.from(directory.hosts.values())[0] as HostRecord,
									reach: "reachable",
									directCarrier: "unix",
									halted: false,
								},
							],
						},
					}),
				);
				await flushMicrotasks();

				try {
					const readOutbox = () => Effect.runPromise(persistence.listOutbox(scope));
					const settle = async () => {
						await Effect.runPromise(mounted.controller.whenIdle());
						await flushMicrotasks();
					};

					const newTextarea = container.querySelector(
						'[data-slot="composer-textarea"]',
					) as HTMLTextAreaElement | null;
					expect(newTextarea).not.toBeNull();
					if (newTextarea !== null) {
						newTextarea.value = "Create my first real thread";
						newTextarea.dispatchEvent(
							new win.Event("input", { bubbles: true }) as unknown as Event,
						);
					}
					await settle();
					container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.click();
					await settle();

					let records = await readOutbox();
					const createRecord = records.find((r) => r.operationKind === "thread.create");
					expect(createRecord).toBeDefined();
					if (createRecord !== undefined) {
						decodeRecordParams("thread.create", createRecord.payloadJson);
					}

					await Effect.runPromise(mounted.controller.navigate("/t/one"));
					await settle();

					const threadTextarea = container.querySelector(
						'[data-slot="composer-textarea"]',
					) as HTMLTextAreaElement | null;
					expect(threadTextarea).not.toBeNull();
					if (threadTextarea !== null) {
						threadTextarea.value = "Follow up on the build";
						threadTextarea.dispatchEvent(
							new win.Event("input", { bubbles: true }) as unknown as Event,
						);
					}
					await settle();
					container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.click();
					await settle();

					records = await readOutbox();
					const submitRecord = records.find((r) => r.operationKind === "thread.message");
					expect(submitRecord).toBeDefined();
					if (submitRecord !== undefined) {
						decodeRecordParams("thread.submit", submitRecord.payloadJson);
					}

					const beforeQCount = records.length;
					findButtonByText(container, "Submit").click();
					await settle();

					records = await readOutbox();
					expect(records.length).toBeGreaterThan(beforeQCount);
					const qRecord = records
						.slice(beforeQCount)
						.find((r) => r.operationKind === "interaction.answer");
					expect(qRecord).toBeDefined();
					if (qRecord !== undefined) {
						decodeRecordParams("interaction.answer", qRecord.payloadJson);
					}

					const threadActionMethodMap: ReadonlyArray<readonly [string, SspMethodName, boolean]> = [
						["Regenerate", "thread.rewind", true],
						["Rewind", "thread.rewind", true],
						["Fork", "thread.fork", false],
						["Interrupt", "thread.interrupt", false],
						["Continue", "thread.continue", false],
					];
					for (const [label, method, confirms] of threadActionMethodMap) {
						mounted.controller.updateWorkspace((prev) => {
							const thread = prev.threads.one;
							if (thread === undefined) return prev;
							const rows = thread.rows.map((row) =>
								row.kind === "response"
									? label === "Continue"
										? {
												...row,
												stop: { kind: "error" as const, text: "Stopped", canContinue: true },
											}
										: (({ stop: _stop, ...rest }) => rest)(row)
									: row,
							);
							return {
								...prev,
								threads: {
									...prev.threads,
									one: { ...thread, running: label === "Interrupt", rows },
								},
							};
						});
						await settle();
						const beforeCount = (await readOutbox()).length;
						findButtonByText(container, label).click();
						await settle();
						if (confirms) {
							expect((await readOutbox()).length).toBe(beforeCount);
							findButtonByText(container, "Confirm").click();
							await settle();
						}
						const after = await readOutbox();
						expect(after.length).toBe(beforeCount + 1);
						const latest = after[after.length - 1];
						expect(latest).toBeDefined();
						if (latest !== undefined) {
							decodeRecordParams(method, latest.payloadJson);
						}
					}

					await Effect.runPromise(mounted.controller.navigate("/pair"));
					await settle();
					const pairInput = container.querySelector(
						'[data-slot="pair-screen"] input',
					) as HTMLInputElement | null;
					expect(pairInput).not.toBeNull();
					const countBeforeBadPair = (await readOutbox()).length;
					if (pairInput !== null) {
						pairInput.value = "123";
						pairInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
					}
					await settle();
					findButtonByText(container, "Open room").click();
					await settle();
					expect(Boolean(container.querySelector('[data-slot="pair-error"]'))).toBe(true);
					expect((await readOutbox()).length).toBe(countBeforeBadPair);
					if (pairInput !== null) {
						pairInput.value = "https://studio.example/t/thr_1#room=nonce";
						pairInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
					}
					await settle();
					expect(
						container.querySelector('[data-slot="pair-screen"]')?.getAttribute("data-link-valid"),
					).toBe("true");

					await Effect.runPromise(mounted.controller.navigate("/hosts"));
					await settle();
					const countBeforeHalt = (await readOutbox()).length;
					findButtonByText(container, "Halt").click();
					await settle();
					records = await readOutbox();
					expect(records.length).toBe(countBeforeHalt + 1);
					const haltRecord = records[records.length - 1];
					if (haltRecord !== undefined) {
						decodeRecordParams("control.halt", haltRecord.payloadJson);
					}

					expect(container.textContent).not.toContain("Adopt");

					await Effect.runPromise(mounted.controller.openSettings("appearance"));
					await settle();
					const countBeforeSettingsSave = (await readOutbox()).length;
					findButtonByText(doc.body, "115%").click();
					await settle();
					doc.querySelector<HTMLButtonElement>('[data-settings-save="appearance"]')?.click();
					await settle();
					expect(mounted.controller.getState().workspace.settings).toMatchObject({
						textSize: 18,
						fontScale: 1.15,
						lastSavedScreen: "appearance",
						lastReceiptStatus: "applied",
					});
					expect((await readOutbox()).length).toBe(countBeforeSettingsSave);
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/new", width: 1440, height: 900 },
		);
	});

	test("9. P1-1 & P1-2: real window.history + popstate sync, Escape focus restoration, and full sensitive query param stripping", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);

				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/t/one",
						rootDocument: doc,
						desktopSettingsModal: true,
						workspace: {
							activeThreadId: "one",
							threads: {
								one: createThreadViewData({
									threadId: "one",
									title: "Thread One",
									rows: [makeSettledResponseRow(1, "Body One")],
								}),
								two: createThreadViewData({
									threadId: "two",
									title: "Thread Two",
									rows: [makeSettledResponseRow(2, "Body Two")],
								}),
							},
						},
					}),
				);
				try {
					await flushMicrotasks();

					const triggerBtn = doc.getElementById(
						"sidebar-settings-trigger",
					) as HTMLButtonElement | null;
					expect(triggerBtn).not.toBeNull();
					triggerBtn?.focus();
					triggerBtn?.click();
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();

					expect(win.location.pathname).toBe("/settings/general");
					expect(mounted.controller.getState().history.settingsOpen).toBe(true);
					expect(mounted.controller.getState().history.background.parsed.pathname).toBe("/t/one");

					await Effect.runPromise(mounted.controller.navigate("/t/two"));
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();
					expect(win.location.pathname).toBe("/t/two");
					expect(mounted.controller.getState().history.settingsOpen).toBe(false);

					win.history.back();
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();

					expect(win.location.pathname).toBe("/settings/general");
					expect(mounted.controller.getState().history.settingsOpen).toBe(true);
					expect(mounted.controller.getState().history.background.parsed.pathname).toBe("/t/one");
					expect(Boolean(doc.querySelector('[data-slot="desktop-settings-modal-body"]'))).toBe(
						true,
					);

					doc.dispatchEvent(
						new win.KeyboardEvent("keydown", {
							key: "Escape",
							bubbles: true,
							cancelable: true,
						}) as unknown as Event,
					);
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();

					expect(mounted.controller.getState().history.settingsOpen).toBe(false);
					expect(mounted.controller.getState().history.current.parsed.pathname).toBe("/t/one");
					expect(win.location.pathname).toBe("/t/one");
					expect(doc.activeElement?.id).toBe("sidebar-settings-trigger");

					await Effect.runPromise(
						mounted.controller.setViewport({
							viewportWidthPx: 390,
							viewportHeightPx: 844,
							mainWidthPx: 390,
							coarsePointer: true,
						}),
					);
					await Effect.runPromise(
						mounted.controller.navigate(
							"/chief?text=PLANTED-SHARE&access_token=PLANTED-TOKEN&api_key=PLANTED-KEY&session_id=PLANTED-SESS&filter=open",
						),
					);
					await Effect.runPromise(mounted.controller.openCompactPanel("inspector", "diff"));
					await flushMicrotasks();

					const returnHref =
						mounted.controller.getState().history.current.state.hudsonPanelReturn ?? "";
					expect(returnHref).toBe("/chief?filter=open");

					const serializedBrowserState = JSON.stringify(win.history.state);
					const serializedSanitized = JSON.stringify(mounted.controller.getSanitizedHistoryState());
					for (const secret of ["PLANTED-SHARE", "PLANTED-TOKEN", "PLANTED-KEY", "PLANTED-SESS"]) {
						expect(returnHref).not.toContain(secret);
						expect(serializedBrowserState).not.toContain(secret);
						expect(serializedSanitized).not.toContain(secret);
					}

					await Effect.runPromise(mounted.controller.closeCompactPanel());
					await flushMicrotasks();
					expect(mounted.controller.getState().history.compactPanelOpen).toBe(false);
					expect(win.location.pathname).toBe("/chief");
					expect(JSON.stringify(win.history.state)).not.toContain("PLANTED-TOKEN");
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/t/one", width: 1440, height: 900 },
		);
	});

	test("10. P1-3: inline-to-dock MCP App & Terminal continuity via shell-root ConnectedViewerHost (1 load, 1 init, 0 reparents, 1 dispose on close)", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);

				const mcpCtrl = createMcpAppController({
					viewerId: "mcp_inline_1",
					resourceUri: "ui://dashboard/inline",
					title: "Inline Dashboard",
					sandboxOrigin: "https://sandbox.hudson.local",
					rootDocument: doc,
					targetWindow: win as unknown as globalThis.Window,
					loadBridge: async () => ({}),
				});

				let termDisposals = 0;
				const fakeXtermBundle: XtermLoaderBundle = {
					createTerminal: () => ({
						open: (el) => {
							el.setAttribute("data-xterm-mounted", "true");
						},
						write: () => {},
						loadAddon: () => {},
						onData: () => ({ dispose: () => {} }),
						dispose: () => {
							termDisposals += 1;
						},
					}),
					createFitAddon: () => ({ fit: () => {} }),
					createSearchAddon: () => ({ findNext: () => true }),
					createWebLinksAddon: () => ({}),
					createWebglAddon: () => ({ dispose: () => {} }),
				};
				const termCtrl = createTerminalViewerController({
					viewerId: "term_inline_1",
					ptyId: "pty_inline",
					rootDocument: doc,
					loadBundle: async () => fakeXtermBundle,
				});

				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/t/one",
						rootDocument: doc,
						workspace: {
							activeThreadId: "one",
							threads: {
								one: createThreadViewData({
									threadId: "one",
									title: "Inline viewer continuity",
									rows: [makeSettledResponseRow(1, "Inline viewer anchor")],
									activeViewer: {
										kind: "mcp-app",
										viewerId: "mcp_inline_1",
										title: "Inline Dashboard",
										server: "dashboard-mcp",
										controller: mcpCtrl,
									},
								}),
								two: createThreadViewData({
									threadId: "two",
									title: "Inline terminal continuity",
									rows: [makeSettledResponseRow(2, "Inline terminal anchor")],
									activeViewer: {
										kind: "terminal",
										viewerId: "term_inline_1",
										title: "Inline Terminal",
										ptyId: "pty_inline",
										controller: termCtrl,
									},
								}),
							},
						},
					}),
				);
				await Effect.runPromise(mounted.controller.whenIdle());
				await flushMicrotasks();

				expect(Boolean(container.querySelector('[data-slot="mcp-app-inline-anchor"]'))).toBe(true);
				expect(Boolean(container.querySelector('[data-slot="inline-viewer-slot-anchor"]'))).toBe(
					true,
				);

				const initialIframe = mcpCtrl.iframe;
				const initialIframeParent = initialIframe.parentElement;
				const initialTermEl = termCtrl.element;
				const initialTermParent = initialTermEl.parentElement;

				expect(initialIframeParent).not.toBeNull();
				expect(initialTermParent).not.toBeNull();
				expect(container.contains(initialIframe)).toBe(true);
				expect(container.contains(initialTermEl)).toBe(true);
				expect(
					container.querySelector('[data-slot="thread-inline-viewer"]')?.contains(initialIframe),
				).toBe(false);

				for (const placement of [
					"dock",
					"parked",
					"maximised",
					"sheet",
					"dock",
					"inline",
				] as const) {
					mounted.controller.setViewerPlacement("mcp_inline_1", placement);
					mounted.controller.setViewerPlacement("term_inline_1", placement);
					await flushMicrotasks();
					expect(mcpCtrl.iframe).toBe(initialIframe);
					expect(mcpCtrl.iframe.parentElement).toBe(initialIframeParent);
					expect(termCtrl.element).toBe(initialTermEl);
					expect(termCtrl.element.parentElement).toBe(initialTermParent);
				}

				await Effect.runPromise(mounted.controller.openSettings("appearance"));
				await flushMicrotasks();
				await Effect.runPromise(mounted.controller.closeSettings());
				await flushMicrotasks();

				expect(mcpCtrl.getStats().handshakeCount).toBe(1);
				expect(mcpCtrl.getStats().disposeCount).toBe(0);
				expect(termCtrl.getInitCount()).toBe(1);
				expect(termCtrl.getResourceStats().disposeCount).toBe(0);

				expect(mounted.controller.closeViewer("mcp_inline_1")).toBe(true);
				expect(mounted.controller.closeViewer("term_inline_1")).toBe(true);
				await flushMicrotasks();

				expect(mcpCtrl.getStats().disposeCount).toBe(1);
				expect(termCtrl.getResourceStats().disposeCount).toBe(1);
				expect(termDisposals).toBe(1);

				await Effect.runPromise(mounted.dispose());
			},
			{ url: "https://hudson.local/t/one", width: 1440, height: 900 },
		);
	});

	test("11. P1-4: live right-side tool_result & hudson.run_end settlement automatically updates affected rows with zero re-renders on unaffected settled rows", async () => {
		await withHappyDomAsync(
			async (_win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const instrumentation = createRowRenderInstrumentation();
				const projection = await Effect.runPromise(
					createLiveThreadProjection({ threadId: "thr_live_proj" }),
				);

				const initialEntries: readonly TranscriptEntry[] = [
					{
						entryId: 1,
						createdAt: 1_700_000_000_001,
						kind: "user",
						text: "Run the unit suite",
					},
					{
						entryId: 2,
						createdAt: 1_700_000_000_002,
						kind: "tool_call",
						callId: "tc-build-1",
						toolName: "shell",
						input: { cmd: "bun test" },
						openerEntryId: 1,
					},
					{
						entryId: 3,
						createdAt: 1_700_000_000_003,
						kind: "assistant",
						streaming: true,
						text: "Running tests now…",
						openerEntryId: 1,
					},
				];
				await Effect.runPromise(projection.ingest(initialEntries));

				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/t/thr_live_proj",
						rootDocument: doc,
						instrumentation,
						threadProjections: { thr_live_proj: projection },
						workspace: {
							activeThreadId: "thr_live_proj",
							threads: {
								thr_live_proj: createThreadViewData({
									threadId: "thr_live_proj",
									title: "Live projection thread",
									rows: [],
									running: true,
									scrollerMode: "standard",
								}),
							},
						},
					}),
				);
				await flushMicrotasks();

				const initialRows =
					mounted.controller.getState().workspace.threads.thr_live_proj?.rows ?? [];
				expect(initialRows.length).toBe(3);
				const userKey = initialRows[0]?.key ?? "";
				const toolKey = initialRows[1]?.key ?? "";
				const respKey = initialRows[2]?.key ?? "";
				expect(instrumentation.getRowViewCount(userKey)).toBe(1);
				expect(instrumentation.getRowViewCount(toolKey)).toBe(1);
				expect(instrumentation.getRowViewCount(respKey)).toBe(1);

				await Effect.runPromise(
					projection.ingest([
						{
							entryId: 4,
							createdAt: 1_700_000_000_004,
							kind: "tool_result",
							callId: "tc-build-1",
							ok: true,
							summary: "ALL-42-SPECS-GREEN",
							output: "ALL-42-SPECS-GREEN",
						},
						{
							entryId: 5,
							createdAt: 1_700_000_000_005,
							kind: "hudson.run_end",
							openerEntryId: 1,
							outcome: "answered",
							filesChanged: 2,
						},
					]),
				);
				await flushMicrotasks();

				expect(instrumentation.getRowViewCount(userKey)).toBe(1);
				expect(instrumentation.getRowViewCount(toolKey)).toBe(2);
				expect(instrumentation.getRowViewCount(respKey)).toBe(2);
				expect(container.textContent).toContain("ALL-42-SPECS-GREEN");

				const updatedRows =
					mounted.controller.getState().workspace.threads.thr_live_proj?.rows ?? [];
				const updatedResp = updatedRows.find((r) => r.key === respKey);
				expect(updatedResp?.kind === "response" && updatedResp.streaming).toBe(false);

				await Effect.runPromise(mounted.dispose());
			},
			{ url: "https://hudson.local/t/thr_live_proj", width: 1440, height: 900 },
		);
	});

	test("12. P1-5: all 15 Settings screens render interactive controls", async () => {
		await withHappyDomAsync(
			async (_win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);

				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/needs-you",
						rootDocument: doc,
						desktopSettingsModal: true,
						workspace: {},
					}),
				);
				await flushMicrotasks();

				for (const slug of SETTINGS_SCREEN_IDS) {
					await Effect.runPromise(mounted.controller.openSettings(slug));
					await flushMicrotasks();
					const content = doc.querySelector('[data-slot="settings-content"]');
					expect(content).not.toBeNull();
					const interactiveCount =
						content?.querySelectorAll('button, input, textarea, select, [role="switch"]').length ??
						0;
					const hostRequired = content?.querySelector('[data-slot="settings-host-required"]');
					if (
						["general", "appearance", "notifications", "keyboard", "tools", "privacy"].includes(
							slug,
						)
					)
						expect(interactiveCount).toBeGreaterThan(0);
					else expect(hostRequired).not.toBeNull();
				}

				await Effect.runPromise(mounted.controller.closeSettings());
				await flushMicrotasks();

				await Effect.runPromise(mounted.dispose());
			},
			{ url: "https://hudson.local/needs-you", width: 1440, height: 900 },
		);
	});

	test("13. P1-6 & P2: live viewport detection on fresh 390px mount and resize, sidebar keyboard resize synchronizes shell grid track, and malformed host routes do not throw", async () => {
		await withHappyDomAsync(
			async (_win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);

				const mountedCompact = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/today",
						rootDocument: doc,
					}),
				);
				await flushMicrotasks();

				const shellEl = container.querySelector('[data-slot="hudson-app-shell"]');
				expect(shellEl?.getAttribute("data-width-class")).toBe("compact");
				expect(shellEl?.getAttribute("data-sidebar-mode")).toBe("compact-sheet");

				await Effect.runPromise(mountedCompact.dispose());
			},
			{ url: "https://hudson.local/today", width: 390, height: 844 },
		);

		await withHappyDomAsync(
			async (win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);

				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/today",
						rootDocument: doc,
					}),
				);
				await flushMicrotasks();

				const shellEl = container.querySelector(
					'[data-slot="hudson-app-shell"]',
				) as HTMLElement | null;
				expect(shellEl?.getAttribute("data-width-class")).toBe("wide");
				expect(shellEl?.style.gridTemplateColumns).toBe("274px minmax(0, 1fr)");

				const resizeHandle = container.querySelector(
					'[data-slot="sidebar-resize-handle"]',
				) as HTMLElement | null;
				expect(resizeHandle).not.toBeNull();
				resizeHandle?.dispatchEvent(
					new win.KeyboardEvent("keydown", {
						key: "ArrowRight",
						bubbles: true,
						cancelable: true,
					}) as unknown as Event,
				);
				await flushMicrotasks();
				expect(mounted.controller.getState().sidebarState.renderedWidthPx).toBe(290);
				expect(shellEl?.getAttribute("data-sidebar-track-px")).toBe("290");
				expect(shellEl?.style.gridTemplateColumns).toBe("290px minmax(0, 1fr)");

				win.happyDOM.setInnerWidth(390);
				win.happyDOM.setInnerHeight(844);
				win.dispatchEvent(new win.Event("resize"));
				await flushMicrotasks();
				expect(shellEl?.getAttribute("data-width-class")).toBe("compact");
				expect(shellEl?.getAttribute("data-sidebar-mode")).toBe("compact-sheet");

				await Effect.runPromise(mounted.controller.navigate("/h/%"));
				await flushMicrotasks();
				expect(Boolean(container.querySelector('[data-slot="hudson-main"]'))).toBe(true);

				await Effect.runPromise(mounted.controller.navigate("/h/%/t/one"));
				await flushMicrotasks();
				expect(Boolean(container.querySelector('[data-slot="hudson-main"]'))).toBe(true);

				await Effect.runPromise(mounted.dispose());
			},
			{ url: "https://hudson.local/today", width: 1440, height: 900 },
		);
	});

	test("14. P0-1: sequential controllers over the same SQLite DB generate distinct restart-safe clientIntentIds and distinct outbox rows", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hudson-app-p0-1-"));
		const dbPath = join(dir, "client.sqlite");
		const scope = { accountId: "acct_restart", principalId: "prin_owner" };

		try {
			const firstResult = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const persistence = yield* createSqliteClientPersistence(dbPath);
						const ctrl = yield* createHudsonAppController({
							scope,
							persistence,
							initialHref: "/t/one",
							workspace: {
								activeThreadId: "one",
								threads: {
									one: createThreadViewData({
										threadId: "one",
										hostId: "host_mac",
										title: "Restart safety",
										rows: [makeSettledResponseRow(1, "Baseline")],
										composerDraft: "First process message",
									}),
								},
							},
						});
						const commit = yield* ctrl.submitComposer("one", "steer");
						const rows = yield* persistence.listOutbox(scope);
						yield* ctrl.dispose();
						return { commit, rows };
					}),
				),
			);

			expect(firstResult.commit).not.toBeNull();
			expect(firstResult.commit?.deduplicated).toBe(false);
			expect(firstResult.rows).toHaveLength(1);

			const secondResult = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const persistence = yield* createSqliteClientPersistence(dbPath);
						const ctrl = yield* createHudsonAppController({
							scope,
							persistence,
							initialHref: "/t/one",
							workspace: {
								activeThreadId: "one",
								threads: {
									one: createThreadViewData({
										threadId: "one",
										hostId: "host_mac",
										title: "Restart safety",
										rows: [makeSettledResponseRow(1, "Baseline")],
										composerDraft: "Second process message",
									}),
								},
							},
						});
						const commit = yield* ctrl.submitComposer("one", "steer");
						const rows = yield* persistence.listOutbox(scope);
						yield* ctrl.dispose();
						return { commit, rows };
					}),
				),
			);

			expect(secondResult.commit).not.toBeNull();
			expect(secondResult.commit?.deduplicated).toBe(false);
			expect(secondResult.commit?.requestId).not.toBe(firstResult.commit?.requestId);
			expect(secondResult.rows).toHaveLength(2);
			const payloads = secondResult.rows.map(
				(r) =>
					JSON.parse(r.payloadJson) as {
						readonly content?: readonly { readonly text?: string }[];
					},
			);
			expect(payloads.map((p) => p.content?.[0]?.text)).toEqual([
				"First process message",
				"Second process message",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("15. P0-2: default browser persistence uses IndexedDB (hudson-user) and recovers queued thread.submit across destroy and reopen", async () => {
		const { factory: fakeIdbFactory, openedDbNames } = createMemoryIndexedDb();

		const globalRecord = globalThis as unknown as Record<string, unknown>;
		const prevIndexedDb = globalRecord.indexedDB;
		globalRecord.indexedDB = fakeIdbFactory;

		try {
			const scope = { accountId: "acct_idb_default", principalId: "prin_owner" };

			await withHappyDomAsync(async (win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						scope,
						initialHref: "/t/one",
						rootDocument: doc,
						workspace: {
							activeThreadId: "one",
							threads: {
								one: createThreadViewData({
									threadId: "one",
									hostId: "host_mac",
									title: "Browser IDB thread",
									rows: [makeSettledResponseRow(1, "Ready")],
								}),
							},
						},
					}),
				);
				await flushMicrotasks();

				expect(mounted.controller.persistence.mode).toBe("indexeddb");
				expect(openedDbNames).toContain(HUDSON_USER_IDB_NAME);

				const textarea = container.querySelector(
					'[data-slot="composer-textarea"]',
				) as HTMLTextAreaElement | null;
				expect(textarea).not.toBeNull();
				if (textarea !== null) {
					textarea.value = "Persist this across browser reload";
					textarea.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
				}
				await Effect.runPromise(mounted.controller.whenIdle());
				await flushMicrotasks();

				const sendBtn = Array.from(container.querySelectorAll("button")).find(
					(btn) => btn.getAttribute("aria-label") === "Send message",
				);
				expect(sendBtn).toBeDefined();
				sendBtn?.click();
				await Effect.runPromise(mounted.controller.whenIdle());
				await flushMicrotasks();

				await Effect.runPromise(mounted.dispose());
			});

			const reopened = await Effect.runPromise(
				createHudsonAppController({
					scope,
					initialHref: "/t/one",
				}),
			);
			try {
				expect(reopened.persistence.mode).toBe("indexeddb");
				const recovered = await Effect.runPromise(reopened.persistence.listOutbox(scope));
				expect(recovered).toHaveLength(1);
				expect(recovered[0]?.operationKind).toBe("thread.message");
				expect(recovered[0]?.status).toBe("queued");
				const parsed = JSON.parse(recovered[0]?.payloadJson ?? "{}") as {
					readonly content?: readonly { readonly text?: string }[];
				};
				expect(parsed.content?.[0]?.text).toBe("Persist this across browser reload");
			} finally {
				await Effect.runPromise(reopened.dispose());
			}

			const volatileOptOut = await Effect.runPromise(
				createHudsonAppController({
					scope,
					persistenceMode: "volatile",
				}),
			);
			try {
				expect(volatileOptOut.persistence.mode).toBe("volatile");
			} finally {
				await Effect.runPromise(volatileOptOut.dispose());
			}
		} finally {
			globalRecord.indexedDB = prevIndexedDb;
		}
	});

	test("16. P0-3: /pair SSR redacts the room link completely until client boot, then renders cleanly post-hydration", async () => {
		const syntheticPairingCode = "https://studio.example/t/thr_1#room=SECRETNONCE";
		const pairSsr = await Effect.runPromise(
			renderHudsonAppSsr({
				initialHref: "/pair",
				workspace: {
					pair: { link: syntheticPairingCode },
				},
			}),
		);
		expect(pairSsr.failures).toHaveLength(0);
		expect(pairSsr.html).toContain('data-b1-placeholder="true"');
		expect(pairSsr.html).not.toContain(syntheticPairingCode);
		expect(pairSsr.serializedState).not.toContain(syntheticPairingCode);

		const pairAudit = auditSsrAndHistoryLeakage(
			`${pairSsr.html}\n${pairSsr.serializedState}`,
			pairSsr.historyState,
			[syntheticPairingCode],
		);
		expect(pairAudit.clean).toBe(true);
		expect(pairAudit.findings).toHaveLength(0);

		const settingsSsr = await Effect.runPromise(
			renderHudsonAppSsr({
				initialHref: "/settings/general",
				workspace: {
					settings: {
						activeScreen: "general",
						toolSecretName: "SECRET-LANG-TOKEN",
						accountId: "acct_secret",
					},
				},
			}),
		);
		expect(settingsSsr.html).toContain('data-b1-placeholder="true"');
		expect(settingsSsr.html).not.toContain("SECRET-LANG-TOKEN");

		await withHappyDomAsync(async (_win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);
			const ctrl = await Effect.runPromise(
				createHudsonAppController({
					initialHref: "/pair",
					ssrMode: true,
					rootDocument: doc,
					workspace: {
						pair: { link: syntheticPairingCode },
					},
				}),
			);
			const mounted = await Effect.runPromise(mountHudsonApp(container, { controller: ctrl }));
			await flushMicrotasks();

			expect(container.innerHTML).toContain('data-b1-placeholder="true"');
			expect(container.innerHTML).not.toContain(syntheticPairingCode);
			const ssrInput = container.querySelector(
				'[data-slot="pair-screen"] input',
			) as HTMLInputElement | null;
			expect(ssrInput?.value).toBe("");

			await Effect.runPromise(ctrl.hydrateClient());
			await flushMicrotasks();

			const hydratedInput = container.querySelector(
				'[data-slot="pair-screen"] input',
			) as HTMLInputElement | null;
			expect(hydratedInput?.value).toBe(syntheticPairingCode);
			expect(
				container.querySelector('[data-slot="pair-screen"]')?.getAttribute("data-link-valid"),
			).toBe("true");

			await Effect.runPromise(mounted.dispose());
			await Effect.runPromise(ctrl.dispose());
		});
	});

	test("17. P0-4: clicking Send on /new queues clean thread.create + dependent thread.submit and rekeys thread.submit onto createdThreadId", async () => {
		const userFirstPrompt = "Draft the Q4 architecture review and verify all invariants";
		const scope = { accountId: "acct_new_delivery", principalId: "prin_owner" };
		const persistence = await Effect.runPromise(createVolatileClientPersistence());

		await withHappyDomAsync(
			async (win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						scope,
						persistence,
						initialHref: "/new",
						rootDocument: doc,
					}),
				);
				try {
					await flushMicrotasks();
					const textarea = container.querySelector(
						'[data-slot="composer-textarea"]',
					) as HTMLTextAreaElement | null;
					expect(textarea).not.toBeNull();
					if (textarea !== null) {
						textarea.value = userFirstPrompt;
						textarea.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
					}
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();

					const sendBtn = Array.from(container.querySelectorAll("button")).find(
						(btn) => btn.getAttribute("aria-label") === "Send message",
					);
					expect(sendBtn).toBeDefined();
					sendBtn?.click();
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();

					const queued = await Effect.runPromise(persistence.listOutbox(scope));
					expect(queued).toHaveLength(2);

					const createRec = queued[0];
					const submitRec = queued[1];
					expect(createRec?.operationKind).toBe("thread.create");
					expect(submitRec?.operationKind).toBe("thread.message");
					expect(createRec?.threadId).toBeNull();
					expect(submitRec?.threadId).toBeNull();
					expect(createRec?.localId).not.toBeNull();
					expect(submitRec?.localId).toBe(createRec?.localId);
					expect(submitRec?.threadKey).toBe(createRec?.threadKey);

					const decodedCreate = Schema.decodeUnknownSync(
						sspMethodTable["thread.create"].params as unknown as Schema.Decoder<unknown>,
					)(JSON.parse(createRec?.payloadJson ?? "{}")) as {
						readonly agent?: { readonly instructions?: string };
					};
					expect(decodedCreate.agent?.instructions).toBeUndefined();

					const decodedSubmit = Schema.decodeUnknownSync(
						sspMethodTable["thread.submit"].params as unknown as Schema.Decoder<unknown>,
					)(JSON.parse(submitRec?.payloadJson ?? "{}")) as {
						readonly content: readonly { readonly type: string; readonly text?: string }[];
					};
					expect(decodedSubmit.content).toEqual([{ type: "text", text: userFirstPrompt }]);

					const createdThreadId = "thr_01JCREATED0000000000000001";
					const delivered: Array<{
						readonly operationKind: string;
						readonly threadId: string | null;
						readonly text?: string;
					}> = [];
					const dispatch = await Effect.runPromise(
						mounted.controller.outbox.dispatchOnce("win-new-1", {
							reconcile: () => Effect.succeed({ kind: "absent" }),
							send: (rec) => {
								if (rec.operationKind === "thread.create") {
									delivered.push({ operationKind: rec.operationKind, threadId: rec.threadId });
									return Effect.succeed({ kind: "applied", createdThreadId });
								}
								const parsed = JSON.parse(rec.payloadJson) as {
									readonly content?: readonly { readonly text?: string }[];
								};
								const firstText = parsed.content?.[0]?.text;
								delivered.push({
									operationKind: rec.operationKind,
									threadId: rec.threadId,
									...(firstText !== undefined ? { text: firstText } : {}),
								});
								return Effect.succeed({ kind: "applied" });
							},
						}),
					);
					expect(dispatch.applied).toBe(2);
					expect(delivered).toEqual([
						{ operationKind: "thread.create", threadId: null },
						{
							operationKind: "thread.message",
							threadId: createdThreadId,
							text: userFirstPrompt,
						},
					]);

					const rekeyedSubmit = await Effect.runPromise(
						persistence.getOutbox(scope, submitRec?.requestId ?? ""),
					);
					expect(rekeyedSubmit?.threadId).toBe(createdThreadId);
					expect(rekeyedSubmit?.threadKey).toBe(`thr:${createdThreadId}`);
					expect(rekeyedSubmit?.status).toBe("applied");
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/new", width: 1440, height: 900 },
		);
	});

	test("18. P0-5: Rewind asks for confirmation and anchors on the user entry that opened the selected turn", async () => {
		const scope = { accountId: "acct_rewind_entry", principalId: "prin_owner" };
		const persistence = await Effect.runPromise(createVolatileClientPersistence());

		await withHappyDomAsync(
			async (_win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						scope,
						persistence,
						initialHref: "/t/thr_rewind",
						rootDocument: doc,
						workspace: {
							activeThreadId: "thr_rewind",
							threads: {
								thr_rewind: createThreadViewData({
									threadId: "thr_rewind",
									hostId: "host_mac",
									title: "Rewind target entry",
									rows: [
										makeOpenerRow(70, "Question at entry 70"),
										makeSettledResponseRow(71, "Single rendered row at entry 71"),
									],
								}),
							},
						},
					}),
				);
				try {
					await flushMicrotasks();
					const rewindBtn = Array.from(container.querySelectorAll("button")).find(
						(btn) => btn.textContent?.trim() === "Rewind",
					);
					expect(rewindBtn).toBeDefined();
					rewindBtn?.click();
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();
					expect(await Effect.runPromise(persistence.listOutbox(scope))).toHaveLength(0);
					Array.from(container.querySelectorAll("button"))
						.find((btn) => btn.textContent?.trim() === "Confirm")
						?.click();
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();

					const rows = await Effect.runPromise(persistence.listOutbox(scope));
					expect(rows).toHaveLength(1);
					const decodedRewind = Schema.decodeUnknownSync(
						sspMethodTable["thread.rewind"].params as unknown as Schema.Decoder<unknown>,
					)(JSON.parse(rows[0]?.payloadJson ?? "{}")) as { readonly toEntryId: number };
					expect(decodedRewind.toEntryId).toBe(70);

					mounted.controller.updateWorkspace((prev) => {
						const existing = prev.threads.thr_rewind;
						if (existing === undefined) return prev;
						return {
							...prev,
							threads: {
								...prev.threads,
								thr_rewind: {
									...existing,
									rows: [
										makeOpenerRow(49, "Entry 49"),
										makeSettledResponseRow(50, "Entry 50"),
										makeOpenerRow(63, "Entry 63"),
										makeSettledResponseRow(64, "Entry 64"),
										makeOpenerRow(89, "Entry 89"),
										makeSettledResponseRow(90, "Entry 90"),
									],
									selectedRowKey: "row-64",
								},
							},
						};
					});
					await flushMicrotasks();

					await Effect.runPromise(
						mounted.controller.runThreadAction("thr_rewind", "rewind", { confirmed: true }),
					);
					const afterSelected = await Effect.runPromise(persistence.listOutbox(scope));
					expect(afterSelected).toHaveLength(2);
					const decodedSelectedRewind = Schema.decodeUnknownSync(
						sspMethodTable["thread.rewind"].params as unknown as Schema.Decoder<unknown>,
					)(JSON.parse(afterSelected[1]?.payloadJson ?? "{}")) as { readonly toEntryId: number };
					expect(decodedSelectedRewind.toEntryId).toBe(63);
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/t/thr_rewind", width: 1440, height: 900 },
		);
	});

	test("19. P1-1: live transcript projection evicts out-of-window entry bodies across 2,500 entries (~4.5 MB) with windowSize 80 and reloads on jump", async () => {
		const payloadChunk = "x".repeat(2_200);
		const totalEntries = 2_500;
		const fullCorpus: TranscriptEntry[] = [];
		for (let i = 1; i <= totalEntries; i += 1) {
			if (i === 102) {
				fullCorpus.push({
					entryId: i,
					createdAt: 1_700_000_000_000 + i,
					kind: "tool_call",
					callId: "tc-far-102",
					toolName: "shell",
					input: { cmd: `echo ${payloadChunk}` },
					openerEntryId: 101,
				});
			} else if (i === 2_000) {
				fullCorpus.push({
					entryId: i,
					createdAt: 1_700_000_000_000 + i,
					kind: "tool_result",
					callId: "tc-far-102",
					ok: true,
					summary: "FAR-RIGHT-RESULT-SETTLED",
					output: payloadChunk,
				});
			} else if (i % 5 === 1) {
				fullCorpus.push({
					entryId: i,
					createdAt: 1_700_000_000_000 + i,
					kind: "user",
					text: `User prompt #${i}: ${payloadChunk}`,
				});
			} else if (i % 5 === 0) {
				fullCorpus.push({
					entryId: i,
					createdAt: 1_700_000_000_000 + i,
					kind: "hudson.run_end",
					openerEntryId: i - 4,
					outcome: "answered",
					filesChanged: 1,
				});
			} else {
				fullCorpus.push({
					entryId: i,
					createdAt: 1_700_000_000_000 + i,
					kind: "assistant",
					streaming: false,
					openerEntryId: i - ((i - 1) % 5),
					text: `Assistant response #${i}: ${payloadChunk}`,
				});
			}
		}

		const fullCorpusBytes = new TextEncoder().encode(JSON.stringify(fullCorpus)).byteLength;
		expect(fullCorpusBytes).toBeGreaterThan(4_000_000);

		const loadCalls: Array<{ readonly startEntryId: number; readonly endEntryId: number }> = [];
		const projection = await Effect.runPromise(
			createLiveThreadProjection({
				threadId: "thr_bounded_2500",
				windowSize: 80,
				loadEntries: ({ startEntryId, endEntryId }) => {
					loadCalls.push({ startEntryId, endEntryId });
					return Effect.succeed(
						fullCorpus.filter((e) => e.entryId >= startEntryId && e.entryId <= endEntryId),
					);
				},
			}),
		);

		const { snapshot: tailSnap } = await Effect.runPromise(projection.ingest(fullCorpus));
		expect(tailSnap.residentEntryCount).toBeLessThanOrEqual(80);
		expect(projection.transcript.allEntries().length).toBeLessThanOrEqual(80);
		expect(projection.residentEntryCount()).toBeLessThanOrEqual(80);
		expect(tailSnap.residentPayloadBytes).toBeLessThan(350_000);
		expect(tailSnap.residentPayloadBytes).toBeLessThan(fullCorpusBytes / 10);
		expect(tailSnap.windowStartEntryId).toBe(2_421);
		expect(tailSnap.windowEndEntryId).toBe(2_500);
		expect(tailSnap.hasEarlier).toBe(true);
		expect(tailSnap.hasLater).toBe(false);
		expect(tailSnap.rows.length).toBeGreaterThan(0);

		const jumpedSnap = await Effect.runPromise(projection.setWindow(100, 179));
		expect(loadCalls).toHaveLength(1);
		expect(loadCalls[0]).toEqual({ startEntryId: 100, endEntryId: 179 });
		expect(jumpedSnap.residentEntryCount).toBeLessThanOrEqual(80);
		expect(projection.transcript.allEntries().length).toBeLessThanOrEqual(80);
		expect(jumpedSnap.residentPayloadBytes).toBeLessThan(350_000);
		expect(jumpedSnap.windowStartEntryId).toBe(100);
		expect(jumpedSnap.windowEndEntryId).toBe(179);
		expect(jumpedSnap.hasEarlier).toBe(true);
		expect(jumpedSnap.hasLater).toBe(true);

		const toolRow = jumpedSnap.rows.find((r) => r.key === "tool:tc-far-102");
		expect(toolRow).toBeDefined();
		if (toolRow !== undefined && toolRow.kind === "response") {
			const stepsBlock = toolRow.blocks.find((b) => b.kind === "steps");
			expect(stepsBlock).toBeDefined();
			if (stepsBlock !== undefined && stepsBlock.kind === "steps") {
				const settledStep = stepsBlock.steps.find(
					(s) => s.kind === "tool" && s.callId === "tc-far-102",
				);
				expect(settledStep?.kind === "tool" && settledStep.state).toBe("output-available");
				expect(settledStep?.kind === "tool" && settledStep.result).toMatchObject({
					text: payloadChunk,
					details: { toolSummary: "FAR-RIGHT-RESULT-SETTLED" },
				});
			}
		}
	});

	test("20. Final sign-off regressions: /new rekeys payload.thread to createdThreadId and rolls back atomically on failed dependent message write preserving draft", async () => {
		const scope = { accountId: "acct_atomic", principalId: "prin_atomic" };
		const persistence = await Effect.runPromise(createVolatileClientPersistence());
		const ctrl = await Effect.runPromise(
			createHudsonAppController({
				scope,
				persistence,
				initialHref: "/new",
				workspace: {
					activeThreadId: "_new_",
					threads: {
						_new_: createThreadViewData({
							threadId: "_new_",
							hostId: "host_mac",
							title: "Start a new thread",
							rows: [],
							composerDraft: "First prompt must target created thread",
						}),
					},
				},
			}),
		);
		await Effect.runPromise(ctrl.submitComposer("_new_", "steer"));
		const queuedBefore = await Effect.runPromise(persistence.listOutbox(scope));
		expect(queuedBefore).toHaveLength(2);
		const createRow = queuedBefore.find((r) => r.operationKind === "thread.create");
		expect(createRow).toBeDefined();

		const createdThreadId = "thr_0A5X86JKFJ3C2NK4BK3P5Z6899";
		if (createRow !== undefined) {
			await Effect.runPromise(
				ctrl.outbox.observeReceipt({
					requestId: createRow.requestId,
					source: "wire",
					status: "applied",
					createdThreadId,
				}),
			);
		}
		const afterRekey = await Effect.runPromise(persistence.listOutbox(scope));
		const msgRow = afterRekey.find((r) => r.operationKind === "thread.message");
		expect(msgRow).toBeDefined();
		expect(msgRow?.threadId).toBe(createdThreadId);
		const msgPayload = JSON.parse(msgRow?.payloadJson ?? "{}") as Record<string, unknown>;
		expect(msgPayload.thread).toBe(createdThreadId);

		const faultScope = { accountId: "acct_fault", principalId: "prin_fault" };
		const backing = await Effect.runPromise(createVolatileClientPersistence());
		const faultPersistence: ClientPersistenceService = {
			...backing,
			putOutbox: (rec) => {
				if (rec.operationKind === "thread.message") {
					return Effect.fail(
						new PersistenceError({
							code: "io_failed",
							message: "injected dependent message write failure",
						}),
					);
				}
				return backing.putOutbox(rec);
			},
		};
		const longPrompt =
			"This draft is much longer than eighty characters and must survive completely intact if the second outbox write fails.";
		const faultCtrl = await Effect.runPromise(
			createHudsonAppController({
				scope: faultScope,
				persistence: faultPersistence,
				initialHref: "/new",
				workspace: {
					activeThreadId: "_new_",
					threads: {
						_new_: createThreadViewData({
							threadId: "_new_",
							hostId: "host_mac",
							title: "Start a new thread",
							rows: [],
							composerDraft: longPrompt,
						}),
					},
				},
			}),
		);
		const exit = await Effect.runPromise(Effect.exit(faultCtrl.submitComposer("_new_", "steer")));
		expect(Exit.isFailure(exit)).toBe(true);
		const remainingOutbox = await Effect.runPromise(backing.listOutbox(faultScope));
		expect(remainingOutbox).toHaveLength(0);
		const preservedDraft = await Effect.runPromise(backing.getDraft(faultScope, "_new_"));
		expect(preservedDraft?.text).toBe(longPrompt);
	});

	test("G-10: a tool secret typed in Settings is write-only and its plaintext never reaches IndexedDB, the outbox or app state", async () => {
		const scope = { accountId: "acct_tool_secret", principalId: "prin_owner" };
		await fc.assert(
			fc.asyncProperty(
				fc.stringMatching(/^[A-Za-z0-9_+/=-]{12,48}$/u),
				fc.constantFrom("delivered", "host_refused", "no_port"),
				async (secret, route) => {
					const memory = createMemoryIndexedDb();
					const delivered: { hostId: string; name: string; text: string; bytes: Uint8Array }[] = [];
					const port = {
						setToolSecret: (hostId: string, name: string, secretBytes: Uint8Array) =>
							route === "host_refused"
								? Effect.fail("unreachable")
								: Effect.sync(() => {
										delivered.push({
											hostId,
											name,
											text: new TextDecoder().decode(secretBytes),
											bytes: secretBytes,
										});
										return { handle: "sh_tool_secret" };
									}),
					};
					await withHappyDomAsync(async (win, doc) => {
						const container = doc.createElement("div");
						doc.body.appendChild(container);
						const mounted = await Effect.runPromise(
							mountHudsonApp(container, {
								scope,
								initialHref: "/settings/tools",
								rootDocument: doc,
								persistenceMode: "indexeddb",
								indexedDB: memory.factory,
								...(route === "no_port" ? {} : { toolSecretPort: port }),
							}),
						);
						try {
							await flushMicrotasks();
							const valueField = () =>
								container.querySelector(
									'input[aria-label="Secret value"]',
								) as HTMLInputElement | null;
							const field = valueField();
							expect(field?.type).toBe("password");
							if (field === null) return;
							field.value = secret;
							field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
							await Effect.runPromise(mounted.controller.whenIdle());
							await flushMicrotasks();
							expect(JSON.stringify(mounted.controller.getState().workspace)).not.toContain(secret);

							(
								container.querySelector('[data-settings-save="tools"]') as HTMLButtonElement | null
							)?.click();
							await Effect.runPromise(mounted.controller.whenIdle());
							await flushMicrotasks();

							const settings = mounted.controller.getState().workspace.settings;
							if (route === "delivered") {
								expect(delivered).toHaveLength(1);
								expect(delivered[0]?.text).toBe(secret);
								expect(delivered[0]?.name).toBe("GITHUB_TOKEN");
								expect(delivered[0]?.bytes.every((byte) => byte === 0)).toBe(true);
								expect(settings.errorMessage).toBeUndefined();
								expect(settings.lastReceiptStatus).toBe("applied");
							} else {
								expect(delivered).toHaveLength(0);
								expect(settings.errorMessage).toContain("enter the secret again");
							}
							expect(valueField()?.value).toBe("");

							const outbox = await Effect.runPromise(
								mounted.controller.persistence.listOutbox(scope),
							);
							expect(outbox.filter((record) => record.operationKind.includes("secret"))).toEqual(
								[],
							);
							expect(JSON.stringify(outbox)).not.toContain(secret);
							expect(JSON.stringify(mounted.controller.getState().workspace)).not.toContain(secret);
							expect(container.innerHTML).not.toContain(secret);
						} finally {
							await Effect.runPromise(mounted.dispose());
						}
					});

					expect(memory.openedDbNames).toContain(HUDSON_USER_IDB_NAME);
					const stored = Array.from(memory.dbs.values(), (db) =>
						Array.from(db.stores.values(), (store) =>
							Array.from(store.records.values(), (entry) => entry.value),
						),
					);
					expect(stored.flat(2).length).toBeGreaterThan(0);
					expect(JSON.stringify(stored)).not.toContain(secret);
				},
			),
			{ numRuns: 9 },
		);
	});
});

describe("@hudson/app — dock panels", () => {
	test("Opening a tool log and a tool diff puts tabs in the bottom and inspector docks", async () => {
		await withHappyDomAsync(
			async (_win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const rows: TranscriptRow[] = [
					{
						kind: "tool-group",
						key: "tg-dock",
						turn: "t-dock",
						at: 1_700_000_000_000,
						groupId: "grp-dock",
						collapsed: false,
						activeCount: 0,
						errorCount: 0,
						orphan: true,
						steps: [
							{
								kind: "tool",
								key: "step-dock",
								callId: "call-dock",
								name: "shell",
								family: "shell",
								title: "Apply the config change",
								state: "output-available",
								input: { cmd: "apply" },
								inputComplete: true,
								result: {
									text: "applied 3 settings",
									images: [],
									isError: false,
									details: {
										exitCode: 0,
										diff: "--- a/config.toml\n+++ b/config.toml\n@@ -1,2 +1,2 @@\n name = 1\n-port = 80\n+port = 8080",
									},
								},
							},
						],
					},
				];
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/t/thr_dock",
						rootDocument: doc,
						workspace: {
							activeThreadId: "thr_dock",
							threads: {
								thr_dock: createThreadViewData({ threadId: "thr_dock", title: "Dock", rows }),
							},
						},
					}),
				);
				await flushMicrotasks();
				const press = async (label: string) => {
					const button = [...container.querySelectorAll("button")].find(
						(b) => b.textContent?.trim() === label,
					);
					expect(button, label).toBeDefined();
					button?.click();
					await flushMicrotasks();
					await Effect.runPromise(mounted.controller.whenIdle());
					await flushMicrotasks();
				};
				await press("Open log");
				const bottom = () =>
					container.querySelector('[data-slot="dock-region"][data-region="bottom"]');
				expect(bottom()?.querySelector('[role="tab"]')?.textContent).toBe(
					"Apply the config change",
				);
				expect(bottom()?.querySelector('[data-slot="dock-log"]')?.textContent).toBe(
					"applied 3 settings",
				);
				await press("Inspect diff");
				const inspector = container.querySelector(
					'[data-slot="dock-region"][data-region="inspector"]',
				);
				expect(inspector?.querySelector('[role="tab"]')?.getAttribute("data-kind")).toBe("diff");
				expect(inspector?.textContent).toContain("config.toml");
				expect(inspector?.textContent).toContain("8080");
				const close = inspector?.querySelector<HTMLButtonElement>('[aria-label="Close tab"]');
				close?.click();
				await flushMicrotasks();
				await Effect.runPromise(mounted.controller.whenIdle());
				await flushMicrotasks();
				expect(
					container.querySelector('[data-slot="dock-region"][data-region="inspector"]'),
				).toBeNull();
				await Effect.runPromise(mounted.dispose());
			},
			{ width: 1600, height: 1000 },
		);
	});

	test("25. renderHudsonAppSsr includes thread-layout CSS once and concurrent mountHudsonApp deduplicates style tags", async () => {
		const ssr = await Effect.runPromise(renderHudsonAppSsr({ initialHref: "/chief" }));
		expect(ssr.failures).toHaveLength(0);
		expect(ssr.html).toContain('<style data-hudson-thread-layout="1">');
		expect(ssr.html).toContain("[data-thread-layout] :is(");

		await withHappyDomAsync(async (_win, doc) => {
			const containerA = doc.createElement("div");
			const containerB = doc.createElement("div");
			doc.body.appendChild(containerA);
			doc.body.appendChild(containerB);

			const mountA = await Effect.runPromise(
				mountHudsonApp(containerA, { initialHref: "/chief", rootDocument: doc }),
			);
			const mountB = await Effect.runPromise(
				mountHudsonApp(containerB, { initialHref: "/chief", rootDocument: doc }),
			);
			await flushMicrotasks();

			expect(doc.querySelectorAll('style[data-hudson-thread-layout="1"]')).toHaveLength(1);

			await Effect.runPromise(mountA.dispose());
			expect(doc.querySelectorAll('style[data-hudson-thread-layout="1"]')).toHaveLength(1);

			await Effect.runPromise(mountB.dispose());
			expect(doc.querySelectorAll('style[data-hudson-thread-layout="1"]')).toHaveLength(0);

			const ssrRoot = doc.createElement("div");
			ssrRoot.id = "root";
			ssrRoot.innerHTML = ssr.html;
			doc.body.appendChild(ssrRoot);
			const mountSsr = await Effect.runPromise(
				mountHudsonApp(ssrRoot, { initialHref: "/chief", rootDocument: doc }),
			);
			await flushMicrotasks();

			expect(doc.querySelectorAll('style[data-hudson-thread-layout="1"]')).toHaveLength(1);
			expect(doc.head.querySelectorAll('style[data-hudson-thread-layout="1"]')).toHaveLength(1);

			await Effect.runPromise(mountSsr.dispose());
		});
	});

	test("26. Plan 031: async popstate across rapid back() -> navigate() does not snap back while real browser Back still navigates", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const historyStack: Array<{ state: unknown; href: string }> = [
					{ state: win.history.state, href: "/t/one" },
				];
				let historyCursor = 0;
				const origPush = win.history.pushState.bind(win.history);
				const origReplace = win.history.replaceState.bind(win.history);
				win.history.pushState = (state: unknown, unused: string, url?: string | URL | null) => {
					origPush(state, unused, url ?? undefined);
					historyStack.splice(historyCursor + 1);
					historyStack.push({
						state,
						href: typeof url === "string" ? url : String(url ?? win.location.pathname),
					});
					historyCursor = historyStack.length - 1;
				};
				win.history.replaceState = (state: unknown, unused: string, url?: string | URL | null) => {
					origReplace(state, unused, url ?? undefined);
					historyStack[historyCursor] = {
						state,
						href: typeof url === "string" ? url : String(url ?? win.location.pathname),
					};
				};
				win.history.back = () => {
					if (historyCursor <= 0) return;
					historyCursor -= 1;
					const targetEntry = historyStack[historyCursor];
					if (!targetEntry) return;
					setTimeout(() => {
						origReplace(targetEntry.state, "", targetEntry.href);
						win.dispatchEvent(
							new win.PopStateEvent("popstate", {
								state: (targetEntry.state ?? null) as object | null,
							}),
						);
					}, 15);
				};

				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/t/one",
						rootDocument: doc,
						workspace: {
							activeThreadId: "one",
							threads: {
								one: createThreadViewData({ threadId: "one", title: "One", rows: [] }),
								two: createThreadViewData({ threadId: "two", title: "Two", rows: [] }),
								three: createThreadViewData({ threadId: "three", title: "Three", rows: [] }),
								four: createThreadViewData({ threadId: "four", title: "Four", rows: [] }),
							},
						},
					}),
				);
				try {
					await flushMicrotasks();
					await Effect.runPromise(mounted.controller.navigate("/t/two"));
					await Effect.runPromise(mounted.controller.navigate("/t/three"));
					await Effect.runPromise(mounted.controller.back());
					await Effect.runPromise(mounted.controller.navigate("/t/four"));
					await new Promise((resolve) => setTimeout(resolve, 45));
					await flushMicrotasks();

					expect(mounted.controller.getState().history.current.parsed.pathname).toBe("/t/four");

					win.history.back();
					await new Promise((resolve) => setTimeout(resolve, 45));
					await flushMicrotasks();
					expect(mounted.controller.getState().history.current.parsed.pathname).toBe("/t/two");
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/t/one", width: 1280, height: 800 },
		);
	});

	test("27. Plan 031: owner-surface, host-screens, and room-inspections decode coerced UTF-8 HTML blobs, deduplicate sign-in starts, cancel stale screen loads, and guard setup double-activate", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const memory = createMemoryIndexedDb();
				const winRecord = win as unknown as Record<string, unknown>;
				winRecord.indexedDB = memory.factory;
				const threadId = "thr_01J9MANT000000000000000101";
				const hostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
				const accountId = "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa";
				const principalId = "p_aaaaaaaaaaaaaaaaaaaa";
				const projectId = "proj_01J9MANT000000000000000102";
				const htmlHash = "d".repeat(64);
				const pdfHash = "e".repeat(64);
				const eventsHeld = Promise.withResolvers<Response>();
				let signInStartCount = 0;
				const signInStartGate = Promise.withResolvers<void>();
				let signInCancelCount = 0;
				let setupConfirmCount = 0;
				const setupConfirmGate = Promise.withResolvers<void>();
				const modelsSettingsGate = Promise.withResolvers<void>();
				let holdModelsRead = false;

				winRecord.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
					const rawUrl =
						typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const url = new URL(rawUrl, "https://hudson.local");
					if (url.pathname === "/room/open") {
						return Response.json({ session: "sess_test", renewal: "ren_test" });
					}
					if (url.pathname === "/room/info") {
						return Response.json({
							threadId,
							hostId,
							accountId,
							principalId,
							title: "Room Race Test",
							projectId,
							executive: true,
						});
					}
					if (url.pathname === "/room/events") {
						return eventsHeld.promise;
					}
					if (url.pathname === "/room/state") {
						return Response.json({
							scope: projectId,
							seat: { thread: threadId, scope: projectId, account: accountId, name: "Owner" },
							decisions: [],
							recentReceipts: [],
							objectives: [],
							homeEpoch: 1,
						});
					}
					if (url.pathname === "/room/memory") {
						return Response.json({ hits: [], unresolvedMirrors: [] });
					}
					if (url.pathname === "/room/project") {
						return new Response(null, { status: 204 });
					}
					if (url.pathname === "/room/blob") {
						const hash = url.searchParams.get("hash");
						if (hash === htmlHash) {
							return new Response("<p>Coerced HTML rendered cleanly</p>", {
								status: 200,
								headers: { "content-type": "application/octet-stream" },
							});
						}
						if (hash === pdfHash) {
							return new Response(
								new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]),
								{
									status: 200,
									headers: { "content-type": "application/octet-stream" },
								},
							);
						}
						return new Response(null, { status: 404 });
					}
					if (url.pathname === "/room/query") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method?: string;
							params?: Record<string, unknown>;
						};
						if (body.method === "inference.profiles.list") {
							return Response.json({
								result: {
									profiles: [],
									...(body.params?.attemptId ? { attempt: { phase: "pending" } } : {}),
								},
							});
						}
						if (body.method === "host.settings.get") {
							if (holdModelsRead) await modelsSettingsGate.promise;
							return Response.json({
								result: { settingsRevision: 1, settings: { name: "Test Host" } },
							});
						}
						if (body.method === "harness.list") {
							return Response.json({ result: { harnesses: [] } });
						}
						return Response.json({ result: {} });
					}
					if (url.pathname === "/room/mutate") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method?: string;
							params?: Record<string, unknown>;
						};
						if (body.method === "inference.signin.start") {
							signInStartCount += 1;
							await signInStartGate.promise;
							return Response.json({
								result: {
									attemptId: "att_01J9MANT000000000000000103",
									authUrl: "https://auth.example.test/login",
								},
							});
						}
						if (body.method === "inference.signin.cancel") {
							signInCancelCount += 1;
							return Response.json({ result: { cancelled: true } });
						}
						return Response.json({ result: {} });
					}
					if (url.pathname === "/room/setup") {
						const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
						if (body.action === "confirm") {
							setupConfirmCount += 1;
							await setupConfirmGate.promise;
						}
						return Response.json({
							setup: {
								createdMs: 1_700_000_000_000,
								digest: "dig_1",
								state: body.action === "confirm" ? "active" : "preview",
								card: {
									id: "setup_1",
									projectId,
									accountId,
									watches: [],
									inspections: [],
									name: "Alpha Project",
									goal: "Ship cleanly",
									host: hostId,
									profile: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
									roles: [],
									sweepMinutes: 15,
									idleMinutes: 60,
									spendMinor: 0,
									externalActions: "owner_approval",
								},
							},
						});
					}
					return Response.json({}, { status: 404 });
				};

				const domWin = win as unknown as globalThis.Window;
				const room = await openOwnerRoom(domWin);
				const appScope = Effect.runSync(Scope.make());
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: `/t/${threadId}`,
						rootDocument: doc,
						...ownerRoomOptions(room),
						workspace: {
							activeThreadId: threadId,
							threads: {
								[threadId]: createThreadViewData({
									threadId,
									hostId,
									title: "Room Thread",
									rows: [
										{
											kind: "response",
											key: "resp:coerced",
											turn: null,
											entryId: 1,
											at: 1,
											streaming: false,
											model: "standard",
											final: true,
											blocks: [
												{
													kind: "html-render",
													key: "html:coerced",
													callId: "c_html",
													title: "Coerced HTML",
													initialHeight: 160,
													htmlRef: { hash: htmlHash, bytes: 38 },
												},
											],
										},
									],
								}),
							},
						},
					}),
				);
				try {
					await Effect.runPromise(bindOwnerRoom(domWin, doc, mounted, room, appScope));
					await flushMicrotasks(20);

					const startDead = Date.now() + 3000;
					while (
						container.querySelector('[data-slot="artifact-viewer"]') === null &&
						Date.now() < startDead
					) {
						await new Promise((r) => setTimeout(r, 20));
					}
					expect(Boolean(container.querySelector('[data-slot="artifact-viewer"]'))).toBe(true);
					expect(container.textContent ?? "").not.toContain("The stored page is not HTML text.");
					const pdfLoaded = await loadBody(hostId, pdfHash);
					expect(pdfLoaded).toBeInstanceOf(Uint8Array);
					expect(new TextDecoder().decode(pdfLoaded as Uint8Array)).toBe("%PDF-1.4");

					const signInBtn = doc.createElement("button");
					signInBtn.dataset.openaiAction = "signin";
					doc.body.appendChild(signInBtn);
					signInBtn.click();
					signInBtn.click();
					await flushMicrotasks();
					expect(signInStartCount).toBe(1);
					signInStartGate.resolve();
					await flushMicrotasks(20);

					const cancelBtn = doc.createElement("button");
					cancelBtn.dataset.openaiAction = "cancel";
					doc.body.appendChild(cancelBtn);
					cancelBtn.click();
					await flushMicrotasks(20);
					expect(signInCancelCount).toBeGreaterThanOrEqual(1);
					expect(mounted.controller.getState().workspace.openAiSignIn).toEqual({
						status: "signed_out",
					});

					holdModelsRead = true;
					await Effect.runPromise(mounted.controller.openSettings("models"));
					await flushMicrotasks(20);
					await Effect.runPromise(mounted.controller.closeSettings());
					modelsSettingsGate.resolve();
					await flushMicrotasks(20);
					expect(mounted.controller.getState().workspace.settings.live).toBeUndefined();

					const activateBtn = doc.createElement("button");
					activateBtn.dataset.roomAction = "activate";
					activateBtn.dataset.roomValue = "setup_1";
					doc.body.appendChild(activateBtn);
					activateBtn.click();
					activateBtn.click();
					await flushMicrotasks();
					expect(setupConfirmCount).toBe(1);
					setupConfirmGate.resolve();
					await flushMicrotasks(20);
				} finally {
					eventsHeld.resolve(Response.json({ after: 0, rows: [] }));
					await Effect.runPromise(Scope.close(appScope, Exit.void));
					await Effect.runPromise(mounted.dispose());
				}
			},
			{
				url: "https://hudson.local/t/thr_01J9MANT000000000000000101#room=test_nonce",
				width: 1280,
				height: 800,
			},
		);
	});

	test("28. Plan 031: no-op programmatic back() clears after grace window so subsequent real browser Back is not swallowed", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const historyStack: Array<{ state: unknown; href: string }> = [
					{ state: win.history.state, href: "/t/one" },
				];
				let historyCursor = 0;
				const origPush = win.history.pushState.bind(win.history);
				const origReplace = win.history.replaceState.bind(win.history);
				win.history.pushState = (state: unknown, unused: string, url?: string | URL | null) => {
					origPush(state, unused, url ?? undefined);
					historyStack.splice(historyCursor + 1);
					historyStack.push({
						state,
						href: typeof url === "string" ? url : String(url ?? win.location.pathname),
					});
					historyCursor = historyStack.length - 1;
				};
				win.history.replaceState = (state: unknown, unused: string, url?: string | URL | null) => {
					origReplace(state, unused, url ?? undefined);
					historyStack[historyCursor] = {
						state,
						href: typeof url === "string" ? url : String(url ?? win.location.pathname),
					};
				};
				win.history.back = () => {
					if (historyCursor <= 0) return;
					historyCursor -= 1;
					const targetEntry = historyStack[historyCursor];
					if (!targetEntry) return;
					setTimeout(() => {
						origReplace(targetEntry.state, "", targetEntry.href);
						win.dispatchEvent(
							new win.PopStateEvent("popstate", {
								state: (targetEntry.state ?? null) as object | null,
							}),
						);
					}, 15);
				};

				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/t/one",
						rootDocument: doc,
						workspace: {
							activeThreadId: "one",
							threads: {
								one: createThreadViewData({ threadId: "one", title: "One", rows: [] }),
								two: createThreadViewData({ threadId: "two", title: "Two", rows: [] }),
								three: createThreadViewData({ threadId: "three", title: "Three", rows: [] }),
							},
						},
					}),
				);
				try {
					await flushMicrotasks();
					await Effect.runPromise(mounted.controller.navigate("/t/two"));
					historyStack.splice(1);
					historyCursor = 0;

					await Effect.runPromise(mounted.controller.back());
					await Effect.runPromise(mounted.controller.navigate("/t/three"));
					await new Promise((resolve) => setTimeout(resolve, 180));
					await flushMicrotasks();

					win.history.back();
					await new Promise((resolve) => setTimeout(resolve, 45));
					await flushMicrotasks();
					expect(mounted.controller.getState().history.current.parsed.pathname).toBe("/t/one");
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/t/one", width: 1280, height: 800 },
		);
	});

	test("29. Plan 031: stale refreshOpenAiSignIn() resolving after failed startOpenAiSignIn() preserves failed status", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const memory = createMemoryIndexedDb();
				const winRecord = win as unknown as Record<string, unknown>;
				winRecord.indexedDB = memory.factory;
				const threadId = "thr_01J9MANT000000000000000201";
				const hostId = "host_bbbbbbbbbbbbbbbbbbbbbbbbbb";
				const accountId = "acct_bbbbbbbbbbbbbbbbbbbbbbbbbb";
				const principalId = "p_bbbbbbbbbbbbbbbbbbbb";
				const projectId = "proj_01J9MANT000000000000000202";
				const eventsHeld = Promise.withResolvers<Response>();
				const profilesListGate = Promise.withResolvers<void>();
				let profileQueries = 0;

				winRecord.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
					const rawUrl =
						typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const url = new URL(rawUrl, "https://hudson.local");
					if (url.pathname === "/room/open") {
						return Response.json({ session: "sess_test", renewal: "ren_test" });
					}
					if (url.pathname === "/room/info") {
						return Response.json({
							threadId,
							hostId,
							accountId,
							principalId,
							title: "Sign-in Refresh Race Test",
							projectId,
							executive: true,
						});
					}
					if (url.pathname === "/room/events") {
						return eventsHeld.promise;
					}
					if (url.pathname === "/room/state") {
						return Response.json({
							scope: projectId,
							seat: { thread: threadId, scope: projectId, account: accountId, name: "Owner" },
							decisions: [],
							recentReceipts: [],
							objectives: [],
							homeEpoch: 1,
						});
					}
					if (url.pathname === "/room/memory") {
						return Response.json({ hits: [], unresolvedMirrors: [] });
					}
					if (url.pathname === "/room/project") {
						return new Response(null, { status: 204 });
					}
					if (url.pathname === "/room/query") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method?: string;
						};
						if (body.method === "inference.profiles.list") {
							profileQueries += 1;
							await profilesListGate.promise;
							return Response.json({ result: { profiles: [] } });
						}
						return Response.json({ result: {} });
					}
					if (url.pathname === "/room/mutate") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method?: string;
						};
						if (body.method === "inference.signin.start") {
							return Response.json({ error: "Sign-in refused by host." }, { status: 409 });
						}
						return Response.json({ result: {} });
					}
					return Response.json({}, { status: 404 });
				};

				const domWin = win as unknown as globalThis.Window;
				const room = await openOwnerRoom(domWin);
				const appScope = Effect.runSync(Scope.make());
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: `/t/${threadId}`,
						rootDocument: doc,
						...ownerRoomOptions(room),
						workspace: {
							activeThreadId: threadId,
							threads: {
								[threadId]: createThreadViewData({
									threadId,
									hostId,
									title: "Sign-in Refresh Race Thread",
									rows: [],
								}),
							},
						},
					}),
				);
				try {
					await Effect.runPromise(bindOwnerRoom(domWin, doc, mounted, room, appScope));
					await flushMicrotasks(20);
					expect(profileQueries).toBeGreaterThanOrEqual(1);

					const signInBtn = doc.createElement("button");
					signInBtn.dataset.openaiAction = "signin";
					doc.body.appendChild(signInBtn);
					signInBtn.click();
					await flushMicrotasks(20);

					expect(mounted.controller.getState().workspace.openAiSignIn).toEqual({
						status: "failed",
						error: "Sign-in refused by host.",
					});

					profilesListGate.resolve();
					await flushMicrotasks(20);
					await new Promise((resolve) => setTimeout(resolve, 20));
					await flushMicrotasks(10);

					expect(mounted.controller.getState().workspace.openAiSignIn).toEqual({
						status: "failed",
						error: "Sign-in refused by host.",
					});
				} finally {
					profilesListGate.resolve();
					eventsHeld.resolve(Response.json({ after: 0, rows: [] }));
					await Effect.runPromise(Scope.close(appScope, Exit.void));
					await Effect.runPromise(mounted.dispose());
				}
			},
			{
				url: "https://hudson.local/t/thr_01J9MANT000000000000000201#room=test_nonce",
				width: 1280,
				height: 800,
			},
		);
	});

	test("30. Plan 037: roomBannerContent ArtifactViewer mounts sandboxed strict-CSP iframe in frontstage room", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const elementDesc = Object.getOwnPropertyDescriptor(win.Element.prototype, "nodeName");
				const elementGetter = elementDesc?.get;
				Object.defineProperty(win.Node.prototype, "nodeName", {
					configurable: true,
					get(this: Node) {
						if (this.nodeType === 1 && elementGetter !== undefined) {
							return elementGetter.call(this);
						}
						switch (this.nodeType) {
							case 2:
							case 10:
								return (this as unknown as { readonly name?: string }).name ?? "";
							case 3:
								return "#text";
							case 4:
								return "#cdata-section";
							case 7:
								return (this as unknown as { readonly target?: string }).target ?? "";
							case 8:
								return "#comment";
							case 9:
								return "#document";
							case 11:
								return "#document-fragment";
							default:
								return (this as { readonly tagName?: string }).tagName ?? "";
						}
					},
				});
				Object.defineProperty(win.HTMLDocument.prototype, "createNodeIterator", {
					configurable: true,
					writable: true,
					value(root: Node, whatToShow = 0xffffffff) {
						let started = false;
						let current: Node | null = null;
						let detachedFollowups: Node[] = [];
						const isUnderRoot = (node: Node | null): boolean => {
							let cursor: Node | null = node;
							while (cursor !== null) {
								if (cursor === root) return true;
								cursor = cursor.parentNode;
							}
							return false;
						};
						const matchesShow = (node: Node): boolean => {
							const mask = 1 << (node.nodeType - 1);
							return (whatToShow & mask) !== 0;
						};
						const nextAfterSubtree = (node: Node): Node | null => {
							let cursor: Node | null = node;
							while (cursor !== null && cursor !== root) {
								if (cursor.nextSibling !== null) return cursor.nextSibling;
								cursor = cursor.parentNode;
							}
							return null;
						};
						const captureFollowups = (node: Node): Node[] => {
							const list: Node[] = [];
							let cursor: Node | null = node;
							while (cursor !== null && cursor !== root) {
								if (cursor.nextSibling !== null) list.push(cursor.nextSibling);
								cursor = cursor.parentNode;
							}
							return list;
						};
						const advanceOne = (): Node | null => {
							if (!started) {
								started = true;
								return root;
							}
							if (current === null) return null;
							if (isUnderRoot(current)) {
								if (current.firstChild !== null) return current.firstChild;
								return nextAfterSubtree(current);
							}
							for (const candidate of detachedFollowups) {
								if (isUnderRoot(candidate)) return candidate;
							}
							return null;
						};
						return {
							nextNode() {
								while (true) {
									const next = advanceOne();
									current = next;
									if (next === null) {
										detachedFollowups = [];
										return null;
									}
									detachedFollowups = captureFollowups(next);
									if (matchesShow(next)) return next;
								}
							},
						};
					},
				});
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const threadId = "thr_01J9MANT000000000000000301";
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: `/t/${threadId}`,
						rootDocument: doc,
						workspace: {
							activeThreadId: threadId,
							project: {
								projectId: "proj_01J9MANT000000000000000302",
								projectName: "Artifact Room",
								goal: "",
								instructions: "",
								reports: [],
								memories: [],
								events: [],
								roomBinding: { scope: "proj_01J9MANT000000000000000302", thread: threadId },
								presentations: projectRoomPresentations([
									{
										id: 1,
										kind: "tool_result",
										payload: {
											callId: "call_room_artifact",
											toolName: "html_render",
											result: {
												structured: {
													presentation: "html_render",
													title: "Room Artifact",
													html: "<h1>Banner Content</h1><script>window.__xss=1</script>",
												},
											},
										},
									},
								]),
							},
							threads: {
								[threadId]: createThreadViewData({
									threadId,
									hostId: "host_art_1",
									title: "Artifact Banner Thread",
									rows: [],
								}),
							},
						},
					}),
				);
				try {
					await Effect.runPromise(mounted.controller.hydrateClient());
					await flushMicrotasks(20);
					const iframe = container.querySelector(
						'[data-slot="room-banner-stack"] [data-slot="artifact-iframe"]',
					);
					expect(iframe).not.toBeNull();
					expect(iframe?.getAttribute("sandbox")).toBe("");
					const srcdoc = iframe?.getAttribute("srcdoc") ?? "";
					expect(srcdoc).toContain("script-src 'none'");
					expect(srcdoc).toContain("<h1>Banner Content</h1>");
					expect(srcdoc).not.toContain("<script");
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/t/thr_01J9MANT000000000000000301", width: 1280, height: 800 },
		);
	});

	test("31. Plan 037: ComposerChange triggers 1 root notification, DirectoryListView memoizes sidebar rows, and live-tail/no-op scroll skip notify()", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const hostId = "host_perf_1";
				const threadId = "thr_01J9MANT000000000000000311";
				const dirThreads = new Map<string, ThreadSummary>();
				for (let i = 0; i < 25; i += 1) {
					const id = `thr_01J9MANT000000000000000${String(311 + i)}`;
					dirThreads.set(
						id,
						makeThreadSummary({
							threadId: id,
							hostId,
							title: `Directory Thread ${i}`,
							updatedAt: 1_700_000_000_000 - i * 1_000,
						}),
					);
				}
				const rows: TranscriptRow[] = Array.from({ length: 30 }, (_, idx) => ({
					kind: "response" as const,
					key: `row_${idx}`,
					turn: `turn_${idx}`,
					at: 1_700_000_000_000 + idx,
					streaming: false,
					model: "gpt-5.2",
					final: true,
					blocks: [
						{
							kind: "text" as const,
							key: `b_${idx}`,
							markdown: `Message ${idx}`,
							state: "done" as const,
						},
					],
				}));
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: `/t/${threadId}`,
						rootDocument: doc,
						workspace: {
							activeThreadId: threadId,
							directory: {
								seq: 1,
								threads: dirThreads,
								hosts: new Map([
									[
										hostId,
										{
											hostId,
											name: "Local Host",
											kind: "local",
											capabilities: [],
											reach: "reachable",
										} as unknown as HostRecord,
									],
								]),
								projects: new Map(),
								members: new Map(),
								attention: new Map(),
								chief: null,
								published: new Map(),
								freshness: new Map(),
								more: new Map(),
								staleHosts: new Set(),
								departedThreads: new Map(),
								quiet: false,
							},
							threads: {
								[threadId]: createThreadViewData({
									threadId,
									hostId,
									title: "Perf Thread",
									rows,
								}),
							},
						},
					}),
				);
				try {
					await Effect.runPromise(mounted.controller.hydrateClient());
					await flushMicrotasks(20);
					const sizes = rows.map((row) => ({ key: `settled:${row.key}`, height: 48 }));
					mounted.controller.updateScroller(threadId, {
						kind: "geometry",
						width: 800,
						height: 300,
						sizes: [...sizes, { key: "hudson:live-tail", height: 40 }],
					});
					await flushMicrotasks(20);

					const initialRows = Array.from(
						container.querySelectorAll('[data-slot="sidebar"] [data-slot="directory-row"]'),
					);
					expect(initialRows.length).toBe(25);

					let notifyCount = 0;
					const unsubscribe = mounted.controller.subscribe(() => {
						notifyCount += 1;
					});
					try {
						const textarea = container.querySelector<HTMLTextAreaElement>(
							'[data-slot="composer-textarea"]',
						);
						expect(textarea).not.toBeNull();
						let typed = "";
						for (let i = 0; i < 10; i += 1) {
							typed += String.fromCharCode(97 + i);
							if (textarea !== null) {
								textarea.value = typed;
								textarea.dispatchEvent(
									new win.Event("input", { bubbles: true }) as unknown as Event,
								);
							}
							await flushMicrotasks(10);
						}
						expect(notifyCount).toBe(10);
						expect(mounted.controller.getState().workspace.threads[threadId]?.composerDraft).toBe(
							typed,
						);
						const afterTypingRows = Array.from(
							container.querySelectorAll('[data-slot="sidebar"] [data-slot="directory-row"]'),
						);
						expect(afterTypingRows.length).toBe(25);
						for (let i = 0; i < initialRows.length; i += 1) {
							expect(afterTypingRows[i]).toBe(initialRows[i]);
						}

						notifyCount = 0;
						mounted.controller.updateScroller(threadId, {
							kind: "geometry",
							width: 800,
							height: 300,
							sizes: [{ key: "hudson:live-tail", height: 96 }],
						});
						mounted.controller.updateScroller(threadId, {
							kind: "geometry",
							width: 800,
							height: 300,
							sizes: [{ key: "hudson:live-tail", height: 140 }],
						});
						await flushMicrotasks(10);
						expect(notifyCount).toBe(0);

						mounted.controller.updateScroller(threadId, {
							kind: "interrupt",
							input: "wheel",
						});
						await flushMicrotasks(10);
						const snapFree =
							mounted.controller.getState().workspace.threads[threadId]?.scrollerSnapshot;
						expect(snapFree?.anchorMode).toBe("free-scrolling");
						const bottomTop = Math.max(
							0,
							(snapFree?.totalHeightPx ?? 0) - (snapFree?.viewportHeightPx ?? 0),
						);

						notifyCount = 0;
						mounted.controller.updateScroller(threadId, {
							kind: "scroll",
							top: Math.max(0, bottomTop - 10),
						});
						await flushMicrotasks(10);
						expect(notifyCount).toBe(0);
						expect(Boolean(container.querySelector('[data-slot="jump-to-latest"]'))).toBe(false);

						mounted.controller.updateScroller(threadId, {
							kind: "scroll",
							top: Math.max(0, bottomTop - 120),
						});
						await flushMicrotasks(10);
						expect(notifyCount).toBe(1);
						expect(Boolean(container.querySelector('[data-slot="jump-to-latest"]'))).toBe(true);
					} finally {
						unsubscribe();
					}
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/t/thr_01J9MANT000000000000000311", width: 1280, height: 800 },
		);
	});

	test("32. Plan 037: bindOwnerRoom loads /room/memory lazily on drawer open with limit=50 and skips background crawls when closed", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const memory = createMemoryIndexedDb();
				const winRecord = win as unknown as Record<string, unknown>;
				winRecord.indexedDB = memory.factory;
				const threadId = "thr_01J9MANT000000000000000321";
				const hostId = "host_mem_lazy_1";
				const accountId = "acct_mem_lazy_1";
				const principalId = "p_mem_lazy_1";
				const projectId = "proj_01J9MANT000000000000000322";
				const memoryRequests: string[] = [];
				const eventsGate = Promise.withResolvers<Response>();
				let eventsCount = 0;
				let pushHomeOnNextEvents: (() => void) | undefined;

				winRecord.fetch = async (input: RequestInfo | URL) => {
					const rawUrl =
						typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const url = new URL(rawUrl, "https://hudson.local");
					if (url.pathname === "/room/open") {
						return Response.json({ session: "sess_mem", renewal: "ren_mem" });
					}
					if (url.pathname === "/room/info") {
						return Response.json({
							threadId,
							hostId,
							accountId,
							principalId,
							title: "Lazy Memory Test",
							projectId,
							executive: true,
						});
					}
					if (url.pathname === "/room/events") {
						eventsCount += 1;
						if (eventsCount === 1) {
							return Response.json({
								after: 0,
								rows: [],
								state: { cards: [], notices: [] },
								stateDigest: "state_1",
								home: "home_1",
							});
						}
						if (eventsCount === 2) {
							return Response.json({ after: 0, rows: [], home: "home_2" });
						}
						if (eventsCount === 3) {
							return new Promise<Response>((resolve) => {
								pushHomeOnNextEvents = () =>
									resolve(Response.json({ after: 0, rows: [], home: "home_3" }));
							});
						}
						return eventsGate.promise;
					}
					if (url.pathname === "/room/memory") {
						memoryRequests.push(`${url.pathname}${url.search}`);
						return Response.json({
							hits: [
								{
									entryId: "mem_lazy_1",
									category: "preference",
									privacy: "normal",
									tags: [],
									subject: "Delivery",
									text: "Leave packages at back porch",
									revision: 1,
								},
							],
							unresolvedMirrors: [],
							hasMore: false,
						});
					}
					if (url.pathname === "/room/project") {
						return new Response(null, { status: 204 });
					}
					if (url.pathname === "/room/query" || url.pathname === "/room/mutate") {
						return Response.json({ result: { profiles: [] } });
					}
					if (url.pathname === "/room/setup") {
						return Response.json({ setup: null, directory: [] });
					}
					if (url.pathname === "/room/inspect") {
						return Response.json({
							missions: [],
							roster: [],
							memory: [],
							evidence: [],
							redactions: 0,
							pendingMirrors: 0,
							hasMore: false,
						});
					}
					return Response.json({}, { status: 404 });
				};

				const domWin = win as unknown as globalThis.Window;
				const room = await openOwnerRoom(domWin);
				const appScope = Effect.runSync(Scope.make());
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: `/t/${threadId}`,
						rootDocument: doc,
						...ownerRoomOptions(room),
						workspace: {
							activeThreadId: threadId,
							threads: {
								[threadId]: createThreadViewData({
									threadId,
									hostId,
									title: "Lazy Memory Thread",
									rows: [],
								}),
							},
						},
					}),
				);
				try {
					await Effect.runPromise(mounted.controller.hydrateClient());
					await Effect.runPromise(bindOwnerRoom(domWin, doc, mounted, room, appScope));
					await flushMicrotasks(30);
					await new Promise((resolve) => setTimeout(resolve, 25));
					await flushMicrotasks(15);

					expect(eventsCount).toBeGreaterThanOrEqual(2);
					expect(memoryRequests).toEqual([]);

					const openBtn = container.querySelector<HTMLElement>(
						'[data-room-action="open-memories"]',
					);
					expect(openBtn).not.toBeNull();
					openBtn?.click();
					await flushMicrotasks(25);
					await new Promise((resolve) => setTimeout(resolve, 25));
					await flushMicrotasks(15);

					expect(memoryRequests).toEqual(["/room/memory?offset=0&limit=50"]);
					expect(
						container.querySelector('[data-slot="memories-drawer"] [data-memory-id="mem_lazy_1"]')
							?.textContent ?? "",
					).toContain("Leave packages at back porch");

					pushHomeOnNextEvents?.();
					await flushMicrotasks(25);
					await new Promise((resolve) => setTimeout(resolve, 25));
					await flushMicrotasks(15);
					expect(memoryRequests).toEqual([
						"/room/memory?offset=0&limit=50",
						"/room/memory?offset=0&limit=50",
					]);
				} finally {
					pushHomeOnNextEvents?.();
					eventsGate.resolve(Response.json({ after: 0, rows: [] }));
					await Effect.runPromise(Scope.close(appScope, Exit.void));
					await Effect.runPromise(mounted.dispose());
				}
			},
			{
				url: "https://hudson.local/t/thr_01J9MANT000000000000000321#room=test_nonce",
				width: 1280,
				height: 800,
			},
		);
	});

	test("33. Plan 037: loadMemories paginates across partial pages whenever hasMore is true", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const memory = createMemoryIndexedDb();
				const winRecord = win as unknown as Record<string, unknown>;
				winRecord.indexedDB = memory.factory;
				const threadId = "thr_01J9MANT000000000000000331";
				const hostId = "host_mem_partial_1";
				const accountId = "acct_mem_partial_1";
				const principalId = "p_mem_partial_1";
				const projectId = "proj_01J9MANT000000000000000332";
				const memoryRequests: string[] = [];
				const eventsGate = Promise.withResolvers<Response>();

				winRecord.fetch = async (input: RequestInfo | URL) => {
					const rawUrl =
						typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const url = new URL(rawUrl, "https://hudson.local");
					if (url.pathname === "/room/open") {
						return Response.json({ session: "sess_mem_p", renewal: "ren_mem_p" });
					}
					if (url.pathname === "/room/info") {
						return Response.json({
							threadId,
							hostId,
							accountId,
							principalId,
							title: "Partial Memory Pagination Test",
							projectId,
							executive: true,
						});
					}
					if (url.pathname === "/room/events") {
						return eventsGate.promise;
					}
					if (url.pathname === "/room/memory") {
						memoryRequests.push(`${url.pathname}${url.search}`);
						const offset = Number(url.searchParams.get("offset") ?? "0");
						if (offset === 0) {
							return Response.json({
								hits: Array.from({ length: 6 }, (_, i) => ({
									entryId: `mem_p_${i}`,
									category: "preference",
									privacy: "normal",
									tags: [],
									subject: `Subject ${i}`,
									text: `Partial page item ${i}`,
									revision: 1,
								})),
								unresolvedMirrors: [],
								hasMore: true,
							});
						}
						return Response.json({
							hits: Array.from({ length: 4 }, (_, i) => ({
								entryId: `mem_p_${6 + i}`,
								category: "preference",
								privacy: "normal",
								tags: [],
								subject: `Subject ${6 + i}`,
								text: `Partial page item ${6 + i}`,
								revision: 1,
							})),
							unresolvedMirrors: [],
							hasMore: false,
						});
					}
					if (url.pathname === "/room/project") {
						return new Response(null, { status: 204 });
					}
					if (url.pathname === "/room/query" || url.pathname === "/room/mutate") {
						return Response.json({ result: { profiles: [] } });
					}
					if (url.pathname === "/room/setup") {
						return Response.json({ setup: null, directory: [] });
					}
					if (url.pathname === "/room/inspect") {
						return Response.json({
							missions: [],
							roster: [],
							memory: [],
							evidence: [],
							redactions: 0,
							pendingMirrors: 0,
							hasMore: false,
						});
					}
					return Response.json({}, { status: 404 });
				};

				const domWin = win as unknown as globalThis.Window;
				const room = await openOwnerRoom(domWin);
				const appScope = Effect.runSync(Scope.make());
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: `/t/${threadId}`,
						rootDocument: doc,
						...ownerRoomOptions(room),
						workspace: {
							activeThreadId: threadId,
							threads: {
								[threadId]: createThreadViewData({
									threadId,
									hostId,
									title: "Partial Memory Thread",
									rows: [],
								}),
							},
						},
					}),
				);
				try {
					await Effect.runPromise(mounted.controller.hydrateClient());
					await Effect.runPromise(bindOwnerRoom(domWin, doc, mounted, room, appScope));
					await flushMicrotasks(20);
					const openBtn = container.querySelector<HTMLElement>(
						'[data-room-action="open-memories"]',
					);
					expect(openBtn).not.toBeNull();
					openBtn?.click();
					await flushMicrotasks(30);
					await new Promise((resolve) => setTimeout(resolve, 35));
					await flushMicrotasks(20);

					expect(memoryRequests).toEqual([
						"/room/memory?offset=0&limit=50",
						"/room/memory?offset=6&limit=50",
					]);
					for (let i = 0; i < 10; i += 1) {
						expect(
							container.querySelector(`[data-slot="memories-drawer"] [data-memory-id="mem_p_${i}"]`)
								?.textContent ?? "",
						).toContain(`Partial page item ${i}`);
					}
				} finally {
					eventsGate.resolve(Response.json({ after: 0, rows: [] }));
					await Effect.runPromise(Scope.close(appScope, Exit.void));
					await Effect.runPromise(mounted.dispose());
				}
			},
			{
				url: "https://hudson.local/t/thr_01J9MANT000000000000000331#room=test_nonce",
				width: 1280,
				height: 800,
			},
		);
	});

	test("34. Plan 042: per-controller hostScreensRenderer and roomExtrasRenderer isolate concurrent mounts, dispose cleanly, and never leak to SSR", async () => {
		await withHappyDomAsync(
			async (_win, doc) => {
				const containerA = doc.createElement("div");
				const containerB = doc.createElement("div");
				doc.body.append(containerA, containerB);

				const liveHostRenderer: HostScreensView = {
					replaces: (target) =>
						target.kind === "hosts" ||
						(target.kind === "settings" && target.screenId === "account"),
					render: (h, target) =>
						h.div
							.attrs({
								"data-slot": "host-screen",
								"data-live-kind": target.kind,
							})
							.children(
								target.kind === "hosts"
									? h.section.attr("data-slot", "host-fleet").children("Live host fleet A")
									: h.section.attr("data-slot", "live-account").children("Live account A"),
							),
				};
				const extrasRenderer: RoomExtrasRenderer = (h) =>
					h.div.attr("data-slot", "room-extras").children("Live room extras A");

				const appA = await Effect.runPromise(
					mountHudsonApp(containerA, {
						initialHref: "/hosts",
						rootDocument: doc,
						roomBinding: { scope: "acct_iso_a", thread: "thr_iso_a" },
						workspace: {
							threads: {
								thr_iso_a: createThreadViewData({
									threadId: "thr_iso_a",
									title: "Chief A",
									rows: [],
								}),
							},
							hosts: [
								{
									host: {
										hostId: "host_a",
										name: "Alpha Host",
										kind: "mac",
										version: "1.0.0",
										rev: 1,
										hubOnline: true,
										lastSeenAt: 1_700_000_000_000,
									},
									reach: "reachable",
									directCarrier: "quic",
									halted: false,
								},
							],
						},
					}),
				);
				const appB = await Effect.runPromise(
					mountHudsonApp(containerB, {
						initialHref: "/hosts",
						rootDocument: doc,
						roomBinding: { scope: "acct_iso_b", thread: "thr_iso_b" },
						workspace: {
							threads: {
								thr_iso_b: createThreadViewData({
									threadId: "thr_iso_b",
									title: "Chief B",
									rows: [],
								}),
							},
							hosts: [
								{
									host: {
										hostId: "host_b",
										name: "Beta Host",
										kind: "mac",
										version: "1.0.0",
										rev: 1,
										hubOnline: true,
										lastSeenAt: 1_700_000_000_000,
									},
									reach: "reachable",
									directCarrier: "quic",
									halted: false,
								},
							],
						},
					}),
				);
				try {
					const disposeHostA = appA.controller.setHostScreensRenderer(liveHostRenderer);
					const disposeExtrasA = appA.controller.setRoomExtrasRenderer(extrasRenderer);
					await flushMicrotasks();

					expect(Boolean(containerA.querySelector('[data-slot="host-screen"]'))).toBe(true);
					expect(containerA.querySelector('[data-slot="host-fleet"]')?.textContent).toBe(
						"Live host fleet A",
					);
					expect(Boolean(containerA.querySelector('[data-slot="hosts-screen"]'))).toBe(false);
					expect(Boolean(containerA.querySelector('[data-slot="host-screen-loading"]'))).toBe(
						false,
					);

					expect(Boolean(containerB.querySelector('[data-slot="hosts-screen"]'))).toBe(true);
					expect(Boolean(containerB.querySelector('[data-slot="host-screen"]'))).toBe(false);
					expect(Boolean(containerB.querySelector('[data-slot="host-screen-loading"]'))).toBe(
						false,
					);

					await Effect.runPromise(appA.controller.openSettings("account"));
					await Effect.runPromise(appB.controller.openSettings("account"));
					await flushMicrotasks();
					expect(Boolean(containerA.querySelector('[data-slot="live-account"]'))).toBe(true);
					expect(Boolean(containerB.querySelector('[data-slot="live-account"]'))).toBe(false);

					await Effect.runPromise(appA.controller.closeSettings());
					await Effect.runPromise(appB.controller.closeSettings());
					await Effect.runPromise(appA.controller.navigate("/chief"));
					await Effect.runPromise(appB.controller.navigate("/chief"));
					await flushMicrotasks();
					expect(containerA.querySelector('[data-slot="room-extras"]')?.textContent).toBe(
						"Live room extras A",
					);
					expect(Boolean(containerB.querySelector('[data-slot="room-extras"]'))).toBe(false);

					const ssrHosts = await Effect.runPromise(renderHudsonAppSsr({ initialHref: "/hosts" }));
					expect(ssrHosts.html).toContain('data-b1-placeholder="true"');
					expect(ssrHosts.html).not.toContain("Live host fleet A");
					expect(ssrHosts.html).not.toContain('data-slot="host-screen-loading"');

					const replacement: HostScreensView = {
						replaces: () => true,
						render: (h) => h.div.attr("data-slot", "host-screen").children("Replacement"),
					};
					appA.controller.setHostScreensRenderer(replacement);
					disposeHostA();
					expect(appA.controller.getHostScreensRenderer()).toBe(replacement);
					disposeExtrasA();
					disposeExtrasA();
					expect(appA.controller.getRoomExtrasRenderer()).toBeUndefined();
				} finally {
					await Effect.runPromise(appA.dispose());
					await Effect.runPromise(appB.dispose());
				}
				expect(appA.controller.getHostScreensRenderer()).toBeUndefined();
				expect(appA.controller.getRoomExtrasRenderer()).toBeUndefined();
			},
			{ url: "https://hudson.local/hosts", width: 1280, height: 800 },
		);
	});

	test("35. Plan 042: Settings search covers live and offline terms", async () => {
		await withHappyDomAsync(
			async (_win, doc) => {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: "/settings/general",
						rootDocument: doc,
					}),
				);
				try {
					await flushMicrotasks();
					const queries: readonly [string, string][] = [
						["1Password", "tools"],
						["Hire notices", "preauthorisations"],
						["Quiet hours", "notifications"],
						["Appearance", "appearance"],
						["Payment order", "payments"],
					];
					for (const [term, expectedScreen] of queries) {
						mounted.controller.updateWorkspace((prev) => ({
							...prev,
							settings: { ...prev.settings, sectionFilter: term },
						}));
						await flushMicrotasks();
						expect(
							container.querySelector(`[data-settings-screen-link="${expectedScreen}"]`),
						).not.toBeNull();
					}
				} finally {
					await Effect.runPromise(mounted.dispose());
				}
			},
			{ url: "https://hudson.local/settings/general", width: 1280, height: 800 },
		);
	});

	test("36. Plan 042: unified room action registry enforces unique names, single-fires across mountEl and doc.body fallback, isolates concurrent mounts, and aborts on unmount", async () => {
		const registry = createRoomActionRegistry();
		registry.registerAction("open-memories", () => {});
		expect(() => registry.registerAction("open-memories", () => {})).toThrow(
			"Duplicate room action registration: open-memories",
		);

		await withHappyDomAsync(
			async (win, doc) => {
				const memory = createMemoryIndexedDb();
				const winRecord = win as unknown as Record<string, unknown>;
				winRecord.indexedDB = memory.factory;
				const threadA = "thr_01J9MANT000000000000000401";
				const threadB = "thr_01J9MANT000000000000000402";
				const hostA = "host_reg_a";
				const hostB = "host_reg_b";
				const counts = {
					memoryA: 0,
					memoryB: 0,
					setupA: 0,
					watchesA: 0,
					signInA: 0,
					signInB: 0,
				};
				const eventsGate = Promise.withResolvers<Response>();

				winRecord.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
					const rawUrl =
						typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const url = new URL(rawUrl, "https://hudson.local");
					const testHeader =
						init?.headers instanceof Headers
							? init.headers.get("x-room-test")
							: (init?.headers as Record<string, string> | undefined)?.["x-room-test"];
					const isRoomB = url.searchParams.get("room") === "b" || testHeader === "b";
					if (url.pathname === "/room/open") {
						return Response.json({ session: "sess_reg", renewal: "ren_reg" });
					}
					if (url.pathname === "/room/info") {
						return Response.json(
							isRoomB
								? {
										threadId: threadB,
										hostId: hostB,
										accountId: "acct_reg_b",
										principalId: "p_reg_b",
										title: "Room B",
										projectId: "proj_01J9MANT000000000000000412",
										executive: true,
									}
								: {
										threadId: threadA,
										hostId: hostA,
										accountId: "acct_reg_a",
										principalId: "p_reg_a",
										title: "Room A",
										projectId: "proj_01J9MANT000000000000000411",
										executive: true,
									},
						);
					}
					if (url.pathname === "/room/events") {
						return eventsGate.promise;
					}
					if (url.pathname === "/room/memory") {
						if (isRoomB) counts.memoryB += 1;
						else counts.memoryA += 1;
						return Response.json({
							hits: [
								{
									entryId: "mem_reg_1",
									category: "preference",
									privacy: "normal",
									tags: [],
									subject: "Travel",
									text: "Window seat",
									revision: 1,
								},
							],
							unresolvedMirrors: [],
							hasMore: false,
						});
					}
					if (url.pathname === "/room/watches") {
						counts.watchesA += 1;
						return Response.json({
							watches: [],
							missions: [],
							ledger: [],
							guests: [],
							homeEpoch: 1,
							ops: null,
						});
					}
					if (url.pathname === "/room/setup") {
						counts.setupA += 1;
						return Response.json({ setup: null, directory: [] });
					}
					if (url.pathname === "/room/project") {
						return new Response(null, { status: 204 });
					}
					if (url.pathname === "/room/query") {
						return Response.json({ result: { profiles: [] } });
					}
					if (url.pathname === "/room/mutate") {
						const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
						if (body.method === "inference.signin.start") {
							if (isRoomB) counts.signInB += 1;
							else counts.signInA += 1;
							return Response.json({ error: "Stopped in test" }, { status: 409 });
						}
						return Response.json({ result: {} });
					}
					if (url.pathname === "/room/inspect") {
						return Response.json({
							missions: [],
							roster: [],
							memory: [],
							evidence: [],
							redactions: 0,
							pendingMirrors: 0,
							hasMore: false,
						});
					}
					return Response.json({}, { status: 404 });
				};

				const domWin = win as unknown as globalThis.Window;
				const roomA = await openOwnerRoom(domWin);
				const roomB: Awaited<ReturnType<typeof openOwnerRoom>> = {
					...roomA,
					info: {
						...roomA.info,
						threadId: threadB,
						hostId: hostB,
						accountId: "acct_reg_b",
						principalId: "p_reg_b",
						projectId: "proj_01J9MANT000000000000000412",
						title: "Room B",
					},
					authorizedFetch: (path, init) =>
						roomA.authorizedFetch(path, {
							...init,
							headers: {
								...(init?.headers as Record<string, string> | undefined),
								"x-room-test": "b",
							},
						}),
				};

				const scopeA = Effect.runSync(Scope.make());
				const scopeB = Effect.runSync(Scope.make());
				const containerA = doc.createElement("div");
				const containerB = doc.createElement("div");
				doc.body.append(containerA, containerB);

				const mountedA = await Effect.runPromise(
					mountHudsonApp(containerA, {
						initialHref: `/t/${threadA}`,
						rootDocument: doc,
						...ownerRoomOptions(roomA),
						workspace: {
							activeThreadId: threadA,
							threads: {
								[threadA]: createThreadViewData({
									threadId: threadA,
									hostId: hostA,
									title: "Room A",
									rows: [],
								}),
							},
						},
					}),
				);
				const mountedB = await Effect.runPromise(
					mountHudsonApp(containerB, {
						initialHref: `/t/${threadB}`,
						rootDocument: doc,
						...ownerRoomOptions(roomB),
						workspace: {
							activeThreadId: threadB,
							threads: {
								[threadB]: createThreadViewData({
									threadId: threadB,
									hostId: hostB,
									title: "Room B",
									rows: [],
								}),
							},
						},
					}),
				);

				let releaseA: (() => void) | undefined;
				let releaseB: (() => void) | undefined;
				try {
					await Effect.runPromise(mountedA.controller.hydrateClient());
					await Effect.runPromise(mountedB.controller.hydrateClient());
					releaseA = await Effect.runPromise(bindOwnerRoom(domWin, doc, mountedA, roomA, scopeA));
					releaseB = await Effect.runPromise(bindOwnerRoom(domWin, doc, mountedB, roomB, scopeB));
					await flushMicrotasks(25);
					await new Promise((resolve) => setTimeout(resolve, 25));
					await flushMicrotasks(15);

					expect(mountedA.mountEl).toBe(containerA);
					expect(counts.memoryA).toBe(0);
					expect(counts.memoryB).toBe(0);

					const openMemoriesA = containerA.querySelector<HTMLElement>(
						'[data-room-action="open-memories"]',
					);
					expect(openMemoriesA).not.toBeNull();
					openMemoriesA?.click();
					await flushMicrotasks(25);
					await new Promise((resolve) => setTimeout(resolve, 25));
					await flushMicrotasks(15);
					expect(counts.memoryA).toBe(1);
					expect(counts.memoryB).toBe(0);
					expect(mountedA.controller.getState().workspace.project.memoriesOpen).toBe(true);
					expect(mountedB.controller.getState().workspace.project.memoriesOpen).not.toBe(true);

					await Effect.runPromise(
						PubSub.publish(mountedA.controller.roomIntents, {
							kind: "memory",
							memoryId: "mem_reg_1",
							action: "edit",
						}),
					);
					await flushMicrotasks(10);
					expect(mountedA.controller.getState().workspace.project.editingMemory?.memoryId).toBe(
						"mem_reg_1",
					);
					expect(mountedB.controller.getState().workspace.project.editingMemory).toBeUndefined();

					const closeMemoriesBtn = doc.createElement("button");
					closeMemoriesBtn.dataset.roomAction = "close-memories";
					containerA.appendChild(closeMemoriesBtn);
					closeMemoriesBtn.click();
					await flushMicrotasks(10);
					expect(mountedA.controller.getState().workspace.project.memoriesOpen).toBe(false);
					expect(mountedA.controller.getState().workspace.project.editingMemory).toBeUndefined();

					const setupBeforeClick = counts.setupA;
					containerA.querySelector<HTMLElement>('[data-room-action="open-setup"]')?.click();
					await flushMicrotasks(20);
					expect(mountedA.controller.getState().workspace.project.setupOpen).toBe(true);
					expect(counts.setupA).toBe(setupBeforeClick + 1);
					expect(mountedB.controller.getState().workspace.project.setupOpen).not.toBe(true);

					containerA.querySelector<HTMLElement>('[data-room-action="watches"]')?.click();
					await flushMicrotasks(25);
					await new Promise((resolve) => setTimeout(resolve, 25));
					await flushMicrotasks(15);
					expect(counts.watchesA).toBe(1);
					expect(Boolean(containerA.querySelector('[data-slot="watches-drawer"]'))).toBe(true);

					const signInInsideA = containerA.querySelector<HTMLElement>(
						'[data-openai-action="signin"]',
					);
					expect(signInInsideA).not.toBeNull();
					signInInsideA?.click();
					await flushMicrotasks(20);
					expect(counts.signInA).toBe(1);
					expect(counts.signInB).toBe(0);

					releaseB();
					releaseB = undefined;
					await Effect.runPromise(Scope.close(scopeB, Exit.void));
					await flushMicrotasks(10);

					const externalSignIn = doc.createElement("button");
					externalSignIn.dataset.openaiAction = "signin";
					doc.body.appendChild(externalSignIn);
					externalSignIn.click();
					await flushMicrotasks(20);
					expect(counts.signInA).toBe(2);
					expect(counts.signInB).toBe(0);

					releaseA();
					releaseA = undefined;
					await Effect.runPromise(Scope.close(scopeA, Exit.void));
					await flushMicrotasks(10);

					const memAfterUnmount = counts.memoryA;
					const setupAfterUnmount = counts.setupA;
					const watchesAfterUnmount = counts.watchesA;
					const signInAfterUnmount = counts.signInA;
					openMemoriesA?.click();
					containerA.querySelector<HTMLElement>('[data-room-action="open-setup"]')?.click();
					containerA.querySelector<HTMLElement>('[data-room-action="watches"]')?.click();
					externalSignIn.click();
					await flushMicrotasks(20);
					expect(counts.memoryA).toBe(memAfterUnmount);
					expect(counts.setupA).toBe(setupAfterUnmount);
					expect(counts.watchesA).toBe(watchesAfterUnmount);
					expect(counts.signInA).toBe(signInAfterUnmount);
				} finally {
					eventsGate.resolve(Response.json({ after: 0, rows: [] }));
					releaseA?.();
					releaseB?.();
					await Effect.runPromise(Scope.close(scopeA, Exit.void));
					await Effect.runPromise(Scope.close(scopeB, Exit.void));
					await Effect.runPromise(mountedA.dispose());
					await Effect.runPromise(mountedB.dispose());
				}
			},
			{
				url: "https://hudson.local/t/thr_01J9MANT000000000000000401#room=test_nonce",
				width: 1280,
				height: 800,
			},
		);
	});

	test("37. DIR-04: conversational hire_notice & guard.stats cards render, dismiss locally, dispatch preauth.set, enrich Settings, and stay silent on 403", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const memory = createMemoryIndexedDb();
				const winRecord = win as unknown as Record<string, unknown>;
				winRecord.indexedDB = memory.factory;
				const threadId = "thr_01J9MANT000000000000000501";
				const hostId = "host_dir04_aaaaaaaaaaaaaaaaaa";
				const accountId = "acct_dir04_aaaaaaaaaaaaaaaaaa";
				const principalId = "p_dir04_aaaaaaaaaaaa";
				const projectId = "proj_01J9MANT000000000000000502";
				const noticeId = "not_01J9MANT000000000000000503";
				const staffId = "st_01J9MANT000000000000000504";
				const suggestionPreauth = {
					id: "pa_01J9MANT000000000000000505",
					kind: "action",
					pattern: "vcs.force",
					scope: { kind: "project", project: projectId },
					statement: "Allow force-pushing release branches",
					source: { kind: "card", interaction: "int_01J9MANT000000000000000506" },
					createdAt: "2026-12-08T12:00:00Z",
				};

				let publicForbidden = false;
				let noticeAuthorised = false;
				let suggestionInstalled = false;
				const preauthMutations: unknown[] = [];
				const eventsGate = Promise.withResolvers<Response>();

				winRecord.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
					const rawUrl =
						typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const url = new URL(rawUrl, "https://hudson.local");
					if (url.pathname === "/room/open") {
						return Response.json({ session: "sess_dir04", renewal: "ren_dir04" });
					}
					if (url.pathname === "/room/info") {
						return Response.json({
							threadId,
							hostId,
							accountId,
							principalId,
							title: "DIR-04 Room",
							projectId,
							executive: true,
						});
					}
					if (url.pathname === "/room/events") return eventsGate.promise;
					if (url.pathname === "/room/project") return new Response(null, { status: 204 });
					if (url.pathname === "/room/inspect") {
						return Response.json({
							missions: [],
							roster: [],
							memory: [],
							evidence: [],
							redactions: 0,
							pendingMirrors: 0,
							hasMore: false,
						});
					}
					if (url.pathname === "/room/query") {
						const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
						if (
							publicForbidden &&
							(body.method === "preauth.hireNotices" || body.method === "guard.stats")
						) {
							return Response.json({ error: "Public link cannot read preauths." }, { status: 403 });
						}
						if (body.method === "inference.profiles.list") {
							return Response.json({ result: { profiles: [] } });
						}
						if (body.method === "preauth.list") {
							return Response.json({
								rev: suggestionInstalled ? 2 : 1,
								result: {
									rev: suggestionInstalled ? 2 : 1,
									preauths: suggestionInstalled ? [suggestionPreauth] : [],
								},
							});
						}
						if (body.method === "preauth.hireNotices") {
							return Response.json({
								result: {
									notices: [
										{
											projectId,
											staffId,
											noticeId,
											roleId: "accountant",
											requests: [
												{
													kind: "spend",
													statement: "Pay matched supplier invoices within policy.",
												},
												{
													kind: "send",
													statement: "Send monthly ledger summaries to finance.",
												},
											],
											authorised: noticeAuthorised,
										},
									],
								},
							});
						}
						if (body.method === "guard.stats") {
							return Response.json({
								result: {
									historyVersion: 1,
									counters: {
										toolCalls: 4,
										matched: { "vcs.force": 2 },
										judged: {},
										confirmations: { judge: 2 },
										answers: { allow: 2 },
									},
									confirmations: [
										{
											id: "int_01J9MANT000000000000000506",
											threadId,
											at: 1_765_200_000_000,
											title: "Force push release",
											reason: "Repeated push check",
											source: "judge",
											status: "answered",
											outcome: "allow",
										},
									],
									refusals: [],
									suggestions: suggestionInstalled
										? []
										: [{ count: 2, preauth: suggestionPreauth }],
								},
							});
						}
						return Response.json({ result: {} });
					}
					if (url.pathname === "/room/mutate") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method?: string;
							params?: Record<string, unknown>;
						};
						if (body.method === "preauth.set") {
							preauthMutations.push(body.params);
							if (body.params?.hireNotice !== undefined) noticeAuthorised = true;
							if (body.params?.preauth !== undefined) suggestionInstalled = true;
							return Response.json({ result: { rev: preauthMutations.length } });
						}
						return Response.json({ result: {} });
					}
					return Response.json({}, { status: 404 });
				};

				const waitFor = async (check: () => boolean, label: string) => {
					const deadline = Date.now() + 3000;
					while (!check() && Date.now() < deadline) {
						await flushMicrotasks(15);
						await new Promise((resolve) => setTimeout(resolve, 15));
					}
					expect(check(), label).toBe(true);
				};

				const domWin = win as unknown as globalThis.Window;
				const room = await openOwnerRoom(domWin);
				const scope = Effect.runSync(Scope.make());
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: `/t/${threadId}`,
						rootDocument: doc,
						...ownerRoomOptions(room),
						workspace: {
							activeThreadId: threadId,
							threads: {
								[threadId]: createThreadViewData({
									threadId,
									hostId,
									title: "DIR-04 Room",
									rows: [],
								}),
							},
						},
					}),
				);
				try {
					await Effect.runPromise(mounted.controller.hydrateClient());
					const release = await Effect.runPromise(bindOwnerRoom(domWin, doc, mounted, room, scope));
					try {
						await waitFor(
							() =>
								container.querySelector(`[data-hire-notice-card="${noticeId}"]`) !== null &&
								container.querySelector(
									`[data-guard-suggestion-card="${suggestionPreauth.id}"]`,
								) !== null,
							"Both hire_notice and guard.stats suggestion cards render in the room",
						);

						const suggestionCard = container.querySelector(
							`[data-guard-suggestion-card="${suggestionPreauth.id}"]`,
						);
						const dismissBtn = suggestionCard?.querySelector<HTMLButtonElement>(
							'[data-room-action="preauth-card-dismiss"]',
						);
						expect(dismissBtn).not.toBeNull();
						dismissBtn?.click();
						await waitFor(
							() =>
								container.querySelector(
									`[data-guard-suggestion-card="${suggestionPreauth.id}"]`,
								) === null,
							"Dismiss hides suggestion card",
						);
						expect(preauthMutations).toHaveLength(0);
						expect(room.roomStorage.get(`hudson:dismissed-preauth:${projectId}`)).toContain(
							suggestionPreauth.id,
						);

						const hireCard = container.querySelector(`[data-hire-notice-card="${noticeId}"]`);
						const checkboxes = Array.from(
							hireCard?.querySelectorAll<HTMLInputElement>("input[data-hire-request-index]") ?? [],
						);
						expect(checkboxes).toHaveLength(2);
						if (checkboxes[1]) checkboxes[1].checked = false;
						hireCard
							?.querySelector<HTMLButtonElement>('[data-room-action="preauth-hire-approve"]')
							?.click();
						await waitFor(
							() =>
								preauthMutations.length === 1 &&
								container.querySelector(`[data-hire-notice-card="${noticeId}"]`) === null,
							"Approving hire notice clears the card",
						);
						expect(preauthMutations[0]).toEqual({
							hireNotice: { projectId, staffId, noticeId, indices: [0] },
						});
						expect(container.textContent ?? "").toContain("Hire notice preauthorised.");

						room.roomStorage.remove(`hudson:dismissed-preauth:${projectId}`);
						await Effect.runPromise(mounted.controller.openSettings("preauthorisations"));
						await waitFor(
							() =>
								container.querySelector(`[data-guard-suggestion="${suggestionPreauth.id}"]`) !==
								null,
							"Settings -> Preauthorisations renders guard.stats suggestion and activity",
						);
						expect(container.textContent ?? "").toContain(
							"4 tool calls · 2 confirmations (2 allowed, 0 denied) · 0 blocked",
						);
						expect(container.textContent ?? "").toContain("Force push release");
						container
							.querySelector<HTMLButtonElement>(
								`[data-guard-suggestion="${suggestionPreauth.id}"] [data-screen-action="suggestion-approve"]`,
							)
							?.click();
						await waitFor(
							() =>
								preauthMutations.length === 2 &&
								container.querySelector(`[data-guard-suggestion="${suggestionPreauth.id}"]`) ===
									null,
							"Settings suggestion approve dispatches preauth.set and clears suggestion",
						);
						expect(preauthMutations[1]).toEqual({ preauth: suggestionPreauth });
					} finally {
						release();
					}

					suggestionInstalled = false;
					noticeAuthorised = false;
					publicForbidden = true;
					const publicScope = Effect.runSync(Scope.make());
					const publicRelease = await Effect.runPromise(
						bindOwnerRoom(domWin, doc, mounted, room, publicScope),
					);
					try {
						await Effect.runPromise(mounted.controller.closeSettings());
						await flushMicrotasks(25);
						await new Promise((resolve) => setTimeout(resolve, 25));
						await flushMicrotasks(15);
						expect(Boolean(container.querySelector(`[data-hire-notice-card="${noticeId}"]`))).toBe(
							false,
						);
						expect(
							container.querySelector(`[data-guard-suggestion-card="${suggestionPreauth.id}"]`),
						).toBeNull();
						expect(Boolean(container.querySelector('[data-slot="room-inline-alert"]'))).toBe(false);
					} finally {
						publicRelease();
						await Effect.runPromise(Scope.close(publicScope, Exit.void));
					}
				} finally {
					eventsGate.resolve(Response.json({ after: 0, rows: [] }));
					await Effect.runPromise(Scope.close(scope, Exit.void));
					await Effect.runPromise(mounted.dispose());
				}
			},
			{
				url: "https://hudson.local/t/thr_01J9MANT000000000000000501#room=test_nonce",
				width: 1280,
				height: 800,
			},
		);
	});

	test("38. DIR-04: rapid synchronous double-click on Preauthorise emits exactly 1 /room/mutate request and preserves concurrent card busyKey", async () => {
		await withHappyDomAsync(
			async (win, doc) => {
				const memory = createMemoryIndexedDb();
				const winRecord = win as unknown as Record<string, unknown>;
				winRecord.indexedDB = memory.factory;
				const threadId = "thr_01J9MANT000000000000000511";
				const hostId = "host_dir04_dbl_aaaaaaaaaaaaaa";
				const accountId = "acct_dir04_dbl_aaaaaaaaaaaaaa";
				const principalId = "p_dir04_dbl_aaaaaaaaa";
				const projectId = "proj_01J9MANT000000000000000512";
				const noticeId = "not_01J9MANT000000000000000513";
				const staffId = "st_01J9MANT000000000000000514";
				const suggestionPreauth = {
					id: "pa_01J9MANT000000000000000515",
					kind: "action",
					pattern: "vcs.force",
					scope: { kind: "project", project: projectId },
					statement: "Allow force-pushing release branches",
					source: { kind: "card", interaction: "int_01J9MANT000000000000000516" },
					createdAt: "2026-12-08T12:00:00Z",
				};

				const preauthMutations: unknown[] = [];
				const mutateGates: Array<PromiseWithResolvers<Response>> = [];
				const eventsGate = Promise.withResolvers<Response>();
				let noticeAuthorised = false;
				let suggestionInstalled = false;

				winRecord.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
					const rawUrl =
						typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const url = new URL(rawUrl, "https://hudson.local");
					if (url.pathname === "/room/open") {
						return Response.json({ session: "sess_dir04_dbl", renewal: "ren_dir04_dbl" });
					}
					if (url.pathname === "/room/info") {
						return Response.json({
							threadId,
							hostId,
							accountId,
							principalId,
							title: "DIR-04 Double Click Room",
							projectId,
							executive: true,
						});
					}
					if (url.pathname === "/room/events") return eventsGate.promise;
					if (url.pathname === "/room/project") return new Response(null, { status: 204 });
					if (url.pathname === "/room/inspect") {
						return Response.json({
							missions: [],
							roster: [],
							memory: [],
							evidence: [],
							redactions: 0,
							pendingMirrors: 0,
							hasMore: false,
						});
					}
					if (url.pathname === "/room/query") {
						const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
						if (body.method === "inference.profiles.list") {
							return Response.json({ result: { profiles: [] } });
						}
						if (body.method === "preauth.hireNotices") {
							return Response.json({
								result: {
									notices: [
										{
											projectId,
											staffId,
											noticeId,
											roleId: "accountant",
											requests: [{ kind: "spend", statement: "Pay matched invoices." }],
											authorised: noticeAuthorised,
										},
									],
								},
							});
						}
						if (body.method === "guard.stats") {
							return Response.json({
								result: {
									historyVersion: 1,
									counters: {
										toolCalls: 2,
										matched: { "vcs.force": 2 },
										judged: {},
										confirmations: { judge: 2 },
										answers: { allow: 2 },
									},
									confirmations: [],
									refusals: [],
									suggestions: suggestionInstalled
										? []
										: [{ count: 2, preauth: suggestionPreauth }],
								},
							});
						}
						return Response.json({ result: {} });
					}
					if (url.pathname === "/room/mutate") {
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							method?: string;
							params?: Record<string, unknown>;
						};
						if (body.method === "preauth.set") {
							preauthMutations.push(body.params);
							if (body.params?.hireNotice !== undefined) noticeAuthorised = true;
							if (body.params?.preauth !== undefined) suggestionInstalled = true;
							const gate = Promise.withResolvers<Response>();
							mutateGates.push(gate);
							return gate.promise;
						}
						return Response.json({ result: {} });
					}
					return Response.json({}, { status: 404 });
				};

				const waitFor = async (check: () => boolean, label: string) => {
					const deadline = Date.now() + 3000;
					while (!check() && Date.now() < deadline) {
						await flushMicrotasks(15);
						await new Promise((resolve) => setTimeout(resolve, 15));
					}
					expect(check(), label).toBe(true);
				};

				const domWin = win as unknown as globalThis.Window;
				const room = await openOwnerRoom(domWin);
				const scope = Effect.runSync(Scope.make());
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountHudsonApp(container, {
						initialHref: `/t/${threadId}`,
						rootDocument: doc,
						...ownerRoomOptions(room),
						workspace: {
							activeThreadId: threadId,
							threads: {
								[threadId]: createThreadViewData({
									threadId,
									hostId,
									title: "DIR-04 Double Click Room",
									rows: [],
								}),
							},
						},
					}),
				);
				try {
					await Effect.runPromise(mounted.controller.hydrateClient());
					const release = await Effect.runPromise(bindOwnerRoom(domWin, doc, mounted, room, scope));
					try {
						await waitFor(
							() =>
								container.querySelector(`[data-hire-notice-card="${noticeId}"]`) !== null &&
								container.querySelector(
									`[data-guard-suggestion-card="${suggestionPreauth.id}"]`,
								) !== null,
							"Both hire_notice and suggestion cards render",
						);

						const hireBtn = container.querySelector<HTMLButtonElement>(
							`[data-hire-notice-card="${noticeId}"] [data-room-action="preauth-hire-approve"]`,
						);
						expect(hireBtn).not.toBeNull();
						hireBtn?.click();
						hireBtn?.click();

						await waitFor(() => mutateGates.length === 1, "First mutate request reaches fetch");
						await flushMicrotasks(25);
						await new Promise((resolve) => setTimeout(resolve, 25));
						expect(preauthMutations).toHaveLength(1);
						expect(mutateGates).toHaveLength(1);

						const suggestionBtn = container.querySelector<HTMLButtonElement>(
							`[data-guard-suggestion-card="${suggestionPreauth.id}"] [data-room-action="preauth-suggestion-approve"]`,
						);
						suggestionBtn?.click();
						await waitFor(
							() =>
								mounted.controller.getState().workspace.project.preauthCards?.busyKey ===
								`suggestion:${suggestionPreauth.id}`,
							"Second distinct card sets its own busyKey",
						);

						mutateGates[0]?.resolve(Response.json({ result: { rev: 1 } }));
						await waitFor(
							() => container.querySelector(`[data-hire-notice-card="${noticeId}"]`) === null,
							"Hire notice clears while suggestion stays busy",
						);
						expect(mounted.controller.getState().workspace.project.preauthCards?.busyKey).toBe(
							`suggestion:${suggestionPreauth.id}`,
						);

						await waitFor(() => mutateGates.length === 2, "Second distinct card dispatches");
						mutateGates[1]?.resolve(Response.json({ result: { rev: 2 } }));
						await waitFor(
							() =>
								container.querySelector(
									`[data-guard-suggestion-card="${suggestionPreauth.id}"]`,
								) === null,
							"Suggestion clears after its mutate completes",
						);
						expect(preauthMutations).toHaveLength(2);
					} finally {
						release();
					}
				} finally {
					for (const gate of mutateGates) gate.resolve(Response.json({ result: { rev: 0 } }));
					eventsGate.resolve(Response.json({ after: 0, rows: [] }));
					await Effect.runPromise(Scope.close(scope, Exit.void));
					await Effect.runPromise(mounted.dispose());
				}
			},
			{
				url: "https://hudson.local/t/thr_01J9MANT000000000000000511#room=test_nonce",
				width: 1280,
				height: 800,
			},
		);
	});

	test("39. DIR-04: revoked event (403 on /room/events) mid-/room/query prevents stale preauthCards leak on executive and non-executive rooms", async () => {
		for (const executive of [true, false]) {
			await withHappyDomAsync(
				async (win, doc) => {
					const memory = createMemoryIndexedDb();
					const winRecord = win as unknown as Record<string, unknown>;
					winRecord.indexedDB = memory.factory;
					const threadId = executive
						? "thr_01J9MANT000000000000000521"
						: "thr_01J9MANT000000000000000522";
					const hostId = "host_dir04_rev_aaaaaaaaaaaaaa";
					const accountId = "acct_dir04_rev_aaaaaaaaaaaaaa";
					const principalId = "p_dir04_rev_aaaaaaaaa";
					const projectId = executive ? "proj_01J9MANT000000000000000523" : undefined;
					const noticeId = "not_01J9MANT000000000000000524";
					const staffId = "st_01J9MANT000000000000000525";

					const queryGate = Promise.withResolvers<void>();
					const eventsGate = Promise.withResolvers<Response>();
					let preauthQueryStarted = false;
					let preauthQuerySignal: AbortSignal | undefined;

					winRecord.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
						const rawUrl =
							typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
						const url = new URL(rawUrl, "https://hudson.local");
						if (url.pathname === "/room/open") {
							return Response.json({ session: "sess_dir04_rev", renewal: "ren_dir04_rev" });
						}
						if (url.pathname === "/room/renew") {
							return new Response("revoked", { status: 403 });
						}
						if (url.pathname === "/room/info") {
							return Response.json({
								threadId,
								hostId,
								accountId,
								principalId,
								title: "DIR-04 Revoke Room",
								projectId: projectId ?? null,
								executive,
							});
						}
						if (url.pathname === "/room/events") return eventsGate.promise;
						if (url.pathname === "/room/project") return new Response(null, { status: 204 });
						if (url.pathname === "/room/inspect") {
							return Response.json({
								missions: [],
								roster: [],
								memory: [],
								evidence: [],
								redactions: 0,
								pendingMirrors: 0,
								hasMore: false,
							});
						}
						if (url.pathname === "/room/query") {
							const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
							if (body.method === "inference.profiles.list") {
								return Response.json({ result: { profiles: [] } });
							}
							if (body.method === "preauth.hireNotices") {
								preauthQueryStarted = true;
								preauthQuerySignal = init?.signal ?? undefined;
								await queryGate.promise;
								return Response.json({
									result: {
										notices: [
											{
												projectId: projectId ?? "proj_01J9MANT000000000000000529",
												staffId,
												noticeId,
												roleId: "accountant",
												requests: [{ kind: "spend", statement: "Pay stale invoice." }],
												authorised: false,
											},
										],
									},
								});
							}
							if (body.method === "guard.stats") {
								await queryGate.promise;
								return Response.json({
									result: {
										historyVersion: 1,
										counters: {
											toolCalls: 2,
											matched: {},
											judged: {},
											confirmations: {},
											answers: {},
										},
										confirmations: [],
										refusals: [],
										suggestions: [],
									},
								});
							}
							return Response.json({ result: {} });
						}
						return Response.json({}, { status: 404 });
					};

					const waitFor = async (check: () => boolean, label: string) => {
						const deadline = Date.now() + 3000;
						while (!check() && Date.now() < deadline) {
							await flushMicrotasks(15);
							await new Promise((resolve) => setTimeout(resolve, 15));
						}
						expect(check(), label).toBe(true);
					};

					const domWin = win as unknown as globalThis.Window;
					const room = await openOwnerRoom(domWin);
					const scope = Effect.runSync(Scope.make());
					const container = doc.createElement("div");
					doc.body.appendChild(container);
					const mounted = await Effect.runPromise(
						mountHudsonApp(container, {
							initialHref: `/t/${threadId}`,
							rootDocument: doc,
							...ownerRoomOptions(room),
							workspace: {
								activeThreadId: threadId,
								threads: {
									[threadId]: createThreadViewData({
										threadId,
										hostId,
										title: "DIR-04 Revoke Room",
										rows: [],
									}),
								},
							},
						}),
					);
					try {
						await Effect.runPromise(mounted.controller.hydrateClient());
						const release = await Effect.runPromise(
							bindOwnerRoom(domWin, doc, mounted, room, scope),
						);
						try {
							await waitFor(() => preauthQueryStarted, "In-flight /room/query started");
							eventsGate.resolve(new Response("revoked", { status: 403 }));
							await waitFor(
								() => preauthQuerySignal?.aborted === true,
								"Revoked event aborts in-flight preauth queries",
							);
							queryGate.resolve();
							await flushMicrotasks(25);
							await new Promise((resolve) => setTimeout(resolve, 25));
							await flushMicrotasks(15);
							expect(mounted.controller.getState().workspace.project.preauthCards).toBeUndefined();
							expect(
								Boolean(container.querySelector(`[data-hire-notice-card="${noticeId}"]`)),
							).toBe(false);
						} finally {
							release();
						}
					} finally {
						queryGate.resolve();
						eventsGate.resolve(Response.json({ after: 0, rows: [] }));
						await Effect.runPromise(Scope.close(scope, Exit.void));
						await Effect.runPromise(mounted.dispose());
					}
				},
				{
					url: `https://hudson.local/t/${executive ? "thr_01J9MANT000000000000000521" : "thr_01J9MANT000000000000000522"}#room=test_nonce`,
					width: 1280,
					height: 800,
				},
			);
		}
	});
});

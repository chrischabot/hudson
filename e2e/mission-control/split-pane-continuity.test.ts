import { expect, test } from "bun:test";
import { startDaemon } from "../settings/room.ts";
import { openWave1Browser } from "./wave1-browser.ts";

test("DOM-preserving 2-pane split swap retains exact DOM node identity, draft & scroll, and Cmd+N opens under 250 ms with 200 seeded threads", async () => {
	await using stack = new AsyncDisposableStack();
	const daemon = await startDaemon(stack);
	const hostId = daemon.hostId;
	const createdIds = Array.from(
		{ length: 200 },
		(_, i) => `thr_${String(i + 1).padStart(26, "0")}`,
	);
	await Promise.all(
		createdIds.slice(0, 20).map((threadId, idx) =>
			daemon.call("thread.create", {
				threadId,
				title: `Seeded thread ${idx + 1}`,
			}),
		),
	);

	const { page } = await openWave1Browser(stack, `/t/${createdIds[0]}`);
	const result = await page.evaluate(
		async ({ hostId: hId, ids }) => {
			const { Effect, mountHudsonApp, createThreadViewData } = window.__w1;
			const tick = () =>
				new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
			const dirThreads = new Map<string, unknown>();
			const threadMap: Record<string, unknown> = {};
			const now = 1_700_000_000_000;
			for (let i = 0; i < ids.length; i += 1) {
				const id = ids[i] ?? "";
				const title = `Thread ${i + 1}`;
				dirThreads.set(id, {
					threadId: id,
					hostId: hId,
					rev: 1,
					title,
					titleSource: "user",
					kind: "thread",
					workKind: "unknown",
					access: { level: "workspace", additions: [] },
					lifecycle: "live",
					placement: { state: "here", arbiter: "settled", epoch: 1 },
					residency: "loaded",
					activity: { kind: "idle" },
					attention: {
						approvals: 0,
						questions: 0,
						planReviews: 0,
						secrets: 0,
						decisions: 0,
						oldestPendingAt: null,
						nextInteractionId: null,
					},
					container: { kind: "ordinary" },
					createdAt: now - i * 100,
					lastInputAt: null,
					lastActivityAt: now - i * 100,
					latestRun: null,
					lastVisitedAt: now - i * 100,
					queued: 0,
					activeConversation: "conv_1",
					head: null,
					pinnedAt: null,
					pinOrderKey: null,
					snoozedUntil: null,
					settledAt: null,
				});
				threadMap[id] = createThreadViewData({
					threadId: id,
					hostId: hId,
					title,
					rows: Array.from({ length: 12 }, (_, r) => ({
						kind: "response",
						key: `${id}:r:${r}`,
						turn: `t:${r}`,
						at: now + r,
						streaming: false,
						model: "gpt-5.2",
						final: true,
						blocks: [{ kind: "text", key: `b:${r}`, markdown: `Line ${r}`, state: "done" }],
					})),
				});
			}

			const root = document.getElementById("app");
			if (!root) throw new Error("Missing app root");
			const thrA = ids[0] ?? "";
			const thrB = ids[1] ?? "";
			const mounted = await Effect.runPromise(
				mountHudsonApp(root, {
					initialHref: `/t/${thrA}`,
					rootDocument: document,
					workspace: {
						activeThreadId: thrA,
						directory: {
							seq: 1,
							threads: dirThreads,
							hosts: new Map([
								[
									hId,
									{
										hostId: hId,
										name: "Local Host",
										kind: "local",
										capabilities: [],
										reach: "reachable",
									},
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
						threads: threadMap,
					},
				}),
			);
			await Effect.runPromise(mounted.controller.hydrateClient());
			await tick();

			mounted.controller.dispatchWorkbenchAction({
				type: "split.drop",
				threadId: thrB,
				side: "right",
			});
			await tick();

			const panesBefore = Array.from(
				root.querySelectorAll<HTMLElement>('[data-slot="split-thread-pane"]'),
			);
			const paneA = panesBefore.find((p) => p.getAttribute("data-thread-id") === thrA) ?? null;
			const composerA =
				paneA?.querySelector<HTMLTextAreaElement>('[data-slot="composer-textarea"]') ?? null;
			if (composerA) {
				composerA.value = "Unsent split draft";
				composerA.dispatchEvent(new Event("input", { bubbles: true }));
			}
			const scrollEl =
				paneA?.querySelector<HTMLElement>('[data-slot="thread-transcript"]') ?? paneA;
			if (scrollEl) scrollEl.scrollTop = 180;
			const initialScroll = scrollEl?.scrollTop ?? -1;

			mounted.controller.dispatchWorkbenchAction({ type: "split.swap" });
			await tick();

			const panesAfter = Array.from(
				root.querySelectorAll<HTMLElement>('[data-slot="split-thread-pane"]'),
			);
			const paneAAfter = panesAfter.find((p) => p.getAttribute("data-thread-id") === thrA) ?? null;
			const composerAAfter =
				paneAAfter?.querySelector<HTMLTextAreaElement>('[data-slot="composer-textarea"]') ?? null;
			const scrollAfter =
				paneAAfter?.querySelector<HTMLElement>('[data-slot="thread-transcript"]') ?? paneAAfter;

			const t0 = performance.now();
			await Effect.runPromise(mounted.controller.navigate("/new"));
			await Promise.resolve();
			const cmdNMs = performance.now() - t0;
			const hasNewComposer = root.querySelector('[data-slot="composer-textarea"]') !== null;

			await Effect.runPromise(mounted.dispose());
			return {
				paneCount: panesBefore.length,
				samePaneNode: paneAAfter === paneA,
				sameComposerNode: composerAAfter === composerA,
				draftValue: composerAAfter?.value ?? "",
				initialScroll,
				scrollPreserved: (scrollAfter?.scrollTop ?? -2) === initialScroll,
				cmdNMs,
				hasNewComposer,
			};
		},
		{ hostId, ids: createdIds },
	);

	expect(result.paneCount).toBe(2);
	expect(result.samePaneNode).toBe(true);
	expect(result.sameComposerNode).toBe(true);
	expect(result.draftValue).toBe("Unsent split draft");
	expect(result.scrollPreserved).toBe(true);
	expect(result.cmdNMs).toBeLessThan(250);
	expect(result.hasNewComposer).toBe(true);
}, 120_000);

test("MilestoneEditor (6 kinds x 3 states, zero delete), OrphanDrafts (7 kinds), Daily, TabSearch/QuickOpen & lockstep Analytics operate cohesively", async () => {
	await using stack = new AsyncDisposableStack();
	const { page } = await openWave1Browser(stack, "/today");
	const res = await page.evaluate(async () => {
		const {
			renderView,
			MilestoneEditor,
			OrphanDraftsView,
			DailyView,
			TabSearchModal,
			AnalyticsView,
			filterTabSearchItems,
		} = window.__w1;

		const host = document.getElementById("app");
		if (!host) throw new Error("Missing app root");
		const cleanups: (() => Promise<void>)[] = [];
		const renderInto = async (build: (h: unknown) => unknown) => {
			cleanups.push(await renderView(host, build));
		};

		await renderInto((h) =>
			MilestoneEditor(h, {
				milestones: [
					{ id: "m1", title: "Ship feature", kind: "feature", state: "planned" },
					{ id: "m2", title: "Fix bug", kind: "bug", state: "completed" },
					{ id: "m3", title: "Audit bench", kind: "benchmark", state: "abandoned" },
				],
				emit: () => "noop",
				onTransition: (id: string, kind: string, state: string) => `${id}:${kind}:${state}`,
				onAdd: (kind: string) => `add:${kind}`,
			}),
		);
		const milestoneCount = host.querySelectorAll('[data-slot="milestone-row"]').length;
		const hasDelete = (host.textContent ?? "").toLowerCase().includes("delete");

		await renderInto((h) =>
			OrphanDraftsView(h, {
				drafts: (
					["draft", "message", "answer", "instructions", "scratchpad", "plan", "legacy"] as const
				).map((kind, i) => ({
					id: `od-${i}`,
					kind,
					title: `Orphan ${kind}`,
					preview: `Preview ${kind}`,
					updatedAtMs: 1_700_000_000_000 + i,
				})),
				activeKind: "all",
				onFilterKind: (k: string) => `filter:${k}`,
			}),
		);
		const orphanCount = host.querySelectorAll('[data-slot="orphan-draft-row"]').length;

		await renderInto((h) =>
			DailyView(h, {
				dateLabel: "2026-12-20",
				entries: [
					{
						id: "d1",
						title: "Morning brief",
						summary: "All teams green",
						timeLabel: "09:00",
						category: "brief",
					},
				],
				drafts: [],
			}),
		);
		const hasDaily = host.querySelector('[data-slot="daily-view"]') !== null;
		const hasGutter = host.querySelector('[data-slot="daily-gutter"]') !== null;

		const openTabs = [{ id: "t1", kind: "thread", title: "Alpha thread", group: "Open" }];
		const closedTabs = [{ id: "t2", kind: "thread", title: "Closed beta", group: "Closed" }];
		const files = [
			{ id: "f1", kind: "file", title: "packages/app/src/shell/view.ts", group: "Files" },
		];
		const tabMatch = filterTabSearchItems("beta", "tabs", openTabs, closedTabs, files).length;
		const fileMatch = filterTabSearchItems(
			"view.ts",
			"quick-open",
			openTabs,
			closedTabs,
			files,
		).length;

		await renderInto((h) =>
			TabSearchModal(h, {
				open: true,
				mode: "tabs",
				query: "",
				items: [...openTabs, ...closedTabs],
				selectedIndex: 0,
				onQueryChange: (q: string) => `q:${q}`,
				onSelectItem: (item: { id: string }) => `sel:${item.id}`,
				onClose: () => "close",
			}),
		);
		const hasTabSearchInput = host.querySelector('input[data-slot="tab-search-input"]') !== null;

		await renderInto((h) =>
			AnalyticsView(h, {
				summary: {
					totalTokens: 12000,
					totalTurns: 18,
					totalCostUsd: 1.42,
					p50LatencyMs: 210,
					p95LatencyMs: 640,
					maxLatencyMs: 920,
					series: [
						{ bucketLabel: "10:00", tokens: 4000, turns: 6, costUsd: 0.5, p95LatencyMs: 400 },
						{ bucketLabel: "11:00", tokens: 8000, turns: 12, costUsd: 0.92, p95LatencyMs: 640 },
					],
					spaceSqlQuery: "SELECT * FROM telemetry_daily;",
				},
			}),
		);
		const tracks = Array.from(
			host.querySelectorAll<HTMLElement>('[data-slot="analytics-chart-track"]'),
		);
		for (const tr of tracks) {
			tr.style.width = "120px";
			tr.style.overflowX = "auto";
			if (tr.firstElementChild instanceof HTMLElement) {
				tr.firstElementChild.style.minWidth = "400px";
				tr.firstElementChild.style.flexShrink = "0";
			}
		}
		if (tracks[0]) {
			tracks[0].scrollLeft = 42;
			tracks[0].dispatchEvent(new Event("scroll", { bubbles: false }));
		}
		const syncedTracks = tracks.map((t) => t.scrollLeft);
		const sqlDetails = host.querySelector<HTMLDetailsElement>('[data-slot="analytics-space-sql"]');
		const sqlInitiallyClosed = sqlDetails ? !sqlDetails.open : false;

		for (const done of cleanups) await done();
		return {
			milestoneCount,
			hasDelete,
			orphanCount,
			hasDaily,
			hasGutter,
			tabMatch,
			fileMatch,
			hasTabSearchInput,
			trackCount: tracks.length,
			syncedTracks,
			sqlInitiallyClosed,
		};
	});

	expect(res.milestoneCount).toBe(3);
	expect(res.hasDelete).toBe(false);
	expect(res.orphanCount).toBe(7);
	expect(res.hasDaily).toBe(true);
	expect(res.hasGutter).toBe(true);
	expect(res.tabMatch).toBe(1);
	expect(res.fileMatch).toBe(1);
	expect(res.hasTabSearchInput).toBe(true);
	expect(res.trackCount).toBeGreaterThanOrEqual(2);
	for (const left of res.syncedTracks) expect(left).toBe(42);
	expect(res.sqlInitiallyClosed).toBe(true);
});

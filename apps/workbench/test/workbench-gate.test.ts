import { describe, expect, test } from "bun:test";
import { UI_SPEC_CASES } from "@hudson/ui/ui-spec-showcase";
import { createShellLayoutPolicy } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Window as HappyDomWindow } from "happy-dom";
import {
	BREAK_UI_FIXTURES,
	createM334FixtureTable,
	M3_34_EXPECTED_ROWS_WORST_CASE,
	M3_34_EXPECTED_SHELL_LAYOUTS,
	M3_34_EXPECTED_VISIBLE_ORDER,
	M3_34_SHELL_VIEWPORTS,
	mountWorkbench,
	renderWorkbenchSsr,
	resolveWorkbenchAppInitialHref,
	runAcceptanceSuite1DirectoryListVisits,
	runAcceptanceSuite2ComposerHistoryBranchMove,
	runAcceptanceSuite3WakeLockRevocation,
	runAcceptanceSuite4ElementsViewersShell,
	runAcceptanceSuite5PrefsAccountsAgentsMemory,
	runB1PrivacyAuditSuite,
	runEffectUiStoryVerification,
	runW2StreamingBenchmark,
	runW3TranscriptWindowBenchmark,
	runW7ViewersBenchmark,
	type WorkbenchShellTarget,
} from "../src/index.ts";

async function withHappyDomAsync<A>(
	fn: (win: HappyDomWindow, doc: Document) => Promise<A>,
	url = "https://hudson.local/ui-spec",
	viewport: { readonly width: number; readonly height: number } = { width: 1440, height: 900 },
): Promise<A> {
	const win = new HappyDomWindow({ url, width: viewport.width, height: viewport.height });
	const keys = [
		"window",
		"document",
		"CSS",
		"CSSStyleSheet",
		"DOMMatrix",
		"HTMLElement",
		"HTMLIFrameElement",
		"Element",
		"Node",
		"SVGElement",
		"ShadowRoot",
		"HTMLButtonElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"HTMLCanvasElement",
		"HTMLImageElement",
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
		"customElements",
		"requestAnimationFrame",
		"cancelAnimationFrame",
		"getComputedStyle",
		"history",
	] as const;

	const prev = new Map<string, PropertyDescriptor | undefined>();
	const g = globalThis as Record<string, unknown>;
	const w = win as unknown as Record<string, unknown>;

	for (const k of keys) {
		prev.set(k, Object.getOwnPropertyDescriptor(g, k));
		let val: unknown;
		if (k === "window") {
			val = win;
		} else if (k === "getComputedStyle") {
			val = (el: Element) =>
				win.getComputedStyle(el as unknown as Parameters<typeof win.getComputedStyle>[0]);
		} else {
			val = w[k];
		}
		if (val !== undefined) {
			Object.defineProperty(g, k, {
				value: val,
				configurable: true,
				writable: true,
			});
		}
	}

	try {
		return await fn(win, win.document as unknown as Document);
	} finally {
		for (const k of keys) {
			const desc = prev.get(k);
			if (desc === undefined) {
				delete g[k];
			} else {
				Object.defineProperty(g, k, desc);
			}
		}
		await win.happyDOM.close();
	}
}

describe("apps/workbench Ring 5 exit gate", () => {
	test("1. renders all 30 ui-spec cases, worst-case fixtures, real /app/* deep links + wired callbacks, and honest unrun /bench + /b1-audit", async () => {
		expect(UI_SPEC_CASES.length).toBe(30);
		expect(BREAK_UI_FIXTURES.currencies.length).toBe(5);

		expect(resolveWorkbenchAppInitialHref("/app")).toBe("/today");
		expect(resolveWorkbenchAppInitialHref("/app/")).toBe("/today");
		expect(resolveWorkbenchAppInitialHref("/app/settings/account")).toBe("/settings/account");
		expect(resolveWorkbenchAppInitialHref("/app/needs-you")).toBe("/needs-you");
		expect(resolveWorkbenchAppInitialHref("/app/t/thr-1")).toBe("/t/thr-1");

		const routes = [
			"/ui-spec",
			"/m3-34",
			"/app",
			"/app/settings/account",
			"/app/needs-you",
			"/app/t/thr-1",
			"/bench",
			"/b1-audit",
		] as const;
		for (const route of routes) {
			const demoRes = await Effect.runPromise(
				renderWorkbenchSsr({ initialPathname: route, initialMode: "demo" }),
			);
			const worstRes = await Effect.runPromise(
				renderWorkbenchSsr({
					initialPathname: route,
					initialMode: "worst-case",
				}),
			);
			expect(demoRes.failures).toEqual([]);
			expect(worstRes.failures).toEqual([]);
			expect(demoRes.html.length).toBeGreaterThan(200);
			expect(worstRes.html.length).toBeGreaterThan(200);
		}

		const benchUnrunSsr = await Effect.runPromise(
			renderWorkbenchSsr({ initialPathname: "/bench" }),
		);
		expect(benchUnrunSsr.html).toContain('data-bench-state="unrun"');
		expect(benchUnrunSsr.html).toContain("Not run yet");
		expect(benchUnrunSsr.html).toContain("Pending measurement");
		expect(benchUnrunSsr.html).not.toContain(">1000<");

		const b1UnrunSsr = await Effect.runPromise(
			renderWorkbenchSsr({ initialPathname: "/b1-audit" }),
		);
		expect(b1UnrunSsr.html).toContain('data-b1-state="unrun"');
		expect(b1UnrunSsr.html).toContain('data-b1-clean="pending"');
		expect(b1UnrunSsr.html).toContain("Pending measurement");
		expect(b1UnrunSsr.html).not.toContain("Planted secrets verified");

		const benchMeasuredSsr = await Effect.runPromise(
			renderWorkbenchSsr({
				initialPathname: "/bench",
				benchPreview: {
					w2P95Ms: 1.25,
					w2SettledRerenders: 0,
					w3OracleMismatches: 0,
					w3SwitchCount: 1_000,
					w7LeakCount: 0,
				},
			}),
		);
		expect(benchMeasuredSsr.html).toContain('data-bench-state="measured"');
		expect(benchMeasuredSsr.html).toContain("1.250");

		const b1MeasuredSsr = await Effect.runPromise(
			renderWorkbenchSsr({
				initialPathname: "/b1-audit",
				b1Audit: { clean: true, findings: [] },
			}),
		);
		expect(b1MeasuredSsr.html).toContain('data-b1-state="measured"');
		expect(b1MeasuredSsr.html).toContain('data-b1-clean="true"');

		const uiSpecWorst = await Effect.runPromise(
			renderWorkbenchSsr({
				initialPathname: "/ui-spec",
				initialMode: "worst-case",
			}),
		);
		for (const specCase of UI_SPEC_CASES) {
			expect(uiSpecWorst.html).toContain(`data-case-id="${specCase.id}"`);
		}
		expect(uiSpecWorst.html).toContain(BREAK_UI_FIXTURES.ultraLongUnbreakableName);
		expect(uiSpecWorst.html).toContain(BREAK_UI_FIXTURES.ultraLongEmail);

		await withHappyDomAsync(async (_win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);
			const mounted = await Effect.runPromise(
				mountWorkbench(container, {
					initialPathname: "/ui-spec",
					initialMode: "demo",
				}),
			);
			try {
				await Promise.resolve();
				expect(container.querySelectorAll('[data-slot="workbench-ui-spec-case"]').length).toBe(30);

				mounted.setMode("worst-case");
				await Promise.resolve();
				expect(container.textContent).toContain(BREAK_UI_FIXTURES.ultraLongUnbreakableName);

				mounted.navigate("m3-34");
				await Promise.resolve();
				expect(Boolean(container.querySelector('[data-slot="workbench-m3-34"]'))).toBe(true);
			} finally {
				await Effect.runPromise(mounted.dispose());
			}
		});

		await withHappyDomAsync(async (win, doc) => {
			const deepCases = [
				{ path: "/app", expectedRoute: "/today" },
				{ path: "/app/settings/account", expectedRoute: "/settings/account" },
				{ path: "/app/needs-you", expectedRoute: "/needs-you" },
				{ path: "/app/t/thr-1", expectedRoute: "/t/thr-1" },
			] as const;

			for (const entry of deepCases) {
				const container = doc.createElement("div");
				doc.body.appendChild(container);
				const mounted = await Effect.runPromise(
					mountWorkbench(container, {
						initialPathname: entry.path,
						initialMode: "demo",
					}),
				);
				try {
					await Promise.resolve();
					expect(mounted.appController.getState().history.current.parsed.pathname).toBe(
						entry.expectedRoute,
					);
				} finally {
					await Effect.runPromise(mounted.dispose());
					container.remove();
				}
			}

			const appContainer = doc.createElement("div");
			doc.body.appendChild(appContainer);
			const mountedApp = await Effect.runPromise(
				mountWorkbench(appContainer, {
					initialPathname: "/app/t/thr-1",
					initialMode: "demo",
				}),
			);
			try {
				await Promise.resolve();
				expect(mountedApp.appController.getState().history.current.parsed.pathname).toBe(
					"/t/thr-1",
				);

				const navButtons = Array.from(
					appContainer.querySelectorAll('[data-slot="primary-nav"] button'),
				);
				const chiefBtn = navButtons.find((btn) => btn.textContent?.trim() === "Chief");
				expect(chiefBtn).toBeDefined();
				chiefBtn?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
				await mountedApp.whenIdle();
				expect(mountedApp.appController.getState().history.current.parsed.pathname).toBe("/chief");

				const settingsBtn = appContainer.querySelector("#sidebar-settings-trigger");
				expect(settingsBtn).not.toBeNull();
				settingsBtn?.dispatchEvent(
					new win.MouseEvent("click", { bubbles: true }) as unknown as Event,
				);
				await mountedApp.whenIdle();
				expect(mountedApp.appController.getState().history.settingsOpen).toBe(true);

				const saveSettingsBtn = appContainer.querySelector('[data-settings-save="general"]');
				expect(saveSettingsBtn).not.toBeNull();
				saveSettingsBtn?.dispatchEvent(
					new win.MouseEvent("click", { bubbles: true }) as unknown as Event,
				);
				await mountedApp.whenIdle();
				expect(mountedApp.appController.getState().workspace.settings.lastSavedScreen).toBe(
					"general",
				);
			} finally {
				await Effect.runPromise(mountedApp.dispose());
				appContainer.remove();
			}
		});
	});

	test("2. M3.34 independent hardcoded oracle + distinct viewport layout modes across desktop (1440px), web (1024px), and phone (390px)", async () => {
		const shells: readonly WorkbenchShellTarget[] = ["desktop", "web", "phone"];
		expect(M3_34_SHELL_VIEWPORTS.desktop.facts.viewportWidthPx).toBe(1440);
		expect(M3_34_SHELL_VIEWPORTS.web.facts.viewportWidthPx).toBe(1024);
		expect(M3_34_SHELL_VIEWPORTS.phone.facts.viewportWidthPx).toBe(390);

		const baseline = createM334FixtureTable("worst-case");
		expect(baseline.expectedPinnedOrder).toEqual(["m334_pinned_approval"]);
		expect(baseline.expectedActivityOrder.length).toBe(8);
		expect([...baseline.expectedPinnedOrder, ...baseline.expectedActivityOrder]).toEqual([
			...M3_34_EXPECTED_VISIBLE_ORDER,
		]);

		const renderedSnapshots: Array<{
			readonly shell: WorkbenchShellTarget;
			readonly widthClass: string;
			readonly sidebarMode: string;
			readonly inspectorPlacement: string;
			readonly bottomPlacement: string;
			readonly rowIds: readonly string[];
			readonly statuses: readonly string[];
			readonly pinnedFlags: readonly string[];
			readonly unreadFlags: readonly string[];
			readonly ariaLabels: readonly string[];
		}> = [];

		for (const shell of shells) {
			const spec = M3_34_SHELL_VIEWPORTS[shell];
			const expectedLayout = M3_34_EXPECTED_SHELL_LAYOUTS[shell];
			const policy = await Effect.runPromise(
				createShellLayoutPolicy({
					facts: spec.facts,
					sidebarOpen: shell !== "phone",
					sidebarPreferredWidthPx: 274,
				}),
			);
			const policySnap = await Effect.runPromise(SubscriptionRef.get(policy.snapshot));
			expect(policySnap.widthClass).toBe(expectedLayout.widthClass);
			expect(policySnap.sidebar.mode).toBe(expectedLayout.sidebarMode);
			expect(policySnap.inspectorPlacement).toBe(expectedLayout.inspectorPlacement);
			expect(policySnap.bottomPlacement).toBe(expectedLayout.bottomPlacement);

			await withHappyDomAsync(
				async (_win, doc) => {
					const container = doc.createElement("div");
					doc.body.appendChild(container);
					const mounted = await Effect.runPromise(
						mountWorkbench(container, {
							initialPathname: "/m3-34",
							initialMode: "worst-case",
							initialShell: shell,
						}),
					);
					try {
						await Promise.resolve();
						const section = container.querySelector('[data-slot="workbench-m3-34"]');
						expect(section).not.toBeNull();
						const rowEls = Array.from(container.querySelectorAll('[data-slot="directory-row"]'));
						renderedSnapshots.push({
							shell,
							widthClass: section?.getAttribute("data-width-class") ?? "",
							sidebarMode: section?.getAttribute("data-sidebar-mode") ?? "",
							inspectorPlacement: section?.getAttribute("data-inspector-placement") ?? "",
							bottomPlacement: section?.getAttribute("data-bottom-placement") ?? "",
							rowIds: rowEls.map((el) => el.getAttribute("data-thread-id") ?? ""),
							statuses: rowEls.map((el) => el.getAttribute("data-status") ?? ""),
							pinnedFlags: rowEls.map((el) => el.getAttribute("data-pinned") ?? ""),
							unreadFlags: rowEls.map((el) => el.getAttribute("data-unread") ?? ""),
							ariaLabels: rowEls.map((el) => el.getAttribute("aria-label") ?? ""),
						});
					} finally {
						await Effect.runPromise(mounted.dispose());
						container.remove();
					}
				},
				"https://hudson.local/m3-34",
				{ width: spec.facts.viewportWidthPx, height: spec.facts.viewportHeightPx },
			);
		}

		const expectedStatuses = M3_34_EXPECTED_VISIBLE_ORDER.map(
			(id) => M3_34_EXPECTED_ROWS_WORST_CASE[id]?.status ?? "",
		);
		const expectedPinnedFlags = M3_34_EXPECTED_VISIBLE_ORDER.map((id) =>
			M3_34_EXPECTED_ROWS_WORST_CASE[id]?.pinned ? "true" : "false",
		);
		const expectedUnreadFlags = M3_34_EXPECTED_VISIBLE_ORDER.map((id) =>
			M3_34_EXPECTED_ROWS_WORST_CASE[id]?.unread ? "true" : "false",
		);
		const expectedAriaLabels = M3_34_EXPECTED_VISIBLE_ORDER.map(
			(id) => M3_34_EXPECTED_ROWS_WORST_CASE[id]?.accessibleName ?? "",
		);

		for (const snap of renderedSnapshots) {
			const expectedLayout = M3_34_EXPECTED_SHELL_LAYOUTS[snap.shell];
			expect(snap.widthClass).toBe(expectedLayout.widthClass);
			expect(snap.sidebarMode).toBe(expectedLayout.sidebarMode);
			expect(snap.inspectorPlacement).toBe(expectedLayout.inspectorPlacement);
			expect(snap.bottomPlacement).toBe(expectedLayout.bottomPlacement);
			expect(snap.rowIds).toEqual(M3_34_EXPECTED_VISIBLE_ORDER);
			expect(snap.statuses).toEqual(expectedStatuses);
			expect(snap.pinnedFlags).toEqual(expectedPinnedFlags);
			expect(snap.unreadFlags).toEqual(expectedUnreadFlags);
			expect(snap.ariaLabels).toEqual(expectedAriaLabels);
		}
	});

	test("3. B1 planted-secret SSR (/pair + thread), raw window.history.state, and true two-account switch audit", async () => {
		const report = await withHappyDomAsync(async (win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);
			return runB1PrivacyAuditSuite({
				container,
				rootDocument: doc,
				targetWindow: win as unknown as Window,
			});
		});

		expect(report.transitions.length).toBe(6);
		expect(report.rawWindowHistoryStateInspected).toBe(true);
		expect(report.compactPanelPreservedSafeFilter).toBe(true);
		expect(report.twoAccountSwitchIsolated).toBe(true);
		expect(report.passed).toBe(true);
		for (const t of report.transitions) {
			expect(t.audit.clean).toBe(true);
			expect(t.audit.findings.length).toBe(0);
		}
	});

	test("4. @effect/ui Story.explore and Story.check against real @hudson/ui-logic state machines", async () => {
		const report = await runEffectUiStoryVerification();

		expect(report.passed).toBe(true);
		expect(report.machines.length).toBe(2);
		expect(report.machines.map((m) => m.machineName)).toEqual([
			"UiLogicShellLayoutPolicyMachine",
			"UiLogicHistoryOverlayDockMachine",
		]);
		expect(report.totalExploredStates).toBeGreaterThan(20);
		for (const machine of report.machines) {
			expect(machine.passed).toBe(true);
			expect(machine.exploredClosed).toBe(true);
			expect(machine.exploreDepth).toBeGreaterThanOrEqual(6);
			expect(machine.exploredStates).toBeGreaterThan(0);
			expect(machine.checkRuns).toBeGreaterThanOrEqual(40);
		}
	});

	test("5. W2 UI streaming benchmark: honest phase breakdown, headless-dom-flush disclosure, 0 settled-row re-renders, sub-8.33ms p95", async () => {
		const result = await withHappyDomAsync(async (win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);
			return runW2StreamingBenchmark({
				container,
				rootDocument: doc,
				targetWindow: win as unknown as Window,
				settledRowCount: 50,
				tokenCount: 200,
			});
		});

		expect(result.passed).toBe(true);
		expect(result.measurementMode).toBe("headless-dom-flush");
		expect(result.phaseBreakdown.updateMs.count).toBe(200);
		expect(result.phaseBreakdown.viewMs.count).toBe(200);
		expect(result.phaseBreakdown.flushMs.count).toBe(200);
		expect(result.headlessFlushMs).not.toBeNull();
		expect(result.rafFrameDeltaMs).toBeNull();
		expect(result.frameDropCount).toBeNull();
		expect(result.settledRowRerendersDuringStream).toBe(0);
		expect(result.liveTailUpdateObserved).toBe(true);
		expect(result.tokenLatency.p95Ms).toBeLessThan(8.33);
		expect(result.targetRowViewsAfterInvalidation).toBe(2);
		expect(result.otherSettledRowMaxViewsAfterInvalidation).toBeLessThanOrEqual(1);
	});

	test("6. W3 2,500-row mixed-height transcript sweep (80/120/200 x 1/2/4 MiB) + full canonical row oracle + real accounting & heap slope", async () => {
		const result = await runW3TranscriptWindowBenchmark({
			entryCount: 2_500,
			windowSizes: [80, 120, 200],
			payloadTiersBytes: [1 * 1024 * 1024, 2 * 1024 * 1024, 4 * 1024 * 1024],
			threadSwitchCount: 1_000,
		});

		expect(result.cells.length).toBe(9);
		for (const cell of result.cells) {
			expect(cell.mismatchDetails).toEqual([]);
			expect(cell.allCutsMatchedOracle).toBe(true);
			expect(cell.cutsVerified).toBe(4);
			expect(cell.actualPayloadBytes).toBeGreaterThanOrEqual(cell.targetPayloadBytes);
			expect(cell.fullHistoryBytes).toBe(cell.actualPayloadBytes);
			expect(cell.retainedWindowBytes).toBeGreaterThan(0);
			expect(cell.retainedWindowBytes).toBeLessThan(cell.fullHistoryBytes);
			expect(cell.memoryReductionRatio).toBeGreaterThan(0.85);
			expect(cell.residentMetaCount).toBeGreaterThan(0);
			expect(cell.dependencyRevision).toBeGreaterThan(0);
			expect(cell.markdownCacheCount).toBeGreaterThan(0);
			expect(cell.parsedMarkdownBlocks).toBeGreaterThan(0);
		}
		expect(result.threadSwitchRetention.switches).toBe(1_000);
		expect(result.threadSwitchRetention.boundedWithinDesktopLimits).toBe(true);
		expect(result.threadSwitchRetention.warmLeases).toBeLessThanOrEqual(32);
		expect(result.threadSwitchRetention.coldSlots).toBeLessThanOrEqual(4);
		expect(result.threadSwitchRetention.heapBeforeBytes).toBeGreaterThan(0);
		expect(result.threadSwitchRetention.heapAfterBytes).toBeGreaterThan(0);
		expect(Number.isFinite(result.threadSwitchRetention.retainedBytesPerSwitch)).toBe(true);
		expect(result.passed).toBe(true);
	});

	test("7. W7 real Ring 5 viewer engines + 50x real BrowserHost teardown leak check", async () => {
		const result = await withHappyDomAsync(async (win, doc) =>
			runW7ViewersBenchmark({
				rootDocument: doc,
				targetWindow: win as unknown as Window,
				teardownCycles: 50,
			}),
		);

		expect(result.browserFrameBitmap.passed).toBe(true);
		expect(result.browserFrameHtmlImageFallback.passed).toBe(true);
		expect(result.pierreDiff50Files.passed).toBe(true);
		expect(result.pierreDiff50Files.details.pierreEngineCount).toBe(50);
		expect(result.pdf50PagesCancellation.passed).toBe(true);
		expect(result.pdf50PagesCancellation.details.loadedPageCount).toBe(50);
		expect(result.terminalPtyFloodAndWebglFallback.passed).toBe(true);
		expect(result.mcpAppPlacementContinuity.passed).toBe(true);
		expect(result.teardown50xLeakCheck.passed).toBe(true);
		expect(result.teardown50xLeakCheck.totalControllersDisposed).toBe(250);
		expect(result.teardown50xLeakCheck.leakedObservers).toBe(0);
		expect(result.teardown50xLeakCheck.leakedListeners).toBe(0);
		expect(result.teardown50xLeakCheck.leakedObjectUrls).toBe(0);
		expect(result.teardown50xLeakCheck.leakedAbortControllers).toBe(0);
		expect(result.teardown50xLeakCheck.leakedWorkers).toBe(0);
		expect(result.teardown50xLeakCheck.undisposedControllers).toBe(0);
		expect(result.teardown50xLeakCheck.leakedWindowListeners).toBe(0);
		expect(result.teardown50xLeakCheck.leakedInstrumentedObjectUrls).toBe(0);
		expect(result.teardown50xLeakCheck.leakedInstrumentedObservers).toBe(0);
		expect(result.passed).toBe(true);
	});

	test("8. BP05 §7.3 Adversarial Cross-Cutting Acceptance Suites 1-5 (real SQLite reopen + shell ConnectedViewerHost)", async () => {
		const s1 = await runAcceptanceSuite1DirectoryListVisits();
		expect(s1.passed).toBe(true);

		const s2 = await runAcceptanceSuite2ComposerHistoryBranchMove();
		expect(s2.passed).toBe(true);

		const s3 = await runAcceptanceSuite3WakeLockRevocation();
		expect(s3.passed).toBe(true);

		const s4 = await withHappyDomAsync(async (win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);
			return runAcceptanceSuite4ElementsViewersShell({
				container,
				rootDocument: doc,
				targetWindow: win as unknown as Window,
			});
		});
		expect(s4.passed).toBe(true);

		const s5 = await runAcceptanceSuite5PrefsAccountsAgentsMemory();
		expect(s5.passed).toBe(true);
	});
});

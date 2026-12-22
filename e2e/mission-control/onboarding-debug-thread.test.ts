import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	settleDefaultProvidersFromEnv,
	validateProviderBeforeSave,
} from "@hudson/inference/provider-settlement";
import * as Effect from "effect/Effect";
import { startDaemon } from "../settings/room.ts";
import { openWave1Browser } from "./wave1-browser.ts";

const REPO = resolve(import.meta.dir, "../..");

test("4-step onboarding UI + ProviderSettlement validate-before-save + SessionImport + onboard doctor CLI + Settings Privacy", async () => {
	await using stack = new AsyncDisposableStack();
	const homeDir = await mkdtemp(join(tmpdir(), "hh-onboard-import-"));
	stack.defer(() => rm(homeDir, { recursive: true, force: true }));
	const fakeClaudeDir = join(homeDir, ".claude", "projects", "demo-proj");
	await mkdir(fakeClaudeDir, { recursive: true });
	await writeFile(
		join(fakeClaudeDir, "sess_01.jsonl"),
		[
			JSON.stringify({
				sessionId: "sess_01",
				cwd: homeDir,
				timestamp: "2026-12-20T10:00:00.000Z",
				type: "user",
				message: { role: "user", content: "Audit the queue backpressure" },
			}),
			JSON.stringify({
				sessionId: "sess_01",
				cwd: homeDir,
				timestamp: "2026-12-20T10:00:05.000Z",
				type: "assistant",
				message: { role: "assistant", content: "Backpressure bounded cleanly." },
			}),
		].join("\n"),
	);

	const daemon = await startDaemon(stack, { HOME: homeDir });
	const workspace = await mkdtemp(join(tmpdir(), "hh-onboard-ws-"));
	stack.defer(() => rm(workspace, { recursive: true, force: true }));

	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const auth = req.headers.get("authorization");
			if (auth === "Bearer sk-valid-test") {
				return Response.json({ data: [{ id: "gpt-5.2" }] }, { status: 200 });
			}
			return new Response("Unauthorized", { status: 401 });
		},
	});
	stack.defer(() => server.stop(true));

	const rejected = await Effect.runPromise(
		validateProviderBeforeSave({
			presetId: "openai",
			apiKey: "sk-bad",
			baseUrl: server.url.origin,
		}),
	);
	expect(rejected.ok).toBe(false);
	expect(rejected.status).toBe("unauthorized");
	expect(rejected.focusField).toBe("keyField");
	expect(rejected.allowSaveAnyway).toBe(false);

	const accepted = await Effect.runPromise(
		validateProviderBeforeSave({
			presetId: "openai",
			apiKey: "sk-valid-test",
			baseUrl: server.url.origin,
		}),
	);
	expect(accepted.ok).toBe(true);
	expect(accepted.status).toBe("ready");
	expect(accepted.modelsCount).toBe(1);

	const envSettled = settleDefaultProvidersFromEnv({ env: { OPENAI_API_KEY: "sk-env-demo" } });
	expect(envSettled.hasUsableProvider).toBe(true);
	expect(envSettled.settled.some((e) => e.preset.id === "openai")).toBe(true);

	const sspCheck = await daemon.call("onboard.check_provider", {
		presetId: "custom",
		baseUrl: "ftp://invalid.local",
	});
	expect(sspCheck.ok).toBe(false);
	expect(sspCheck.status).toBe("invalid_url");

	const candidatesRes = (await daemon.call("session.import_candidates", {
		sources: ["claude_code"],
	})) as {
		candidates: readonly {
			source: "claude_code";
			path: string;
			clientThreadId: string;
			title: string;
		}[];
	};
	expect(candidatesRes.candidates.length).toBeGreaterThanOrEqual(1);
	const cand = candidatesRes.candidates[0];
	if (!cand) throw new Error("Expected at least 1 import candidate");

	const firstImport = (await daemon.call("session.import", {
		items: [
			{
				source: cand.source,
				path: cand.path,
				clientThreadId: cand.clientThreadId,
				title: cand.title,
				workspacePath: workspace,
			},
		],
	})) as {
		imported: readonly { alreadyImported: boolean; threadId: string }[];
	};
	expect(firstImport.imported[0]?.alreadyImported).toBe(false);
	const secondImport = (await daemon.call("session.import", {
		items: [
			{
				source: cand.source,
				path: cand.path,
				clientThreadId: cand.clientThreadId,
				title: cand.title,
				workspacePath: workspace,
			},
		],
	})) as {
		imported: readonly { alreadyImported: boolean; threadId: string }[];
	};
	expect(secondImport.imported[0]?.alreadyImported).toBe(true);
	expect(secondImport.imported[0]?.threadId).toBe(firstImport.imported[0]?.threadId);

	const doctorSsp = await daemon.call("onboard.doctor", { workspace });
	const doctorCli = Bun.spawnSync(
		[process.execPath, join(REPO, "apps/cli/src/main.ts"), "onboard", "doctor", "--json"],
		{
			cwd: REPO,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: homeDir,
				HUDSON_HOME: daemon.home,
				LANG: "en_US.UTF-8",
			},
		},
	);
	expect(doctorCli.exitCode).toBe(0);
	const parsedCliDoctor = JSON.parse(doctorCli.stdout.toString()) as {
		steps: Record<string, unknown>;
		rows: readonly unknown[];
	};
	expect(parsedCliDoctor.rows.length).toBe((doctorSsp.rows as readonly unknown[]).length);

	const { page } = await openWave1Browser(stack, "/settings/privacy");
	const ui = await page.evaluate(async (ws) => {
		const { Effect, renderView, OnboardingWizardView, mountHudsonApp } = window.__w1;
		const tick = () =>
			new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

		const root = document.getElementById("app");
		if (!root) throw new Error("Missing app root");
		const callbacks = {
			onStepBack: () => "back",
			onPickFolder: () => "pick",
			onContinueFromStep: (s: string) => `cont:${s}`,
			onSelectTheme: (t: string) => `theme:${t}`,
			onPreviewTheme: (t: string | null) => `hover:${t ?? "none"}`,
			onModeChange: (m: string) => `mode:${m}`,
			onToggleExamples: (h: boolean) => `ex:${h}`,
			onSelectScene: (i: number) => `scene:${i}`,
			onConnectAction: () => "conn",
			onPickStarter: (p: string) => `starter:${p}`,
			onImportAction: () => "import",
			onSetUpLater: () => "later",
			onFinish: () => "finish",
		};
		const baseWizard = {
			step: "appearance",
			selectedFolder: ws,
			selectedThemeId: "hudson",
			hoveredThemeId: "sakura",
			themePreference: "system",
			examplesHidden: false,
			activeSceneIndex: 0,
			connect: {
				settledEnvLabels: [],
				customProvidersOpen: false,
				presetSearch: "",
				selectedPresetId: "openai",
				apiKeyDraft: "",
				baseUrlDraft: "",
				validating: false,
				validationError: "API key rejected (401).",
				focusField: "keyField",
				allowSaveAnyway: false,
			},
			importState: {
				candidates: [],
				selectedIds: [],
				showAll: false,
				cursorQuery: "",
				cursorPage: 0,
				loading: false,
				importing: false,
				importedCount: 0,
				errors: [],
			},
			composerHasText: false,
			hotkeysArmed: false,
		};
		const doneAppearance = await renderView(root, (h) =>
			OnboardingWizardView(h, { state: baseWizard, callbacks }),
		);
		const previewTheme = root
			.querySelector('[data-slot="onboarding-frame"]')
			?.getAttribute("data-preview-theme");
		await doneAppearance();

		const doneConnect = await renderView(root, (h) =>
			OnboardingWizardView(h, {
				state: { ...baseWizard, step: "connect" },
				callbacks,
			}),
		);
		const connectHasError = (root.textContent ?? "").includes("API key rejected (401).");
		await doneConnect();

		const appContainer = document.createElement("div");
		document.body.appendChild(appContainer);
		const mounted = await Effect.runPromise(
			mountHudsonApp(appContainer, {
				initialHref: "/settings/privacy",
				rootDocument: document,
			}),
		);
		await Effect.runPromise(mounted.controller.hydrateClient());
		await tick();
		const hasPrivacySettings =
			appContainer.querySelector('[data-slot="privacy-settings"]') !== null;
		const hasPrivacyAudit =
			appContainer.querySelector('[data-slot="privacy-audit-summary"]') !== null;
		await Effect.runPromise(mounted.dispose());

		return { previewTheme, connectHasError, hasPrivacySettings, hasPrivacyAudit };
	}, workspace);

	expect(ui.previewTheme).toBe("sakura");
	expect(ui.connectHasError).toBe(true);
	expect(ui.hasPrivacySettings).toBe(true);
	expect(ui.hasPrivacyAudit).toBe(true);
}, 120_000);

test("Cmd+Shift+D opens local self-debug thread in < 1s even while SQLite writer lock is held 3s and remote host is blackholed", async () => {
	await using stack = new AsyncDisposableStack();
	const daemon = await startDaemon(stack);
	const lockDbPath = join(daemon.home, "host.sqlite");
	using locker = new Database(lockDbPath, { readwrite: true });
	locker.exec("BEGIN IMMEDIATE");
	stack.defer(() => {
		try {
			locker.exec("ROLLBACK");
		} catch {}
	});

	const { page } = await openWave1Browser(stack, `/t/${daemon.threadId}`);
	const debugOutcome = await page.evaluate(
		async ({ threadId, hostId }) => {
			const { Effect, mountHudsonApp, createThreadViewData } = window.__w1;
			const tick = () =>
				new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

			const root = document.getElementById("app");
			if (!root) throw new Error("Missing app root");
			const now = 1_700_000_000_000;
			const mounted = await Effect.runPromise(
				mountHudsonApp(root, {
					initialHref: `/t/${threadId}`,
					rootDocument: document,
					workspace: {
						activeThreadId: threadId,
						directory: {
							seq: 1,
							threads: new Map([
								[
									threadId,
									{
										threadId,
										hostId,
										rev: 1,
										title: "Locked Active Thread",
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
										createdAt: now,
										lastInputAt: null,
										lastActivityAt: now,
										latestRun: null,
										lastVisitedAt: now,
										queued: 0,
										activeConversation: "conv_1",
										head: null,
										pinnedAt: null,
										pinOrderKey: null,
										snoozedUntil: null,
										settledAt: null,
									},
								],
							]),
							hosts: new Map([
								[
									"host_blackhole",
									{
										hostId: "host_blackhole",
										name: "Blackholed Peer",
										kind: "remote",
										capabilities: [],
										reach: "unreachable",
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
							staleHosts: new Set(["host_blackhole"]),
							departedThreads: new Map(),
							quiet: false,
						},
						threads: {
							[threadId]: createThreadViewData({
								threadId,
								hostId,
								title: "Locked Active Thread",
								rows: [],
							}),
						},
					},
					hostQueryCall: () => Effect.never,
				}),
			);
			await Effect.runPromise(mounted.controller.hydrateClient());
			await tick();

			const t0 = performance.now();
			const debugThreadId = await Effect.runPromise(mounted.controller.createDebugThread());
			await Promise.resolve();
			const elapsedMs = performance.now() - t0;
			const activeId = mounted.controller.getState().workspace.activeThreadId;
			const hasComposer = root.querySelector('[data-slot="composer-textarea"]') !== null;

			await Effect.runPromise(mounted.dispose());
			return { debugThreadId, elapsedMs, activeId, hasComposer };
		},
		{ threadId: daemon.threadId, hostId: daemon.hostId },
	);

	expect(debugOutcome.debugThreadId).toMatch(/^debug-/u);
	expect(debugOutcome.elapsedMs).toBeLessThan(1_000);
	expect(debugOutcome.activeId).toBe(debugOutcome.debugThreadId);
	expect(debugOutcome.hasComposer).toBe(true);
}, 120_000);

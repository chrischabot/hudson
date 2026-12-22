import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAppTranslator, loadAppTranslator, normalizeLocale } from "@hudson/app/i18n";
import {
	clampLinearToMinus9Dbfs,
	createFrameGovernor,
	createSortieAudioSynth,
	SORTIE_CEILING_DBFS,
	SORTIE_CEILING_LINEAR,
} from "@hudson/app/sortie/index";
import { createUiTranslator } from "@hudson/ui/i18n";
import { createFleetSimulator, type FleetSimulator } from "@hudson/workbench/fleet-sim";
import type { HudsonLabWindowApi } from "@hudson/workbench/lab-root";
import { createRpcAuditor } from "@hudson/workbench/rpc-auditor";
import { LAB_SCENES } from "@hudson/workbench/scenes";
import { startWorkbenchServer, type WorkbenchServerHandle } from "@hudson/workbench/server";
import { captureVisualDiffSuite } from "@hudson/workbench/visual-diff";
import * as Effect from "effect/Effect";
import { type Browser, chromium } from "playwright";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const FAKE_VENDOR_PATH = join(REPO_ROOT, "e2e/harness/fixtures/fake-vendor.ts");
const BUILD_INSTALLERS_PATH = join(REPO_ROOT, "scripts/build-installers.ts");

let server: WorkbenchServerHandle;
let browser: Browser;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

beforeAll(async () => {
	server = await startWorkbenchServer({ port: 0 });
	browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.close();
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("apps/workbench offline UI Lab, visual diff, Sortie, i18n, HTTP gates, and installers", () => {
	test("serves 60+ offline lab scenes, 120-thread fleet API, and Playwright __hudsonLab controls", async () => {
		expect(LAB_SCENES.length).toBeGreaterThanOrEqual(60);

		const scenesRes = await fetch(`${server.origin}/api/lab/scenes`);
		expect(scenesRes.status).toBe(200);
		const scenesJson = (await scenesRes.json()) as {
			readonly count: number;
			readonly total: number;
			readonly scenes: readonly { readonly id: string }[];
		};
		expect(scenesJson.total).toBeGreaterThanOrEqual(60);
		expect(scenesJson.count).toBe(LAB_SCENES.length);

		const fleetRes = await fetch(`${server.origin}/api/lab/fleet`);
		expect(fleetRes.status).toBe(200);
		const fleetJson = (await fleetRes.json()) as { readonly threadCount: number };
		expect(fleetJson.threadCount).toBeGreaterThanOrEqual(100);

		const auditRes = await fetch(`${server.origin}/api/lab/audit`);
		expect(auditRes.status).toBe(200);
		const auditJson = (await auditRes.json()) as { readonly unanswered: readonly unknown[] };
		expect(auditJson.unanswered).toEqual([]);

		const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		const page = await context.newPage();
		const errors: string[] = [];
		page.on("pageerror", (e) => errors.push(e.message));
		page.on("console", (msg) => {
			if (msg.type() === "error") errors.push(msg.text());
		});

		try {
			const res = await page.goto(`${server.origin}/lab/today-desktop-dark`, {
				waitUntil: "domcontentloaded",
			});
			expect(res?.status()).toBe(200);
			await page.locator('#lab-root[data-hydrated="true"]').waitFor({ timeout: 20_000 });

			const initialCheck = await page.evaluate(() => {
				const api = (globalThis as { readonly __hudsonLab?: HudsonLabWindowApi }).__hudsonLab;
				return {
					sceneId: api?.sceneId,
					sceneCount: api?.sceneCount,
					unansweredCount: api?.unanswered.length,
					fleetThreads: api?.fleetStats.threadCount,
				};
			});
			expect(initialCheck.sceneId).toBe("today-desktop-dark");
			expect(initialCheck.sceneCount).toBeGreaterThanOrEqual(60);
			expect(initialCheck.unansweredCount).toBe(0);
			expect(initialCheck.fleetThreads).toBeGreaterThanOrEqual(100);

			const stepped = await page.evaluate(() => {
				const api = (globalThis as { readonly __hudsonLab?: HudsonLabWindowApi }).__hudsonLab;
				return api?.stepFleet();
			});
			expect(stepped?.tick).toBe(1);
			expect(stepped?.threadCount).toBeGreaterThanOrEqual(100);

			await page.evaluate(async () => {
				const api = (globalThis as { readonly __hudsonLab?: HudsonLabWindowApi }).__hudsonLab;
				await api?.openSortie("full");
			});
			await page.locator('[data-slot="sortie-palette"]').waitFor({ timeout: 10_000 });
			expect(
				await page.locator('[data-slot="sortie-palette"]').getAttribute("data-sortie-mode"),
			).toBe("full");
			expect(
				await page.locator('[data-slot="sortie-audio-synth"]').getAttribute("data-ceiling-dbfs"),
			).toBe("-9");
			await page.locator('[data-slot="sortie-fleet-globe"]').waitFor();
			await page.locator('[data-slot="sortie-hex-console"]').waitFor();

			await page.locator('[data-sortie-mode-btn="calm"]').click();
			expect(
				await page.locator('[data-slot="sortie-palette"]').getAttribute("data-sortie-mode"),
			).toBe("calm");
			expect(
				await page.locator('[data-slot="sortie-palette"]').getAttribute("data-governor-tier"),
			).toBe("tier3-minimal");

			await page.locator('[data-sortie-close="true"]').click();
			await page.locator('[data-slot="sortie-palette"]').waitFor({ state: "detached" });

			await page.evaluate(async () => {
				const api = (globalThis as { readonly __hudsonLab?: HudsonLabWindowApi }).__hudsonLab;
				await api?.setScene("torture-zh-cn-desktop");
			});
			expect(await page.locator('[data-slot="workbench-lab"]').getAttribute("data-locale")).toBe(
				"zh-CN",
			);
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	}, 60_000);

	test("captures deterministic Playwright SHA-256 visual-diff contact sheets with 0 unanswered RPCs", async () => {
		const outDir = makeTempDir("hh-visual-diff-");
		const targetScenes = [
			"today-desktop-dark",
			"today-desktop-light",
			"mobile-today-dark",
			"torture-zh-cn-desktop",
			"torture-worst-case-desktop",
			"sortie-full-palette",
		] as const;

		const firstPass = await captureVisualDiffSuite({
			origin: server.origin,
			browser,
			sceneIds: targetScenes,
			outDir,
		});
		expect(firstPass.totalScenes).toBe(targetScenes.length);
		expect(firstPass.newCount).toBe(targetScenes.length);
		expect(firstPass.errorCount).toBe(0);
		expect(existsSync(join(outDir, "contact-sheet.html"))).toBe(true);
		expect(existsSync(join(outDir, "manifest.json"))).toBe(true);

		const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as {
			readonly digests: Readonly<Record<string, string>>;
		};
		const secondPass = await captureVisualDiffSuite({
			origin: server.origin,
			browser,
			sceneIds: targetScenes,
			baselines: manifest.digests,
		});
		expect(secondPass.matchedCount).toBe(targetScenes.length);
		expect(secondPass.changedCount).toBe(0);
		expect(secondPass.errorCount).toBe(0);
	}, 90_000);

	test("rpc-auditor holds and releases unanswered RPCs deterministically and fleet-sim steps 120 threads", async () => {
		const auditor = createRpcAuditor();
		auditor.holdMethod("settings.save");
		const controller = new AbortController();
		const pendingPromise = Effect.runPromise(
			auditor.hostQueryCall("host_mac", "settings.save", { screen: "general" }, controller.signal),
		);
		expect(auditor.getUnanswered().length).toBe(1);
		expect(auditor.getUnanswered()[0]?.method).toBe("settings.save");
		expect(auditor.releaseMethod("settings.save")).toBe(1);
		await pendingPromise;
		expect(auditor.getUnanswered().length).toBe(0);

		const sim: FleetSimulator = createFleetSimulator({ threadCount: 120, seed: 7 });
		const s0 = sim.snapshot().stats;
		expect(s0.threadCount).toBe(120);
		const s1 = sim.step();
		expect(s1.tick).toBe(1);
		const sReset = sim.reset();
		expect(sReset.tick).toBe(0);
	});

	test("Sortie 3-tier frame governor, -9 dBFS audio synth ceiling, and en/zh-CN i18n behave deterministically", async () => {
		const gov = createFrameGovernor("tier1-11hz");
		expect(gov.snapshot().targetHz).toBe(11);
		expect(gov.recordFrame(22, { mode: "full", hidden: false, reducedMotion: false }).tier).toBe(
			"tier2-throttled",
		);
		expect(gov.recordFrame(40, { mode: "full", hidden: false, reducedMotion: false }).tier).toBe(
			"tier3-minimal",
		);
		for (let i = 0; i < 6; i += 1) {
			gov.recordFrame(4, { mode: "full", hidden: false, reducedMotion: false });
		}
		expect(gov.snapshot().tier).toBe("tier2-throttled");

		expect(SORTIE_CEILING_DBFS).toBe(-9);
		expect(clampLinearToMinus9Dbfs(1.0)).toBeCloseTo(SORTIE_CEILING_LINEAR, 6);
		const synth = createSortieAudioSynth({ enabled: true, muted: false });
		expect(synth.snapshot().activeGainLinear).toBeLessThanOrEqual(SORTIE_CEILING_LINEAR);
		expect(synth.syncMode("calm").muted).toBe(true);
		expect(synth.snapshot().activeGainLinear).toBe(0);
		await synth.dispose();

		expect(normalizeLocale("zh-Hans-CN")).toBe("zh-CN");
		expect(normalizeLocale("en-US")).toBe("en");
		const uiZh = createUiTranslator("zh-CN");
		expect(uiZh.t("save")).toBe("保存");
		const appZh = createAppTranslator("zh-CN");
		expect(appZh.t("threadCountSummary", { count: 120, hosts: 6 })).toContain("120");
		const loadedEn = await loadAppTranslator("en");
		expect(loadedEn.t("navToday")).toBe("Today");
	});

	test("two-sided HTTP gates in fake-vendor.ts synchronize deterministically without fixed sleeps", async () => {
		const gateProc = Bun.spawn([process.execPath, FAKE_VENDOR_PATH, "gates"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			const reader = gateProc.stdout.getReader();
			const firstChunk = await reader.read();
			reader.releaseLock();
			const line = new TextDecoder().decode(firstChunk.value).trim();
			const { origin } = JSON.parse(line) as { readonly origin: string };

			const initial = await fetch(`${origin}/test/gates/turn-1`);
			expect(initial.status).toBe(200);
			expect(await initial.json()).toEqual({ name: "turn-1", waiting: false });

			const earlyPost = await fetch(`${origin}/test/gates/turn-1`, { method: "POST" });
			expect(earlyPost.status).toBe(409);

			const parkedPromise = fetch(`${origin}/test/gates/turn-1`, { method: "PUT" });
			let waiting = false;
			for (let i = 0; i < 200; i += 1) {
				const probe = (await (await fetch(`${origin}/test/gates/turn-1`)).json()) as {
					readonly waiting: boolean;
				};
				if (probe.waiting) {
					waiting = true;
					break;
				}
				await Bun.sleep(10);
			}
			expect(waiting).toBe(true);

			const releaseRes = await fetch(`${origin}/test/gates/turn-1`, { method: "POST" });
			expect(releaseRes.status).toBe(204);

			const parkedRes = await parkedPromise;
			expect(parkedRes.status).toBe(204);
		} finally {
			gateProc.kill("SIGTERM");
			await gateProc.exited;
		}
	}, 30_000);

	test("scripts/build-installers.ts emits macOS .dmg/.pkg, Windows .msi/NSIS, Linux .deb/.rpm + systemd specs with v1 Electron fuses", () => {
		const outDir = makeTempDir("hh-installers-");
		const proc = Bun.spawnSync(
			[
				process.execPath,
				BUILD_INSTALLERS_PATH,
				"--target",
				"all",
				"--version",
				"1.4.0",
				"--channel",
				"stable",
				"--out-dir",
				outDir,
			],
			{ cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
		);
		expect(proc.exitCode, new TextDecoder().decode(proc.stderr)).toBe(0);

		const manifest = JSON.parse(readFileSync(join(outDir, "installer-manifest.json"), "utf8")) as {
			readonly fuseVersion: string;
			readonly fuses: Readonly<Record<string, boolean>>;
			readonly targets: readonly { readonly target: string }[];
		};
		expect(manifest.fuseVersion).toBe("v1");
		expect(manifest.fuses.runAsNode).toBe(false);
		expect(manifest.fuses.onlyLoadAppFromAsar).toBe(true);
		expect(manifest.targets.map((t) => t.target)).toEqual([
			"darwin-arm64",
			"darwin-x64",
			"linux-arm64",
			"linux-x64",
			"windows-x64",
		]);

		expect(existsSync(join(outDir, "darwin-arm64/distribution.xml"))).toBe(true);
		expect(existsSync(join(outDir, "darwin-arm64/build-mac-installer.sh"))).toBe(true);
		expect(existsSync(join(outDir, "windows-x64/hudson.wxs"))).toBe(true);
		expect(existsSync(join(outDir, "windows-x64/hudson.nsi"))).toBe(true);
		expect(existsSync(join(outDir, "linux-x64/DEBIAN/control"))).toBe(true);
		expect(existsSync(join(outDir, "linux-x64/hudson.spec"))).toBe(true);
		expect(existsSync(join(outDir, "linux-x64/systemd/hudson-host.service"))).toBe(true);
		expect(existsSync(join(outDir, "linux-x64/systemd/hudson-healer.timer"))).toBe(true);
	});
});

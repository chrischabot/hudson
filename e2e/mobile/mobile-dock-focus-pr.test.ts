import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import { hkdfSha256 } from "@hudson/protocol/crypto";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import { PR_FRESHNESS_GUARD_MS } from "@hudson/protocol/ssp/pr-dashboard";
import * as Effect from "effect/Effect";
import { Window as HappyWindow } from "../../apps/mobile/node_modules/happy-dom/lib/index.js";
import {
	activeMobileDockTab,
	MOBILE_DOCK_TABS,
	raceForegroundResume,
	resolveDirectLanCandidates,
} from "../../apps/mobile/src/dock.ts";
import type { CapacitorPluginsContainer } from "../../apps/mobile/src/ios-bridge.ts";
import { bootMobileApp, MOBILE_ROUTE_HOOKS } from "../../apps/mobile/src/main.ts";
import { parsePairingDeepLink } from "../../apps/mobile/src/pairing-wizard.ts";
import {
	createPrWorkbenchController,
	filterCheckLogLines,
	isPrChecksFresh,
} from "../../apps/mobile/src/pr-workbench.ts";
import { createSampleHostSession } from "../../apps/mobile/src/sample-host.ts";
import { until } from "../executive/driver/host.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const MOBILE_ROOT = join(REPO_ROOT, "apps/mobile");
const BANNED_IOS_PRIVACY_SYMBOLS = [
	"ASIdentifierManager",
	"CLLocationManager",
	"CNContactStore",
	"PHPhotoLibrary",
	"EKEventStore",
	"SKStoreReviewController",
] as const;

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

async function withMobileHappyDom<T>(
	fn: (fixture: { readonly doc: Document; readonly root: HTMLElement }) => Promise<T>,
): Promise<T> {
	const win = new HappyWindow({ url: "capacitor://localhost/today", width: 390, height: 844 });
	const g = globalThis as Record<string, unknown>;
	const w = win as unknown as Record<string, unknown>;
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
		"getComputedStyle",
		"history",
	] as const;
	const saved = new Map<string, unknown>();
	for (const key of keys) {
		saved.set(key, g[key]);
		if (key === "window") g[key] = win;
		else if (key === "CSS") {
			g[key] = w[key] ?? { escape: (value: string) => value.replace(/([^\w-])/g, "\\$1") };
		} else {
			g[key] = w[key];
		}
	}
	const root = win.document.createElement("div");
	win.document.body.append(root);
	try {
		return await fn({
			doc: win.document as unknown as Document,
			root: root as unknown as HTMLElement,
		});
	} finally {
		root.remove();
		win.close();
		for (const key of keys) g[key] = saved.get(key);
	}
}

describe("Wave 3 mobile 4-tab dock, Focus Mode, PR Workbench, Sample Host & native Android/iOS security", () => {
	test("live mounted bootMobileApp renders 4-tab thumb dock, drives Sample Host PR Workbench & Focus Mode, and receives dictation text events", async () => {
		expect(MOBILE_DOCK_TABS.map((t) => t.id)).toEqual(["inbox", "brief", "projects", "prs"]);
		expect(activeMobileDockTab({ kind: "needs-you" })).toBe("inbox");
		expect(activeMobileDockTab({ kind: "today" })).toBe("brief");
		expect(activeMobileDockTab({ kind: "projects" })).toBe("projects");
		expect(activeMobileDockTab({ kind: "today" }, "prs")).toBe("prs");
		expect(MOBILE_ROUTE_HOOKS.prs).toBe("/prs");

		const listeners = new Map<string, Array<(payload: unknown) => void>>();
		const startedCalls: unknown[] = [];
		const stoppedCalls: unknown[] = [];
		const plugins: CapacitorPluginsContainer = {
			HudsonShell: {
				addListener: (eventName: string, listener: (payload: unknown) => void) => {
					const list = listeners.get(eventName) ?? [];
					list.push(listener);
					listeners.set(eventName, list);
					return { remove: async () => undefined };
				},
				takeDeepLink: async () => ({ url: "hudson://pair?demo" }),
				takeNotificationActions: async () => ({ actions: [] }),
				sharedCapture: async () => ({}),
				startDictation: async (args: unknown) => {
					startedCalls.push(args);
					return { started: true };
				},
				stopDictation: async (args: unknown) => {
					stoppedCalls.push(args);
					return { stopped: true };
				},
			},
			HudsonDevice: {
				state: async () => ({}),
			},
			App: {
				addListener: () => ({ remove: async () => undefined }),
			},
			Keyboard: {
				addListener: () => ({ remove: async () => undefined }),
			},
		};

		await withMobileHappyDom(async ({ doc, root }) => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const mobile = yield* bootMobileApp({
						container: root,
						rootDocument: doc,
						plugins,
						autoDrainColdStart: true,
					});
					try {
						yield* Effect.yieldNow;
						yield* Effect.yieldNow;
						const sample = mobile.getSampleHost();
						expect(sample).not.toBeNull();
						expect(sample?.networkDisabled).toBe(true);

						const dockLayer = root.querySelector('[data-slot="mobile-dock-layer"]');
						expect(dockLayer).not.toBeNull();
						const tabIds = Array.from(root.querySelectorAll('[data-slot="mobile-dock-tab"]')).map(
							(el) => el.getAttribute("data-tab"),
						);
						expect(tabIds).toEqual(["inbox", "brief", "projects", "prs"]);

						const prDash = mobile.prWorkbench.getState().dashboard;
						expect(prDash).not.toBeNull();
						expect(prDash?.readyCount).toBe(1);
						expect(prDash?.blockedCount).toBe(1);

						const blockedPr = prDash?.prs.find((p) => p.readiness === "blocked");
						const readyPr = prDash?.prs.find((p) => p.readiness === "ready");
						expect(blockedPr).toBeDefined();
						expect(readyPr).toBeDefined();

						const log = yield* Effect.promise(() =>
							mobile.prWorkbench.openCheckLog(
								blockedPr?.prUrl ?? "",
								"ci / e2e-upload-retry",
								"RetryQueue",
							),
						);
						expect(
							log?.lines.some((line) => line.matched && line.text.includes("RetryQueue")),
						).toBe(true);

						mobile.prWorkbench.selectPr(readyPr?.prUrl ?? null);
						const staleAttempt = yield* Effect.promise(() =>
							mobile.prWorkbench.mergeSelected(Date.now() + PR_FRESHNESS_GUARD_MS + 10_000),
						);
						expect(staleAttempt?.status).toBe("stale_checks");

						const mergedAttempt = yield* Effect.promise(() => mobile.prWorkbench.mergeSelected());
						expect(mergedAttempt?.status).toBe("merged");
						expect(mobile.prWorkbench.getState().dashboard?.readyCount).toBe(0);

						const sampleItems: readonly InboxItem[] = [
							{ itemId: "item_1", tab: "needs_you" } as InboxItem,
							{ itemId: "item_2", tab: "needs_you" } as InboxItem,
						];
						mobile.focusMode.setEnabled(true);
						mobile.focusMode.step(sampleItems, 1, 1_000);
						expect(mobile.focusMode.getState().selectedItemId).toBe("item_2");
						mobile.focusMode.answer("item_2", sampleItems, 2_000);
						expect(mobile.focusMode.getState().selectedItemId).toBe("item_1");
						expect(mobile.focusMode.getState().settledUntilById.has("item_2")).toBe(true);
						mobile.focusMode.peekTail("thr_01J00000000000000000000003", "Captain", [
							{ role: "assistant", text: "Keep relay warm?" },
						]);
						expect(mobile.focusMode.getState().peekTail.open).toBe(true);
						expect(mobile.focusMode.prune(62_001).settledUntilById.size).toBe(0);

						yield* mobile.dictation.start("en-US");
						expect(startedCalls).toHaveLength(1);
						for (const cb of listeners.get("dictationResult") ?? []) {
							cb({ text: "ship pull", isFinal: false });
						}
						yield* Effect.yieldNow;
						expect((yield* mobile.dictation.getState()).partialText).toBe("ship pull");
						for (const cb of listeners.get("dictationResult") ?? []) {
							cb({ text: "ship pull request twelve", isFinal: true });
						}
						yield* Effect.yieldNow;
						const finalDictation = yield* mobile.dictation.getState();
						expect(finalDictation.finalText).toBe("ship pull request twelve");
						expect(finalDictation.active).toBe(false);
					} finally {
						yield* mobile.dispose();
					}
				}),
			);
		});
	});

	test("daemon SSP pr.dashboard & pr.merge contracts, foreground resume race, and SAS pairing wizard hold", async () => {
		const pingWin = await raceForegroundResume({
			pingExisting: async () => true,
			dialFresh: async () => true,
		});
		expect(pingWin.winner).toBe("ping");

		const dialFallback = await raceForegroundResume({
			pingExisting: async () => false,
			dialFresh: async () => true,
		});
		expect(dialFallback.winner).toBe("dial");

		expect(
			resolveDirectLanCandidates(
				["http://192.168.1.10:4200", ""],
				["http://192.168.1.10:4200", "https://hub.example.invalid"],
			),
		).toEqual(["http://192.168.1.10:4200", "https://hub.example.invalid"]);

		const noiseH = new Uint8Array(32).fill(7);
		const sasDigest = hkdfSha256(
			noiseH,
			new Uint8Array(0),
			new TextEncoder().encode("hudson/pair-sas/v1"),
			4,
		);
		const sas = String(
			new DataView(sasDigest.buffer, sasDigest.byteOffset, sasDigest.byteLength).getUint32(
				0,
				false,
			) % 1_000_000,
		).padStart(6, "0");
		expect(sas).toMatch(/^\d{6}$/);
		expect(parsePairingDeepLink("hudson://pair?demo").kind).toBe("demo");
		const parsedPair = parsePairingDeepLink(
			"hudson://pair?endpoint=https://mac.local:4200&fp=0707",
		);
		expect(parsedPair.kind).toBe("pair");
		expect(parsedPair.hostLabel).toBe("https://mac.local:4200");

		const sample = createSampleHostSession();
		try {
			const wb = createPrWorkbenchController({
				fetchDashboard: async () => sample.getPrDashboard(),
				fetchCheckLog: async (p) => sample.getPrCheckLog(p.prUrl, p.checkName, p.query),
				mergePr: async (p) => sample.mergePr(p),
			});
			const dash = await wb.refresh();
			expect(dash?.prs).toHaveLength(2);
			expect(isPrChecksFresh(Date.now() - PR_FRESHNESS_GUARD_MS - 5_000, Date.now())).toBe(false);
			expect(wb.getState().mergeMethod).toBe("squash");
			expect(
				filterCheckLogLines(
					[{ lineNumber: 1, text: "RetryQueue timeout", matched: false }],
					"retryqueue",
				),
			).toEqual([{ lineNumber: 1, text: "RetryQueue timeout", matched: true }]);
		} finally {
			sample.dispose();
		}

		const home = makeTempDir("hh-pr-ssp-");
		mkdirSync(home, { recursive: true });
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* startDaemonRuntime({
						homePath: home,
						autoSpawnRunners: false,
						version: "0.1.0-test",
					});
					const call = openOwnerSocket({
						ownerSock: runtime.discovery.ownerSock,
						ownerToken: runtime.discovery.ownerToken ?? "",
					});
					const dash = yield* Effect.promise(
						() =>
							call("pr.dashboard", {}) as Promise<{
								prs: unknown[];
								readyCount: number;
								blockedCount: number;
							}>,
					);
					expect(Array.isArray(dash.prs)).toBe(true);
					yield* Effect.promise(async () => {
						await expect(
							call("pr.merge", {
								prUrl: "https://github.com/org/repo/pull/999",
								method: "squash",
								lastCheckedAtMs: Date.now(),
							}),
						).rejects.toThrow();
					});
				}),
			),
		);
	});

	test("Android real X25519/HPKE/dictation-text contracts and iOS Keychain AccessGroup, PrivacyInfo & Swift 6 boundaries hold", async () => {
		const capacitorJson = JSON.parse(
			readFileSync(join(MOBILE_ROOT, "capacitor.config.json"), "utf8"),
		) as { readonly server?: { readonly cleartext?: boolean } };
		expect(capacitorJson.server?.cleartext).toBe(false);

		const manifestXml = readFileSync(
			join(MOBILE_ROOT, "android/app/src/main/AndroidManifest.xml"),
			"utf8",
		);
		expect(manifestXml).toContain('android:allowBackup="false"');

		const deviceKt = readFileSync(
			join(MOBILE_ROOT, "android/app/src/main/java/com/hudson/app/HudsonDevicePlugin.kt"),
			"utf8",
		);
		expect(deviceKt).toContain("doPhase(peerPub, true)");
		expect(deviceKt).toContain("agreement.generateSecret()");
		expect(deviceKt).toContain("x25519Agree(");
		expect(deviceKt).toContain("openHpkeWrap(");
		expect(deviceKt).toContain("hudson/pairing-welcome/v1");
		expect(deviceKt).toContain("hudson/dirkey/v1");
		expect(deviceKt).toContain("hudson/directory-key/v1");
		expect(deviceKt).toContain("hudson/host-account-key/v1");
		expect(deviceKt).toContain("hudson/attention/v1");
		expect(deviceKt).toContain("hudson/threadkey/v1");

		const shellKt = readFileSync(
			join(MOBILE_ROOT, "android/app/src/main/java/com/hudson/app/HudsonShellPlugin.kt"),
			"utf8",
		);
		expect(shellKt).toContain('put("text", transcript)');
		expect(shellKt).toContain("KEY_PUSH_TOKEN");
		expect(shellKt).toContain("KEY_PUSH_PREVIEW");
		expect(shellKt).toContain("callbackMatches(");

		if (process.platform !== "darwin") return;

		const notifSwift = readFileSync(
			join(MOBILE_ROOT, "ios/App/NotificationService/NotificationService.swift"),
			"utf8",
		);
		expect(notifSwift).toContain("kSecAttrAccessGroup");
		expect(notifSwift).toContain("appGroupId");

		const privacyManifest = readFileSync(
			join(MOBILE_ROOT, "ios/App/App/PrivacyInfo.xcprivacy"),
			"utf8",
		);
		expect(privacyManifest).toContain("NSPrivacyAccessedAPICategoryUserDefaults");
		expect(privacyManifest).toContain("NSPrivacyAccessedAPICategoryFileTimestamp");
		expect(privacyManifest).toContain("NSPrivacyAccessedAPICategorySystemBootTime");

		const iosProjectDir = join(MOBILE_ROOT, "ios/App");
		const files = readdirSync(iosProjectDir, { recursive: true, encoding: "utf8" });
		const swiftFiles = files.filter((f) => f.endsWith(".swift"));
		const swiftCheck = Bun.spawnSync(["swiftc", "-parse", "-swift-version", "6", ...swiftFiles], {
			cwd: iosProjectDir,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(swiftCheck.exitCode).toBe(0);

		const derivedCandidates = [
			join(MOBILE_ROOT, "ios/App/DerivedData/Build/Products/Debug-iphonesimulator/App.app/App"),
			join(MOBILE_ROOT, "ios/App/build/Build/Products/Debug-iphonesimulator/App.app/App"),
		];
		const builtBin = derivedCandidates.find((p) => existsSync(p));
		if (builtBin && Bun.which("nm")) {
			const nmOut = Bun.spawnSync(["nm", "-u", builtBin], { stdout: "pipe", stderr: "pipe" });
			expect(nmOut.exitCode).toBe(0);
			const symbols = new TextDecoder().decode(nmOut.stdout);
			for (const banned of BANNED_IOS_PRIVACY_SYMBOLS) {
				expect(symbols).not.toContain(banned);
			}
		}

		await until(async () =>
			existsSync(join(iosProjectDir, "App.xcodeproj/project.pbxproj")) ? true : undefined,
		);
	});
});

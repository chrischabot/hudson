import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { auditSsrAndHistoryLeakage, createThreadViewData } from "@hudson/app";
import { HUDSON_USER_IDB_NAME } from "@hudson/client";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Window as HappyWindow } from "happy-dom";
import { chromium } from "playwright";
import {
	APP_ENTRY,
	bootWebApp,
	buildWebApp,
	buildWebRoomSurfaces,
	checkWebShellBudget,
	classifyWebShareTarget,
	collectStaticClosure,
	createWebCachePlan,
	createWebDeploymentController,
	installWebWorker,
	isShareTargetRequest,
	receiveWebShareTarget,
	renderWebAppSsr,
	resolveWebPushClickRoute,
	WEB_DEPLOYMENT_READY_MESSAGE,
	WEB_NOTIFICATION_ACTION_MESSAGE_TYPE,
	WEB_SHARE_SIGN_IN_ROUTE,
	WEB_SHARE_TARGET_PATH,
	WEB_SHELL_CACHE_PREFIX,
	WEB_SW_SKIP_WAITING_MESSAGE_TYPE,
	WEB_THEME_COLORS,
	type WebNotificationClickEventLike,
	type WebPushEventLike,
	type WebServiceWorkerScopeLike,
	type WebWorkerActivateEventLike,
	type WebWorkerFetchEventLike,
	type WebWorkerInstallEventLike,
	type WebWorkerMessageEventLike,
	type WebWorkerNotificationLike,
	type WebWorkerWindowClientLike,
	webBundleOptions,
} from "../src/index.ts";

const APP_WEB_DIR = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(APP_WEB_DIR, "../..");

interface FakeServiceWorkerHarness {
	readonly scope: WebServiceWorkerScopeLike;
	readonly cachesData: Map<string, string[]>;
	readonly shownNotifications: Array<{
		readonly title: string;
		readonly options: Readonly<Record<string, unknown>> | undefined;
	}>;
	readonly openNotifications: Array<{
		readonly tag: string | undefined;
		closed: boolean;
		readonly close: () => void;
	}>;
	readonly openedWindows: string[];
	readonly navigatedCalls: Array<{ readonly clientId: string; readonly url: string }>;
	readonly focusedClients: string[];
	readonly postedMessages: Array<{ readonly clientId: string; readonly message: unknown }>;
	readonly badgeUpdates: Array<number | null>;
	readonly getSkipWaitingCount: () => number;
	readonly getClaimCount: () => number;
	readonly dispatchInstall: () => Promise<void>;
	readonly dispatchActivate: () => Promise<void>;
	readonly dispatchFetch: (request: Request) => Promise<Response | undefined>;
	readonly dispatchMessage: (data: unknown) => Promise<void>;
	readonly dispatchPush: (payload: unknown) => Promise<void>;
	readonly dispatchNotificationClick: (options: {
		readonly data?: unknown;
		readonly action?: string;
		readonly reply?: string;
	}) => Promise<{ readonly closedFirst: boolean }>;
}

function createFakeServiceWorkerHarness(options: {
	readonly href: string;
	readonly origin?: string;
	readonly initialCaches?: readonly string[];
	readonly windowClients?: readonly { readonly id: string; readonly focused: boolean }[];
}): FakeServiceWorkerHarness {
	const origin = options.origin ?? new URL(options.href).origin;
	const cachesData = new Map<string, string[]>();
	for (const name of options.initialCaches ?? []) {
		cachesData.set(name, []);
	}
	const shownNotifications: Array<{
		readonly title: string;
		readonly options: Readonly<Record<string, unknown>> | undefined;
	}> = [];
	const openNotifications: Array<{
		readonly tag: string | undefined;
		closed: boolean;
		readonly close: () => void;
	}> = [];
	const openedWindows: string[] = [];
	const navigatedCalls: Array<{ readonly clientId: string; readonly url: string }> = [];
	const focusedClients: string[] = [];
	const postedMessages: Array<{ readonly clientId: string; readonly message: unknown }> = [];
	const badgeUpdates: Array<number | null> = [];
	let skipWaitingCount = 0;
	let claimCount = 0;

	const installListeners: Array<(event: WebWorkerInstallEventLike) => void> = [];
	const activateListeners: Array<(event: WebWorkerActivateEventLike) => void> = [];
	const fetchListeners: Array<(event: WebWorkerFetchEventLike) => void> = [];
	const messageListeners: Array<(event: WebWorkerMessageEventLike) => void> = [];
	const pushListeners: Array<(event: WebPushEventLike) => void> = [];
	const notificationClickListeners: Array<(event: WebNotificationClickEventLike) => void> = [];

	const fakeClients: WebWorkerWindowClientLike[] = (options.windowClients ?? []).map((client) => {
		const handle: WebWorkerWindowClientLike = {
			id: client.id,
			focused: client.focused,
			navigate: async (url: string) => {
				navigatedCalls.push({ clientId: client.id, url });
				return handle;
			},
			focus: async () => {
				focusedClients.push(client.id);
				return handle;
			},
			postMessage: (message: unknown) => {
				postedMessages.push({ clientId: client.id, message });
			},
		};
		return handle;
	});

	const addEventListener = (type: string, listener: unknown): void => {
		if (type === "install") {
			installListeners.push(listener as (event: WebWorkerInstallEventLike) => void);
		} else if (type === "activate") {
			activateListeners.push(listener as (event: WebWorkerActivateEventLike) => void);
		} else if (type === "fetch") {
			fetchListeners.push(listener as (event: WebWorkerFetchEventLike) => void);
		} else if (type === "message") {
			messageListeners.push(listener as (event: WebWorkerMessageEventLike) => void);
		} else if (type === "push") {
			pushListeners.push(listener as (event: WebPushEventLike) => void);
		} else if (type === "notificationclick") {
			notificationClickListeners.push(listener as (event: WebNotificationClickEventLike) => void);
		}
	};

	const scope: WebServiceWorkerScopeLike = {
		location: { href: options.href, origin },
		caches: {
			open: async (cacheName: string) => {
				let entries = cachesData.get(cacheName);
				if (entries === undefined) {
					entries = [];
					cachesData.set(cacheName, entries);
				}
				return {
					match: async () => undefined,
					put: async () => {},
					addAll: async (requests) => {
						entries.push(...requests.map((request) => new URL(request.url).pathname));
					},
				};
			},
			keys: async () => Array.from(cachesData.keys()),
			delete: async (cacheName: string) => cachesData.delete(cacheName),
		},
		clients: {
			matchAll: async () => fakeClients,
			openWindow: async (url: string) => {
				openedWindows.push(url);
				return null;
			},
			claim: async () => {
				claimCount += 1;
			},
		},
		registration: {
			showNotification: async (title, opts) => {
				shownNotifications.push({
					title,
					options: opts as Readonly<Record<string, unknown>> | undefined,
				});
				const entry = {
					tag: opts?.tag,
					closed: false,
					close: () => {
						entry.closed = true;
					},
				};
				openNotifications.push(entry);
			},
			getNotifications: async (filter) => {
				return openNotifications
					.filter((n) => !n.closed && (filter?.tag === undefined || n.tag === filter.tag))
					.map(
						(n): WebWorkerNotificationLike => ({
							...(n.tag !== undefined ? { tag: n.tag } : {}),
							close: n.close,
						}),
					);
			},
		},
		navigator: {
			setAppBadge: async (count) => {
				badgeUpdates.push(count ?? 0);
			},
			clearAppBadge: async () => {
				badgeUpdates.push(null);
			},
		},
		skipWaiting: async () => {
			skipWaitingCount += 1;
		},
		addEventListener: addEventListener as WebServiceWorkerScopeLike["addEventListener"],
	};

	return {
		scope,
		cachesData,
		shownNotifications,
		openNotifications,
		openedWindows,
		navigatedCalls,
		focusedClients,
		postedMessages,
		badgeUpdates,
		getSkipWaitingCount: () => skipWaitingCount,
		getClaimCount: () => claimCount,
		dispatchInstall: async () => {
			const pending: Promise<unknown>[] = [];
			const event: WebWorkerInstallEventLike = {
				waitUntil: (promise) => {
					pending.push(promise);
				},
			};
			for (const listener of installListeners) {
				listener(event);
			}
			await Promise.all(pending);
		},
		dispatchActivate: async () => {
			const pending: Promise<unknown>[] = [];
			const event: WebWorkerActivateEventLike = {
				waitUntil: (promise) => {
					pending.push(promise);
				},
			};
			for (const listener of activateListeners) {
				listener(event);
			}
			await Promise.all(pending);
		},
		dispatchFetch: async (request: Request) => {
			let responded: Promise<Response> | Response | undefined;
			const event: WebWorkerFetchEventLike = {
				request,
				respondWith: (res) => {
					responded = res;
				},
			};
			for (const listener of fetchListeners) {
				listener(event);
			}
			return responded !== undefined ? await responded : undefined;
		},
		dispatchMessage: async (data: unknown) => {
			const pending: Promise<unknown>[] = [];
			const event: WebWorkerMessageEventLike = {
				data,
				waitUntil: (promise) => {
					pending.push(promise);
				},
			};
			for (const listener of messageListeners) {
				listener(event);
			}
			await Promise.all(pending);
		},
		dispatchPush: async (payload: unknown) => {
			const pending: Promise<unknown>[] = [];
			const event: WebPushEventLike = {
				data: { json: () => payload },
				waitUntil: (promise) => {
					pending.push(promise);
				},
			};
			for (const listener of pushListeners) {
				listener(event);
			}
			await Promise.all(pending);
		},
		dispatchNotificationClick: async (clickOpts) => {
			const pending: Promise<unknown>[] = [];
			let closed = false;
			let closedBeforeWaitUntil = false;
			const event: WebNotificationClickEventLike = {
				notification: {
					data: clickOpts.data,
					close: () => {
						closed = true;
					},
				},
				...(clickOpts.action !== undefined ? { action: clickOpts.action } : {}),
				...(clickOpts.reply !== undefined ? { reply: clickOpts.reply } : {}),
				waitUntil: (promise) => {
					closedBeforeWaitUntil = closed;
					pending.push(promise);
				},
			};
			for (const listener of notificationClickListeners) {
				listener(event);
			}
			await Promise.all(pending);
			return { closedFirst: closed && closedBeforeWaitUntil };
		},
	};
}

describe("@hudson/web Ring 6A PWA shell invariants", () => {
	test("1. PWA index.html and manifest.webmanifest satisfy DESIGN.md surfaces, strict CSP, and multipart share_target", () => {
		const html = readFileSync(resolve(APP_WEB_DIR, "index.html"), "utf8");
		expect(html).toContain('<html lang="en" data-surface="web" data-hudson-sw="/sw.js">');
		expect(html).toContain('media="(prefers-color-scheme: light)" content="#ffffff"');
		expect(html).toContain('media="(prefers-color-scheme: dark)" content="#191919"');
		expect(html).toContain("viewport-fit=cover");
		expect(html).toContain("Content-Security-Policy");
		expect(html).toContain("default-src 'self'");
		expect(html).toContain("script-src 'self'");
		expect(html).toContain("object-src 'none'");
		expect(html).not.toContain("frame-ancestors");
		expect(html).toContain("script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules';");
		expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
		expect(html).toContain('<script type="module" src="/src/main.ts"></script>');

		const manifest = JSON.parse(
			readFileSync(resolve(APP_WEB_DIR, "manifest.webmanifest"), "utf8"),
		) as {
			readonly display: string;
			readonly theme_color: string;
			readonly background_color: string;
			readonly icons: readonly { readonly sizes: string; readonly purpose?: string }[];
			readonly shortcuts: readonly { readonly name: string; readonly url: string }[];
			readonly share_target: {
				readonly action: string;
				readonly method: string;
				readonly enctype: string;
				readonly params: {
					readonly title: string;
					readonly text: string;
					readonly url: string;
					readonly files?: readonly { readonly name: string }[];
				};
			};
		};
		expect(manifest.display).toBe("standalone");
		expect(manifest.theme_color).toBe(WEB_THEME_COLORS.light);
		expect(manifest.background_color).toBe(WEB_THEME_COLORS.light);
		expect(manifest.icons.some((icon) => icon.sizes === "192x192")).toBe(true);
		expect(manifest.icons.some((icon) => icon.sizes === "512x512")).toBe(true);
		expect(manifest.shortcuts.length).toBeGreaterThanOrEqual(2);
		expect(manifest.share_target.action).toBe(WEB_SHARE_TARGET_PATH);
		expect(manifest.share_target.method).toBe("POST");
		expect(manifest.share_target.enctype).toBe("multipart/form-data");
		expect(manifest.share_target.params.title).toBe("title");
		expect(manifest.share_target.params.text).toBe("text");
		expect(manifest.share_target.params.url).toBe("url");
	});

	test("2. checkWebShellBudget builds apps/web + worker with 0 React bytes, 0 eager heavy vendor engine bytes, and gzipped budgets enforced", async () => {
		const report = await checkWebShellBudget({ repoRoot: REPO_ROOT });
		expect(report.passed).toBe(true);
		expect(report.forbiddenPackageHits).toEqual([]);
		expect(report.eagerHeavyEngineHits).toEqual([]);
		expect(report.budgetViolations).toEqual([]);
		expect(report.violations).toEqual([]);
		expect(report.entryJsGzipBytes).toBeGreaterThan(0);
		expect(report.entryJsGzipBytes).toBeLessThan(470_000);
		expect(report.entryJsGzipBytes).toBeLessThanOrEqual(report.entryJsBudgetBytes);
		expect(report.workerJsGzipBytes).toBeGreaterThan(0);
		expect(report.workerJsGzipBytes).toBeLessThanOrEqual(report.workerJsBudgetBytes);
		expect(report.cssGzipBytes).toBeGreaterThan(0);
		expect(report.cssGzipBytes).toBeLessThanOrEqual(12_400);
		expect(report.cssGzipBytes).toBeLessThanOrEqual(report.cssBudgetBytes);
		expect(report.lazyChunks).toBeGreaterThan(0);

		const coldBuild = await Bun.build({ ...webBundleOptions(APP_WEB_DIR), metafile: true });
		expect(coldBuild.success).toBe(true);
		const closure = collectStaticClosure(APP_ENTRY, coldBuild.metafile?.outputs ?? {});
		const coldInputs = [...closure].flatMap((chunk) =>
			Object.keys(coldBuild.metafile?.outputs[chunk]?.inputs ?? {}),
		);
		expect(
			coldInputs.some(
				(input) =>
					input.includes("@noble/curves") ||
					input.includes("@effect/ui/Query") ||
					input.includes("Query.ts") ||
					input.includes("app/src/owner-surface.ts") ||
					input.includes("app/src/whiteboard/") ||
					input.includes("ui-spec-showcase"),
			),
		).toBe(false);

		const tightenedFailure = await checkWebShellBudget({
			repoRoot: REPO_ROOT,
			entryJsBudgetBytes: 1_024,
		});
		expect(tightenedFailure.passed).toBe(false);
		expect(tightenedFailure.budgetViolations.some((v) => v.needle === "entryJsGzipBytes")).toBe(
			true,
		);
	});

	test("3. Service worker share-target, push click routing, and install/activate/fetch/message lifecycle", async () => {
		const origin = "https://app.hudson.local";

		const oauthCallbacks = [
			"http://[::1]:8765/auth/callback?code=ipv6_secret&state=s1",
			"http://127.0.0.1:4173/auth/callback?code=ipv4_secret&state=s2",
			"http://localhost:3000/auth/callback?error=access_denied",
			"hudson://auth-callback?code=scheme_secret&state=s3",
			"http%3A%2F%2F%5B%3A%3A1%5D%3A8080%2Fauth%2Fcallback%3Fcode%3Dencoded",
		];
		for (const callback of oauthCallbacks) {
			const diverted = classifyWebShareTarget([
				{ kind: "field", name: "unexpected_field", value: callback },
			]);
			expect(diverted).toEqual({
				status: 303,
				location: WEB_SHARE_SIGN_IN_ROUTE,
				diverted: true,
			});
		}

		const fileForm = new FormData();
		fileForm.append("attachments", new File(["hello"], "secret.txt", { type: "text/plain" }));
		const fileShareResp = await receiveWebShareTarget(
			new Request(`${origin}${WEB_SHARE_TARGET_PATH}`, { method: "POST", body: fileForm }),
			origin,
		);
		expect(fileShareResp.status).toBe(303);
		expect(fileShareResp.headers.get("location")).toBe(`${origin}${WEB_SHARE_SIGN_IN_ROUTE}`);

		const normalForm = new FormData();
		normalForm.append("title", "Quarterly Plan");
		normalForm.append("text", "Review launch checklist");
		normalForm.append("url", "https://docs.hudson.example/plan");
		const normalShareResp = await receiveWebShareTarget(
			new Request(`${origin}${WEB_SHARE_TARGET_PATH}`, { method: "POST", body: normalForm }),
			origin,
		);
		expect(normalShareResp.status).toBe(303);
		expect(normalShareResp.headers.get("location")).toBe(
			`${origin}/chief?title=Quarterly+Plan&text=Review+launch+checklist&url=https%3A%2F%2Fdocs.hudson.example%2Fplan`,
		);

		const badFieldForm = new FormData();
		badFieldForm.append("evil", "plain text");
		const badFieldResp = await receiveWebShareTarget(
			new Request(`${origin}${WEB_SHARE_TARGET_PATH}`, { method: "POST", body: badFieldForm }),
			origin,
		);
		expect(badFieldResp.status).toBe(400);

		expect(
			isShareTargetRequest(
				new Request(`${origin}${WEB_SHARE_TARGET_PATH}`, { method: "POST" }),
				origin,
			),
		).toBe(true);
		expect(
			isShareTargetRequest(
				new Request(`${origin}${WEB_SHARE_SIGN_IN_ROUTE}`, { method: "POST" }),
				origin,
			),
		).toBe(true);
		expect(
			isShareTargetRequest(
				new Request(`${origin}${WEB_SHARE_TARGET_PATH}`, { method: "GET" }),
				origin,
			),
		).toBe(false);
		expect(
			isShareTargetRequest(
				new Request(`https://evil.example${WEB_SHARE_TARGET_PATH}`, { method: "POST" }),
				origin,
			),
		).toBe(false);

		expect(
			resolveWebPushClickRoute({
				appOrigin: origin,
				notificationId: "not_1",
				route: "/t/thr_42?panel=diff",
				clients: [
					{ id: "c1", focused: false },
					{ id: "c2", focused: true },
				],
			}),
		).toEqual({
			kind: "navigate_and_focus",
			closeNotificationFirst: true,
			targetClientId: "c2",
			url: "/t/thr_42?panel=diff&n=not_1",
		});

		expect(
			resolveWebPushClickRoute({
				appOrigin: origin,
				notificationId: "not_2",
				route: "/needs-you/approvals",
				clients: [],
			}),
		).toEqual({
			kind: "open_window",
			closeNotificationFirst: true,
			url: "/needs-you/approvals?n=not_2",
		});

		expect(
			resolveWebPushClickRoute({
				appOrigin: origin,
				notificationId: "not_3",
				route: "/chief/briefings",
				clients: [],
			}),
		).toEqual({
			kind: "open_window",
			closeNotificationFirst: true,
			url: "/chief/briefings?n=not_3",
		});

		expect(
			resolveWebPushClickRoute({
				appOrigin: origin,
				notificationId: "not_4",
				route: "/settings/account/security?tab=passkeys",
				clients: [],
			}),
		).toEqual({
			kind: "open_window",
			closeNotificationFirst: true,
			url: "/settings/account/security?tab=passkeys&n=not_4",
		});

		expect(
			resolveWebPushClickRoute({
				appOrigin: origin,
				notificationId: "not_5",
				route: "https://attacker.example/t/thr_1",
				clients: [],
			}),
		).toEqual({
			kind: "suppress_invalid_route",
			closeNotificationFirst: true,
		});

		const validThreadId = "thr_01J00000000000000000000001";
		expect(
			resolveWebPushClickRoute({
				appOrigin: origin,
				notificationId: "not_6",
				threadId: validThreadId,
				clients: [],
			}),
		).toEqual({
			kind: "open_window",
			closeNotificationFirst: true,
			url: `/t/${validThreadId}`,
		});

		for (const invalidThreadId of ["thr_valid_123", "invalid-thread-id/../etc", ""]) {
			expect(
				resolveWebPushClickRoute({
					appOrigin: origin,
					notificationId: "not_7",
					threadId: invalidThreadId,
					clients: [],
				}),
			).toEqual({
				kind: "open_window",
				closeNotificationFirst: true,
				url: "/needs-you",
			});
		}

		const cachePlan = await Effect.runPromise(
			createWebCachePlan("/assets/main-v2.js", [
				`${WEB_SHELL_CACHE_PREFIX}/assets/main-v1.js`,
				`${WEB_SHELL_CACHE_PREFIX}/assets/main-v2.js`,
				"unrelated-cache-keep",
			]),
		);
		expect(cachePlan.cacheName).toBe(`${WEB_SHELL_CACHE_PREFIX}/assets/main-v2.js`);
		expect(cachePlan.cachesToDelete).toEqual([`${WEB_SHELL_CACHE_PREFIX}/assets/main-v1.js`]);
		expect(cachePlan.generalOfflineNavigationFallback).toBe(true);

		const badEntryHarness = createFakeServiceWorkerHarness({
			href: `${origin}/sw.js?entry=https://evil.example/assets/bad.js`,
		});
		expect(() => installWebWorker(badEntryHarness.scope)).toThrow();

		const harness = createFakeServiceWorkerHarness({
			href: `${origin}/sw.js?entry=/assets/main-v2.js`,
			initialCaches: [`${WEB_SHELL_CACHE_PREFIX}/assets/main-v1.js`, "third-party-cache"],
			windowClients: [
				{ id: "win-bg", focused: false },
				{ id: "win-fg", focused: true },
			],
		});

		const installedPlan = installWebWorker(harness.scope);
		expect(installedPlan.entryPath).toBe("/assets/main-v2.js");

		await harness.dispatchInstall();
		expect(harness.cachesData.get(`${WEB_SHELL_CACHE_PREFIX}/assets/main-v2.js`)).toEqual([
			"/",
			"/index.html",
			"/assets/main-v2.js",
		]);
		expect(harness.getSkipWaitingCount()).toBe(1);

		await harness.dispatchActivate();
		expect(harness.cachesData.has(`${WEB_SHELL_CACHE_PREFIX}/assets/main-v1.js`)).toBe(false);
		expect(harness.cachesData.has(`${WEB_SHELL_CACHE_PREFIX}/assets/main-v2.js`)).toBe(true);
		expect(harness.cachesData.has("third-party-cache")).toBe(true);
		expect(harness.getClaimCount()).toBe(1);

		await harness.dispatchMessage({ type: WEB_SW_SKIP_WAITING_MESSAGE_TYPE });
		expect(harness.getSkipWaitingCount()).toBe(2);

		const getResp = await harness.dispatchFetch(
			new Request(`${origin}/t/thr_42`, { method: "GET" }),
		);
		expect(getResp).toBeUndefined();

		const shareBody = new FormData();
		shareBody.append("text", "Captured from mobile share sheet");
		const swShareResp = await harness.dispatchFetch(
			new Request(`${origin}${WEB_SHARE_TARGET_PATH}`, { method: "POST", body: shareBody }),
		);
		expect(swShareResp?.status).toBe(303);
		expect(swShareResp?.headers.get("location")).toBe(
			`${origin}/chief?text=Captured+from+mobile+share+sheet`,
		);

		await harness.dispatchPush({
			kind: "show",
			id: "not_live_1",
			title: "Approval requested",
			body: "Deploy release",
			tag: "tag-release",
			route: "/settings/account/security",
			badgeCount: 3,
		});
		expect(harness.shownNotifications.length).toBe(1);
		expect(harness.shownNotifications[0]?.title).toBe("Approval requested");
		expect(harness.badgeUpdates).toEqual([3]);

		await harness.dispatchPush({
			kind: "withdraw",
			tag: "tag-release",
			badgeCount: 0,
		});
		expect(harness.openNotifications[0]?.closed).toBe(true);
		expect(harness.badgeUpdates).toEqual([3, null]);

		const clickRoute = await harness.dispatchNotificationClick({
			data: {
				notificationId: "not_live_1",
				route: "/settings/account/security",
			},
		});
		expect(clickRoute.closedFirst).toBe(true);
		expect(harness.navigatedCalls).toEqual([
			{
				clientId: "win-fg",
				url: `${origin}/settings/account/security?n=not_live_1`,
			},
		]);
		expect(harness.focusedClients).toContain("win-fg");

		const clickAction = await harness.dispatchNotificationClick({
			data: { notificationId: "not_live_2" },
			action: "approve",
			reply: "Ship it",
		});
		expect(clickAction.closedFirst).toBe(true);
		expect(harness.postedMessages).toEqual([
			{
				clientId: "win-fg",
				message: {
					type: WEB_NOTIFICATION_ACTION_MESSAGE_TYPE,
					notificationId: "not_live_2",
					action: "approve",
					reply: "Ship it",
				},
			},
		]);
	});

	test("4. DeploymentNotice overlapping drain holds saving, blocks dismiss & reload during drain, and unlocks after completion", async () => {
		let reloadCount = 0;

		await Effect.runPromise(
			Effect.gen(function* () {
				const controller = yield* createWebDeploymentController({
					onReload: () =>
						Effect.sync(() => {
							reloadCount += 1;
						}),
				});

				const drain1Gate = yield* Deferred.make<void>();
				const drain2Gate = yield* Deferred.make<void>();

				const fiber1 = yield* Effect.forkChild(
					controller.reportVersionSkew("vite:preloadError", () => Deferred.await(drain1Gate)),
				);
				yield* Effect.yieldNow;

				const stateDuringFirst = yield* controller.currentNotice();
				expect(stateDuringFirst.status).toBe("saving");
				expect(stateDuringFirst.canReload).toBe(false);

				const fiber2 = yield* Effect.forkChild(
					controller.reportVersionSkew("ChunkLoadError", () => Deferred.await(drain2Gate)),
				);
				yield* Effect.yieldNow;

				yield* controller.dismissDeploymentNotice();
				const stateAfterDismissDuringDrain = yield* controller.currentNotice();
				expect(stateAfterDismissDuringDrain.status).toBe("saving");
				expect(stateAfterDismissDuringDrain.canReload).toBe(false);

				const earlyReloadExit = yield* Effect.exit(controller.confirmReload());
				expect(Exit.isFailure(earlyReloadExit)).toBe(true);
				expect(reloadCount).toBe(0);

				yield* Deferred.succeed(drain1Gate, undefined);
				yield* Fiber.join(fiber1);

				const stateWhileSecondStillActive = yield* controller.currentNotice();
				expect(stateWhileSecondStillActive.status).toBe("saving");
				expect(stateWhileSecondStillActive.canReload).toBe(false);

				yield* Deferred.succeed(drain2Gate, undefined);
				const finalState = yield* Fiber.join(fiber2);
				expect(finalState.status).toBe("ready");
				expect(finalState.canReload).toBe(true);
				expect(finalState.message).toBe(WEB_DEPLOYMENT_READY_MESSAGE);

				const reloaded = yield* controller.confirmReload();
				expect(reloaded).toBe(true);
				expect(reloadCount).toBe(1);

				yield* controller.dismissDeploymentNotice();
				const dismissed = yield* controller.currentNotice();
				expect(dismissed.status).toBe("idle");
				expect(dismissed.canReload).toBe(false);

				const failGate1 = yield* Deferred.make<void>();
				const failGate2 = yield* Deferred.make<void, PlatformError>();

				const failFiber1 = yield* Effect.forkChild(
					controller.reportVersionSkew("skew-a", () => Deferred.await(failGate1)),
				);
				yield* Effect.yieldNow;
				const failFiber2 = yield* Effect.forkChild(
					controller.reportVersionSkew("skew-b", () => Deferred.await(failGate2)),
				);
				yield* Effect.yieldNow;

				yield* Deferred.fail(
					failGate2,
					makePlatformError("storage_failed", "IndexedDB quota exceeded"),
				);
				yield* Fiber.join(failFiber2);

				const stillSavingWithFailure = yield* controller.currentNotice();
				expect(stillSavingWithFailure.status).toBe("saving");
				expect(stillSavingWithFailure.canReload).toBe(false);

				yield* Deferred.succeed(failGate1, undefined);
				const settledFailure = yield* Fiber.join(failFiber1);
				expect(settledFailure.status).toBe("save_failed");
				expect(settledFailure.canReload).toBe(false);

				const blockedReloadExit = yield* Effect.exit(controller.confirmReload());
				expect(Exit.isFailure(blockedReloadExit)).toBe(true);
				expect(reloadCount).toBe(1);
			}).pipe(Effect.provide(TestClock.layer())),
		);
	});

	test("5. renderWebAppSsr passes B1 planted-secret audit and bootWebApp hydrates cleanly in happy-dom with theme-color sync", async () => {
		const plantedSecrets = [
			"SECRET_ROW_BODY_ALPHA_901",
			"SECRET_COMPOSER_DRAFT_BETA_902",
			"SECRET_SHARE_TITLE_GAMMA_903",
			"SECRET_SHARE_TEXT_DELTA_904",
			"SECRET_SHARE_URL_EPSILON_905",
		] as const;

		const secretThread = createThreadViewData({
			threadId: "thr_secret_b1",
			title: "Private Workspace Thread",
			composerDraft: plantedSecrets[1],
			rows: [
				{
					kind: "user",
					key: "row-secret-1",
					turn: "turn-secret-1",
					entryId: 1,
					at: 1_763_424_000_000,
					author: { kind: "owner", deviceId: "dev-1", deviceName: "MacBook Pro" },
					text: plantedSecrets[0],
					attachments: [],
					status: "placed",
					delivery: "start",
					anchor: true,
				},
			],
		});

		const ssr = await Effect.runPromise(
			renderWebAppSsr({
				initialHref: `/chief?title=${encodeURIComponent(plantedSecrets[2])}&text=${encodeURIComponent(plantedSecrets[3])}&url=${encodeURIComponent(`https://private.example/?k=${plantedSecrets[4]}`)}`,
				workspace: {
					activeThreadId: "thr_secret_b1",
					threads: {
						thr_secret_b1: secretThread,
					},
				},
			}),
		);

		expect(ssr.failures).toEqual([]);
		expect(ssr.documentHtml).toContain('<style data-hudson-thread-layout="1">');
		expect(ssr.documentHtml).toContain("Content-Security-Policy");
		expect(ssr.documentHtml).not.toContain("frame-ancestors");
		expect(ssr.documentHtml).toContain(
			"script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules';",
		);
		expect(ssr.documentHtml).toContain('content="#ffffff"');
		expect(ssr.documentHtml).toContain('content="#191919"');
		expect(ssr.documentHtml).toContain("viewport-fit=cover");

		const b1DocAudit = auditSsrAndHistoryLeakage(
			ssr.documentHtml,
			ssr.historyState,
			plantedSecrets,
		);
		expect(b1DocAudit.clean).toBe(true);
		expect(b1DocAudit.findings).toEqual([]);

		const b1StateAudit = auditSsrAndHistoryLeakage(
			ssr.serializedState,
			ssr.historyState,
			plantedSecrets,
		);
		expect(b1StateAudit.clean).toBe(true);
		expect(b1StateAudit.findings).toEqual([]);

		const happyWin = new HappyWindow({
			url: "https://app.hudson.local/assets/launch-0123456789abcdef01234567.html?tab=chief",
		});
		const doc = happyWin.document as unknown as Document;
		const win = happyWin as unknown as Window;

		doc.head.innerHTML = [
			'<meta name="hudson-worker" content="/sw.js" />',
			'<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff" />',
			'<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#191919" />',
			'<script type="module" src="/assets/main-abc123.js"></script>',
		].join("");
		doc.body.innerHTML = '<div id="root"></div>';

		let darkSchemeMatches = false;
		const schemeListeners = new Set<() => void>();
		const mockMatchMedia = (query: string) => ({
			get matches() {
				return query === "(prefers-color-scheme: dark)" ? darkSchemeMatches : false;
			},
			media: query,
			onchange: null,
			addEventListener: (_type: string, listener: () => void) => {
				if (query === "(prefers-color-scheme: dark)") {
					schemeListeners.add(listener);
				}
			},
			removeEventListener: (_type: string, listener: () => void) => {
				schemeListeners.delete(listener);
			},
			addListener: () => {},
			removeListener: () => {},
			dispatchEvent: () => true,
		});
		Object.defineProperty(win, "matchMedia", {
			configurable: true,
			value: mockMatchMedia,
		});

		const registeredWorkers: Array<{ readonly url: string; readonly scope: string | undefined }> =
			[];
		const waitingPostMessages: unknown[] = [];
		Object.defineProperty(win.navigator, "serviceWorker", {
			configurable: true,
			value: {
				register: async (scriptUrl: string | URL, opts?: { readonly scope?: string }) => {
					registeredWorkers.push({ url: String(scriptUrl), scope: opts?.scope });
					return {
						scope: opts?.scope ?? "/",
						waiting: {
							postMessage: (msg: unknown) => {
								waitingPostMessages.push(msg);
							},
						},
					};
				},
				addEventListener: () => {},
				removeEventListener: () => {},
			},
		});

		const prevMutationObserver = globalThis.MutationObserver;
		Object.defineProperty(globalThis, "MutationObserver", {
			configurable: true,
			writable: true,
			value: happyWin.MutationObserver,
		});

		const booted = await Effect.runPromise(
			bootWebApp({
				rootDocument: doc,
				targetWindow: win,
				indexedDbName: HUDSON_USER_IDB_NAME,
				persistenceMode: "volatile",
				workspace: {
					activeThreadId: "thr_secret_b1",
					threads: {
						thr_secret_b1: secretThread,
					},
				},
			}),
		);

		try {
			expect(booted.capabilities.kind).toBe("web");
			expect(booted.controller.getState().hydrated).toBe(true);
			expect(Boolean(doc.querySelector('[data-slot="hudson-app-shell"]'))).toBe(true);
			expect(win.location.pathname).toBe("/");
			expect(registeredWorkers).toEqual([
				{
					url: "https://app.hudson.local/sw.js?entry=%2Fassets%2Fmain-abc123.js",
					scope: "/",
				},
			]);

			const initialThemeMetas = Array.from(doc.querySelectorAll('meta[name="theme-color"]')).map(
				(el) => el.getAttribute("content"),
			);
			expect(initialThemeMetas.every((color) => color === WEB_THEME_COLORS.light)).toBe(true);
			expect(doc.documentElement.dataset.theme).toBe("light");

			darkSchemeMatches = true;
			for (const listener of schemeListeners) {
				listener();
			}

			const darkThemeMetas = Array.from(doc.querySelectorAll('meta[name="theme-color"]')).map(
				(el) => el.getAttribute("content"),
			);
			expect(darkThemeMetas.every((color) => color === WEB_THEME_COLORS.dark)).toBe(true);
			expect(doc.documentElement.dataset.theme).toBe("dark");
			expect(await Effect.runPromise(SubscriptionRef.get(booted.deployment.themeColor))).toBe(
				WEB_THEME_COLORS.dark,
			);

			await Effect.runPromise(
				booted.controller.navigate(
					`/chief?title=${encodeURIComponent(plantedSecrets[2])}&text=${encodeURIComponent(plantedSecrets[3])}`,
				),
			);
			const historyAudit = auditSsrAndHistoryLeakage(
				"",
				booted.controller.getSanitizedHistoryState(),
				plantedSecrets,
			);
			expect(historyAudit.clean).toBe(true);
			expect(historyAudit.findings).toEqual([]);

			const skewState = await Effect.runPromise(
				booted.deployment.reportVersionSkew("vite:preloadError", () => Effect.void),
			);
			expect(skewState.status).toBe("ready");
			expect(booted.controller.getState().deploymentNotice.status).toBe("ready");

			expect(booted.serviceWorkerRegistration?.activateWaitingWorker()).toBe(true);
			expect(waitingPostMessages).toEqual([{ type: WEB_SW_SKIP_WAITING_MESSAGE_TYPE }]);
		} finally {
			await Effect.runPromise(booted.dispose());
			Object.defineProperty(globalThis, "MutationObserver", {
				configurable: true,
				writable: true,
				value: prevMutationObserver,
			});
			await happyWin.happyDOM.close();
		}
	});

	test("6. Chromium serves the warm shell from cache, mounts offline, compiles WebAssembly and loads the bundled fonts and icons", async () => {
		const tempOutDir = mkdtempSync(join(tmpdir(), "hudson-web-build-"));
		try {
			const built = await buildWebApp(tempOutDir, { repoRoot: REPO_ROOT });
			expect(existsSync(built.indexHtmlPath)).toBe(true);
			expect(existsSync(built.entryScriptPath)).toBe(true);
			expect(existsSync(built.workerScriptPath)).toBe(true);
			expect(existsSync(built.manifestPath)).toBe(true);
			expect(existsSync(built.globalsCssPath)).toBe(true);

			const builtHtml = readFileSync(built.indexHtmlPath, "utf8");
			expect(builtHtml).toContain('src="/assets/main.js"');
			expect(builtHtml).toContain('data-hudson-sw="/sw.js"');
			expect(builtHtml).toContain('content="/sw.js"');
			expect(builtHtml).toContain('href="/assets/globals.css"');
			expect(builtHtml).not.toMatch(/(?:src|content|data-hudson-sw)="[^"]*\.ts(?:[?#][^"]*)?"/i);

			expect(
				built.outputFiles.filter((file) => file.endsWith(".js") && !file.startsWith("assets/")),
			).toEqual(["sw.js"]);
			const workerJs = readFileSync(built.workerScriptPath, "utf8");
			expect(workerJs.length).toBeGreaterThan(0);
			const transpiler = new Bun.Transpiler({ loader: "js" });
			expect(() => transpiler.scan(workerJs)).not.toThrow();

			const manifest = JSON.parse(readFileSync(built.manifestPath, "utf8")) as {
				readonly icons: readonly {
					readonly src: string;
					readonly sizes: string;
					readonly type: string;
				}[];
			};
			expect(manifest.icons.length).toBe(3);

			const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
			for (const icon of manifest.icons) {
				const iconFilePath = join(tempOutDir, icon.src.replace(/^\/+/, ""));
				expect(existsSync(iconFilePath)).toBe(true);
				const bytes = readFileSync(iconFilePath);
				expect(Array.from(bytes.subarray(0, 8))).toEqual(pngSignature);
				expect(bytes.subarray(12, 16).toString("ascii")).toBe("IHDR");
				const [wStr = "", hStr = ""] = icon.sizes.split("x");
				expect(bytes.readUInt32BE(16)).toBe(Number(wStr));
				expect(bytes.readUInt32BE(20)).toBe(Number(hStr));
				expect(bytes.indexOf("IDAT", 0, "ascii")).toBeGreaterThan(-1);
				expect(bytes.indexOf("IEND", 0, "ascii")).toBeGreaterThan(-1);
			}

			const forbiddenSignatures = [
				["__SECRET_INTERNALS", "_DO_NOT_USE_OR_YOU_WILL_BE_FIRED"].join(""),
				["__CLIENT_INTERNALS", "_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"].join(""),
				["r", "e", "a", "c", "t", "-dom"].join(""),
				["r", "e", "a", "c", "t", ".element"].join(""),
			];
			const emittedJsFiles = built.outputFiles.filter((file) => file.endsWith(".js"));
			expect(emittedJsFiles.length).toBeGreaterThanOrEqual(2);
			for (const relJs of emittedJsFiles) {
				const content = readFileSync(join(tempOutDir, relJs), "utf8");
				for (const sig of forbiddenSignatures) {
					expect(content).not.toContain(sig);
				}
			}
			const headersFile = readFileSync(join(built.outDir, "_headers"), "utf8");
			const policy = /^\/\*\n {2}Content-Security-Policy: (.+)$/m.exec(headersFile)?.[1];
			if (!policy) throw new Error("Built site is missing its HTTP content security policy");
			expect(policy.split("; ")).toContain(
				"script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules'",
			);
			expect(policy.split("; ")).toContain("frame-ancestors 'none'");
			const originRequests: string[] = [];
			const missing: string[] = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const rawPath = new URL(request.url).pathname.slice(1);
					const path =
						!rawPath ||
						(request.headers.get("sec-fetch-mode") === "navigate" && !rawPath.includes("."))
							? "index.html"
							: rawPath;
					originRequests.push(path);
					if (path === "probe-wasm.js")
						return new Response(
							"const bytes = new Uint8Array([0,97,115,109,1,0,0,0]); if (WebAssembly.validate(bytes)) { await WebAssembly.compile(bytes); document.documentElement.dataset.wasm = 'compiled'; }",
							{ headers: { "Content-Type": "text/javascript" } },
						);
					if (!built.outputFiles.includes(path)) {
						missing.push(path);
						return new Response(null, { status: 404 });
					}
					return new Response(Bun.file(join(built.outDir, path)), {
						headers: {
							"Content-Security-Policy": policy,
							"Cache-Control": "no-store",
						},
					});
				},
			});
			try {
				const browser = await chromium.launch();
				try {
					const context = await browser.newContext();
					const page = await context.newPage();
					const workerErrors: string[] = [];
					const session = await context.newCDPSession(page);
					session.on("ServiceWorker.workerErrorReported", ({ errorMessage }) => {
						workerErrors.push(errorMessage.errorMessage);
					});
					await session.send("ServiceWorker.enable");
					context.on("console", (message) => {
						if (/frame-ancestors|Invalid shell entry path|wasm-unsafe-eval/i.test(message.text())) {
							workerErrors.push(message.text());
						}
					});
					page.on("pageerror", (error) => workerErrors.push(error.message));
					await page.goto(server.url.href);
					await page.waitForFunction(
						() => navigator.serviceWorker.controller?.state === "activated",
					);
					const installed = await page.evaluate(async () => {
						const registration = await navigator.serviceWorker.ready;
						return {
							scope: registration.scope,
							script: registration.active?.scriptURL,
							cachedEntry: (await caches.match("/assets/main.js"))?.status,
						};
					});
					expect(installed).toEqual({
						scope: server.url.href,
						script: new URL("sw.js?entry=%2Fassets%2Fmain.js", server.url).href,
						cachedEntry: 200,
					});
					const appShell = page.locator('[data-slot="hudson-app-shell"]');
					await appShell.waitFor({ state: "visible" });
					await page.addScriptTag({
						type: "module",
						url: new URL("probe-wasm.js", server.url).href,
					});
					await page.locator("html[data-wasm]").waitFor({ state: "attached" });
					expect(await page.locator("html").getAttribute("data-wasm")).toBe("compiled");

					const fonts = built.outputFiles.filter((path) => path.startsWith("assets/fonts/"));
					expect(fonts.length).toBe(5);
					const precached = await page.evaluate(async () => {
						const cacheName = (await caches.keys()).find((name) =>
							name.startsWith("hudson-shell-entry:"),
						);
						if (!cacheName) throw new Error("Shell cache missing");
						return (await (await caches.open(cacheName)).keys()).map(
							(key) => new URL(key.url).pathname,
						);
					});
					for (const path of [
						"/",
						"/index.html",
						"/manifest.webmanifest",
						"/assets/globals.css",
						"/assets/main.js",
						...manifest.icons.map((icon) => icon.src),
						...fonts.map((font) => `/${font}`),
					]) {
						expect(precached).toContain(path);
					}
					const coldReads = originRequests.filter((path) => path === "assets/main.js").length;
					expect(coldReads).toBeGreaterThan(0);
					await session.send("Network.enable");
					await session.send("Network.setCacheDisabled", { cacheDisabled: true });
					for (const profile of [
						{
							name: "Fast 4G",
							latency: 150,
							downloadThroughput: 200_000,
							uploadThroughput: 93_750,
						},
						{ name: "Slow 3G", latency: 400, downloadThroughput: 50_000, uploadThroughput: 50_000 },
					]) {
						await session.send("Network.emulateNetworkConditions", {
							offline: false,
							latency: profile.latency,
							downloadThroughput: profile.downloadThroughput,
							uploadThroughput: profile.uploadThroughput,
						});
						const [entry] = await Promise.all([
							page.waitForResponse(new URL("assets/main.js", server.url).href),
							page.reload({ waitUntil: "domcontentloaded" }),
						]);
						await appShell.waitFor({ state: "visible" });
						expect(entry.status()).toBe(200);
						expect(entry.fromServiceWorker()).toBe(true);
						expect(originRequests.filter((path) => path === "assets/main.js")).toHaveLength(
							coldReads,
						);
						const duration = await page.evaluate(
							() =>
								performance.getEntriesByName(
									new URL("/assets/main.js", location.origin).href,
									"resource",
								)[0]?.duration,
						);
						if (duration === undefined) throw new Error(`Missing ${profile.name} entry timing`);
						expect(duration).toBeLessThan(200);
						console.info(
							`${profile.name} warm /assets/main.js: ${duration.toFixed(1)} ms, 0 origin requests`,
						);
					}
					await session.send("Network.emulateNetworkConditions", {
						offline: false,
						latency: 0,
						downloadThroughput: -1,
						uploadThroughput: -1,
					});
					await context.setOffline(true);
					for (const navigation of [
						() => page.reload(),
						() => page.goto(new URL("chief?offline=1", server.url).href),
					]) {
						const documentResponse = await navigation();
						expect(documentResponse?.status()).toBe(200);
						expect(documentResponse?.fromServiceWorker()).toBe(true);
						await appShell.waitFor({ state: "visible" });
					}
					const loadedFonts = await page.evaluate(async () => {
						await Promise.all([...document.fonts].map((font) => font.load()));
						return [...document.fonts]
							.filter((font) => font.status === "loaded")
							.map((font) => font.family.replaceAll('"', ""));
					});
					expect(loadedFonts.sort()).toEqual([
						"Geist Mono Variable",
						"Geist Mono Variable",
						"Inter Variable",
						"Inter Variable",
						"PT Serif",
					]);
					expect(missing).toEqual([]);
					expect(workerErrors).toEqual([]);
					await context.setOffline(false);
					const manifestResponse = await context.request.get(
						new URL("manifest.webmanifest", server.url).href,
					);
					expect(manifestResponse.status()).toBe(200);
					const servedManifest: typeof manifest = await manifestResponse.json();
					expect(servedManifest.icons).toHaveLength(3);
					for (const icon of servedManifest.icons) {
						const response = await context.request.get(new URL(icon.src, server.url).href);
						expect(response.status()).toBe(200);
						expect(Array.from((await response.body()).subarray(0, 8))).toEqual(pngSignature);
					}
				} finally {
					await browser.close();
				}
			} finally {
				await server.stop(true);
			}
		} finally {
			rmSync(tempOutDir, { recursive: true, force: true });
		}
	});

	test("7. buildWebRoomSurfaces emits consistent minified CSS and surface-specific room bundles", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "hudson-web-surfaces-"));
		try {
			const built = await buildWebRoomSurfaces(
				{
					web: join(tempRoot, "web"),
					desktop: join(tempRoot, "desktop"),
					mobile: join(tempRoot, "mobile"),
				},
				{ repoRoot: REPO_ROOT },
			);
			const minifiedCss = readFileSync(built.web.globalsCssPath, "utf8");
			expect(minifiedCss).not.toContain("/*");
			expect(minifiedCss).toContain("calc(100% - 32px)");
			expect(minifiedCss).toContain('url("/assets/fonts/pt-serif-latin-400-normal.woff2")');
			expect(minifiedCss).toContain('[data-slot="table"] :is(th,td)');
			expect(minifiedCss).toContain("@media (hover:hover) and (pointer:fine){");
			expect(minifiedCss).not.toContain('[data-slot="dropdown-menu-popup"]');
			expect(minifiedCss).not.toContain('[data-slot="table-container"]');

			expect(built.web.outputFiles).not.toContain("desktop-room.js");
			expect(built.web.outputFiles).not.toContain("mobile-room.js");
			expect(built.desktop.outputFiles).toContain("desktop-room.js");
			expect(built.desktop.outputFiles).not.toContain("mobile-room.js");
			expect(built.mobile.outputFiles).toContain("mobile-room.js");
			expect(built.mobile.outputFiles).not.toContain("desktop-room.js");

			const stripSurfaceEntry = (files: readonly string[]) =>
				files.filter((file) => file !== "desktop-room.js" && file !== "mobile-room.js");
			expect(stripSurfaceEntry(built.desktop.outputFiles)).toEqual([...built.web.outputFiles]);
			expect(stripSurfaceEntry(built.mobile.outputFiles)).toEqual([...built.web.outputFiles]);
			expect(built.web.outputFiles).toContain("assets/owner-room-worker.js");
			expect(built.web.outputFiles).toContain("assets/globals.css");
			expect(built.web.outputFiles).toContain("sw.js");
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});
});

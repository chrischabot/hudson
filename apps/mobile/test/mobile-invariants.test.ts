import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { auditSsrAndHistoryLeakage } from "@hudson/app";
import {
	HUDSON_DEVICE_PLUGIN_METHODS,
	HUDSON_SHELL_PLUGIN_METHODS,
	MOBILE_BRIDGE_METHODS,
	MOBILE_SHELL_LISTENER_EVENTS,
	type PlatformError,
	UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS,
} from "@hudson/platform";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Window as HappyWindow } from "happy-dom";
import {
	bootMobileApp,
	type CapacitorPluginsContainer,
	createIosMobileBridge,
	makeIosMobileBridgeLayer,
	resolveMobileColdStartRoute,
} from "../src/index.ts";

const mobileRoot = resolve(import.meta.dir, "..");

function extractPlatformError(exit: Exit.Exit<unknown, PlatformError>): PlatformError | null {
	if (Exit.isSuccess(exit)) return null;
	const failure = Cause.findErrorOption(exit.cause);
	return failure._tag === "Some" ? failure.value : null;
}

interface MockCapacitorHarness {
	readonly plugins: CapacitorPluginsContainer;
	readonly listeners: Map<string, (payload: unknown) => void>;
	readonly invoked: Array<{
		readonly plugin: string;
		readonly method: string;
		readonly params: unknown;
	}>;
	readonly acknowledgedCaptures: string[];
	readonly savedFiles: Array<{
		readonly name: string;
		readonly data: string;
		readonly mimeType?: string;
	}>;
	readonly getSharedCaptureFetchCount: () => number;
	readonly setTakeDeepLinkErrorOnce: (enabled: boolean) => void;
	readonly setPendingDeepLink: (url: string | null) => void;
	readonly setPendingNotificationActions: (actions: readonly Record<string, unknown>[]) => void;
	readonly setPendingSharedCapture: (
		capture: { readonly id: string; readonly text: string } | null,
	) => void;
}

function createMockCapacitorHarness(options?: {
	readonly injectForbiddenWriter?: string;
}): MockCapacitorHarness {
	const listeners = new Map<string, (payload: unknown) => void>();
	const invoked: Array<{
		readonly plugin: string;
		readonly method: string;
		readonly params: unknown;
	}> = [];
	const acknowledgedCaptures: string[] = [];
	const savedFiles: Array<{
		readonly name: string;
		readonly data: string;
		readonly mimeType?: string;
	}> = [];

	let sharedCaptureFetchCount = 0;
	let failDeepLinkOnce = false;
	let pendingDeepLink: string | null = null;
	let pendingNotificationActions: readonly Record<string, unknown>[] = [];
	let pendingSharedCapture: { readonly id: string; readonly text: string } | null = null;

	const shellPlugin: Record<string, unknown> = {
		addListener: (eventName: string, listener: (payload: unknown) => void) => {
			listeners.set(eventName, listener);
			return {
				remove: async () => {
					if (listeners.get(eventName) === listener) {
						listeners.delete(eventName);
					}
				},
			};
		},
	};

	for (const method of HUDSON_SHELL_PLUGIN_METHODS) {
		shellPlugin[method] = async function (
			this: unknown,
			params?: Readonly<Record<string, unknown>>,
		) {
			if (this !== shellPlugin) {
				throw new TypeError("Illegal invocation on HudsonShell");
			}
			invoked.push({ plugin: "HudsonShell", method, params });
			if (method === "saveFile" && params !== undefined) {
				savedFiles.push({
					name: String(params.name ?? ""),
					data: String(params.data ?? ""),
					...(typeof params.mimeType === "string" ? { mimeType: params.mimeType } : {}),
				});
				return {};
			}
			if (method === "sharedCapture") {
				sharedCaptureFetchCount += 1;
				return pendingSharedCapture ?? {};
			}
			if (method === "acknowledgeCapture") {
				const id = String(params?.id ?? "");
				acknowledgedCaptures.push(id);
				if (pendingSharedCapture?.id === id) {
					pendingSharedCapture = null;
				}
				return {};
			}
			if (method === "takeNotificationActions") {
				const batch = pendingNotificationActions;
				pendingNotificationActions = [];
				return { actions: batch };
			}
			if (method === "takeDeepLink") {
				if (failDeepLinkOnce) {
					failDeepLinkOnce = false;
					throw new Error("transient takeDeepLink bridge error");
				}
				if (pendingDeepLink !== null) {
					const link = pendingDeepLink;
					pendingDeepLink = null;
					return { url: link };
				}
				return {};
			}
			if (method === "notificationPermission" || method === "requestNotificationPermission") {
				return { permission: "granted" };
			}
			return { ok: true, method };
		};
	}

	const devicePlugin: Record<string, unknown> = {};
	for (const method of HUDSON_DEVICE_PLUGIN_METHODS) {
		devicePlugin[method] = async function (
			this: unknown,
			params?: Readonly<Record<string, unknown>>,
		) {
			if (this !== devicePlugin) {
				throw new TypeError("Illegal invocation on HudsonDevice");
			}
			invoked.push({ plugin: "HudsonDevice", method, params });
			if (method === "prepare") {
				return { generation: "11111111-1111-4111-8111-111111111111" };
			}
			if (
				method === "sign" ||
				method === "agreeNoise" ||
				method === "pairingWelcome" ||
				method === "openHostObject" ||
				method === "openAccountAttention" ||
				method === "openThreadObject"
			) {
				return { bytes: "AQIDBA==" };
			}
			return { ok: true, method };
		};
	}

	if (options?.injectForbiddenWriter !== undefined) {
		shellPlugin[options.injectForbiddenWriter] = async () => ({ writerId: "bad" });
	}

	const appListeners = new Map<string, (payload: unknown) => void>();
	const keyboardListeners = new Map<string, (payload: unknown) => void>();

	const plugins: CapacitorPluginsContainer = {
		HudsonShell: shellPlugin,
		HudsonDevice: devicePlugin,
		App: {
			addListener: (eventName: string, listener: (payload: unknown) => void) => {
				appListeners.set(eventName, listener);
				listeners.set(`App:${eventName}`, listener);
				return {
					remove: async () => {
						appListeners.delete(eventName);
						listeners.delete(`App:${eventName}`);
					},
				};
			},
		},
		Keyboard: {
			addListener: (eventName: string, listener: (payload: unknown) => void) => {
				keyboardListeners.set(eventName, listener);
				listeners.set(`Keyboard:${eventName}`, listener);
				return {
					remove: async () => {
						keyboardListeners.delete(eventName);
						listeners.delete(`Keyboard:${eventName}`);
					},
				};
			},
		},
	};

	return {
		plugins,
		listeners,
		invoked,
		acknowledgedCaptures,
		savedFiles,
		getSharedCaptureFetchCount: () => sharedCaptureFetchCount,
		setTakeDeepLinkErrorOnce: (enabled) => {
			failDeepLinkOnce = enabled;
		},
		setPendingDeepLink: (url) => {
			pendingDeepLink = url;
		},
		setPendingNotificationActions: (actions) => {
			pendingNotificationActions = actions;
		},
		setPendingSharedCapture: (capture) => {
			pendingSharedCapture = capture;
		},
	};
}

async function withMobileHappyDom<T>(
	fn: (fixture: {
		readonly win: Window;
		readonly doc: Document;
		readonly root: HTMLElement;
	}) => Promise<T>,
): Promise<T> {
	const win = new HappyWindow({
		url: "capacitor://localhost/today",
		width: 390,
		height: 844,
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
	const doc = win.document as unknown as Document;
	doc.documentElement.setAttribute("data-surface", "mobile");
	const root = doc.createElement("div");
	root.id = "root";
	doc.body.appendChild(root);
	try {
		return await fn({ win: win as unknown as Window, doc, root });
	} finally {
		for (const [key, value] of saved.entries()) {
			if (value === undefined) {
				delete globalRecord[key];
			} else {
				globalRecord[key] = value;
			}
		}
		await win.close();
	}
}

describe("apps/mobile Ring 6A Mobile Shell invariants", () => {
	it("1. wires exact 35 Capacitor bridge methods, enforces G-08 writer rejection & whole-file save, drains all 3 cold-start events without loss on partial failure into @hudson/app routes, and handles CompactDrawer + OverlayBackMount native back", async () => {
		expect(MOBILE_BRIDGE_METHODS).toHaveLength(35);
		expect(HUDSON_SHELL_PLUGIN_METHODS).toHaveLength(20);
		expect(HUDSON_DEVICE_PLUGIN_METHODS).toHaveLength(15);
		expect(MOBILE_SHELL_LISTENER_EVENTS).toEqual([
			"deepLink",
			"notificationAction",
			"sharedCapture",
		]);

		const harness = createMockCapacitorHarness();

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const bridge = yield* createIosMobileBridge({ plugins: harness.plugins });
					expect(yield* bridge.isAvailable()).toBe(true);

					const audit = yield* bridge.auditPluginSurface();
					expect(audit.valid).toBe(true);
					expect(audit.totalRegisteredMethods).toBe(35);
					expect(audit.missingShellMethods).toEqual([]);
					expect(audit.missingDeviceMethods).toEqual([]);
					expect(audit.forbiddenStreamingWriters).toEqual([]);

					const generation = "11111111-1111-4111-8111-111111111111";
					for (const method of HUDSON_SHELL_PLUGIN_METHODS) {
						yield* bridge.invoke("HudsonShell", method, {
							id: "id_1",
							name: "a.txt",
							data: "QQ==",
						});
					}
					for (const method of HUDSON_DEVICE_PLUGIN_METHODS) {
						yield* bridge.invoke("HudsonDevice", method, { generation, thread: "thr_01" });
					}
					expect(harness.invoked).toHaveLength(35);

					const missingGenExit = yield* Effect.exit(bridge.invoke("HudsonDevice", "sign", {}));
					expect(extractPlatformError(missingGenExit)?.code).toBe("bridge_failed");

					const wrongPluginExit = yield* Effect.exit(
						bridge.invokeAnyMethod("HudsonDevice", "saveFile", { name: "x.txt", data: "QQ==" }),
					);
					expect(extractPlatformError(wrongPluginExit)?.code).toBe("invalid_channel");

					for (const writerMethod of UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS) {
						const writerExit = yield* Effect.exit(
							bridge.invokeAnyMethod("HudsonShell", writerMethod),
						);
						const err = extractPlatformError(writerExit);
						expect(err?.code).toBe("unsupported");
						expect(err?.message).toContain("G-08");
					}

					const badNameExit = yield* Effect.exit(
						bridge.shell.saveFileBytes({
							name: "../escape.txt",
							bytes: new TextEncoder().encode("payload"),
						}),
					);
					expect(extractPlatformError(badNameExit)?.code).toBe("storage_failed");

					yield* bridge.shell.saveFileBytes({
						name: "report.md",
						bytes: new TextEncoder().encode("Hudson Mobile"),
						mimeType: "text/markdown",
					});
					const lastSaved = harness.savedFiles[harness.savedFiles.length - 1];
					expect(lastSaved).toEqual({
						name: "report.md",
						data: globalThis.btoa("Hudson Mobile"),
						mimeType: "text/markdown",
					});
				}),
			),
		);

		const poisonedHarness = createMockCapacitorHarness({
			injectForbiddenWriter: "openFileWriter",
		});
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const poisonedBridge = yield* createIosMobileBridge({
						plugins: poisonedHarness.plugins,
					});
					const audit = yield* poisonedBridge.auditPluginSurface();
					expect(audit.valid).toBe(false);
					expect(audit.forbiddenStreamingWriters).toEqual(["HudsonShell.openFileWriter"]);

					const saveExit = yield* Effect.exit(
						poisonedBridge.shell.saveFileBytes({
							name: "safe.txt",
							bytes: new TextEncoder().encode("data"),
						}),
					);
					expect(extractPlatformError(saveExit)?.code).toBe("unsupported");
				}),
			),
		);

		const bootHarness = createMockCapacitorHarness();
		const capturedSecretText = "SECRET-MOBILE-CAPTURE-4411-OMEGA";
		bootHarness.setPendingSharedCapture({
			id: "22222222-2222-4222-8222-222222222222",
			text: capturedSecretText,
		});
		bootHarness.setPendingNotificationActions([
			{
				notificationId: "ntf_01J00000000000000000000001",
				action: "allow_once",
				requestId: "req_approval_77",
			},
		]);
		bootHarness.setPendingDeepLink("hudson://thread/thr_01J00000000000000000000009?i=int_focus_4");
		bootHarness.setTakeDeepLinkErrorOnce(true);

		const observedSharedCaptures: Array<{ readonly id: string; readonly text: string }> = [];

		await withMobileHappyDom(async (dom) => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const mobile = yield* bootMobileApp({
						container: dom.root,
						rootDocument: dom.doc,
						plugins: bootHarness.plugins,
						autoDrainColdStart: false,
						onSharedCapture: (capture) => {
							observedSharedCaptures.push(capture);
						},
					});

					expect(mobile.app.controller.getState().layout.widthClass).toBe("compact");
					expect(mobile.app.controller.getState().layout.facts.safeAreaTopPx).toBe(47);
					expect(mobile.app.controller.getState().layout.facts.safeAreaBottomPx).toBe(34);
					expect(dom.root.style.getPropertyValue("--hudson-safe-area-top")).toBe("47px");

					bootHarness.listeners.get("sharedCapture")?.({});

					const firstDrainExit = yield* Effect.exit(mobile.drainColdStartEvents());
					expect(extractPlatformError(firstDrainExit)?.code).toBe("bridge_failed");
					expect(bootHarness.getSharedCaptureFetchCount()).toBe(1);

					const retryDrained = yield* mobile.drainColdStartEvents();
					expect(retryDrained.map((entry) => entry.routeHref)).toEqual([
						"/chief",
						"/needs-you?item=req_approval_77",
						"/t/thr_01J00000000000000000000009?i=int_focus_4",
					]);

					expect(observedSharedCaptures).toEqual([
						{
							id: "22222222-2222-4222-8222-222222222222",
							text: capturedSecretText,
						},
					]);
					expect(bootHarness.acknowledgedCaptures).toEqual([
						"22222222-2222-4222-8222-222222222222",
					]);

					const sanitizedHistory = mobile.app.controller.getSanitizedHistoryState();
					const leakAudit = auditSsrAndHistoryLeakage("", sanitizedHistory, [capturedSecretText]);
					expect(leakAudit.clean).toBe(true);

					const emptyDrain = yield* mobile.drainColdStartEvents();
					expect(emptyDrain).toEqual([]);

					yield* mobile.updateKeyboardInset(312);
					expect(mobile.app.controller.getState().layout.facts.keyboardInsetPx).toBe(312);
					expect(dom.root.style.getPropertyValue("--hudson-keyboard-inset")).toBe("312px");

					yield* mobile.app.controller.openCompactPanel("inspector");
					yield* Effect.yieldNow;
					expect(mobile.app.controller.getState().history.compactPanelOpen).toBe(true);

					const backOverlay = yield* mobile.handleNativeBack();
					expect(backOverlay).toEqual({
						handled: "overlay",
						overlayId: "compact-panel-drawer",
					});
					expect(mobile.app.controller.getState().history.compactPanelOpen).toBe(false);

					const backHistory = yield* mobile.handleNativeBack();
					expect(backHistory).toEqual({
						handled: "history_back",
						href: "/needs-you?item=req_approval_77",
					});

					expect(
						resolveMobileColdStartRoute({
							kind: "remote_verified_answer",
							notificationId: "ntf_verified_1",
							action: "allow",
							verifiedNotice: {
								account: "acct_owner",
								plaintext: JSON.stringify({ req: "req_verified_99" }),
							},
						}),
					).toBe("/needs-you?item=req_verified_99");

					yield* mobile.dispose();
				}),
			);
		});

		const layerOk = await Effect.runPromise(
			Effect.scoped(
				Effect.void.pipe(
					Effect.provide(makeIosMobileBridgeLayer({ plugins: harness.plugins })),
					Effect.as(true),
				),
			),
		);
		expect(layerOk).toBe(true);
	});

	it("2. enforces both iOS extension contracts (NotificationService blank-title fallback & SignInShare IPv6 [::1] OAuth classification) and verifies Swift source & config parity", async () => {
		const harness = createMockCapacitorHarness();

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const bridge = yield* createIosMobileBridge({ plugins: harness.plugins });

					const blankTitleFallback = bridge.evaluateNotificationExtension({
						fallbackTitle: "Hudson",
						fallbackBody: "New update",
						previewLevel: "title",
						expired: false,
						timeWillExpire: false,
						decrypted: {
							threadId: "thr_01J00000000000000000000010",
							threadTitle: "   \t  ",
							title: "Sensitive title",
							body: "Sensitive body",
							permitsAllowOnce: true,
							permitsDeny: true,
						},
					});
					expect(blankTitleFallback).toEqual({
						title: "Hudson",
						body: "New update",
						threadId: "thr_01J00000000000000000000010",
						categoryId: "HUDSON_APPROVAL",
						usedFallback: true,
					});

					const populatedTitle = bridge.evaluateNotificationExtension({
						fallbackTitle: "Hudson",
						fallbackBody: "New update",
						previewLevel: "title",
						expired: false,
						timeWillExpire: false,
						decrypted: {
							threadId: "thr_01J00000000000000000000010",
							threadTitle: "Release checklist",
							title: "Sensitive title",
							body: "Sensitive body",
							permitsAllowOnce: false,
							permitsDeny: false,
						},
					});
					expect(populatedTitle).toEqual({
						title: "Release checklist",
						body: "",
						threadId: "thr_01J00000000000000000000010",
						categoryId: null,
						usedFallback: false,
					});

					const overlongBodyFallback = bridge.evaluateNotificationExtension({
						fallbackTitle: "Hudson",
						fallbackBody: "New update",
						previewLevel: "full",
						expired: false,
						timeWillExpire: false,
						decrypted: {
							threadId: "thr_01J00000000000000000000010",
							title: "Too long",
							body: "x".repeat(241),
							permitsAllowOnce: true,
							permitsDeny: true,
						},
					});
					expect(overlongBodyFallback.usedFallback).toBe(true);
					expect(overlongBodyFallback.categoryId).toBeNull();

					const callbackCandidates = [
						"http://[::1]:1455/auth/callback?code=abc&state=st_1",
						"http://127.0.0.1:8080/auth/callback?code=xyz&state=st_2",
						"http://localhost:3000/auth/callback?error=access_denied&state=st_3",
						"hudson://auth-callback?code=tok_4&state=st_4",
						"http%3A%2F%2F%5B%3A%3A1%5D%3A1455%2Fauth%2Fcallback%3Fcode%3Denc%26state%3Dst_5",
					];
					for (const candidate of callbackCandidates) {
						expect(bridge.evaluateShareExtension({ url: candidate })).toEqual({
							route: "sign_in_callback",
							diverted: true,
						});
					}

					expect(
						bridge.evaluateShareExtension({ url: "http://[::1]:3000/docs/architecture" }),
					).toEqual({
						route: "shared_capture",
						diverted: false,
						text: "http://[::1]:3000/docs/architecture",
					});
					expect(bridge.evaluateShareExtension({ text: "Summarize Q4 board deck" })).toEqual({
						route: "shared_capture",
						diverted: false,
						text: "Summarize Q4 board deck",
					});
				}),
			),
		);

		const capConfig = JSON.parse(
			readFileSync(join(mobileRoot, "capacitor.config.json"), "utf8"),
		) as Readonly<Record<string, unknown>>;
		expect(capConfig.appId).toBe("com.hudson.app");
		expect(capConfig.webDir).toBe("dist");
		const iosConfig = capConfig.ios as Readonly<Record<string, unknown>>;
		expect(iosConfig.scheme).toBe("hudson");
		expect(iosConfig.contentInset).toBe("never");
		expect(iosConfig.scrollEnabled).toBe(false);

		const indexHtml = readFileSync(join(mobileRoot, "index.html"), "utf8");
		expect(indexHtml).toContain("viewport-fit=cover");
		expect(indexHtml).toContain("--hudson-safe-area-top");
		expect(indexHtml).toContain("-webkit-tap-highlight-color: transparent");
		expect(indexHtml).toContain('data-surface="mobile"');

		const shellSwift = readFileSync(
			join(mobileRoot, "ios/App/App/HudsonShellPlugin.swift"),
			"utf8",
		);
		const deviceSwift = readFileSync(
			join(mobileRoot, "ios/App/App/HudsonDevicePlugin.swift"),
			"utf8",
		);
		const notifSwift = readFileSync(
			join(mobileRoot, "ios/App/NotificationService/NotificationService.swift"),
			"utf8",
		);
		const shareSwift = readFileSync(
			join(mobileRoot, "ios/App/ShareExtension/ShareViewController.swift"),
			"utf8",
		);

		for (const method of HUDSON_SHELL_PLUGIN_METHODS) {
			expect(shellSwift).toContain(`CAPPluginMethod(name: "${method}"`);
		}
		for (const method of HUDSON_DEVICE_PLUGIN_METHODS) {
			expect(deviceSwift).toContain(`CAPPluginMethod(name: "${method}"`);
		}
		for (const writerMethod of UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS) {
			expect(shellSwift).not.toContain(writerMethod);
			expect(deviceSwift).not.toContain(writerMethod);
		}
		expect(shellSwift).toContain('notifyListeners("sharedCapture", data: [:])');
		expect(shellSwift).toContain('notifyListeners("deepLink"');
		expect(shellSwift).toContain('notifyListeners("notificationAction"');
		expect(shellSwift).toContain("group.com.hudson.mobile");
		expect(shellSwift).toContain('"received-sign-in"');
		expect(shellSwift).toContain(
			"containerURL(\n            forSecurityApplicationGroupIdentifier:",
		);
		expect(shellSwift).toContain("com.hudson.mobile.signin.changed");
		expect(shellSwift).toContain("removeItem(at:");
		expect(deviceSwift).toContain("com.hudson.mobile.device");

		const entitlementPaths = [
			"ios/App/App/App.entitlements",
			"ios/App/ShareExtension/ShareExtension.entitlements",
			"ios/App/NotificationService/NotificationService.entitlements",
		] as const;
		for (const relPath of entitlementPaths) {
			const absPath = join(mobileRoot, relPath);
			expect(existsSync(absPath)).toBe(true);
			const plistXml = readFileSync(absPath, "utf8");
			expect(plistXml).toContain("<key>com.apple.security.application-groups</key>");
			expect(plistXml).toContain("<string>group.com.hudson.mobile</string>");
		}
		const appEntitlements = readFileSync(join(mobileRoot, "ios/App/App/App.entitlements"), "utf8");
		expect(appEntitlements).toContain("<key>keychain-access-groups</key>");

		const infoPlistPath = join(mobileRoot, "ios/App/App/Info.plist");
		expect(existsSync(infoPlistPath)).toBe(true);
		const infoPlist = readFileSync(infoPlistPath, "utf8");
		expect(infoPlist).toContain("<key>CFBundleURLSchemes</key>");
		expect(infoPlist).toContain("<string>hudson</string>");

		expect(notifSwift).toContain("UNNotificationServiceExtension");
		expect(notifSwift).toContain("HUDSON_APPROVAL");
		expect(notifSwift).toContain("trimmingCharacters(in: .whitespacesAndNewlines)");
		expect(notifSwift).toContain("serviceExtensionTimeWillExpire");

		expect(shareSwift).toContain("ShareViewController");
		expect(shareSwift).toContain("[::1]");

		const appDelegateSwift = readFileSync(
			join(mobileRoot, "ios/App/App/AppDelegate.swift"),
			"utf8",
		);
		expect(appDelegateSwift).toContain("WKScriptMessageHandler");
		expect(appDelegateSwift).toContain("hudsonNativeBridge");
		expect(appDelegateSwift).toContain("didRegisterForRemoteNotificationsWithDeviceToken");
		expect(appDelegateSwift).toContain("HudsonShell");
		expect(appDelegateSwift).toContain("HudsonDevice");
		expect(shareSwift).toContain("127.0.0.1");
		expect(shareSwift).toContain("localhost");
		expect(shareSwift).toContain("hudson://auth-callback");
	});

	it("Xcode lists the App scheme and both embedded extension targets", () => {
		if (Bun.which("xcodebuild") === null) return;
		const projectDir = join(mobileRoot, "ios/App");
		const output = execFileSync("xcodebuild", ["-list", "-json", "-project", "App.xcodeproj"], {
			cwd: projectDir,
			encoding: "utf8",
		});
		expect(JSON.parse(output).project).toMatchObject({
			targets: expect.arrayContaining(["App", "NotificationService", "ShareExtension"]),
			schemes: expect.arrayContaining(["App"]),
		});
	});

	it("Swift 6 parses every native source and plutil validates every native property list", () => {
		const projectDir = join(mobileRoot, "ios/App");
		const files = readdirSync(projectDir, { recursive: true, encoding: "utf8" });
		const sources = files.filter((file) => file.endsWith(".swift"));
		const properties = files.filter((file) => /\.(plist|entitlements|pbxproj)$/u.test(file));
		expect(properties).toContain("App.xcodeproj/project.pbxproj");
		expect(sources).toContain("App/AppDelegate.swift");
		if (process.platform === "darwin" || Bun.which("swiftc") !== null) {
			execFileSync("swiftc", ["-parse", "-swift-version", "6", ...sources], { cwd: projectDir });
		}
		if (process.platform === "darwin" || Bun.which("plutil") !== null) {
			execFileSync("plutil", ["-lint", "--", ...properties], { cwd: projectDir });
		}
	});

	it("SEC-SURF-05: AppDelegate and HudsonDevicePlugin enforce deep-link confirmation, main-frame origin guards, and DEBUG-only loopback", () => {
		const appDelegateSwift = readFileSync(
			join(mobileRoot, "ios/App/App/AppDelegate.swift"),
			"utf8",
		);
		const deviceSwift = readFileSync(
			join(mobileRoot, "ios/App/App/HudsonDevicePlugin.swift"),
			"utf8",
		);

		const sliceBetween = (source: string, startMarker: string, endMarker: string): string => {
			const start = source.indexOf(startMarker);
			expect(start).toBeGreaterThanOrEqual(0);
			const end = source.indexOf(endMarker, start + startMarker.length);
			expect(end).toBeGreaterThan(start);
			return source.slice(start, end);
		};

		expect(appDelegateSwift).toContain(
			"WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true)",
		);
		expect(appDelegateSwift).toContain(".compactMap(\\.name)");

		const permitsBody = sliceBetween(
			appDelegateSwift,
			"static func permits(_ url: URL) -> Bool",
			"static func approvedRoomOrigins()",
		);
		const debugIdx = permitsBody.indexOf("#if DEBUG");
		const loopbackIdx = permitsBody.indexOf('"127.0.0.1"');
		const endifIdx = permitsBody.indexOf("#endif");
		const httpsGuardIdx = permitsBody.indexOf('guard scheme == "https"');
		expect(debugIdx).toBeGreaterThanOrEqual(0);
		expect(loopbackIdx).toBeGreaterThan(debugIdx);
		expect(endifIdx).toBeGreaterThan(loopbackIdx);
		expect(httpsGuardIdx).toBeGreaterThan(endifIdx);

		const matchesOriginBody = sliceBetween(
			appDelegateSwift,
			"static func matchesOrigin(_ origin: WKSecurityOrigin, url: URL) -> Bool",
			"static func permits(_ url: URL) -> Bool",
		);
		expect(matchesOriginBody).toContain("origin.protocol.lowercased()");
		expect(matchesOriginBody).toContain("origin.host.lowercased()");
		expect(matchesOriginBody).toContain("origin.port == 0");
		expect(matchesOriginBody).toContain('case "https": 443');
		expect(matchesOriginBody).toContain('case "http": 80');
		expect(matchesOriginBody).toContain("normalizedPort(for: url)");

		const didReceiveBody = sliceBetween(
			appDelegateSwift,
			"func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage)",
			"@objc private func loadRoom()",
		);
		const isMainFrameIdx = didReceiveBody.indexOf("message.frameInfo.isMainFrame");
		const permitsEntryIdx = didReceiveBody.indexOf("Self.permits(entry)");
		const matchesEntryIdx = didReceiveBody.indexOf(
			"Self.matchesOrigin(message.frameInfo.securityOrigin, url: entry)",
		);
		const matchesLiveIdx = didReceiveBody.indexOf(
			"Self.matchesOrigin(message.frameInfo.securityOrigin, url: liveUrl)",
		);
		const firstSettleIdx = didReceiveBody.indexOf("settleBridgeCall(");
		expect(isMainFrameIdx).toBeGreaterThanOrEqual(0);
		expect(permitsEntryIdx).toBeGreaterThan(isMainFrameIdx);
		expect(matchesEntryIdx).toBeGreaterThan(permitsEntryIdx);
		expect(matchesLiveIdx).toBeGreaterThan(matchesEntryIdx);
		expect(firstSettleIdx).toBeGreaterThan(matchesLiveIdx);
		expect(didReceiveBody).toContain('pluginName == "HudsonDevice", !isTrustedDeviceOrigin(entry)');
		expect(didReceiveBody).toContain('"Untrusted origin for device capability"');

		expect(deviceSwift).toContain("func enrolledOrigin() -> URL?");
		expect(deviceSwift).toContain("operationsQueue.sync");
		const trustedDeviceBody = sliceBetween(
			appDelegateSwift,
			"private func isTrustedDeviceOrigin(_ url: URL) -> Bool",
			"override func loadView()",
		);
		expect(trustedDeviceBody).toContain("Self.permits(url)");
		expect(trustedDeviceBody).toContain("Self.isApprovedRoomOrigin(url)");
		expect(trustedDeviceBody).toContain("device.enrolledOrigin()");
		expect(trustedDeviceBody).toContain("HudsonRoomOrigins");

		const emitBody = sliceBetween(
			appDelegateSwift,
			"private func emitRoomEvent(",
			"private func settleBridgeCall(",
		);
		expect(emitBody).toContain("web.url");
		expect(emitBody).toContain("Self.sameOrigin(currentUrl, entry)");
		expect(emitBody).toContain("in: nil, in: .page");

		const settleBody = sliceBetween(
			appDelegateSwift,
			"private func settleBridgeCall(",
			"func userContentController(",
		);
		expect(settleBody).toContain("Self.canonicalOrigin(for: liveUrl) == expectedOrigin");
		expect(settleBody).toContain("Self.canonicalOrigin(for: self.entry) == expectedOrigin");
		expect(settleBody).toContain("in: .page");

		const decidePolicyBody = sliceBetween(
			appDelegateSwift,
			"func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction",
			"func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!)",
		);
		expect(decidePolicyBody).toContain("action.targetFrame?.isMainFrame == true");
		expect(decidePolicyBody).toContain("!Self.sameOrigin(url, entry)");
		expect(decidePolicyBody).toContain("Self.isApprovedRoomOrigin(url)");
		const cancelIdx = decidePolicyBody.indexOf("decisionHandler(.cancel)");
		const mutateEntryIdx = decidePolicyBody.indexOf("entry = url");
		expect(cancelIdx).toBeGreaterThanOrEqual(0);
		expect(mutateEntryIdx).toBeGreaterThan(cancelIdx);

		const didFinishBody = sliceBetween(
			appDelegateSwift,
			"func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!)",
			"func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage",
		);
		expect(didFinishBody).toContain("let liveUrl = webView.url");
		expect(didFinishBody).toContain("Self.sameOrigin(liveUrl, entry)");
		expect(didFinishBody).toContain("Self.isApprovedRoomOrigin(liveUrl)");
		expect(didFinishBody).toContain(
			"UserDefaults.standard.set(url.absoluteString, forKey: Self.ownerRoomKey)",
		);

		const launchBody = sliceBetween(
			appDelegateSwift,
			"didFinishLaunchingWithOptions options:",
			"private func showRoom(_ url: URL)",
		);
		expect(launchBody).toContain("HudsonOwnerRoom.isApprovedRoomOrigin(url)");

		const routeBody = sliceBetween(
			appDelegateSwift,
			"private func route(_ url: URL)",
			"func application(\n        _ application: UIApplication, open url: URL",
		);
		const approvedCheckIdx = routeBody.indexOf("if HudsonOwnerRoom.isApprovedRoomOrigin(room)");
		const alertIdx = routeBody.indexOf("UIAlertController(");
		const cancelActionIdx = routeBody.indexOf('UIAlertAction(title: "Cancel", style: .cancel)');
		const openRoomActionIdx = routeBody.indexOf(
			'UIAlertAction(title: "Open Room", style: .default)',
		);
		const approveCallIdx = routeBody.indexOf("HudsonOwnerRoom.approveRoomOrigin(room)");
		const showAfterApproveIdx = routeBody.indexOf("self.showRoom(room)");
		expect(approvedCheckIdx).toBeGreaterThanOrEqual(0);
		expect(alertIdx).toBeGreaterThan(approvedCheckIdx);
		expect(routeBody).toContain("Scheme: \\(scheme)");
		expect(routeBody).toContain("Host: \\(host)");
		expect(routeBody).toContain("Port: \\(port)");
		expect(cancelActionIdx).toBeGreaterThan(alertIdx);
		expect(openRoomActionIdx).toBeGreaterThan(cancelActionIdx);
		expect(approveCallIdx).toBeGreaterThan(openRoomActionIdx);
		expect(showAfterApproveIdx).toBeGreaterThan(approveCallIdx);
	});

	it("4. mobile browser bundle contains 0 bytes of React, react-dom, @hudson/telemetry, bun:sqlite, or eager heavy engines", async () => {
		const srcDir = join(mobileRoot, "src");

		const build = await Bun.build({
			entrypoints: [join(srcDir, "main.ts")],
			target: "browser",
			splitting: true,
			format: "esm",
		});
		expect(build.success).toBe(true);

		const entryArtifact = build.outputs.find((out) => out.kind === "entry-point");
		expect(entryArtifact).toBeDefined();
		const entryText = entryArtifact ? await entryArtifact.text() : "";

		const allOutputTexts = await Promise.all(build.outputs.map((output) => output.text()));
		const combinedText = allOutputTexts.join("\n");

		for (const forbiddenInAll of [
			"react-dom",
			"__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED",
			"__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE",
			"@hudson/telemetry",
			"bun:sqlite",
			"@pierre/diffs/react",
			"streamdown",
			"lucide-react",
		]) {
			expect(combinedText).not.toContain(forbiddenInAll);
		}

		for (const forbiddenEagerEngine of [
			"shiki/bundle",
			"@xterm/xterm",
			"pdfjs-dist",
			"katex/dist",
			"mermaid/dist",
			"dompurify",
		]) {
			expect(entryText).not.toContain(forbiddenEagerEngine);
		}
	});

	it("5. cold-start drain retrieves pre-launch persisted sharedCapture with zero live {} events, deduplicates by id, and preserves capture across partial drain failure", async () => {
		const preLaunchHarness = createMockCapacitorHarness();
		const preLaunchCapture = {
			id: "33333333-3333-4333-8333-333333333333",
			text: "Pre-launch share extension note",
		};
		preLaunchHarness.setPendingSharedCapture(preLaunchCapture);
		preLaunchHarness.setPendingDeepLink("hudson://thread/thr_01J00000000000000000000055");
		preLaunchHarness.setTakeDeepLinkErrorOnce(true);

		let failCustomDrainOnce = true;
		const shellRecord = preLaunchHarness.plugins.HudsonShell as Record<string, unknown>;
		shellRecord.drainColdStartEvents = async () => {
			if (failCustomDrainOnce) {
				failCustomDrainOnce = false;
				throw new Error("transient post-capture native drain error");
			}
			return { events: [] };
		};

		const receivedCaptures: Array<{ readonly id: string; readonly text: string }> = [];

		await withMobileHappyDom(async (dom) => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const mobile = yield* bootMobileApp({
						container: dom.root,
						rootDocument: dom.doc,
						plugins: preLaunchHarness.plugins,
						autoDrainColdStart: false,
						onSharedCapture: (capture) => {
							receivedCaptures.push(capture);
						},
					});

					const firstFailExit = yield* Effect.exit(mobile.drainColdStartEvents());
					expect(extractPlatformError(firstFailExit)?.code).toBe("bridge_failed");
					expect(receivedCaptures).toEqual([]);
					expect(preLaunchHarness.acknowledgedCaptures).toEqual([]);

					const secondFailExit = yield* Effect.exit(mobile.drainColdStartEvents());
					expect(extractPlatformError(secondFailExit)?.code).toBe("bridge_failed");
					expect(preLaunchHarness.getSharedCaptureFetchCount()).toBe(1);
					expect(receivedCaptures).toEqual([]);
					expect(preLaunchHarness.acknowledgedCaptures).toEqual([]);

					const drained = yield* mobile.drainColdStartEvents();
					expect(preLaunchHarness.getSharedCaptureFetchCount()).toBe(2);
					const captureEvents = drained.filter(
						(entry) => entry.event.kind === "local_open" && entry.event.action === "shared_capture",
					);
					expect(captureEvents).toHaveLength(1);
					expect(drained.map((entry) => entry.routeHref)).toEqual([
						"/t/thr_01J00000000000000000000055",
						"/chief",
					]);
					expect(receivedCaptures).toEqual([preLaunchCapture]);
					expect(preLaunchHarness.acknowledgedCaptures).toEqual([preLaunchCapture.id]);

					yield* mobile.dispose();
				}),
			);
		});

		const fallbackCapture = {
			id: "44444444-4444-4444-8444-444444444444",
			text: "Fallback device plugin shared capture",
		};
		const fallbackHarness = createMockCapacitorHarness();
		const fallbackShell = fallbackHarness.plugins.HudsonShell as Record<string, unknown>;
		delete fallbackShell.sharedCapture;
		const fallbackDevice = fallbackHarness.plugins.HudsonDevice as Record<string, unknown>;
		fallbackDevice.sharedCapture = async () => fallbackCapture;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const bridge = yield* createIosMobileBridge({
						plugins: fallbackHarness.plugins,
					});
					yield* bridge.registerColdStartListeners();
					const events = yield* bridge.drainColdStartEvents();
					expect(events).toEqual([
						{
							kind: "local_open",
							notificationId: fallbackCapture.id,
							action: "shared_capture",
							requestId: fallbackCapture.id,
							reply: fallbackCapture.text,
						},
					]);
				}),
			),
		);
	});
});

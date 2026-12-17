import { describe, expect, it } from "bun:test";
import { createSha256, hexEncode } from "@hudson/protocol/crypto";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import {
	AudioDictationPlatform,
	binarySourceFromBytes,
	ClipboardPlatform,
	computeSourceSha256Hex,
	createAudioDictationPlatform,
	createTrackedObjectUrlLedger,
	DESKTOP_BRIDGE_GLOBAL_KEY,
	DESKTOP_IPC_BRIDGE_VERSION,
	DESKTOP_IPC_CHANNELS,
	DesktopDirectoryRestoreEventSchema,
	DesktopIpcBridge,
	DesktopIpcChannelSchema,
	FILE_CHUNK_BYTES,
	FilePlatform,
	isStaleChunkError,
	isValidDesktopIpcChannel,
	isValidMobileBridgeMethod,
	MOBILE_BRIDGE_METHODS,
	MOBILE_COLD_START_EVENT_KINDS,
	MOBILE_IOS_EXTENSIONS,
	MOBILE_MAX_VERIFIED_NOTICE_CODE_UNITS,
	MobileBridge,
	MobileBridgeMethodSchema,
	makeBrowserPlatformLayer,
	makeHttpRecordingTranscriber,
	makePlatformError,
	makeTestPlatformLayer,
	NotificationPlatform,
	openOwnerRoom,
	type PlatformBinarySource,
	PlatformCapabilities,
	type PlatformError,
	SystemLinksPlatform,
	TestPlatformRecorder,
	UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS,
	ViewportPlatform,
	WEB_DEPLOYMENT_READY_MESSAGE,
	WEB_THEME_COLORS,
	WebServiceWorkerPlatform,
} from "../src/index.ts";

describe("@hudson/platform desktop IPC channel contract", () => {
	it("a desktop channel is unique, decodes, and is refused in the wrong direction", async () => {
		expect(new Set(DESKTOP_IPC_CHANNELS).size).toBe(DESKTOP_IPC_CHANNELS.length);

		const decodeChannel = Schema.decodeUnknownSync(DesktopIpcChannelSchema);
		for (const channel of DESKTOP_IPC_CHANNELS) {
			expect(isValidDesktopIpcChannel(channel)).toBe(true);
			expect(decodeChannel(channel)).toBe(channel);
		}
		expect(isValidDesktopIpcChannel("hudson:unknown:channel")).toBe(false);

		const restoreEvent = Schema.decodeUnknownSync(DesktopDirectoryRestoreEventSchema)({
			kind: "restore",
			id: "thr_01J00000000000000000000001",
			head: 99,
			at: 1_700_000_000_000,
		});
		expect(restoreEvent).toEqual({
			kind: "restore",
			id: "thr_01J00000000000000000000001",
			head: 99,
			at: 1_700_000_000_000,
		});
		expect(() =>
			Schema.decodeUnknownSync(DesktopDirectoryRestoreEventSchema)({
				type: "restore",
				id: "thr_01",
				head: "ent_99",
				at: 1_700_000_000_000,
			}),
		).toThrow();
		expect(() =>
			Schema.decodeUnknownSync(DesktopDirectoryRestoreEventSchema)({
				kind: "restore",
				id: "thr_01",
				head: -1,
				at: 1_700_000_000_000,
			}),
		).toThrow();
		expect(() =>
			Schema.decodeUnknownSync(DesktopDirectoryRestoreEventSchema)({
				kind: "restore",
				id: "thr_01",
				head: 1.5,
				at: 1_700_000_000_000,
			}),
		).toThrow();

		await Effect.runPromise(
			Effect.gen(function* () {
				const ipc = yield* DesktopIpcBridge;
				const recorder = yield* TestPlatformRecorder;
				expect(ipc.bridgeVersion).toBe(DESKTOP_IPC_BRIDGE_VERSION);
				expect(ipc.supportedCarriers("windows", true)).toEqual(["hub"]);
				expect(ipc.supportedCarriers("macos", true)).toEqual(["unix", "ssh", "hub"]);
				expect(ipc.supportedCarriers("linux", false)).toEqual(["unix", "hub"]);
				expect(ipc.titleBarInset("macos", false, false)).toEqual({
					left: 78,
					right: 0,
					height: 32,
				});
				expect(ipc.titleBarInset("macos", true, false)).toEqual({
					left: 0,
					right: 0,
					height: 32,
				});
				expect(ipc.titleBarInset("macos", false, true)).toEqual({
					left: 0,
					right: 0,
					height: 0,
				});
				expect(ipc.titleBarInset("windows", false, false)).toEqual({
					left: 0,
					right: 138,
					height: 32,
				});

				const invalidExit = yield* Effect.exit(ipc.validateChannel("hudson:bogus:op"));
				expect(Exit.isFailure(invalidExit)).toBe(true);

				const wrongDirExit = yield* Effect.exit(
					ipc.validateChannel("hudson:notify:action", "invoke"),
				);
				expect(Exit.isFailure(wrongDirExit)).toBe(true);

				yield* ipc.invoke("hudson:theme:set", { theme: "dark" });
				const calls = yield* recorder.ipcCalls();
				expect(calls.length).toBe(1);
				expect(calls[0]?.channel).toBe("hudson:theme:set");

				const receivedFiber = yield* Effect.forkChild(
					ipc.subscribe("hudson:window:command").pipe(Stream.take(1), Stream.runCollect),
				);
				yield* Effect.yieldNow;
				yield* ipc.publishEvent("hudson:window:command", { command: "thread.new" });
				const events = yield* Fiber.join(receivedFiber);
				expect(events.length).toBe(1);
				expect(events[0]?.channel).toBe("hudson:window:command");
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});
});

describe("@hudson/platform mobile bridge 35-method & extension contract", () => {
	it("a mobile bridge method is unique, refused on the wrong plugin, and cold-start events arrive once", async () => {
		expect(new Set(MOBILE_BRIDGE_METHODS).size).toBe(MOBILE_BRIDGE_METHODS.length);
		expect(MOBILE_COLD_START_EVENT_KINDS).toEqual([
			"local_open",
			"remote_open",
			"remote_verified_answer",
		]);
		expect(MOBILE_IOS_EXTENSIONS).toEqual(["SignInShare", "NotificationService"]);

		const decodeMethod = Schema.decodeUnknownSync(MobileBridgeMethodSchema);
		for (const method of MOBILE_BRIDGE_METHODS) {
			expect(isValidMobileBridgeMethod(method)).toBe(true);
			expect(decodeMethod(method)).toBe(method);
		}

		await Effect.runPromise(
			Effect.gen(function* () {
				const mobile = yield* MobileBridge;
				const recorder = yield* TestPlatformRecorder;

				for (const unregistered of UNREGISTERED_IOS_STREAMING_FILE_WRITER_METHODS) {
					const exit = yield* Effect.exit(mobile.validateMethod(unregistered));
					expect(Exit.isFailure(exit)).toBe(true);
				}

				const wrongPluginExit = yield* Effect.exit(
					mobile.validateMethod("saveFile", "HudsonDevice"),
				);
				expect(Exit.isFailure(wrongPluginExit)).toBe(true);

				yield* mobile.invoke("HudsonShell", "tap");
				yield* mobile.invoke("HudsonDevice", "publicKeys", { generation: "gen-1" });
				const calls = yield* recorder.mobileCalls();
				expect(calls.map((c) => `${c.plugin}.${c.method}`)).toEqual([
					"HudsonShell.tap",
					"HudsonDevice.publicKeys",
				]);

				yield* mobile.enqueueColdStartEvent({
					kind: "local_open",
					notificationId: "n_1",
					action: "open",
					requestId: "req_1",
				});
				yield* mobile.enqueueColdStartEvent({
					kind: "remote_open",
					notificationId: "n_2",
					action: "open",
					threadId: "thr_abc",
					deepLinkUrl: "hudson://thread/thr_abc?i=int_1",
					interactionId: "int_1",
				});
				yield* mobile.enqueueColdStartEvent({
					kind: "remote_verified_answer",
					notificationId: "n_3",
					action: "allow_once",
					verifiedNotice: {
						account: "acc_1",
						plaintext: '{"v":1,"k":"approval"}',
					},
				});

				const oversizeExit = yield* Effect.exit(
					mobile.enqueueColdStartEvent({
						kind: "remote_verified_answer",
						notificationId: "n_big",
						action: "allow_once",
						verifiedNotice: {
							account: "acc_1",
							plaintext: "x".repeat(MOBILE_MAX_VERIFIED_NOTICE_CODE_UNITS + 1),
						},
					}),
				);
				expect(Exit.isFailure(oversizeExit)).toBe(true);

				const prematureDrainExit = yield* Effect.exit(mobile.drainColdStartEvents());
				expect(Exit.isFailure(prematureDrainExit)).toBe(true);

				yield* mobile.registerColdStartListeners();
				const drained = yield* mobile.drainColdStartEvents();
				expect(drained.map((e) => e.kind)).toEqual([
					"local_open",
					"remote_open",
					"remote_verified_answer",
				]);
				const drainedAgain = yield* mobile.drainColdStartEvents();
				expect(drainedAgain.length).toBe(0);

				expect(
					mobile.classifyShareExtension({
						text: "http://127.0.0.1:4321/auth/callback?code=abc&state=xyz",
					}),
				).toEqual({ route: "sign_in_callback", diverted: true });
				expect(
					mobile.classifyShareExtension({
						text: "Remember to review the architecture diff",
					}),
				).toEqual({
					route: "shared_capture",
					diverted: false,
					text: "Remember to review the architecture diff",
				});

				const fullNotif = mobile.projectNotificationExtension({
					fallbackTitle: "Hudson",
					fallbackBody: "New update",
					previewLevel: "full",
					expired: false,
					timeWillExpire: false,
					decrypted: {
						threadId: "thr_1",
						threadTitle: "Deploy release",
						title: "Approval needed",
						body: "Run database migration?",
						permitsAllowOnce: true,
						permitsDeny: true,
					},
				});
				expect(fullNotif).toEqual({
					title: "Approval needed",
					body: "Run database migration?",
					threadId: "thr_1",
					categoryId: "HUDSON_APPROVAL",
					usedFallback: false,
				});

				const titleOnlyNotif = mobile.projectNotificationExtension({
					fallbackTitle: "Hudson",
					fallbackBody: "New update",
					previewLevel: "title",
					expired: false,
					timeWillExpire: false,
					decrypted: {
						threadId: "thr_1",
						threadTitle: "Deploy release",
						title: "Approval needed",
						body: "Run database migration?",
						permitsAllowOnce: true,
						permitsDeny: false,
					},
				});
				expect(titleOnlyNotif).toEqual({
					title: "Deploy release",
					body: "",
					threadId: "thr_1",
					categoryId: null,
					usedFallback: false,
				});

				const expiredFallback = mobile.projectNotificationExtension({
					fallbackTitle: "Hudson",
					fallbackBody: "New update",
					previewLevel: "full",
					expired: false,
					timeWillExpire: true,
					decrypted: {
						threadId: "thr_1",
						title: "Approval needed",
						body: "Run database migration?",
						permitsAllowOnce: true,
						permitsDeny: true,
					},
				});
				expect(expiredFallback).toEqual({
					title: "Hudson",
					body: "New update",
					categoryId: null,
					usedFallback: true,
				});
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});
});

describe("@hudson/platform Web Service Worker contract", () => {
	it("enforces ordered share-target diversion, push routing, DeploymentNotice drain, cache plan, and theme-color sync", async () => {
		expect(WEB_THEME_COLORS).toEqual({ light: "#ffffff", dark: "#191919" });
		expect(isStaleChunkError(new Error("Failed to fetch dynamically imported module"))).toBe(true);
		expect(isStaleChunkError("vite:preloadError")).toBe(true);
		expect(isStaleChunkError(new Error("ordinary network timeout"))).toBe(false);

		await Effect.runPromise(
			Effect.gen(function* () {
				const sw = yield* WebServiceWorkerPlatform;
				const recorder = yield* TestPlatformRecorder;

				expect(yield* sw.syncThemeColor("light")).toBe("#ffffff");
				expect(yield* sw.syncThemeColor("dark")).toBe("#191919");
				expect(yield* SubscriptionRef.get(sw.themeColor)).toBe("#191919");

				const divertedByFileBeforeInvalidName = yield* sw.handleShareTarget([
					{ kind: "file", name: "not_allowed_field", fileName: "secret.txt" },
				]);
				expect(divertedByFileBeforeInvalidName).toEqual({
					status: 303,
					location: "/share/sign-in",
					diverted: true,
				});

				const divertedByCallbackBeforeFieldCheck = yield* sw.handleShareTarget([
					{
						kind: "field",
						name: "bogus",
						value: "https://example.com/auth/callback?code=123&state=456",
					},
				]);
				expect(divertedByCallbackBeforeFieldCheck).toEqual({
					status: 303,
					location: "/share/sign-in",
					diverted: true,
				});

				const emptyFirstThenValue = yield* sw.handleShareTarget([
					{ kind: "field", name: "title", value: "   " },
					{ kind: "field", name: "title", value: "Sprint Notes" },
					{ kind: "field", name: "text", value: "Ship Ring 5" },
					{ kind: "field", name: "url", value: "https://hudson.example/notes" },
				]);
				expect(emptyFirstThenValue).toEqual({
					status: 303,
					location:
						"/chief?title=Sprint+Notes&text=Ship+Ring+5&url=https%3A%2F%2Fhudson.example%2Fnotes",
					diverted: false,
					fields: {
						title: "Sprint Notes",
						text: "Ship Ring 5",
						url: "https://hudson.example/notes",
					},
				});

				const duplicateRetained = yield* sw.handleShareTarget([
					{ kind: "field", name: "text", value: "First" },
					{ kind: "field", name: "text", value: "Second" },
				]);
				expect(duplicateRetained).toEqual({ status: 400, reason: "duplicate_field" });

				const invalidField = yield* sw.handleShareTarget([
					{ kind: "field", name: "evil", value: "ordinary text" },
				]);
				expect(invalidField).toEqual({ status: 400, reason: "invalid_field" });

				const emptyShare = yield* sw.handleShareTarget([
					{ kind: "field", name: "text", value: "  " },
				]);
				expect(emptyShare).toEqual({ status: 400, reason: "empty_share" });

				const routeClick = yield* sw.handlePushClick({
					appOrigin: "https://app.hudson.local",
					notificationId: "not_42",
					route: "/t/thr_99?panel=diff",
					clients: [
						{ id: "c1", focused: false },
						{ id: "c2", focused: true },
					],
				});
				expect(routeClick).toEqual({
					kind: "navigate_and_focus",
					closeNotificationFirst: true,
					targetClientId: "c2",
					url: "/t/thr_99?panel=diff&n=not_42",
				});

				const foreignRouteClick = yield* sw.handlePushClick({
					appOrigin: "https://app.hudson.local",
					notificationId: "not_43",
					route: "https://evil.example/t/thr_99",
					clients: [{ id: "c1", focused: true }],
				});
				expect(foreignRouteClick).toEqual({
					kind: "suppress_invalid_route",
					closeNotificationFirst: true,
				});

				const routelessAction = yield* sw.handlePushClick({
					appOrigin: "https://app.hudson.local",
					notificationId: "not_44",
					action: "allow_once",
					reply: "go ahead",
					clients: [{ id: "c1", focused: false }],
				});
				expect(routelessAction).toEqual({
					kind: "post_action",
					closeNotificationFirst: true,
					targetClientId: "c1",
					message: {
						type: "hudson:notification-action",
						notificationId: "not_44",
						action: "allow_once",
						reply: "go ahead",
					},
				});

				const routelessNoClient = yield* sw.handlePushClick({
					appOrigin: "https://app.hudson.local",
					notificationId: "not_45",
					threadId: "thr_01J00000000000000000000077",
					clients: [],
				});
				expect(routelessNoClient).toEqual({
					kind: "open_window",
					closeNotificationFirst: true,
					url: "/t/thr_01J00000000000000000000077",
				});

				const failedState = yield* sw.reportVersionSkew("vite:preloadError", () =>
					Effect.fail(makePlatformError("storage_failed", "IndexedDB busy")),
				);
				expect(failedState.status).toBe("save_failed");
				expect(failedState.canReload).toBe(false);

				const blockedReload = yield* Effect.exit(sw.confirmReload());
				expect(Exit.isFailure(blockedReload)).toBe(true);

				let drained = false;
				const readyState = yield* sw.reportVersionSkew("vite:preloadError", () =>
					Effect.sync(() => {
						drained = true;
					}),
				);
				expect(drained).toBe(true);
				expect(readyState.status).toBe("ready");
				expect(readyState.message).toBe(WEB_DEPLOYMENT_READY_MESSAGE);
				expect(readyState.canReload).toBe(true);
				expect(yield* sw.confirmReload()).toBe(true);

				const cachePlan = yield* sw.activateShellCache("/assets/launch-abcdef123456.html", [
					"hudson-shell-entry:/assets/launch-000000000000.html",
					"hudson-shell-entry:/assets/launch-abcdef123456.html",
					"unrelated-cache-v1",
				]);
				expect(cachePlan.cacheName).toBe("hudson-shell-entry:/assets/launch-abcdef123456.html");
				expect(cachePlan.cachesToDelete).toEqual([
					"hudson-shell-entry:/assets/launch-000000000000.html",
				]);
				expect(cachePlan.generalOfflineNavigationFallback).toBe(false);

				const badCacheExit = yield* Effect.exit(sw.activateShellCache("/index.html", []));
				expect(Exit.isFailure(badCacheExit)).toBe(true);

				const swEvents = yield* recorder.swNotices();
				expect(swEvents.some((e) => e.kind === "reload")).toBe(true);
				expect(swEvents.filter((e) => e.kind === "theme_color").map((e) => e.detail)).toEqual([
					"#ffffff",
					"#191919",
				]);
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});
});

describe("@hudson/platform ViewportPlatform breakpoints & 876/900 hysteresis", () => {
	it("classifies 768/1280 widthClass, enforces 876/900 rising/falling hysteresis, and tracks insets", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const viewport = yield* ViewportPlatform;
				const recorder = yield* TestPlatformRecorder;

				const initial = yield* viewport.current;
				expect(initial.widthClass).toBe("compact");
				expect(initial.inspectorDockable).toBe(false);

				expect((yield* viewport.update({ widthPx: 767, mainWidthPx: 767 })).widthClass).toBe(
					"compact",
				);
				expect((yield* viewport.update({ widthPx: 768, mainWidthPx: 876 })).widthClass).toBe(
					"medium",
				);
				expect((yield* viewport.current).inspectorDockable).toBe(false);

				expect((yield* viewport.update({ mainWidthPx: 899 })).inspectorDockable).toBe(false);
				expect((yield* viewport.update({ mainWidthPx: 900 })).inspectorDockable).toBe(true);

				expect((yield* viewport.update({ mainWidthPx: 899 })).inspectorDockable).toBe(true);
				expect((yield* viewport.update({ mainWidthPx: 876 })).inspectorDockable).toBe(true);
				expect((yield* viewport.update({ mainWidthPx: 875 })).inspectorDockable).toBe(false);

				expect((yield* viewport.update({ mainWidthPx: 890 })).inspectorDockable).toBe(false);
				expect((yield* viewport.update({ widthPx: 1279, mainWidthPx: 900 })).widthClass).toBe(
					"medium",
				);
				expect((yield* viewport.current).inspectorDockable).toBe(true);

				const wide = yield* viewport.update({
					widthPx: 1280,
					mainWidthPx: 1020,
					keyboardInsetPx: 312,
					safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
					colorScheme: "dark",
					reducedMotion: true,
				});
				expect(wide.widthClass).toBe("wide");
				expect(wide.keyboardInsetPx).toBe(312);
				expect(wide.safeAreaInsets).toEqual({ top: 47, right: 0, bottom: 34, left: 0 });
				expect(wide.colorScheme).toBe("dark");
				expect(wide.reducedMotion).toBe(true);

				const history = yield* recorder.viewportTransitions();
				expect(history.length).toBe(11);
			}).pipe(
				Effect.provide(
					makeTestPlatformLayer({
						initialViewport: { widthPx: 390, heightPx: 844, mainWidthPx: 390 },
					}),
				),
			),
		);
	});
});

describe("@hudson/platform Clipboard, Notification, File, AudioDictation, and SystemLinks", () => {
	it("supports async ClipboardItem writes with partial-copy notice reporting", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const clipboard = yield* ClipboardPlatform;
				const recorder = yield* TestPlatformRecorder;

				const syncRes = yield* clipboard.writeText("hello hudson");
				expect(syncRes.mode).toBe("sync_text");
				expect(syncRes.partial).toBe(false);
				expect(yield* clipboard.readText()).toBe("hello hudson");

				const asyncRes = yield* clipboard.writeAsyncText(
					Promise.resolve({
						text: "assembled transcript range",
						partial: true,
						omittedSegments: 2,
						notice: "2 offline history segments could not be copied.",
					}),
				);
				expect(asyncRes.mode).toBe("clipboard_item");
				expect(asyncRes.partial).toBe(true);
				expect(asyncRes.omittedSegments).toBe(2);
				expect(asyncRes.notice).toBe("2 offline history segments could not be copied.");
				expect(yield* clipboard.readText()).toBe("assembled transcript range");

				const writes = yield* recorder.clipboardWrites();
				expect(writes.length).toBe(2);
				expect(writes[1]?.partial).toBe(true);
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});

	it("serializes per-tag notifications, suppresses sound on limit replacement, and publishes badge changes only", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const notifications = yield* NotificationPlatform;
				const recorder = yield* TestPlatformRecorder;

				const firstFiber = yield* Effect.forkChild(
					notifications.show({
						id: "n_1",
						tag: "thread:thr_1",
						title: "Needs your approval",
						silent: false,
					}),
				);
				yield* Effect.yieldNow;
				const withdrawFiber = yield* Effect.forkChild(notifications.withdraw("thread:thr_1"));
				yield* Effect.yieldNow;
				yield* TestClock.adjust(Duration.millis(50));
				const firstRes = yield* Fiber.join(firstFiber);
				yield* Fiber.join(withdrawFiber);
				expect(firstRes.silent).toBe(false);
				expect(firstRes.replaced).toBe(false);

				const limitFirstFiber = yield* Effect.forkChild(
					notifications.show({
						id: "n_lim_1",
						tag: "limit:host_1",
						title: "Usage nearing limit",
						replaceLimit: true,
					}),
				);
				yield* Effect.yieldNow;
				yield* TestClock.adjust(Duration.millis(50));
				const limitFirst = yield* Fiber.join(limitFirstFiber);
				expect(limitFirst.silent).toBe(true);

				const limitReplaceFiber = yield* Effect.forkChild(
					notifications.show({
						id: "n_lim_2",
						tag: "limit:host_1",
						title: "Usage reached limit",
						silent: false,
					}),
				);
				yield* Effect.yieldNow;
				yield* TestClock.adjust(Duration.millis(50));
				const limitReplace = yield* Fiber.join(limitReplaceFiber);
				expect(limitReplace.replaced).toBe(true);
				expect(limitReplace.silent).toBe(true);

				expect(yield* notifications.setBadgeCount(0)).toBe(false);
				expect(yield* notifications.setBadgeCount(3)).toBe(true);
				expect(yield* notifications.setBadgeCount(3)).toBe(false);
				expect(yield* notifications.setBadgeCount(1)).toBe(true);
				expect(yield* notifications.currentBadgeCount()).toBe(1);

				const negativeBadge = yield* Effect.exit(notifications.setBadgeCount(-1));
				expect(Exit.isFailure(negativeBadge)).toBe(true);

				const log = yield* recorder.notifications();
				expect(log.map((e) => `${e.op}:${e.tag}`)).toEqual([
					"show:thread:thr_1",
					"withdraw:thread:thr_1",
					"show:limit:host_1",
					"show:limit:host_1",
				]);
				expect(yield* recorder.badgeUpdates()).toEqual([3, 1]);
			}).pipe(
				Effect.provide(makeTestPlatformLayer({ showDelayMs: 25 })),
				Effect.provide(TestClock.layer()),
			),
		);
	});

	it("guarantees zero object URL leaks across manual, withObjectUrl, and scope teardown + 4 MiB chunking & SHA-256", async () => {
		const testLayer = makeTestPlatformLayer();
		const scope = await Effect.runPromise(Scope.make());
		const ctx = await Effect.runPromise(Layer.buildWithScope(testLayer, scope));
		const recorder = await Effect.runPromise(
			Effect.gen(function* () {
				const filePlatform = yield* FilePlatform;
				const rec = yield* TestPlatformRecorder;

				const tracked = yield* filePlatform.createObjectUrl(
					new Uint8Array([1, 2, 3]),
					"image/png",
					"preview",
				);
				expect((yield* filePlatform.activeObjectUrls()).length).toBe(1);
				expect(yield* filePlatform.revokeObjectUrl(tracked.url)).toBe(true);
				expect(yield* filePlatform.revokeObjectUrl(tracked.url)).toBe(false);

				const seenInWith = yield* filePlatform.withObjectUrl(
					new Uint8Array([4, 5, 6]),
					"application/pdf",
					(handle) =>
						Effect.gen(function* () {
							expect((yield* filePlatform.activeObjectUrls()).length).toBe(1);
							return handle.url;
						}),
				);
				expect(seenInWith.startsWith("blob:")).toBe(true);
				expect((yield* filePlatform.activeObjectUrls()).length).toBe(0);

				yield* filePlatform.createObjectUrl(new Uint8Array([7, 8]), "image/jpeg", "unrevoked");
				expect((yield* filePlatform.activeObjectUrls()).length).toBe(1);

				const payload = new TextEncoder().encode("abc");
				const digest = yield* filePlatform.sha256Hex(binarySourceFromBytes(payload));
				expect(digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

				const large = new Uint8Array(FILE_CHUNK_BYTES + 128);
				large.fill(42);
				const chunks = yield* filePlatform
					.readChunks(binarySourceFromBytes(large))
					.pipe(Stream.runCollect);
				expect(chunks.length).toBe(2);
				expect(chunks[0]?.bytes.byteLength).toBe(FILE_CHUNK_BYTES);
				expect(chunks[0]?.done).toBe(false);
				expect(chunks[1]?.bytes.byteLength).toBe(128);
				expect(chunks[1]?.done).toBe(true);

				const extracted = yield* filePlatform.extractFromTransfer({
					source: "drop",
					files: [
						{ name: "report.md", mimeType: "text/markdown", bytes: payload },
						{ name: "   ", mimeType: "text/plain", bytes: payload },
					],
					texts: [{ kind: "uri", mimeType: "text/uri-list", value: "https://hudson.example" }],
				});
				expect(extracted.files.length).toBe(1);
				expect(extracted.files[0]?.name).toBe("report.md");
				expect(extracted.texts.length).toBe(1);
				return rec;
			}).pipe(Effect.provide(ctx)),
		);

		await Effect.runPromise(Scope.close(scope, Exit.void));
		const finalStats = await Effect.runPromise(recorder.objectUrlStats());
		expect(finalStats.created).toBe(3);
		expect(finalStats.revoked).toBe(3);
		expect(finalStats.active).toEqual([]);
	});

	it("enforces AudioDictationPlatform cloud consent gate and deterministic auto-stop timeout", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const audio = yield* AudioDictationPlatform;
				const recorder = yield* TestPlatformRecorder;

				expect(yield* audio.hasCloudConsent()).toBe(false);
				const deniedCloud = yield* Effect.exit(audio.start({ mode: "cloud" }));
				expect(Exit.isFailure(deniedCloud)).toBe(true);

				yield* audio.setCloudConsent(true);
				expect(yield* audio.hasCloudConsent()).toBe(true);

				const handle = yield* audio.start({ mode: "cloud", autoStopMs: 5_000 });
				expect(handle.mode).toBe("cloud");
				yield* audio.pushPartialTranscript("ship platform package");
				yield* Effect.yieldNow;

				yield* TestClock.adjust(Duration.millis(5_000));
				yield* Effect.yieldNow;
				const stateAfterTimeout = yield* SubscriptionRef.get(audio.state);
				expect(stateAfterTimeout.status).toBe("stopped");
				expect(stateAfterTimeout.stopReason).toBe("auto_stop_timeout");
				expect(stateAfterTimeout.finalTranscript).toBe("ship platform package");

				const events = yield* recorder.dictationEvents();
				expect(events.map((e) => e.op)).toEqual(["start", "stop"]);
				expect(events[1]?.reason).toBe("auto_stop_timeout");
			}).pipe(Effect.provide(makeTestPlatformLayer()), Effect.provide(TestClock.layer())),
		);
	});

	it("enforces SystemLinksPlatform safe URL schemes and shell controls", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const links = yield* SystemLinksPlatform;
				const recorder = yield* TestPlatformRecorder;

				const httpsRes = yield* links.openExternalUrl("https://hudson.example/docs");
				expect(httpsRes.opened).toBe(true);
				const httpRes = yield* links.openExternalUrl("http://localhost:3000/test");
				expect(httpRes.opened).toBe(true);
				const mailRes = yield* links.openExternalUrl("mailto:owner@hudson.example");
				expect(mailRes.opened).toBe(true);

				for (const unsafeUrl of [
					"javascript:alert(1)",
					"data:text/html,<script>alert(1)</script>",
					"file:///etc/passwd",
					"vbscript:msgbox(1)",
					"https://user:pass@hudson.example/",
					"https://hudson.example/\nheader",
					"not-a-valid-url",
				]) {
					const exit = yield* Effect.exit(links.openExternalUrl(unsafeUrl));
					expect(Exit.isFailure(exit)).toBe(true);
				}

				yield* links.setNativeTheme("dark");
				yield* links.setQuitPreferences({ confirmOnQuit: true, keepInMenuBar: true });
				const shortcutRes = yield* links.setGlobalQuickComposerShortcut("CommandOrControl+Shift+.");
				expect(shortcutRes.registered).toBe(true);
				expect(yield* links.triggerHaptic("selection")).toBe(true);

				const passkey = yield* links.registerWebAuthnPasskey({
					rpId: "hudson.example",
					rpName: "Hudson",
					userId: new Uint8Array([1, 2, 3]),
					userName: "owner",
					challenge: new Uint8Array([9, 8, 7]),
					requestPrf: true,
				});
				expect(passkey.prfOutput?.byteLength).toBe(32);

				const oauth = yield* links.startOAuthFlow({
					authorizationUrl: "https://auth.hudson.example/authorize",
					redirectUri: "http://127.0.0.1:4123/auth/callback",
					state: "csrf_123",
				});
				expect(oauth.callbackUrl).toContain("state=csrf_123");

				const qr = yield* links.scanQrCode();
				expect(qr.cancelled).toBe(false);

				expect((yield* recorder.externalUrls()).length).toBe(3);
				expect(yield* recorder.haptics()).toEqual(["selection"]);
				expect(yield* recorder.nativeThemes()).toEqual(["dark"]);
				expect(yield* recorder.globalShortcuts()).toEqual(["CommandOrControl+Shift+."]);
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});
});

describe("@hudson/platform SSR safety & browser bundle purity", () => {
	it("boots makeBrowserPlatformLayer cleanly without window/document/navigator globals", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const caps = yield* PlatformCapabilities;
				const viewport = yield* ViewportPlatform;
				const clipboard = yield* ClipboardPlatform;
				const files = yield* FilePlatform;
				const sw = yield* WebServiceWorkerPlatform;

				expect(caps.kind).toBe("web");
				expect((yield* viewport.current).widthClass).toBe("wide");
				yield* clipboard.writeText("ssr-safe");
				expect(yield* clipboard.readText()).toBe("ssr-safe");

				const handle = yield* files.createObjectUrl(new Uint8Array([1, 2]), "text/plain");
				expect(yield* files.revokeObjectUrl(handle.url)).toBe(true);
				expect(yield* sw.syncThemeColor("dark")).toBe("#191919");
			}).pipe(Effect.provide(makeBrowserPlatformLayer())),
		);
	});
});

interface GlobalStubBackup {
	readonly hasWindow: boolean;
	readonly window: unknown;
	readonly hasDocument: boolean;
	readonly document: unknown;
	readonly hasNavigator: boolean;
	readonly navigator: unknown;
	readonly createObjectURL: typeof URL.createObjectURL;
	readonly revokeObjectURL: typeof URL.revokeObjectURL;
}

function captureGlobalStubs(): GlobalStubBackup {
	const g = globalThis as Record<string, unknown>;
	return {
		hasWindow: "window" in g,
		window: g.window,
		hasDocument: "document" in g,
		document: g.document,
		hasNavigator: "navigator" in g,
		navigator: g.navigator,
		createObjectURL: URL.createObjectURL,
		revokeObjectURL: URL.revokeObjectURL,
	};
}

function restoreGlobalStubs(backup: GlobalStubBackup): void {
	const g = globalThis as Record<string, unknown>;
	if (backup.hasWindow) g.window = backup.window;
	else delete g.window;
	if (backup.hasDocument) g.document = backup.document;
	else delete g.document;
	if (backup.hasNavigator) g.navigator = backup.navigator;
	else delete g.navigator;
	URL.createObjectURL = backup.createObjectURL;
	URL.revokeObjectURL = backup.revokeObjectURL;
}

function extractPlatformError(exit: Exit.Exit<unknown, PlatformError>): PlatformError | undefined {
	if (Exit.isSuccess(exit)) return undefined;
	return Cause.squash(exit.cause) as PlatformError;
}

describe("@hudson/platform R5-Review-1 live regression proofs", () => {
	it("P1-2: keeps DeploymentNotice saving until all overlapping drains finish and blocks reload if any drain failed", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const sw = yield* WebServiceWorkerPlatform;
				const firstGate = yield* Deferred.make<void>();
				const secondGate = yield* Deferred.make<void>();

				const drain1Fiber = yield* Effect.forkChild(
					sw.reportVersionSkew("chunk-1", () => Deferred.await(firstGate)),
				);
				yield* Effect.yieldNow;
				const drain2Fiber = yield* Effect.forkChild(
					sw.reportVersionSkew("chunk-2", () => Deferred.await(secondGate)),
				);
				yield* Effect.yieldNow;

				yield* Deferred.succeed(firstGate, undefined);
				const stateAfterFirst = yield* Fiber.join(drain1Fiber);
				expect(stateAfterFirst.status).toBe("saving");
				expect(stateAfterFirst.canReload).toBe(false);

				const noticeMidWave = yield* SubscriptionRef.get(sw.deploymentNotice);
				expect(noticeMidWave.status).toBe("saving");
				expect(noticeMidWave.canReload).toBe(false);

				const blockedMidWave = yield* Effect.exit(sw.confirmReload());
				expect(Exit.isFailure(blockedMidWave)).toBe(true);

				yield* Deferred.succeed(secondGate, undefined);
				const stateAfterSecond = yield* Fiber.join(drain2Fiber);
				expect(stateAfterSecond.status).toBe("ready");
				expect(stateAfterSecond.canReload).toBe(true);
				expect(yield* sw.confirmReload()).toBe(true);

				const failGate = yield* Deferred.make<void>();
				const okGate = yield* Deferred.make<void>();
				const failFiber = yield* Effect.forkChild(
					sw.reportVersionSkew("chunk-fail", () =>
						Deferred.await(failGate).pipe(
							Effect.andThen(Effect.fail(makePlatformError("storage_failed", "outbox lock"))),
						),
					),
				);
				yield* Effect.yieldNow;
				const okFiber = yield* Effect.forkChild(
					sw.reportVersionSkew("chunk-ok", () => Deferred.await(okGate)),
				);
				yield* Effect.yieldNow;

				yield* Deferred.succeed(failGate, undefined);
				yield* Fiber.join(failFiber);
				expect((yield* SubscriptionRef.get(sw.deploymentNotice)).canReload).toBe(false);

				yield* Deferred.succeed(okGate, undefined);
				const finalAfterFailureWave = yield* Fiber.join(okFiber);
				expect(finalAfterFailureWave.status).toBe("save_failed");
				expect(finalAfterFailureWave.canReload).toBe(false);
				expect(Exit.isFailure(yield* Effect.exit(sw.confirmReload()))).toBe(true);
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});

	it("P1-3: wires Capacitor addListener for all 3 cold-start events and drains both native queues and buffered callbacks", async () => {
		const backup = captureGlobalStubs();
		const registeredEvents: string[] = [];
		const listeners = new Map<string, (payload: unknown) => void>();
		const removedEvents: string[] = [];
		let pendingActionsDrained = false;
		let pendingDeepLinkDrained = false;

		(globalThis as Record<string, unknown>).window = {
			Capacitor: {
				Plugins: {
					HudsonShell: {
						addListener: (eventName: string, cb: (payload: unknown) => void) => {
							registeredEvents.push(eventName);
							listeners.set(eventName, cb);
							return {
								remove: async () => {
									removedEvents.push(eventName);
								},
							};
						},
						takeNotificationActions: async () => {
							if (pendingActionsDrained) return { actions: [] };
							pendingActionsDrained = true;
							return {
								actions: [
									{
										notificationId: "ntf_native_1",
										action: "allow_once",
										verifiedNotice: {
											account: "acct_owner",
											plaintext: '{"v":1,"k":"approval"}',
										},
									},
								],
							};
						},
						takeDeepLink: async () => {
							if (pendingDeepLinkDrained) return {};
							pendingDeepLinkDrained = true;
							return { url: "hudson://thread/thr_01J00000000000000000000001?i=int_01" };
						},
					},
				},
			},
		};

		try {
			const scope = await Effect.runPromise(Scope.make());
			const ctx = await Effect.runPromise(Layer.buildWithScope(makeBrowserPlatformLayer(), scope));

			await Effect.runPromise(
				Effect.gen(function* () {
					const mobile = yield* MobileBridge;
					expect(yield* mobile.isAvailable()).toBe(true);

					yield* mobile.registerColdStartListeners();
					expect(registeredEvents).toEqual(["deepLink", "notificationAction", "sharedCapture"]);

					listeners.get("notificationAction")?.({
						notificationId: "ntf_callback_1",
						action: "open",
						requestId: "req_cb_1",
					});

					const drained = yield* mobile.drainColdStartEvents();
					expect(drained.map((e) => `${e.kind}:${e.notificationId}`)).toEqual([
						"local_open:ntf_callback_1",
						"remote_verified_answer:ntf_native_1",
						"remote_open:int_01",
					]);

					const drainedAgain = yield* mobile.drainColdStartEvents();
					expect(drainedAgain).toEqual([]);
				}).pipe(Effect.provide(ctx)),
			);

			await Effect.runPromise(Scope.close(scope, Exit.void));
			await Promise.resolve();
			expect(removedEvents).toEqual(["deepLink", "notificationAction", "sharedCapture"]);
		} finally {
			restoreGlobalStubs(backup);
		}
	});

	it("P1-4: serializes overlapping dictation starts, aborts on mid-start cloud consent revocation, and transitions out of listening on stop failure", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const startEntered = yield* Deferred.make<void>();
					const startRelease = yield* Deferred.make<void>();
					let startCalls = 0;
					const cancelledSessions: string[] = [];
					let failNextStop = false;

					const audio = yield* createAudioDictationPlatform(
						{
							onStart: () =>
								Effect.gen(function* () {
									startCalls += 1;
									yield* Deferred.succeed(startEntered, undefined);
									yield* Deferred.await(startRelease);
								}),
							onStop: (_session, partial) =>
								failNextStop
									? Effect.fail(makePlatformError("bridge_failed", "microphone stop failed"))
									: Effect.succeed(partial),
							onCancel: (session) =>
								Effect.sync(() => {
									cancelledSessions.push(session.sessionId);
								}),
						},
						true,
					);

					const firstStart = yield* Effect.forkChild(audio.start({ mode: "local" }));
					yield* Deferred.await(startEntered);
					const secondStart = yield* Effect.forkChild(audio.start({ mode: "local" }));
					yield* Effect.yieldNow;
					yield* Deferred.succeed(startRelease, undefined);

					const firstHandle = yield* Fiber.join(firstStart);
					const secondExit = yield* Fiber.await(secondStart);
					expect(firstHandle.mode).toBe("local");
					expect(startCalls).toBe(1);
					expect(extractPlatformError(secondExit)?.code).toBe("unavailable");

					failNextStop = true;
					const stopExit = yield* Effect.exit(audio.stop());
					expect(extractPlatformError(stopExit)?.code).toBe("bridge_failed");
					const afterStopFailure = yield* SubscriptionRef.get(audio.state);
					expect(afterStopFailure.status).toBe("error");
					expect(afterStopFailure.stopReason).toBe("error");

					const cloudEntered = yield* Deferred.make<void>();
					const cloudRelease = yield* Deferred.make<void>();
					const cloudCancelled: string[] = [];
					const cloudAudio = yield* createAudioDictationPlatform(
						{
							onStart: () =>
								Effect.gen(function* () {
									yield* Deferred.succeed(cloudEntered, undefined);
									yield* Deferred.await(cloudRelease);
								}),
							onCancel: (session) =>
								Effect.sync(() => {
									cloudCancelled.push(session.sessionId);
								}),
						},
						true,
					);

					const cloudStartFiber = yield* Effect.forkChild(cloudAudio.start({ mode: "cloud" }));
					yield* Deferred.await(cloudEntered);
					yield* cloudAudio.setCloudConsent(false);
					yield* Deferred.succeed(cloudRelease, undefined);

					const cloudExit = yield* Fiber.await(cloudStartFiber);
					expect(extractPlatformError(cloudExit)?.code).toBe("permission_denied");
					expect(cloudCancelled.length).toBe(1);
					expect(yield* cloudAudio.hasCloudConsent()).toBe(false);
					expect((yield* SubscriptionRef.get(cloudAudio.state)).status).not.toBe("listening");
				}),
			),
		);
	});

	it("P1-5: fails honestly with unsupported when browser save/dictation surfaces are absent, and executes real download/picker/recognition when present", async () => {
		const backup = captureGlobalStubs();
		try {
			delete (globalThis as Record<string, unknown>).window;
			delete (globalThis as Record<string, unknown>).document;
			delete (globalThis as Record<string, unknown>).navigator;

			await Effect.runPromise(
				Effect.gen(function* () {
					const files = yield* FilePlatform;
					const audio = yield* AudioDictationPlatform;

					const saveExit = yield* Effect.exit(
						files.saveFile({ name: "report.txt", bytes: new Uint8Array([1, 2, 3]) }),
					);
					expect(extractPlatformError(saveExit)?.code).toBe("unsupported");

					const dictationExit = yield* Effect.exit(audio.start({ mode: "local" }));
					expect(extractPlatformError(dictationExit)?.code).toBe("unsupported");
					expect((yield* SubscriptionRef.get(audio.state)).status).toBe("idle");
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);

			const revokedUrls: string[] = [];
			let clickedAnchor = false;
			let removedAnchor = false;
			let anchorDownload = "";
			let anchorHref = "";

			URL.createObjectURL = () => "blob:download-1";
			URL.revokeObjectURL = (url: string) => {
				revokedUrls.push(url);
			};

			(globalThis as Record<string, unknown>).document = {
				body: {
					append: () => {},
				},
				createElement: (tag: string) => {
					expect(tag).toBe("a");
					return {
						set href(value: string) {
							anchorHref = value;
						},
						set download(value: string) {
							anchorDownload = value;
						},
						click: () => {
							clickedAnchor = true;
						},
						remove: () => {
							removedAnchor = true;
						},
					};
				},
			};

			let recognitionStarted = false;
			let recognitionStopped = false;
			let recognitionProcessedLocally = false;
			class FakeSpeechRecognition {
				continuous = false;
				interimResults = false;
				lang = "";
				processLocally = false;
				onresult: ((event: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null =
					null;
				start() {
					recognitionStarted = true;
					recognitionProcessedLocally = this.processLocally;
					this.onresult?.({
						results: [{ 0: { transcript: "captured from browser speech" } }],
					});
				}
				stop() {
					recognitionStopped = true;
				}
				abort() {
					recognitionStopped = true;
				}
			}
			(globalThis as Record<string, unknown>).window = {
				SpeechRecognition: FakeSpeechRecognition,
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const files = yield* FilePlatform;
					const audio = yield* AudioDictationPlatform;

					const saved = yield* files.saveFile({
						name: "export.json",
						bytes: new TextEncoder().encode('{"ok":true}'),
						mimeType: "application/json",
					});
					expect(saved).toEqual({
						saved: true,
						cancelled: false,
						name: "export.json",
						bytesWritten: 11,
					});
					expect(clickedAnchor).toBe(true);
					expect(removedAnchor).toBe(true);
					expect(anchorDownload).toBe("export.json");
					expect(anchorHref).toBe("blob:download-1");
					expect(revokedUrls).toEqual(["blob:download-1"]);

					yield* audio.start({ mode: "local", locale: "en-US" });
					expect(recognitionStarted).toBe(true);
					expect(recognitionProcessedLocally).toBe(true);
					const transcript = yield* audio.stop();
					expect(recognitionStopped).toBe(true);
					expect(transcript.text).toBe("captured from browser speech");
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);

			const writtenChunks: Uint8Array[] = [];
			let pickerClosed = false;
			let pickerShouldCancel = false;
			(globalThis as Record<string, unknown>).window = {
				showSaveFilePicker: async () => {
					if (pickerShouldCancel) {
						const abortError = new Error("User cancelled");
						abortError.name = "AbortError";
						throw abortError;
					}
					return {
						createWritable: async () => ({
							write: async (chunk: Uint8Array<ArrayBuffer>) => {
								writtenChunks.push(chunk);
							},
							close: async () => {
								pickerClosed = true;
							},
						}),
					};
				},
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const files = yield* FilePlatform;
					const picked = yield* files.saveFile({
						name: "notes.md",
						bytes: new TextEncoder().encode("# Notes"),
						mimeType: "text/markdown",
					});
					expect(picked).toEqual({
						saved: true,
						cancelled: false,
						name: "notes.md",
						bytesWritten: 7,
					});
					expect(pickerClosed).toBe(true);
					expect(writtenChunks.length).toBe(1);

					pickerShouldCancel = true;
					const cancelled = yield* files.saveFile({
						name: "notes.md",
						bytes: new TextEncoder().encode("# Notes"),
					});
					expect(cancelled).toEqual({
						saved: false,
						cancelled: true,
						name: "notes.md",
						bytesWritten: 0,
					});
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);
		} finally {
			restoreGlobalStubs(backup);
		}
	});

	it("P1-6: classifies IPv6 loopback [::1] sign-in callbacks in both Web SW and iOS Share Extension", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const sw = yield* WebServiceWorkerPlatform;
				const mobile = yield* MobileBridge;

				const callbackUrls = [
					"http://[::1]:4321/auth/callback",
					"https://[::1]/auth/callback?state=xyz",
					"http://[::1]:4321/auth/callback?code=abc&state=xyz",
					"http%3A%2F%2F%5B%3A%3A1%5D%3A4321%2Fauth%2Fcallback",
					"http://127.0.0.1:4321/auth/callback",
					"http://localhost:4321/auth/callback",
					"hudson://auth-callback?url=http%3A%2F%2F%5B%3A%3A1%5D%3A4321%2Fauth%2Fcallback",
				];

				for (const candidate of callbackUrls) {
					const webResult = yield* sw.handleShareTarget([
						{ kind: "field", name: "url", value: candidate },
					]);
					expect(webResult).toEqual({
						status: 303,
						location: "/share/sign-in",
						diverted: true,
					});

					const mobileResult = mobile.classifyShareExtension({ text: candidate });
					expect(mobileResult).toEqual({
						route: "sign_in_callback",
						diverted: true,
					});
				}

				const ordinaryLoopback = yield* sw.handleShareTarget([
					{ kind: "field", name: "url", value: "http://[::1]:3000/docs" },
				]);
				expect(ordinaryLoopback.status).toBe(303);
				if (ordinaryLoopback.status === 303) {
					expect(ordinaryLoopback.diverted).toBe(false);
				}
				expect(mobile.classifyShareExtension({ url: "http://[::1]:3000/docs" })).toEqual({
					route: "shared_capture",
					diverted: false,
					text: "http://[::1]:3000/docs",
				});
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});

	it("P2-1: streams 4 MiB chunks incrementally into SHA-256 without whole-file buffering and revokes late object URLs after ledger close", async () => {
		const totalSize = FILE_CHUNK_BYTES + 256;
		const fullBytes = new Uint8Array(totalSize);
		for (let i = 0; i < totalSize; i++) {
			fullBytes[i] = i & 0xff;
		}
		const expectedHasher = createSha256();
		expectedHasher.update(fullBytes);
		const expectedHex = hexEncode(expectedHasher.digest());

		const sliceSizes: number[] = [];
		const streamingSource: PlatformBinarySource = {
			sizeBytes: totalSize,
			slice: (start, end) =>
				Effect.sync(() => {
					const slice = fullBytes.subarray(start, end);
					sliceSizes.push(slice.byteLength);
					return slice;
				}),
		};

		const workerChunkSizes: number[] = [];
		const incrementalHex = await Effect.runPromise(
			computeSourceSha256Hex(streamingSource, () =>
				Effect.sync(() => {
					const h = createSha256();
					return {
						update: (chunk: Uint8Array) =>
							Effect.sync(() => {
								workerChunkSizes.push(chunk.byteLength);
								h.update(chunk);
							}),
						digestHex: () => Effect.sync(() => hexEncode(h.digest())),
					};
				}),
			),
		);
		expect(incrementalHex).toBe(expectedHex);
		expect(workerChunkSizes).toEqual([FILE_CHUNK_BYTES, 256]);
		expect(sliceSizes).toEqual([FILE_CHUNK_BYTES, 256]);

		const defaultStreamingHex = await Effect.runPromise(computeSourceSha256Hex(streamingSource));
		expect(defaultStreamingHex).toBe(expectedHex);

		const createEntered = await Effect.runPromise(Deferred.make<void>());
		const createRelease = await Effect.runPromise(Deferred.make<string>());
		const revoked: string[] = [];
		const scope = await Effect.runPromise(Scope.make());
		const ledger = await Effect.runPromise(
			createTrackedObjectUrlLedger({
				create: () =>
					Effect.gen(function* () {
						yield* Deferred.succeed(createEntered, undefined);
						return yield* Deferred.await(createRelease);
					}),
				revoke: (url) =>
					Effect.sync(() => {
						revoked.push(url);
					}),
			}).pipe(Scope.provide(scope)),
		);

		const pendingCreateFiber = await Effect.runPromise(
			Effect.forkDetach(ledger.createObjectUrl(new Uint8Array([1, 2, 3]), "image/png")),
		);
		await Effect.runPromise(Deferred.await(createEntered));
		await Effect.runPromise(Scope.close(scope, Exit.void));
		await Effect.runPromise(Deferred.succeed(createRelease, "blob:late-resolved-url"));

		const lateExit = await Effect.runPromise(Fiber.await(pendingCreateFiber));
		expect(extractPlatformError(lateExit)?.code).toBe("unavailable");
		expect(revoked).toEqual(["blob:late-resolved-url"]);
		expect(await Effect.runPromise(ledger.activeObjectUrls())).toEqual([]);
	});

	it("P2-2: preserves explicitly measured mainWidthPx on color-scheme changes and syncs initial dark theme-color meta", async () => {
		const backup = captureGlobalStubs();
		let darkMatches = true;
		const darkListeners = new Set<() => void>();
		const metaAttributes = new Map<string, string>();

		(globalThis as Record<string, unknown>).document = {
			visibilityState: "visible",
			hasFocus: () => true,
			querySelector: (selector: string) =>
				selector === 'meta[name="theme-color"]'
					? {
							setAttribute: (name: string, value: string) => {
								metaAttributes.set(name, value);
							},
						}
					: null,
		};
		(globalThis as Record<string, unknown>).window = {
			innerWidth: 1100,
			innerHeight: 800,
			addEventListener: () => {},
			removeEventListener: () => {},
			matchMedia: (query: string) => ({
				get matches() {
					return query === "(prefers-color-scheme: dark)" ? darkMatches : false;
				},
				addEventListener: (_type: string, listener: () => void) => {
					if (query === "(prefers-color-scheme: dark)") {
						darkListeners.add(listener);
					}
				},
				removeEventListener: (_type: string, listener: () => void) => {
					if (query === "(prefers-color-scheme: dark)") {
						darkListeners.delete(listener);
					}
				},
			}),
		};

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const viewport = yield* ViewportPlatform;
					const sw = yield* WebServiceWorkerPlatform;

					expect(yield* SubscriptionRef.get(sw.themeColor)).toBe("#191919");
					expect(metaAttributes.get("content")).toBe("#191919");

					const measured = yield* viewport.update({ mainWidthPx: 870 });
					expect(measured.mainWidthPx).toBe(870);
					expect(measured.inspectorDockable).toBe(false);

					darkMatches = false;
					for (const listener of darkListeners) {
						listener();
					}

					const afterSchemeChange = yield* viewport.current;
					expect(afterSchemeChange.colorScheme).toBe("light");
					expect(afterSchemeChange.mainWidthPx).toBe(870);
					expect(afterSchemeChange.inspectorDockable).toBe(false);
					expect(yield* SubscriptionRef.get(sw.themeColor)).toBe("#ffffff");
					expect(metaAttributes.get("content")).toBe("#ffffff");
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);
		} finally {
			restoreGlobalStubs(backup);
		}
	});

	it("P2-3: accepts nested account-settings push routes, rejects invalid fallback thread IDs, and retains iOS fallback on blank thread titles", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const sw = yield* WebServiceWorkerPlatform;
				const mobile = yield* MobileBridge;

				const nestedSettings = yield* sw.handlePushClick({
					appOrigin: "https://app.hudson.local",
					notificationId: "ntf_settings_1",
					route: "/settings/account/devices?section=passkeys",
					clients: [{ id: "c1", focused: true }],
				});
				expect(nestedSettings).toEqual({
					kind: "navigate_and_focus",
					closeNotificationFirst: true,
					targetClientId: "c1",
					url: "/settings/account/devices?section=passkeys&n=ntf_settings_1",
				});

				const traversalRejected = yield* sw.handlePushClick({
					appOrigin: "https://app.hudson.local",
					notificationId: "ntf_settings_bad",
					route: "/settings/account/../admin",
					clients: [{ id: "c1", focused: true }],
				});
				expect(traversalRejected).toEqual({
					kind: "suppress_invalid_route",
					closeNotificationFirst: true,
				});

				const invalidFallbackThread = yield* sw.handlePushClick({
					appOrigin: "https://app.hudson.local",
					notificationId: "ntf_bad_thr",
					threadId: "thr_77",
					clients: [],
				});
				expect(invalidFallbackThread).toEqual({
					kind: "open_window",
					closeNotificationFirst: true,
					url: "/needs-you",
				});

				for (const blankTitle of ["", "   ", undefined]) {
					const projected = mobile.projectNotificationExtension({
						fallbackTitle: "Hudson",
						fallbackBody: "New update",
						previewLevel: "title",
						expired: false,
						timeWillExpire: false,
						decrypted: {
							threadId: "thr_01J00000000000000000000001",
							...(blankTitle !== undefined ? { threadTitle: blankTitle } : {}),
							title: "Approval needed",
							body: "Run migration?",
							permitsAllowOnce: true,
							permitsDeny: true,
						},
					});
					expect(projected).toEqual({
						title: "Hudson",
						body: "New update",
						threadId: "thr_01J00000000000000000000001",
						categoryId: "HUDSON_APPROVAL",
						usedFallback: true,
					});
				}
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});
});

describe("@hudson/platform R5-Review-2 live regression proofs", () => {
	it("P1-1: fetches pending shared capture via HudsonShell.sharedCapture() (and HudsonDevice fallback) when native listener fires {}", async () => {
		const backup = captureGlobalStubs();
		const listeners = new Map<string, (payload: unknown) => void>();
		let shellFetchCount = 0;

		const hudsonShell = {
			addListener: (eventName: string, cb: (payload: unknown) => void) => {
				listeners.set(eventName, cb);
				return { remove: async () => {} };
			},
			sharedCapture: async function (this: unknown) {
				if (this !== hudsonShell) {
					throw new TypeError("Illegal invocation");
				}
				shellFetchCount += 1;
				return { id: "cap_native_1", text: "Shared from iOS Share Extension" };
			},
		};

		(globalThis as Record<string, unknown>).window = {
			Capacitor: {
				Plugins: {
					HudsonShell: hudsonShell,
				},
			},
		};

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const mobile = yield* MobileBridge;
					yield* mobile.registerColdStartListeners();

					const streamFiber = yield* Effect.forkChild(
						mobile.coldStartEvents.pipe(Stream.take(2), Stream.runCollect),
					);
					yield* Effect.yieldNow;

					listeners.get("sharedCapture")?.({});
					listeners.get("sharedCapture")?.({
						id: "cap_inline_2",
						text: "Inline capture payload",
					});

					const streamed = yield* Fiber.join(streamFiber);
					expect(shellFetchCount).toBe(1);
					expect(streamed.map((e) => `${e.action}:${e.notificationId}`)).toEqual([
						"shared_capture:cap_inline_2",
						"shared_capture:cap_native_1",
					]);

					const drained = yield* mobile.drainColdStartEvents();
					expect(drained).toEqual([
						{
							kind: "local_open",
							notificationId: "cap_inline_2",
							action: "shared_capture",
							requestId: "cap_inline_2",
							reply: "Inline capture payload",
						},
						{
							kind: "local_open",
							notificationId: "cap_native_1",
							action: "shared_capture",
							requestId: "cap_native_1",
							reply: "Shared from iOS Share Extension",
						},
					]);
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);

			const fallbackListeners = new Map<string, (payload: unknown) => void>();
			let deviceFetchCount = 0;
			const hudsonDevice = {
				addListener: (eventName: string, cb: (payload: unknown) => void) => {
					fallbackListeners.set(eventName, cb);
					return { remove: async () => {} };
				},
				sharedCapture: async function (this: unknown) {
					if (this !== hudsonDevice) {
						throw new TypeError("Illegal invocation");
					}
					deviceFetchCount += 1;
					return { id: "cap_device_fallback", text: "From HudsonDevice fallback" };
				},
			};
			(globalThis as Record<string, unknown>).window = {
				Capacitor: {
					Plugins: {
						HudsonDevice: hudsonDevice,
					},
				},
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const mobile = yield* MobileBridge;
					yield* mobile.registerColdStartListeners();
					fallbackListeners.get("sharedCapture")?.({});
					const drained = yield* mobile.drainColdStartEvents();
					expect(deviceFetchCount).toBe(1);
					expect(drained).toEqual([
						{
							kind: "local_open",
							notificationId: "cap_device_fallback",
							action: "shared_capture",
							requestId: "cap_device_fallback",
							reply: "From HudsonDevice fallback",
						},
					]);
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);
		} finally {
			restoreGlobalStubs(backup);
		}
	});

	it("P1-2: preserves pre-buffered events and already-drained notification actions when takeDeepLink fails mid-drain", async () => {
		const backup = captureGlobalStubs();
		const listeners = new Map<string, (payload: unknown) => void>();
		let nativeActionsTaken = false;
		let deepLinkAttempts = 0;

		const hudsonShell = {
			addListener: (eventName: string, cb: (payload: unknown) => void) => {
				listeners.set(eventName, cb);
				return { remove: async () => {} };
			},
			takeNotificationActions: async function (this: unknown) {
				if (this !== hudsonShell) {
					throw new TypeError("Illegal invocation");
				}
				if (nativeActionsTaken) {
					return { actions: [] };
				}
				nativeActionsTaken = true;
				return {
					actions: [
						{
							notificationId: "ntf_native_drained_1",
							action: "allow_once",
							requestId: "req_native_1",
						},
					],
				};
			},
			takeDeepLink: async function (this: unknown) {
				if (this !== hudsonShell) {
					throw new TypeError("Illegal invocation");
				}
				deepLinkAttempts += 1;
				if (deepLinkAttempts === 1) {
					throw new Error("transient bridge failure on takeDeepLink");
				}
				if (deepLinkAttempts === 2) {
					return { url: "hudson://thread/thr_01J00000000000000000000009?i=int_retry_1" };
				}
				return {};
			},
		};

		(globalThis as Record<string, unknown>).window = {
			Capacitor: {
				Plugins: {
					HudsonShell: hudsonShell,
				},
			},
		};

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const mobile = yield* MobileBridge;
					yield* mobile.registerColdStartListeners();

					listeners.get("notificationAction")?.({
						notificationId: "ntf_pre_buffered_1",
						action: "open",
						requestId: "req_pre_1",
					});

					const firstExit = yield* Effect.exit(mobile.drainColdStartEvents());
					expect(extractPlatformError(firstExit)?.code).toBe("bridge_failed");
					expect(nativeActionsTaken).toBe(true);
					expect(deepLinkAttempts).toBe(1);

					const retried = yield* mobile.drainColdStartEvents();
					expect(retried.map((e) => `${e.kind}:${e.notificationId}`)).toEqual([
						"local_open:ntf_pre_buffered_1",
						"local_open:ntf_native_drained_1",
						"remote_open:int_retry_1",
					]);

					const thirdDrain = yield* mobile.drainColdStartEvents();
					expect(thirdDrain).toEqual([]);
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);
		} finally {
			restoreGlobalStubs(backup);
		}
	});

	it("P1-3: binds navigator.mediaDevices on getUserMedia, refuses MediaRecorder without a transcriber, and transcribes collected audio chunks when configured", async () => {
		const backup = captureGlobalStubs();
		let recorderStarted = false;
		let recorderStopped = false;
		let trackStopped = false;
		let getUserMediaCalled = false;
		let pickerCalled = false;
		let transcribedBytes = 0;

		class FakeMediaRecorder {
			state = "inactive";
			mimeType = "audio/webm";
			ondataavailable: ((event: { readonly data?: Blob }) => void) | null = null;
			onstop: (() => void) | null = null;
			start() {
				this.state = "recording";
				recorderStarted = true;
			}
			stop() {
				this.state = "inactive";
				recorderStopped = true;
				queueMicrotask(() => {
					this.ondataavailable?.({
						data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }),
					});
					this.onstop?.();
				});
			}
		}

		const mediaDevices = {
			getUserMedia: async function (this: unknown, constraints: { readonly audio: boolean }) {
				if (this !== mediaDevices) {
					throw new TypeError("Illegal invocation");
				}
				expect(constraints).toEqual({ audio: true });
				getUserMediaCalled = true;
				return {
					getTracks: () => [
						{
							stop: () => {
								trackStopped = true;
							},
						},
					],
				};
			},
		};

		const winObj: Record<string, unknown> = {
			MediaRecorder: FakeMediaRecorder,
			showSaveFilePicker: async function (this: unknown) {
				if (this !== winObj) {
					throw new TypeError("Illegal invocation");
				}
				pickerCalled = true;
				return {
					createWritable: async () => ({
						write: async () => {},
						close: async () => {},
					}),
				};
			},
		};

		(globalThis as Record<string, unknown>).window = winObj;
		(globalThis as Record<string, unknown>).navigator = { mediaDevices };

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;
					const unsupportedExit = yield* Effect.exit(audio.start({ mode: "local" }));
					expect(extractPlatformError(unsupportedExit)?.code).toBe("unsupported");
					expect(getUserMediaCalled).toBe(false);
					expect(recorderStarted).toBe(false);
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;
					const files = yield* FilePlatform;

					const handle = yield* audio.start({ mode: "local", locale: "en-US" });
					expect(handle.mode).toBe("local");
					expect(getUserMediaCalled).toBe(true);
					expect(recorderStarted).toBe(true);

					const stopped = yield* audio.stop();
					expect(recorderStopped).toBe(true);
					expect(trackStopped).toBe(true);
					expect(transcribedBytes).toBe(4);
					expect(stopped.text).toBe("local transcribed 4 bytes");

					const saved = yield* files.saveFile({
						name: "strict-this.txt",
						bytes: new TextEncoder().encode("ok"),
						mimeType: "text/plain",
					});
					expect(saved.saved).toBe(true);
					expect(pickerCalled).toBe(true);
				}).pipe(
					Effect.provide(
						makeBrowserPlatformLayer({
							transcribeRecording: async (audioBlob, opts) => {
								expect(opts.mode).toBe("local");
								expect(opts.locale).toBe("en-US");
								transcribedBytes = audioBlob.size;
								return `local transcribed ${audioBlob.size} bytes`;
							},
						}),
					),
				),
			);
		} finally {
			restoreGlobalStubs(backup);
		}
	});

	it("P1-4: blocks Web Speech API in local mode unless processLocally is supported and enabled, while allowing cloud mode with consent", async () => {
		const backup = captureGlobalStubs();
		try {
			delete (globalThis as Record<string, unknown>).navigator;

			let cloudOnlyStarted = false;
			class CloudOnlySpeechRecognition {
				continuous = false;
				interimResults = false;
				lang = "";
				onresult: ((event: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null =
					null;
				start() {
					cloudOnlyStarted = true;
					this.onresult?.({ results: [{ 0: { transcript: "cloud transcript" } }] });
				}
				stop() {}
				abort() {}
			}
			(globalThis as Record<string, unknown>).window = {
				SpeechRecognition: CloudOnlySpeechRecognition,
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;

					const localExit = yield* Effect.exit(audio.start({ mode: "local" }));
					expect(extractPlatformError(localExit)?.code).toBe("unsupported");
					expect(cloudOnlyStarted).toBe(false);

					const cloudWithoutConsent = yield* Effect.exit(audio.start({ mode: "cloud" }));
					expect(extractPlatformError(cloudWithoutConsent)?.code).toBe("permission_denied");
					expect(cloudOnlyStarted).toBe(false);

					yield* audio.setCloudConsent(true);
					yield* audio.start({ mode: "cloud" });
					expect(cloudOnlyStarted).toBe(true);
					const cloudResult = yield* audio.stop();
					expect(cloudResult.text).toBe("cloud transcript");
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);

			let forcedFalseStarted = false;
			let fallbackRecorderStarted = false;
			class ForcedFalseLocalSpeechRecognition {
				continuous = false;
				interimResults = false;
				lang = "";
				get processLocally() {
					return false;
				}
				set processLocally(_value: boolean) {}
				start() {
					forcedFalseStarted = true;
				}
				stop() {}
				abort() {}
			}
			class FallbackMediaRecorder {
				state = "inactive";
				mimeType = "audio/webm";
				ondataavailable: ((event: { readonly data?: Blob }) => void) | null = null;
				onstop: (() => void) | null = null;
				start() {
					this.state = "recording";
					fallbackRecorderStarted = true;
				}
				stop() {
					this.state = "inactive";
					queueMicrotask(() => {
						this.ondataavailable?.({
							data: new Blob([new Uint8Array([9, 8, 7])], { type: "audio/webm" }),
						});
						this.onstop?.();
					});
				}
			}
			const mediaDevices = {
				getUserMedia: async function (this: unknown) {
					if (this !== mediaDevices) throw new TypeError("Illegal invocation");
					return { getTracks: () => [{ stop: () => {} }] };
				},
			};
			(globalThis as Record<string, unknown>).window = {
				SpeechRecognition: ForcedFalseLocalSpeechRecognition,
				MediaRecorder: FallbackMediaRecorder,
			};
			(globalThis as Record<string, unknown>).navigator = { mediaDevices };

			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;
					const exitWithoutTranscriber = yield* Effect.exit(audio.start({ mode: "local" }));
					expect(extractPlatformError(exitWithoutTranscriber)?.code).toBe("unsupported");
					expect(forcedFalseStarted).toBe(false);
					expect(fallbackRecorderStarted).toBe(false);
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);

			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;
					yield* audio.start({ mode: "local" });
					expect(forcedFalseStarted).toBe(false);
					expect(fallbackRecorderStarted).toBe(true);
					const fallbackResult = yield* audio.stop();
					expect(fallbackResult.text).toBe("fallback:3");
				}).pipe(
					Effect.provide(
						makeBrowserPlatformLayer({
							transcribeRecording: async (blob) => `fallback:${blob.size}`,
						}),
					),
				),
			);

			let onDeviceStarted = false;
			let observedProcessLocally = false;
			class OnDeviceSpeechRecognition {
				continuous = false;
				interimResults = false;
				lang = "";
				processLocally = false;
				onresult: ((event: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null =
					null;
				start() {
					onDeviceStarted = true;
					observedProcessLocally = this.processLocally;
					this.onresult?.({ results: [{ 0: { transcript: "on-device transcript" } }] });
				}
				stop() {}
				abort() {}
			}
			delete (globalThis as Record<string, unknown>).navigator;
			(globalThis as Record<string, unknown>).window = {
				SpeechRecognition: OnDeviceSpeechRecognition,
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;
					yield* audio.start({ mode: "local", locale: "en-US" });
					expect(onDeviceStarted).toBe(true);
					expect(observedProcessLocally).toBe(true);
					const localResult = yield* audio.stop();
					expect(localResult.text).toBe("on-device transcript");
				}).pipe(Effect.provide(makeBrowserPlatformLayer())),
			);
		} finally {
			restoreGlobalStubs(backup);
		}
	});

	it("P2-1: keeps DeploymentNotice saving and canReload false when dismissDeploymentNotice is called during an active drain", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const sw = yield* WebServiceWorkerPlatform;
				const gate = yield* Deferred.make<void>();

				const drainFiber = yield* Effect.forkChild(
					sw.reportVersionSkew("chunk-active-dismiss", () => Deferred.await(gate)),
				);
				yield* Effect.yieldNow;

				const beforeDismiss = yield* SubscriptionRef.get(sw.deploymentNotice);
				expect(beforeDismiss.status).toBe("saving");
				expect(beforeDismiss.canReload).toBe(false);

				yield* sw.dismissDeploymentNotice();

				const duringDrain = yield* SubscriptionRef.get(sw.deploymentNotice);
				expect(duringDrain.status).toBe("saving");
				expect(duringDrain.canReload).toBe(false);
				expect(Exit.isFailure(yield* Effect.exit(sw.confirmReload()))).toBe(true);

				yield* Deferred.succeed(gate, undefined);
				const afterDrain = yield* Fiber.join(drainFiber);
				expect(afterDrain.status).toBe("ready");
				expect(afterDrain.canReload).toBe(true);

				yield* sw.dismissDeploymentNotice();
				const afterDismiss = yield* SubscriptionRef.get(sw.deploymentNotice);
				expect(afterDismiss.status).toBe("idle");
				expect(afterDismiss.canReload).toBe(false);
			}).pipe(Effect.provide(makeTestPlatformLayer())),
		);
	});

	it("P2-2: stops MediaStream tracks on MediaRecorder start failure, classifies NotAllowedError as permission_denied, falls back empty mimeType, and prefers MediaRecorder on desktop bridge", async () => {
		const backup = captureGlobalStubs();
		let server: ReturnType<typeof Bun.serve> | undefined;
		try {
			let leakedTracksStopped = 0;
			class ThrowingMediaRecorder {
				state = "inactive";
				mimeType = "";
				start() {
					throw new Error("recorder start failed");
				}
				stop() {}
			}
			(globalThis as Record<string, unknown>).window = {
				MediaRecorder: ThrowingMediaRecorder,
			};
			(globalThis as Record<string, unknown>).navigator = {
				mediaDevices: {
					getUserMedia: async () => ({
						getTracks: () => [
							{
								stop: () => {
									leakedTracksStopped += 1;
								},
							},
						],
					}),
				},
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;
					const failExit = yield* Effect.exit(audio.start({ mode: "local" }));
					expect(extractPlatformError(failExit)?.code).toBe("unavailable");
					expect(leakedTracksStopped).toBe(1);
				}).pipe(
					Effect.provide(
						makeBrowserPlatformLayer({
							transcribeRecording: async () => "ok",
						}),
					),
				),
			);

			(globalThis as Record<string, unknown>).navigator = {
				mediaDevices: {
					getUserMedia: async () => {
						const err = new Error("Permission denied");
						err.name = "NotAllowedError";
						throw err;
					},
				},
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;
					const deniedExit = yield* Effect.exit(audio.start({ mode: "local" }));
					expect(extractPlatformError(deniedExit)?.code).toBe("permission_denied");
				}).pipe(
					Effect.provide(
						makeBrowserPlatformLayer({
							transcribeRecording: async () => "ok",
						}),
					),
				),
			);

			let speechInvoked = 0;
			class BrokenDesktopSpeechRecognition {
				start() {
					speechInvoked += 1;
				}
				stop() {}
				abort() {}
			}
			let observedBlobMime = "";
			class EmptyMimeMediaRecorder {
				state = "inactive";
				mimeType = "";
				ondataavailable: ((event: { readonly data?: Blob }) => void) | null = null;
				onstop: (() => void) | null = null;
				start() {
					this.state = "recording";
				}
				stop() {
					this.state = "inactive";
					queueMicrotask(() => {
						this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])], { type: "" }) });
						this.onstop?.();
					});
				}
			}
			(globalThis as Record<string, unknown>).window = {
				webkitSpeechRecognition: BrokenDesktopSpeechRecognition,
				MediaRecorder: EmptyMimeMediaRecorder,
				[DESKTOP_BRIDGE_GLOBAL_KEY]: {
					kind: "desktop",
					bridgeVersion: 1,
					invoke: async () => ({}),
				},
			};
			(globalThis as Record<string, unknown>).navigator = {
				mediaDevices: {
					getUserMedia: async () => ({
						getTracks: () => [{ stop: () => {} }],
					}),
				},
			};

			await Effect.runPromise(
				Effect.gen(function* () {
					const audio = yield* AudioDictationPlatform;
					yield* audio.setCloudConsent(true);
					yield* audio.start({ mode: "cloud", locale: "en-US" });
					const stopped = yield* audio.stop();
					expect(stopped.text).toBe("desktop-cloud-text");
					expect(speechInvoked).toBe(0);
					expect(observedBlobMime).toBe("audio/webm");
				}).pipe(
					Effect.provide(
						makeBrowserPlatformLayer({
							transcribeRecording: async (blob) => {
								observedBlobMime = blob.type;
								return "desktop-cloud-text";
							},
						}),
					),
				),
			);

			let seenHeaderMime = "";
			let seenLanguage = "";
			let responseMode: "ok" | "forbidden" | "unavailable" = "ok";
			server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(req) {
					if (responseMode === "forbidden") {
						return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
					}
					if (responseMode === "unavailable") {
						return Response.json({ unavailable: true, reason: "no engine" });
					}
					seenHeaderMime = req.headers.get("content-type") ?? "";
					seenLanguage = new URL(req.url).searchParams.get("language") ?? "";
					return Response.json({ text: "transcribed via http" });
				},
			});

			const httpTranscriber = makeHttpRecordingTranscriber({
				url: `http://127.0.0.1:${server.port}/speech`,
			});
			const okText = await Effect.runPromise(
				httpTranscriber(new Blob([new Uint8Array([5, 6, 7])], { type: "audio/webm;codecs=opus" }), {
					mode: "local",
					locale: "nl-NL",
				}) as Effect.Effect<string, PlatformError>,
			);
			expect(okText).toBe("transcribed via http");
			expect(seenHeaderMime).toBe("audio/webm");
			expect(seenLanguage).toBe("nl-NL");

			const seenRelativeUrls: string[] = [];
			const relativeTranscriber = makeHttpRecordingTranscriber({
				url: "/room/speech/transcribe",
				fetch: (async (input: RequestInfo | URL) => {
					seenRelativeUrls.push(String(input));
					return Response.json({ text: "relative ok" });
				}) as typeof fetch,
			});
			const relativeText = await Effect.runPromise(
				relativeTranscriber(new Blob([new Uint8Array([5, 6, 7])], { type: "audio/webm" }), {
					mode: "local",
					locale: "en-US",
				}) as Effect.Effect<string, PlatformError>,
			);
			expect(relativeText).toBe("relative ok");
			expect(seenRelativeUrls).toEqual(["/room/speech/transcribe?language=en-US"]);

			const relativeQueryTranscriber = makeHttpRecordingTranscriber({
				url: "/room/speech/transcribe?scope=chief#voice",
				fetch: (async (input: RequestInfo | URL) => {
					seenRelativeUrls.push(String(input));
					return Response.json({ text: "relative query ok" });
				}) as typeof fetch,
			});
			const relativeQueryText = await Effect.runPromise(
				relativeQueryTranscriber(new Blob([new Uint8Array([5, 6, 7])], { type: "audio/webm" }), {
					mode: "local",
					locale: "fr-FR",
				}) as Effect.Effect<string, PlatformError>,
			);
			expect(relativeQueryText).toBe("relative query ok");
			expect(seenRelativeUrls).toEqual([
				"/room/speech/transcribe?language=en-US",
				"/room/speech/transcribe?scope=chief&language=fr-FR#voice",
			]);

			responseMode = "forbidden";
			const forbiddenExit = await Effect.runPromiseExit(
				httpTranscriber(new Blob([new Uint8Array([5, 6])], { type: "audio/webm" }), {
					mode: "local",
				}) as Effect.Effect<string, PlatformError>,
			);
			expect(extractPlatformError(forbiddenExit)?.code).toBe("permission_denied");

			responseMode = "unavailable";
			const unavailExit = await Effect.runPromiseExit(
				httpTranscriber(new Blob([new Uint8Array([5, 6])], { type: "audio/webm" }), {
					mode: "local",
				}) as Effect.Effect<string, PlatformError>,
			);
			expect(extractPlatformError(unavailExit)?.code).toBe("unavailable");

			const hugeExit = await Effect.runPromiseExit(
				httpTranscriber(new Blob([new Uint8Array(12 * 1024 * 1024 + 1)], { type: "audio/webm" }), {
					mode: "local",
				}) as Effect.Effect<string, PlatformError>,
			);
			expect(extractPlatformError(hugeExit)?.code).toBe("bridge_failed");
		} finally {
			server?.stop(true);
			restoreGlobalStubs(backup);
		}
	});
});

describe("@hudson/platform DEBT-06 & owner-room IndexedDB caching", () => {
	it("caches indexedDB.open across room durable operations, handles versionchange/InvalidStateError, and tolerates missing indexedDB", async () => {
		let openCount = 0;
		let closeCount = 0;
		let failNextTxWithInvalidState = false;
		const storeRecords = new Map<string, string>();
		let currentDb:
			| (Record<string, unknown> & {
					onversionchange: ((ev: Event) => void) | null;
					onclose: ((ev: Event) => void) | null;
					close: () => void;
			  })
			| undefined;

		const makeIdbFactory = () =>
			({
				open: (_name: string, _version?: number) => {
					openCount += 1;
					const req: {
						result: unknown;
						error: unknown;
						onupgradeneeded: ((ev: Event) => void) | null;
						onsuccess: ((ev: Event) => void) | null;
						onerror: ((ev: Event) => void) | null;
					} = {
						result: undefined,
						error: null,
						onupgradeneeded: null,
						onsuccess: null,
						onerror: null,
					};
					let hasRoomStore = false;
					const db = {
						objectStoreNames: {
							contains: (name: string) => name === "room" && hasRoomStore,
						},
						createObjectStore: (name: string) => {
							if (name === "room") hasRoomStore = true;
							return {};
						},
						onversionchange: null as ((ev: Event) => void) | null,
						onclose: null as ((ev: Event) => void) | null,
						close: () => {
							closeCount += 1;
						},
						transaction: () => {
							if (failNextTxWithInvalidState) {
								failNextTxWithInvalidState = false;
								const err = new Error("Database connection is closing");
								err.name = "InvalidStateError";
								throw err;
							}
							const tx: {
								error: unknown;
								oncomplete: ((ev: Event) => void) | null;
								onabort: ((ev: Event) => void) | null;
								objectStore: () => unknown;
							} = {
								error: null,
								oncomplete: null,
								onabort: null,
								objectStore: () => ({
									get: (key: string) => {
										const getReq: {
											result: string | undefined;
											onsuccess: ((ev: Event) => void) | null;
										} = {
											result: storeRecords.get(key),
											onsuccess: null,
										};
										queueMicrotask(() => getReq.onsuccess?.(new Event("success")));
										return getReq;
									},
									put: (val: string, key: string) => {
										storeRecords.set(key, val);
										return {};
									},
									delete: (key: string) => {
										storeRecords.delete(key);
										return {};
									},
								}),
							};
							queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.(new Event("complete"))));
							return tx;
						},
					};
					currentDb = db;
					req.result = db;
					queueMicrotask(() => {
						req.onupgradeneeded?.(new Event("upgradeneeded"));
						req.onsuccess?.(new Event("success"));
					});
					return req;
				},
			}) as unknown as IDBFactory;

		let pingAttempts = 0;
		let currentSession = "sess_1";
		const makeWindow = (indexedDB: IDBFactory | undefined) => {
			const storageMap = new Map<string, string>();
			const storage = {
				getItem: (k: string) => storageMap.get(k) ?? null,
				setItem: (k: string, v: string) => {
					storageMap.set(k, v);
				},
				removeItem: (k: string) => {
					storageMap.delete(k);
				},
			};
			let currentHash = "#room=nonce_1";
			return {
				indexedDB,
				location: {
					origin: "http://127.0.0.1:4311",
					pathname: "/t/thr_1",
					search: "",
					get hash() {
						return currentHash;
					},
				},
				history: {
					replaceState: (_s: unknown, _t: string, next: string) => {
						const hashIdx = next.indexOf("#");
						currentHash = hashIdx === -1 ? "" : next.slice(hashIdx);
					},
				},
				localStorage: storage,
				sessionStorage: storage,
				navigator: {},
				document: {
					documentElement: { dataset: { surface: "web" } },
					querySelectorAll: () => [],
				},
				addEventListener: () => {},
				removeEventListener: () => {},
				fetch: async (url: string, init?: RequestInit) => {
					if (url.endsWith("/room/open")) {
						return Response.json({ session: "sess_1", renewal: "ren_1" });
					}
					if (url.endsWith("/room/renew")) {
						currentSession = `sess_${openCount + 10}`;
						return Response.json({ session: currentSession, renewal: "ren_next" });
					}
					if (url.endsWith("/room/info")) {
						return Response.json({
							threadId: "thr_1",
							hostId: "hst_1",
							accountId: "acc_1",
							principalId: "prn_1",
							title: "Room",
							projectId: null,
						});
					}
					if (url.endsWith("/room/ping")) {
						pingAttempts += 1;
						const auth = new Headers(init?.headers).get("authorization");
						if (pingAttempts % 2 === 1 || auth !== `Bearer ${currentSession}`) {
							return new Response(null, { status: 401 });
						}
						return Response.json({ ok: true });
					}
					return new Response(null, { status: 404 });
				},
			} as unknown as Window;
		};

		const room = await openOwnerRoom(makeWindow(makeIdbFactory()));
		expect(openCount).toBe(1);
		expect(closeCount).toBe(0);
		expect(storeRecords.has("hudson:room-device")).toBe(true);
		expect(storeRecords.has("hudson:room-authority")).toBe(true);
		expect(storeRecords.has("hudson:bound-room")).toBe(true);

		const firstPing = await room.authorizedFetch("/room/ping", { method: "GET" });
		expect(firstPing.status).toBe(200);
		expect(openCount).toBe(1);

		currentDb?.onversionchange?.(new Event("versionchange"));
		expect(closeCount).toBe(1);
		const secondPing = await room.authorizedFetch("/room/ping", { method: "GET" });
		expect(secondPing.status).toBe(200);
		expect(openCount).toBe(2);

		failNextTxWithInvalidState = true;
		const thirdPing = await room.authorizedFetch("/room/ping", { method: "GET" });
		expect(thirdPing.status).toBe(200);
		expect(openCount).toBe(3);

		const fallbackRoom = await openOwnerRoom(makeWindow(undefined));
		expect(fallbackRoom.info.threadId).toBe("thr_1");
	});

	it("falls back cleanly when indexedDB.open throws synchronously or errors synchronously, then retries when it recovers", async () => {
		let syncThrowCount = 0;
		let syncErrorCount = 0;
		let successOpenCount = 0;
		let mode: "throw" | "sync_error" | "ok" = "throw";
		const storeRecords = new Map<string, string>();

		const idb = {
			open: () => {
				if (mode === "throw") {
					syncThrowCount += 1;
					throw new DOMException("The operation is insecure.", "SecurityError");
				}
				if (mode === "sync_error") {
					syncErrorCount += 1;
					const req: {
						result: unknown;
						error: unknown;
						onupgradeneeded: ((ev: Event) => void) | null;
						onsuccess: ((ev: Event) => void) | null;
						onerror: ((ev: Event) => void) | null;
					} = {
						result: undefined,
						error: new DOMException("Failed", "UnknownError"),
						onupgradeneeded: null,
						onsuccess: null,
						onerror: null,
					};
					Object.defineProperty(req, "onerror", {
						set(handler: ((ev: Event) => void) | null) {
							handler?.(new Event("error"));
						},
					});
					return req;
				}
				successOpenCount += 1;
				const req: {
					result: unknown;
					error: unknown;
					onupgradeneeded: ((ev: Event) => void) | null;
					onsuccess: ((ev: Event) => void) | null;
					onerror: ((ev: Event) => void) | null;
				} = {
					result: undefined,
					error: null,
					onupgradeneeded: null,
					onsuccess: null,
					onerror: null,
				};
				let hasRoomStore = false;
				const db = {
					objectStoreNames: {
						contains: (name: string) => name === "room" && hasRoomStore,
					},
					createObjectStore: (name: string) => {
						if (name === "room") hasRoomStore = true;
						return {};
					},
					onversionchange: null as ((ev: Event) => void) | null,
					onclose: null as ((ev: Event) => void) | null,
					close: () => {},
					transaction: () => {
						const tx: {
							error: unknown;
							oncomplete: ((ev: Event) => void) | null;
							onabort: ((ev: Event) => void) | null;
							objectStore: () => unknown;
						} = {
							error: null,
							oncomplete: null,
							onabort: null,
							objectStore: () => ({
								get: (key: string) => {
									const getReq: {
										result: string | undefined;
										onsuccess: ((ev: Event) => void) | null;
									} = {
										result: storeRecords.get(key),
										onsuccess: null,
									};
									queueMicrotask(() => getReq.onsuccess?.(new Event("success")));
									return getReq;
								},
								put: (val: string, key: string) => {
									storeRecords.set(key, val);
									return {};
								},
								delete: (key: string) => {
									storeRecords.delete(key);
									return {};
								},
							}),
						};
						queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.(new Event("complete"))));
						return tx;
					},
				};
				req.result = db;
				queueMicrotask(() => {
					req.onupgradeneeded?.(new Event("upgradeneeded"));
					req.onsuccess?.(new Event("success"));
				});
				return req;
			},
		} as unknown as IDBFactory;

		const makeWindow = () => {
			let pingAttempts = 0;
			let currentSession = "sess_1";
			const localMap = new Map<string, string>();
			const sessionMap = new Map<string, string>();
			const makeStorage = (backing: Map<string, string>) => ({
				getItem: (k: string) => backing.get(k) ?? null,
				setItem: (k: string, v: string) => {
					backing.set(k, v);
				},
				removeItem: (k: string) => {
					backing.delete(k);
				},
			});
			let currentHash = "#room=nonce_sync";
			return {
				indexedDB: idb,
				location: {
					origin: "http://127.0.0.1:4312",
					pathname: "/t/thr_sync",
					search: "",
					get hash() {
						return currentHash;
					},
				},
				history: {
					replaceState: (_s: unknown, _t: string, next: string) => {
						const hashIdx = next.indexOf("#");
						currentHash = hashIdx === -1 ? "" : next.slice(hashIdx);
					},
				},
				localStorage: makeStorage(localMap),
				sessionStorage: makeStorage(sessionMap),
				navigator: {},
				document: {
					documentElement: { dataset: { surface: "web" } },
					querySelectorAll: () => [],
				},
				addEventListener: () => {},
				removeEventListener: () => {},
				fetch: async (url: string, init?: RequestInit) => {
					if (url.endsWith("/room/open")) {
						return Response.json({ session: currentSession, renewal: "ren_1" });
					}
					if (url.endsWith("/room/renew")) {
						currentSession = `sess_renewed_${successOpenCount + 1}`;
						return Response.json({ session: currentSession, renewal: "ren_next" });
					}
					if (url.endsWith("/room/info")) {
						return Response.json({
							threadId: "thr_sync",
							hostId: "hst_1",
							accountId: "acc_1",
							principalId: "prn_1",
							title: "Sync Room",
							projectId: null,
						});
					}
					if (url.endsWith("/room/ping")) {
						pingAttempts += 1;
						const auth = new Headers(init?.headers).get("authorization");
						if (pingAttempts % 2 === 1 || auth !== `Bearer ${currentSession}`) {
							return new Response(null, { status: 401 });
						}
						return Response.json({ ok: true });
					}
					return new Response(null, { status: 404 });
				},
			} as unknown as Window;
		};

		const roomAfterSyncThrow = await openOwnerRoom(makeWindow());
		expect(syncThrowCount).toBeGreaterThan(0);
		expect(successOpenCount).toBe(0);
		expect(roomAfterSyncThrow.info.threadId).toBe("thr_sync");
		expect(roomAfterSyncThrow.device).toBeNull();
		roomAfterSyncThrow.roomStorage.set("hudson:fallback-check", "stored");
		expect(roomAfterSyncThrow.roomStorage.get("hudson:fallback-check")).toBe("stored");

		mode = "ok";
		const recoveredPing = await roomAfterSyncThrow.authorizedFetch("/room/ping", { method: "GET" });
		expect(recoveredPing.status).toBe(200);
		expect(successOpenCount).toBe(1);
		expect(storeRecords.has("hudson:room-authority")).toBe(true);

		storeRecords.clear();
		mode = "sync_error";
		const roomAfterSyncError = await openOwnerRoom(makeWindow());
		expect(syncErrorCount).toBeGreaterThan(0);
		expect(roomAfterSyncError.info.threadId).toBe("thr_sync");

		mode = "ok";
		const recoveredAfterError = await roomAfterSyncError.authorizedFetch("/room/ping", {
			method: "GET",
		});
		expect(recoveredAfterError.status).toBe(200);
		expect(successOpenCount).toBe(2);
		expect(storeRecords.has("hudson:room-authority")).toBe(true);
	});
});

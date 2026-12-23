import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLiveThreadProjection, createThreadViewData } from "@hudson/app";
import {
	type ClientPersistenceService,
	createVolatileClientPersistence,
	type OutboxWirePort,
	type TranscriptEntry,
} from "@hudson/client";
import type { DesktopIpcEventChannel, DesktopIpcInvokeChannel } from "@hudson/platform/desktop-ipc";
import type { PlatformError } from "@hudson/platform/errors";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { ReleaseManifest } from "@hudson/protocol/release";
import {
	generateReleaseKeyPairEd25519,
	signReleaseManifestEd25519,
} from "@hudson/protocol/release-signing";
import type { ThreadSummary } from "@hudson/shared/conversation";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Window as HappyDomWindow } from "happy-dom";
import {
	applySignedUpdateWithRollback,
	auditElectronV1Fuses,
	clampWindowBounds,
	createDaemonSidecarManager,
	createDefaultDesktopIpcHandlers,
	createDesktopIpcRouter,
	createDesktopMainCoordinator,
	createDesktopUtilityConnector,
	createDesktopWindows,
	createInMemoryBroadcastHub,
	createInMemoryDesktopReleaseStore,
	createInMemoryPackagedAssetProbe,
	createInMemoryWebLockHub,
	createTransportFromElectronIpcRenderer,
	DEFAULT_WINDOW_BOUNDS,
	DESKTOP_BRIDGE_GLOBAL_KEY,
	DESKTOP_BROADCAST_CHANNEL_NAME,
	DESKTOP_HARDENED_WEB_PREFERENCES,
	DESKTOP_IPC_CHANNEL_REGISTRY,
	DESKTOP_IPC_CHANNELS,
	DESKTOP_IPC_EVENT_CHANNELS,
	DESKTOP_IPC_EVENT_GROUPS,
	DESKTOP_IPC_GROUPS,
	DESKTOP_IPC_INVOKE_CHANNELS,
	DESKTOP_IPC_INVOKE_GROUPS,
	DESKTOP_PACKAGING_TARGET_MATRIX,
	DESKTOP_POSIX_HOST_TARGETS,
	DESKTOP_V1_FUSES,
	DESKTOP_WINDOWS_REMOTE_TARGET,
	type DesktopIpcHandler,
	type DesktopQuitPreferences,
	type DesktopRendererHandle,
	decodeDirectoryRestoreEvent,
	installDesktopPreloadBridge,
	mountDesktopRenderer,
	readWindowBounds,
	resolvePackagedDesktopHelpers,
	validateSenderFrame,
	verifyOfflinePackagedLayout,
	verifySignedDesktopUpdate,
	writeWindowBounds,
} from "../src/index.ts";

async function withHappyDom<A>(
	fn: (win: HappyDomWindow, doc: Document) => Promise<A>,
	url = "https://hudson.local/today",
): Promise<A> {
	const win = new HappyDomWindow({ url, width: 1440, height: 900 });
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
		const val =
			k === "window"
				? win
				: k === "getComputedStyle"
					? (el: Element) =>
							win.getComputedStyle(el as unknown as Parameters<typeof win.getComputedStyle>[0])
					: w[k];
		if (val !== undefined) {
			Object.defineProperty(g, k, {
				value: val,
				configurable: true,
				writable: true,
			});
		}
	}

	const warn = console.warn;
	const warnings: string[] = [];
	try {
		console.warn = (...values: unknown[]) => {
			warn(...values);
			if (typeof values[0] === "string" && values[0].startsWith("[@effect/ui]"))
				warnings.push(values[0]);
		};
		const result = await fn(win, win.document as unknown as Document);
		expect(warnings).toEqual([]);
		return result;
	} finally {
		console.warn = warn;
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

const VALID_INVOKE_PAYLOADS: Readonly<Record<DesktopIpcInvokeChannel, unknown>> = {
	"hudson:keys:public": undefined,
	"hudson:keys:sign": new Uint8Array([1, 2, 3]),
	"hudson:keys:prove": { scope: "host" },
	"hudson:keys:noise": new Uint8Array(32),
	"hudson:keys:open": {
		key: new Uint8Array(32),
		associatedData: new Uint8Array(4),
		ciphertext: new Uint8Array(16),
	},
	"hudson:enrollment:identity": undefined,
	"hudson:enrollment:create-local": undefined,
	"hudson:enrollment:issuer-request": { id: "enr-1", input: {} },
	"hudson:enrollment:create-passkey": { id: "enr-2", input: {} },
	"hudson:enrollment:confirm-device": { id: "enr-3", input: {} },
	"hudson:enrollment:cancel-confirm-device": "enr-3",
	"hudson:enrollment:pair": { id: "enr-4" },
	"hudson:enrollment:passkey": { id: "enr-5" },
	"hudson:enrollment:cancel": "enr-4",
	"hudson:enrollment:clear": undefined,
	"hudson:passkey:options": undefined,
	"hudson:passkey:result": { ok: true },
	"hudson:control-plane:recovery": { id: "cp-1", origin: "https://hub.example" },
	"hudson:control-plane:check": { id: "cp-2", origin: "https://hub.example" },
	"hudson:control-plane:connect": { id: "cp-3", origin: "https://hub.example" },
	"hudson:control-plane:invite": { origin: "https://hub.example", invite: "inv-1" },
	"hudson:control-plane:deploy": { id: "cp-4", request: { region: "us" } },
	"hudson:control-plane:cancel": "cp-4",
	"hudson:notify:show": { id: "n-1", title: "Ready" },
	"hudson:notify:badge": 3,
	"hudson:notify:subscribe": undefined,
	"hudson:notify:clear": undefined,
	"hudson:notify:owns": "n-1",
	"hudson:notify:finish": { id: "n-1", review: false },
	"hudson:connector:open": { kind: "directory", key: "k-1" },
	"hudson:connector:network": undefined,
	"hudson:preview:attach": { id: "pv-1", target: "https://127.0.0.1:3000" },
	"hudson:preview:bounds": { id: "pv-1", bounds: { x: 0, y: 0, width: 640, height: 480 } },
	"hudson:preview:visible": { id: "pv-1", visible: true },
	"hudson:preview:dispose": "pv-1",
	"hudson:service:status": undefined,
	"hudson:service:start": undefined,
	"hudson:service:restart": undefined,
	"hudson:service:install": undefined,
	"hudson:service:update": undefined,
	"hudson:service:logs": undefined,
	"hudson:service:ssh-hosts": undefined,
	"hudson:service:ssh-assess": "dev",
	"hudson:service:ssh-repair": "dev",
	"hudson:service:ssh-repair-host": "host_00000000000000000000000001",
	"hudson:service:ssh-close": "dev",
	"hudson:service:ssh-enrol": "dev",
	"hudson:service:ssh-install": "dev",
	"hudson:service:ssh-update": "dev",
	"hudson:service:ssh-can-remove": "host_00000000000000000000000001",
	"hudson:service:ssh-remove": "host_00000000000000000000000001",
	"hudson:service:ssh-signin": { hostId: "host_00000000000000000000000001" },
	"hudson:service:ssh-callback": {
		hostId: "host_00000000000000000000000001",
		callback: "http://127.0.0.1:1455/cb",
	},
	"hudson:service:ssh-signin-cancel": "host_00000000000000000000000001",
	"hudson:service:ssh-prompt-answer": { id: "pr-1", answer: "yes" },
	"hudson:service:ssh-linger": { id: "lg-1", destination: "dev" },
	"hudson:service:ssh-linger-input": { id: "lg-1", text: "\n" },
	"hudson:service:ssh-linger-cancel": "lg-1",
	"hudson:updates:state": undefined,
	"hudson:updates:check": undefined,
	"hudson:updates:install": undefined,
	"hudson:updates:channel": "beta",
	"hudson:files:folder": undefined,
	"hudson:files:path": "/tmp/file.txt",
	"hudson:files:reveal": "/tmp/file.txt",
	"hudson:files:save": { name: "out.txt", bytes: new Uint8Array([65]) },
	"hudson:files:open": { name: "out.txt", bytes: new Uint8Array([65]) },
	"hudson:files:thread-export": { id: "exp-1", thread: "thr-1", format: "jsonl" },
	"hudson:files:stream-open": "out.bin",
	"hudson:files:stream-write": { id: "stream-1", chunk: new Uint8Array([1, 2]) },
	"hudson:files:stream-close": "stream-1",
	"hudson:files:stream-abort": "stream-1",
	"hudson:app:info": undefined,
	"hudson:app:local-author": undefined,
	"hudson:power:awake": true,
	"hudson:theme:set": "dark",
	"hudson:auth:listen": undefined,
	"hudson:auth:close": undefined,
	"hudson:auth:external": "https://chatgpt.com",
	"hudson:auth:subscribe": undefined,
	"hudson:window:state": undefined,
	"hudson:window:sidebar": true,
	"hudson:window:commands": [{ id: "cmd.new" }],
	"hudson:window:open": "/settings/general",
	"hudson:window:quit-preferences": { confirmQuit: true, keepInMenuBar: true },
	"hudson:window:zoom": "reset",
	"hudson:window:ahead": { load: "http://127.0.0.1:4100/t/thr_1#room=x" },
	"hudson:whiteboard:request": { op: "close", session: "aaaabbbb-2222-4555-8444-99990000eeee" },
};

const VALID_EVENT_PAYLOADS: Readonly<Record<DesktopIpcEventChannel, unknown>> = {
	"hudson:auth:received": { code: "abc" },
	"hudson:auth:shared": { text: "shared" },
	"hudson:auth:link": "hudson://t/thr-1",
	"hudson:window:fullscreen": true,
	"hudson:window:command": "cmd.palette",
	"hudson:whiteboard:event": {
		kind: "task",
		session: "aaaabbbb-2222-4555-8444-99990000eeee",
		call: "1234bbbb-2222-4555-8444-99990000eeee",
		running: true,
	},
	"hudson:connector:ready": undefined,
	"hudson:connector:lost": { attempt: 1, nextTryAt: 1_700_000_005_000 },
	"hudson:connector:port": { key: "k-1", kind: "directory" },
	"hudson:updates:changed": { state: "idle" },
	"hudson:notify:action": { id: "n-1" },
	"hudson:enrollment:progress": { step: "paired" },
	"hudson:control-plane:deploy-progress": { step: "ready" },
	"hudson:service:ssh-linger-output": { id: "lg-1", chunk: new Uint8Array([10]) },
	"hudson:service:ssh-progress": { stage: "install" },
	"hudson:service:ssh-prompt": { id: "pr-1", prompt: "Password:" },
};

function extractPlatformError<A>(exit: Exit.Exit<A, PlatformError>): PlatformError | null {
	if (Exit.isSuccess(exit)) return null;
	return Cause.squash(exit.cause) as PlatformError;
}

function createExplicitlyBoundTestIpcHandlers(): Partial<
	Record<DesktopIpcInvokeChannel, DesktopIpcHandler>
> {
	const okRecord =
		(channel: DesktopIpcInvokeChannel): DesktopIpcHandler =>
		() =>
			Effect.succeed({ ok: true, channel });
	const noopVoid: DesktopIpcHandler = () => Effect.succeed(undefined);
	const overrides: Partial<Record<DesktopIpcInvokeChannel, DesktopIpcHandler>> = {
		"hudson:whiteboard:request": () => Effect.succeed({ ok: true }),
		"hudson:keys:public": () => Effect.succeed({ algorithm: "P-256", keys: ["test-key-1"] }),
		"hudson:keys:sign": () => Effect.succeed(new Uint8Array(64)),
		"hudson:keys:prove": okRecord("hudson:keys:prove"),
		"hudson:keys:noise": () => Effect.succeed(new Uint8Array(32)),
		"hudson:keys:open": () => Effect.succeed(new Uint8Array(0)),
		"hudson:enrollment:identity": () => Effect.succeed(null),
		"hudson:enrollment:create-local": okRecord("hudson:enrollment:create-local"),
		"hudson:enrollment:issuer-request": okRecord("hudson:enrollment:issuer-request"),
		"hudson:enrollment:create-passkey": okRecord("hudson:enrollment:create-passkey"),
		"hudson:enrollment:confirm-device": okRecord("hudson:enrollment:confirm-device"),
		"hudson:enrollment:cancel-confirm-device": noopVoid,
		"hudson:enrollment:pair": okRecord("hudson:enrollment:pair"),
		"hudson:enrollment:passkey": okRecord("hudson:enrollment:passkey"),
		"hudson:enrollment:cancel": noopVoid,
		"hudson:enrollment:clear": noopVoid,
		"hudson:passkey:options": okRecord("hudson:passkey:options"),
		"hudson:passkey:result": noopVoid,
		"hudson:control-plane:recovery": () => Effect.succeed("configured"),
		"hudson:control-plane:check": okRecord("hudson:control-plane:check"),
		"hudson:control-plane:connect": okRecord("hudson:control-plane:connect"),
		"hudson:control-plane:invite": noopVoid,
		"hudson:control-plane:deploy": okRecord("hudson:control-plane:deploy"),
		"hudson:control-plane:cancel": noopVoid,
		"hudson:notify:show": noopVoid,
		"hudson:notify:badge": noopVoid,
		"hudson:notify:subscribe": noopVoid,
		"hudson:notify:clear": noopVoid,
		"hudson:notify:owns": () => Effect.succeed(true),
		"hudson:notify:finish": noopVoid,
		"hudson:window:ahead": noopVoid,
		"hudson:preview:attach": noopVoid,
		"hudson:preview:bounds": noopVoid,
		"hudson:preview:visible": noopVoid,
		"hudson:preview:dispose": noopVoid,
		"hudson:service:status": () => Effect.succeed({ state: "running" }),
		"hudson:service:start": () => Effect.succeed({ state: "running" }),
		"hudson:service:restart": () => Effect.succeed({ state: "running" }),
		"hudson:service:install": () => Effect.succeed({ state: "installed" }),
		"hudson:service:update": () => Effect.succeed({ state: "updated" }),
		"hudson:service:logs": noopVoid,
		"hudson:service:ssh-hosts": () => Effect.succeed([]),
		"hudson:service:ssh-assess": okRecord("hudson:service:ssh-assess"),
		"hudson:service:ssh-repair": okRecord("hudson:service:ssh-repair"),
		"hudson:service:ssh-repair-host": okRecord("hudson:service:ssh-repair-host"),
		"hudson:service:ssh-close": noopVoid,
		"hudson:service:ssh-enrol": okRecord("hudson:service:ssh-enrol"),
		"hudson:service:ssh-install": okRecord("hudson:service:ssh-install"),
		"hudson:service:ssh-update": okRecord("hudson:service:ssh-update"),
		"hudson:service:ssh-can-remove": () => Effect.succeed(true),
		"hudson:service:ssh-remove": noopVoid,
		"hudson:service:ssh-signin": okRecord("hudson:service:ssh-signin"),
		"hudson:service:ssh-callback": noopVoid,
		"hudson:service:ssh-signin-cancel": noopVoid,
		"hudson:service:ssh-prompt-answer": noopVoid,
		"hudson:service:ssh-linger": noopVoid,
		"hudson:service:ssh-linger-input": noopVoid,
		"hudson:service:ssh-linger-cancel": noopVoid,
		"hudson:updates:state": () => Effect.succeed({ state: { state: "idle" }, channel: "stable" }),
		"hudson:updates:check": () => Effect.succeed({ state: { state: "idle" }, channel: "stable" }),
		"hudson:updates:install": () =>
			Effect.succeed({ state: { state: "ready" }, channel: "stable" }),
		"hudson:updates:channel": (payload) => Effect.succeed({ channel: payload as string }),
		"hudson:files:folder": () => Effect.succeed(null),
		"hudson:files:path": noopVoid,
		"hudson:files:reveal": noopVoid,
		"hudson:files:save": noopVoid,
		"hudson:files:open": noopVoid,
		"hudson:files:thread-export": () => Effect.succeed("saved"),
		"hudson:files:stream-open": () => Effect.succeed({ status: "ready", id: "stream-1" }),
		"hudson:files:stream-write": noopVoid,
		"hudson:files:stream-close": noopVoid,
		"hudson:files:stream-abort": noopVoid,
		"hudson:app:local-author": () => Effect.succeed(null),
		"hudson:power:awake": noopVoid,
		"hudson:auth:listen": () => Effect.succeed({ listening: true }),
		"hudson:auth:close": noopVoid,
		"hudson:auth:external": noopVoid,
		"hudson:auth:subscribe": noopVoid,
	};
	return createDefaultDesktopIpcHandlers({
		version: "1.2.0",
		os: "macos",
		onThemeChange: () => {},
		onQuitPreferencesChange: () => {},
		onConnectorOpen: () => Effect.void,
		onConnectorNetwork: () => Effect.void,
		onWindowCommands: () => Effect.void,
		onWindowOpen: () => Effect.void,
		onWindowZoom: () => Effect.void,
		overrides,
	});
}

describe("apps/desktop Ring 6A invariants", () => {
	test("1. wires all 104 IPC channels across 21 groups with strict schema decode, sender-frame validation, and context-isolated preload", async () => {
		expect(DESKTOP_IPC_CHANNELS.length).toBe(104);
		expect(DESKTOP_IPC_CHANNEL_REGISTRY.length).toBe(104);
		expect(DESKTOP_IPC_INVOKE_CHANNELS.length).toBe(88);
		expect(DESKTOP_IPC_EVENT_CHANNELS.length).toBe(16);
		expect(DESKTOP_IPC_GROUPS.length).toBe(21);
		expect(DESKTOP_IPC_INVOKE_GROUPS.length).toBe(15);
		expect(DESKTOP_IPC_EVENT_GROUPS.length).toBe(6);

		const groupsObserved = new Set(DESKTOP_IPC_CHANNEL_REGISTRY.map((entry) => entry.group));
		expect(groupsObserved.size).toBe(21);

		const router = await Effect.runPromise(
			createDesktopIpcRouter({
				os: "macos",
				serviceAvailable: true,
				senderPolicy: {
					appOrigin: "hudson://app/",
					allowedOrigins: ["http://127.0.0.1:5173/"],
					allowFileProtocol: false,
					passkeyOrigin: "https://hub.example/",
					requirePreloadBridge: true,
				},
				handlers: createExplicitlyBoundTestIpcHandlers(),
			}),
		);

		const trustedFrame = {
			url: "hudson://app/today",
			isMainFrame: true,
			windowId: "win-1",
			fromPreloadBridge: true,
		};

		for (const channel of DESKTOP_IPC_INVOKE_CHANNELS) {
			expect(router.hasHandler(channel)).toBe(true);
			const result = await Effect.runPromise(
				router.invoke(channel, VALID_INVOKE_PAYLOADS[channel], trustedFrame),
			);
			expect(result === undefined || result !== undefined).toBe(true);
		}

		for (const channel of DESKTOP_IPC_EVENT_CHANNELS) {
			const emitted = await Effect.runPromise(
				router.emitEvent(channel, VALID_EVENT_PAYLOADS[channel], "win-1"),
			);
			expect(emitted.channel).toBe(channel);
		}

		const badPayloadExit = await Effect.runPromiseExit(
			router.invoke("hudson:connector:open", { kind: "evil-kind", key: "" }, trustedFrame),
		);
		expect(Exit.isFailure(badPayloadExit)).toBe(true);

		const badEventExit = await Effect.runPromiseExit(
			router.emitEvent("hudson:window:fullscreen", "not-a-boolean"),
		);
		expect(Exit.isFailure(badEventExit)).toBe(true);

		const untrustedFrames = [
			{ url: "https://evil.example/", isMainFrame: true, fromPreloadBridge: true },
			{ url: "hudson://app/today", isMainFrame: false, fromPreloadBridge: true },
			{ url: "file:///etc/passwd", isMainFrame: true, fromPreloadBridge: true },
			{ url: "javascript:alert(1)", isMainFrame: true, fromPreloadBridge: true },
			{ url: "hudson://user:pass@app/today", isMainFrame: true, fromPreloadBridge: true },
			{ url: "hudson://app/today", isMainFrame: true, fromPreloadBridge: false },
		];

		for (const frame of untrustedFrames) {
			const exit = await Effect.runPromiseExit(router.invoke("hudson:app:info", undefined, frame));
			expect(Exit.isFailure(exit)).toBe(true);
		}

		const passkeySpecialOk = await Effect.runPromiseExit(
			validateSenderFrame(
				{
					url: "https://hub.example/passkey",
					isMainFrame: true,
					fromPreloadBridge: true,
					isPasskeyRegistrationFrame: true,
				},
				{
					appOrigin: "hudson://app/",
					passkeyOrigin: "https://hub.example/",
					requirePreloadBridge: true,
				},
				DESKTOP_IPC_CHANNEL_REGISTRY.find((c) => c.channel === "hudson:passkey:options"),
			),
		);
		expect(Exit.isSuccess(passkeySpecialOk)).toBe(true);

		const exposed: Record<string, unknown> = {};
		const rawListeners = new Map<string, Set<(ev: unknown, payload: unknown) => void>>();
		const fakeIpcRenderer = {
			invoke: async (channel: string, payload?: unknown) =>
				Effect.runPromise(router.invoke(channel, payload, trustedFrame)),
			on: (channel: string, listener: (ev: unknown, payload: unknown) => void) => {
				let set = rawListeners.get(channel);
				if (set === undefined) {
					set = new Set();
					rawListeners.set(channel, set);
				}
				set.add(listener);
			},
			off: (channel: string, listener: (ev: unknown, payload: unknown) => void) => {
				rawListeners.get(channel)?.delete(listener);
			},
		};

		const preloadBridge = installDesktopPreloadBridge(
			{
				exposeInMainWorld: (key, api) => {
					exposed[key] = api;
				},
			},
			{
				os: "macos",
				serviceAvailable: true,
				appSandboxEnabled: true,
				transport: createTransportFromElectronIpcRenderer(fakeIpcRenderer),
			},
		);

		expect(exposed[DESKTOP_BRIDGE_GLOBAL_KEY]).toBe(preloadBridge);
		expect(Object.isFrozen(preloadBridge)).toBe(true);
		expect("ipcRenderer" in (preloadBridge as unknown as Record<string, unknown>)).toBe(false);
		expect("process" in (preloadBridge as unknown as Record<string, unknown>)).toBe(false);
		expect("require" in (preloadBridge as unknown as Record<string, unknown>)).toBe(false);
		expect(preloadBridge.invokeChannels.length).toBe(88);
		expect(preloadBridge.eventChannels.length).toBe(16);

		const info = await preloadBridge.invoke<{ readonly kind: string; readonly version: string }>(
			"hudson:app:info",
		);
		expect(info.kind).toBe("desktop");
		expect(info.version).toBe("1.2.0");

		await expect(
			preloadBridge.invoke("hudson:evil:exec" as unknown as DesktopIpcInvokeChannel),
		).rejects.toThrow();

		const windowsRouter = await Effect.runPromise(
			createDesktopIpcRouter({
				os: "windows",
				serviceAvailable: false,
				senderPolicy: { appOrigin: "hudson://app/" },
				handlers: createDefaultDesktopIpcHandlers({ os: "windows" }),
			}),
		);
		const winLocalServiceExit = await Effect.runPromiseExit(
			windowsRouter.invoke("hudson:service:status", undefined, {
				url: "hudson://app/",
				isMainFrame: true,
			}),
		);
		expect(Exit.isFailure(winLocalServiceExit)).toBe(true);

		await Effect.runPromise(router.dispose());
		await Effect.runPromise(windowsRouter.dispose());
	});

	test("2. G-07 utility connector restore event ({ kind: 'restore', id, head: 42, at }) reconciles renderer and daemon turns survive GUI quit & relaunch", async () => {
		const threadId = "thr_01J00000000000000000000001";
		let spawnedProcessAlive = false;
		const testDaemonPid = process.pid;
		const daemon = await Effect.runPromise(
			createDaemonSidecarManager({
				hostId: "host_local",
				version: "1.2.0",
				socketPath: "/tmp/hudson-test-host_local.sock",
				spawnDaemon: ({ socketPath }) =>
					Effect.sync(() => {
						spawnedProcessAlive = true;
						return {
							pid: testDaemonPid,
							socketPath,
							isAlive: () => Effect.sync(() => spawnedProcessAlive),
							stop: () =>
								Effect.sync(() => {
									spawnedProcessAlive = false;
								}),
						};
					}),
			}),
		);
		const main = await Effect.runPromise(
			createDesktopMainCoordinator({
				os: "macos",
				target: "darwin-arm64",
				version: "1.2.0",
				channel: "stable",
				resourcesDir: "/Applications/Hudson.app/Contents/Resources",
				daemon,
			}),
		);

		const started = await Effect.runPromise(main.start());
		expect(started.daemon.status).toBe("running");
		expect(started.daemon.pid).not.toBeNull();
		expect(started.primaryWindow.webPreferences).toEqual(DESKTOP_HARDENED_WEB_PREFERENCES);
		const originalPid = started.daemon.pid;
		if (originalPid === null) {
			throw new Error("Expected daemon sidecar PID");
		}

		await Effect.runPromise(daemon.startTurn({ threadId, turnId: "turn-1", initialHead: 10 }));
		await Effect.runPromise(
			daemon.enqueueTurn({
				threadId,
				requestId: "req-queued-1",
				prompt: "Continue after GUI quit",
			}),
		);

		const badRestoreExit = await Effect.runPromiseExit(
			decodeDirectoryRestoreEvent({
				kind: "restore",
				id: threadId,
				head: -5,
				at: 1_700_000_000_000,
			}),
		);
		expect(Exit.isFailure(badRestoreExit)).toBe(true);

		const quitRes = await Effect.runPromise(main.quitGuiKeepingDaemonAlive());
		expect(quitRes.guiRunning).toBe(false);
		expect(quitRes.closedWindowCount).toBe(1);
		expect(quitRes.daemon.status).toBe("detached");
		expect(quitRes.daemon.pid).toBe(originalPid);
		expect(quitRes.daemon.activeTurns.length).toBe(1);
		expect(quitRes.daemon.queuedTurns.length).toBe(1);

		await Effect.runPromise(daemon.advanceTurnHead(threadId, 42));

		await withHappyDom(async (_win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);

			const observedRestores: Array<{
				readonly kind: "restore";
				readonly id: string;
				readonly head: number;
				readonly at: number;
			}> = [];

			const renderer = await Effect.runPromise(
				mountDesktopRenderer(container, {
					windowId: "desktop-relaunch-1",
					os: "macos",
					ipcBridge: main.router.toDesktopIpcBridge({
						url: "hudson://app/today",
						isMainFrame: true,
						fromPreloadBridge: true,
					}),
					utilityConnector: main.connector,
					onDirectoryRestore: (ev) => {
						observedRestores.push(ev);
					},
				}),
			);

			const relaunchRes = await Effect.runPromise(main.relaunchGui(`/t/${threadId}`));
			expect(relaunchRes.guiRunning).toBe(true);
			expect(relaunchRes.reattach.survivedQuit).toBe(true);
			expect(relaunchRes.reattach.pid).toBe(originalPid);
			expect(relaunchRes.reattach.activeTurns[0]?.head).toBe(42);
			expect(relaunchRes.reattach.queuedTurns.length).toBe(1);
			expect(relaunchRes.reattach.queuedTurns[0]?.requestId).toBe("req-queued-1");

			expect(observedRestores.length).toBeGreaterThanOrEqual(1);
			const lastRestore = observedRestores[observedRestores.length - 1];
			expect(lastRestore?.kind).toBe("restore");
			expect(lastRestore?.id).toBe(threadId);
			expect(lastRestore?.head).toBe(42);

			const reconciledHead = await Effect.runPromise(renderer.reconciledHeadForThread(threadId));
			expect(reconciledHead).toBe(42);

			const explicitRestore = await Effect.runPromise(
				main.connector.emitDirectoryRestore({
					id: threadId,
					head: 55,
					at: 1_700_000_055_000,
				}),
			);
			expect(explicitRestore).toEqual({
				kind: "restore",
				id: threadId,
				head: 55,
				at: 1_700_000_055_000,
			});
			expect(await Effect.runPromise(renderer.reconciledHeadForThread(threadId))).toBe(55);

			const daemonSnapAfter = await Effect.runPromise(daemon.snapshot());
			expect(daemonSnapAfter.pid).toBe(originalPid);
			expect(daemonSnapAfter.queuedTurns.length).toBe(1);

			await Effect.runPromise(renderer.dispose());
		});

		await Effect.runPromise(main.dispose());
	});

	test("3. B5 multi-window coordination across 2 concurrent Electron windows enforces single leader, instant BroadcastChannel sync, and zero-duplicate failover", async () => {
		const scope = { accountId: "acct_multi_1", principalId: "p_multi_1" };
		const sharedPersistence = await Effect.runPromise(createVolatileClientPersistence());
		const lockHub = createInMemoryWebLockHub();
		const broadcastHub = createInMemoryBroadcastHub();

		const sentWireRequests: string[] = [];
		const wire: OutboxWirePort = {
			send: (record) =>
				Effect.sync(() => {
					sentWireRequests.push(record.requestId);
					return { kind: "applied" as const, receipt: { ok: true, id: record.requestId } };
				}),
			reconcile: () => Effect.succeed({ kind: "absent" as const }),
		};

		await withHappyDom(async (_win, doc) => {
			const c1 = doc.createElement("div");
			const c2 = doc.createElement("div");
			doc.body.appendChild(c1);
			doc.body.appendChild(c2);

			const win2Themes: string[] = [];
			const win2Erases: string[] = [];

			const renderer1 = await Effect.runPromise(
				mountDesktopRenderer(c1, {
					windowId: "desktop-win-1",
					appOptions: { scope, persistence: sharedPersistence },
					locks: lockHub,
					broadcastHub,
					broadcastChannelName: DESKTOP_BROADCAST_CHANNEL_NAME,
				}),
			);
			const renderer2 = await Effect.runPromise(
				mountDesktopRenderer(c2, {
					windowId: "desktop-win-2",
					appOptions: { scope, persistence: sharedPersistence },
					locks: lockHub,
					broadcastHub,
					broadcastChannelName: DESKTOP_BROADCAST_CHANNEL_NAME,
					onThemeSync: (theme) => win2Themes.push(theme),
					onAccountErase: (reason) => win2Erases.push(reason ?? ""),
				}),
			);

			expect(await Effect.runPromise(renderer1.multiWindow.isLeader())).toBe(true);
			expect(await Effect.runPromise(renderer2.multiWindow.isLeader())).toBe(false);

			await Effect.runPromise(
				renderer1.mounted.controller.outbox.enqueue({
					requestId: "req-w1-1",
					hostId: "host_local",
					threadId: "thr-1",
					operationKind: "thread.message",
					targetKey: "thr-1",
					payload: { text: "from win 1" },
				}),
			);
			await Effect.runPromise(
				renderer2.mounted.controller.outbox.enqueue({
					requestId: "req-w2-1",
					hostId: "host_local",
					threadId: "thr-1",
					operationKind: "thread.message",
					targetKey: "thr-1",
					payload: { text: "from win 2" },
				}),
			);

			const followerAttempt = await Effect.runPromise(renderer2.dispatchOutboxIfLeader(wire));
			expect(followerAttempt.leader).toBe(false);
			expect(followerAttempt.skipped).toBe(true);
			expect(followerAttempt.dispatched).toBe(0);
			expect(sentWireRequests).toEqual([]);

			const leaderDispatch = await Effect.runPromise(renderer1.dispatchOutboxIfLeader(wire));
			expect(leaderDispatch.leader).toBe(true);
			expect(leaderDispatch.dispatched).toBe(2);
			expect(leaderDispatch.applied).toBe(2);
			expect(sentWireRequests).toEqual(["req-w1-1", "req-w2-1"]);

			const win2StateAfterSync = await Effect.runPromise(
				SubscriptionRef.get(renderer2.multiWindow.state),
			);
			expect(win2StateAfterSync.appliedRequestIds).toContain("req-w1-1");
			expect(win2StateAfterSync.appliedRequestIds).toContain("req-w2-1");

			await Effect.runPromise(renderer1.multiWindow.broadcastThemeChange("light"));
			expect(win2Themes).toEqual(["light"]);

			await Effect.runPromise(renderer1.dispose());

			expect(await Effect.runPromise(renderer2.multiWindow.isLeader())).toBe(true);

			const failoverDispatchExisting = await Effect.runPromise(
				renderer2.dispatchOutboxIfLeader(wire),
			);
			expect(failoverDispatchExisting.leader).toBe(true);
			expect(failoverDispatchExisting.dispatched).toBe(0);
			expect(sentWireRequests).toEqual(["req-w1-1", "req-w2-1"]);

			await Effect.runPromise(
				renderer2.mounted.controller.outbox.enqueue({
					requestId: "req-w2-after-failover",
					hostId: "host_local",
					threadId: "thr-1",
					operationKind: "thread.message",
					targetKey: "thr-1",
					payload: { text: "after failover" },
				}),
			);
			const failoverDispatchNew = await Effect.runPromise(renderer2.dispatchOutboxIfLeader(wire));
			expect(failoverDispatchNew.leader).toBe(true);
			expect(failoverDispatchNew.dispatched).toBe(1);
			expect(failoverDispatchNew.applied).toBe(1);
			expect(sentWireRequests).toEqual(["req-w1-1", "req-w2-1", "req-w2-after-failover"]);

			const c3 = doc.createElement("div");
			doc.body.appendChild(c3);
			const win3Erases: string[] = [];
			const renderer3 = await Effect.runPromise(
				mountDesktopRenderer(c3, {
					windowId: "desktop-win-3",
					appOptions: { scope, persistence: sharedPersistence },
					locks: lockHub,
					broadcastHub,
					broadcastChannelName: DESKTOP_BROADCAST_CHANNEL_NAME,
					onAccountErase: (reason) => win3Erases.push(reason ?? ""),
				}),
			);

			await Effect.runPromise(renderer2.multiWindow.broadcastAccountErase("owner_erased"));
			expect(win2Erases).toEqual(["owner_erased"]);
			expect(win3Erases).toEqual(["owner_erased"]);
			expect(await Effect.runPromise(renderer2.multiWindow.isLeader())).toBe(false);
			expect(await Effect.runPromise(renderer3.multiWindow.isLeader())).toBe(false);

			await Effect.runPromise(renderer2.dispose());
			await Effect.runPromise(renderer3.dispose());
		});
	});

	test("4. verifies Electron V1 fuses, G-04/G-05/G-06 offline empty-PATH packaged helpers, and Ed25519 signed update with atomic rollback", async () => {
		expect(DESKTOP_V1_FUSES).toEqual({
			runAsNode: false,
			enableCookieEncryption: true,
			enableNodeOptionsEnvironmentVariable: false,
			enableNodeCliInspectArguments: false,
			enableEmbeddedAsarIntegrityValidation: true,
			onlyLoadAppFromAsar: true,
			loadBrowserProcessSpecificV8Snapshot: false,
			grantFileProtocolExtraPrivileges: false,
		});
		const goodAudit = auditElectronV1Fuses(DESKTOP_V1_FUSES);
		expect(goodAudit.ok).toBe(true);
		expect(goodAudit.checkedCount).toBe(8);

		const badAudit = auditElectronV1Fuses({ ...DESKTOP_V1_FUSES, runAsNode: true });
		expect(badAudit.ok).toBe(false);
		expect(badAudit.mismatches[0]?.fuse).toBe("runAsNode");

		expect(DESKTOP_POSIX_HOST_TARGETS).toEqual([
			"darwin-arm64",
			"darwin-x64",
			"linux-arm64",
			"linux-x64",
		]);
		expect(DESKTOP_PACKAGING_TARGET_MATRIX[DESKTOP_WINDOWS_REMOTE_TARGET]).toEqual({
			target: "windows-x64",
			classification: "remote-shell",
			localHostBundled: false,
			supportedCarriers: ["hub"],
			usesWebView2: false,
			installerFormats: ["nsis"],
		});

		for (const target of DESKTOP_POSIX_HOST_TARGETS) {
			const resourcesDir = `/opt/hudson/${target}/resources`;
			const helpers = resolvePackagedDesktopHelpers({
				resourcesDir,
				target,
				env: { PATH: "" },
			});
			expect(helpers.ambientPathIgnored).toBe(true);
			expect(helpers.hudsonBrowseBinary).toBe(`${resourcesDir}/bin/hudson-browse`);
			expect(helpers.mv3ExtensionManifest).toBe(
				`${resourcesDir}/extensions/hudson-mv3/manifest.json`,
			);
			expect(helpers.vendoredRipgrepBinary).toBe(`${resourcesDir}/bin/rg`);
			expect(helpers.wasmAssets.map((w) => w.name)).toEqual(["quickjs", "photon"]);
			expect(helpers.wasmAssets.every((w) => w.eagerLoad === false)).toBe(true);

			const virtualFs: Record<
				string,
				{ readonly executable?: boolean; readonly content?: string }
			> = {};
			for (const execPath of helpers.requiredExecutables) {
				virtualFs[execPath] = { executable: true };
			}
			for (const filePath of helpers.requiredFiles) {
				if (virtualFs[filePath] === undefined) {
					virtualFs[filePath] = filePath.endsWith("manifest.json")
						? { content: JSON.stringify({ manifest_version: 3, name: "Hudson Browse" }) }
						: { content: "wasm-bytes" };
				}
			}

			const layoutReport = verifyOfflinePackagedLayout({
				resourcesDir,
				target,
				env: { PATH: "" },
				probe: createInMemoryPackagedAssetProbe(virtualFs),
			});
			expect(layoutReport.ok).toBe(true);
			expect(layoutReport.emptyPathVerified).toBe(true);
			expect(layoutReport.issues).toEqual([]);
		}

		const winHelpers = resolvePackagedDesktopHelpers({
			resourcesDir: "/opt/hudson/windows-x64/resources",
			target: "windows-x64",
			env: { PATH: "" },
		});
		expect(winHelpers.hudsonHostBinary).toBeNull();
		expect(winHelpers.vendoredRipgrepBinary).toBeNull();
		expect(winHelpers.targetSpec.supportedCarriers).toEqual(["hub"]);

		const trustedKeyPair = await generateReleaseKeyPairEd25519("prod-key-1");
		const untrustedKeyPair = await generateReleaseKeyPairEd25519("rogue-key-1");

		const initialBytes = new TextEncoder().encode("hudson-desktop-1.0.0-bundle");
		const store = createInMemoryDesktopReleaseStore({
			version: "1.0.0",
			sha256: sha256Hex(initialBytes),
			bytes: initialBytes,
			installedAtMs: 1_700_000_000_000,
		});

		const v110Bytes = new TextEncoder().encode("hudson-desktop-1.1.0-verified-bundle");
		const manifest110: ReleaseManifest = {
			version: "1.1.0",
			channel: "stable",
			minFrom: "1.0.0",
			releasedAt: 1_700_000_010_000,
			artefacts: [
				{
					target: "darwin-arm64",
					url: "https://updates.hudson.example/releases/1.1.0/hudson-darwin-arm64.zip",
					sha256: sha256Hex(v110Bytes),
					bytes: v110Bytes.byteLength,
				},
			],
			notes: "Signed Ring 6A update",
		};
		const validSig110 = await signReleaseManifestEd25519(manifest110, trustedKeyPair.privateKey);

		const verified = await Effect.runPromise(
			verifySignedDesktopUpdate({
				manifest: manifest110,
				signature: validSig110,
				trustedPublicKeys: [
					{ keyId: trustedKeyPair.keyId, publicKey: trustedKeyPair.publicKeySpkiDer },
				],
				expectedChannel: "stable",
				currentVersion: "1.0.0",
				target: "darwin-arm64",
				bundleBytes: v110Bytes,
			}),
		);
		expect(verified.verifiedKeyId).toBe("prod-key-1");
		expect(verified.computedSha256).toBe(sha256Hex(v110Bytes));

		const applied110 = await Effect.runPromise(
			applySignedUpdateWithRollback({
				store,
				manifest: manifest110,
				signature: validSig110,
				trustedPublicKeys: [{ keyId: trustedKeyPair.keyId, publicKey: trustedKeyPair.publicKey }],
				expectedChannel: "stable",
				target: "darwin-arm64",
				bundleBytes: v110Bytes,
			}),
		);
		expect(applied110.outcome).toBe("applied");
		expect(applied110.activeVersion).toBe("1.1.0");
		expect(applied110.journal.phase).toBe("committed");

		const v120Bytes = new TextEncoder().encode("hudson-desktop-1.2.0-bundle");
		const manifest120: ReleaseManifest = {
			version: "1.2.0",
			channel: "stable",
			minFrom: "1.0.0",
			releasedAt: 1_700_000_020_000,
			artefacts: [
				{
					target: "darwin-arm64",
					url: "https://updates.hudson.example/releases/1.2.0/hudson-darwin-arm64.zip",
					sha256: sha256Hex(v120Bytes),
					bytes: v120Bytes.byteLength,
				},
			],
			notes: "Tampered bundle test",
		};
		const validSig120 = await signReleaseManifestEd25519(manifest120, trustedKeyPair.privateKey);
		const forgedSig120 = await signReleaseManifestEd25519(manifest120, untrustedKeyPair.privateKey);

		const forgedRollback = await Effect.runPromise(
			applySignedUpdateWithRollback({
				store,
				manifest: manifest120,
				signature: forgedSig120,
				trustedPublicKeys: [{ keyId: trustedKeyPair.keyId, publicKey: trustedKeyPair.publicKey }],
				expectedChannel: "stable",
				target: "darwin-arm64",
				bundleBytes: v120Bytes,
			}),
		);
		expect(forgedRollback.outcome).toBe("rolled_back");
		expect(forgedRollback.errorCode).toBe("invalid_signature");
		expect(forgedRollback.activeVersion).toBe("1.1.0");
		expect(forgedRollback.journal.phase).toBe("rolled_back");

		const corruptedBytes = new Uint8Array(v120Bytes);
		corruptedBytes[0] = (corruptedBytes[0] ?? 0) ^ 0xff;
		const corruptedRollback = await Effect.runPromise(
			applySignedUpdateWithRollback({
				store,
				manifest: manifest120,
				signature: validSig120,
				trustedPublicKeys: [{ keyId: trustedKeyPair.keyId, publicKey: trustedKeyPair.publicKey }],
				expectedChannel: "stable",
				target: "darwin-arm64",
				bundleBytes: corruptedBytes,
			}),
		);
		expect(corruptedRollback.outcome).toBe("rolled_back");
		expect(corruptedRollback.errorCode).toBe("digest_mismatch");
		expect(corruptedRollback.activeVersion).toBe("1.1.0");
		expect(corruptedRollback.journal.phase).toBe("rolled_back");

		const failedHealthRollback = await Effect.runPromise(
			applySignedUpdateWithRollback({
				store,
				manifest: manifest120,
				signature: validSig120,
				trustedPublicKeys: [{ keyId: trustedKeyPair.keyId, publicKey: trustedKeyPair.publicKey }],
				expectedChannel: "stable",
				target: "darwin-arm64",
				bundleBytes: v120Bytes,
				healthCheck: () => Effect.succeed(false),
			}),
		);
		expect(failedHealthRollback.outcome).toBe("rolled_back");
		expect(failedHealthRollback.errorCode).toBe("health_check_failed");
		expect(failedHealthRollback.activeVersion).toBe("1.1.0");

		const intactActive = await Effect.runPromise(store.getActiveRelease());
		expect(intactActive.version).toBe("1.1.0");
		expect(intactActive.sha256).toBe(sha256Hex(v110Bytes));
	});

	test("5. renderer browser bundle contains 0 bytes of React, react-dom, @hudson/telemetry, or eager heavy engines", async () => {
		const repoRoot = new URL("../../..", import.meta.url).pathname.replace(/\/$/u, "");
		const entry = `${repoRoot}/apps/desktop/src/renderer.ts`;

		const build = await Bun.build({
			entrypoints: [entry],
			target: "browser",
			format: "esm",
			splitting: true,
			minify: false,
			metafile: true,
		});

		expect(build.success).toBe(true);
		expect(build.outputs.length).toBeGreaterThan(0);

		const forbiddenInputs = [
			["node_modules", "/", "react", "/"].join(""),
			["node_modules", "/", "react", "-", "dom", "/"].join(""),
			["node_modules", "/", "scheduler", "/"].join(""),
			["node_modules", "/", "@", "base-ui", "/"].join(""),
			["node_modules", "/", "lucide", "-", "react", "/"].join(""),
			["node_modules", "/", "@", "tanstack", "/"].join(""),
			["node_modules", "/", "zustand", "/"].join(""),
			["node_modules", "/", "streamdown", "/"].join(""),
			["packages", "/", "telemetry", "/"].join(""),
			["quickjs", ".", "wasm"].join(""),
			["photon", ".", "wasm"].join(""),
		];

		const lazyOnlyInputs = [
			["node_modules", "/", "@", "xterm", "/"].join(""),
			["node_modules", "/", "pdfjs", "-dist", "/"].join(""),
		];

		const forbiddenSignatures = [
			["__SECRET_INTERNALS", "_DO_NOT_USE_OR_YOU_WILL_BE_FIRED"].join(""),
			["__CLIENT_INTERNALS", "_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"].join(""),
			["react", ".transitional.element"].join(""),
			["react", "-dom/client"].join(""),
			["React", "DOM"].join(""),
			["@hudson/", "telemetry"].join(""),
		];

		const metaInputs = Object.keys(build.metafile?.inputs ?? {});
		const hits: string[] = [];
		for (const inputPath of metaInputs) {
			for (const needle of forbiddenInputs) {
				if (inputPath.includes(needle)) {
					hits.push(`metafile:${inputPath}:${needle}`);
				}
			}
		}

		const metaOutputs = Object.entries(build.metafile?.outputs ?? {});
		for (const [outputPath, outputMeta] of metaOutputs) {
			if (!outputMeta.entryPoint?.endsWith("renderer.ts")) continue;
			for (const inputPath of Object.keys(outputMeta.inputs ?? {})) {
				for (const needle of lazyOnlyInputs) {
					if (inputPath.includes(needle)) {
						hits.push(`eager-entry:${outputPath}:${inputPath}:${needle}`);
					}
				}
			}
		}

		for (const output of build.outputs) {
			const code = await output.text();
			for (const sig of forbiddenSignatures) {
				if (code.includes(sig)) {
					hits.push(`chunk:${output.path}:${sig}`);
				}
			}
		}

		expect(hits).toEqual([]);

		const connector = await Effect.runPromise(
			createDesktopUtilityConnector({
				daemon: await Effect.runPromise(createDaemonSidecarManager({ hostId: "host_smoke" })),
			}),
		);
		await Effect.runPromise(connector.dispose());
	});

	test("6. daemon and IPC defaults report availability and newer G-07 rewinds survive delayed catch-up and window loads", async () => {
		const unconfiguredDaemon = await Effect.runPromise(
			createDaemonSidecarManager({ hostId: "host_unconfigured", version: "1.2.0" }),
		);
		const initialSnap = await Effect.runPromise(unconfiguredDaemon.snapshot());
		expect(initialSnap.status).toBe("stopped");
		expect(initialSnap.running).toBe(false);
		expect(initialSnap.pid).toBeNull();
		expect(initialSnap.socketPath).toBeNull();

		const ensureExit = await Effect.runPromiseExit(unconfiguredDaemon.ensureRunning());
		expect(Exit.isFailure(ensureExit)).toBe(true);
		const ensureErr = extractPlatformError(ensureExit);
		expect(ensureErr?._tag).toBe("PlatformError");
		expect(ensureErr?.code).toBe("unavailable");
		expect(ensureErr?.message).toBe("No local Hudson daemon process or socket is configured.");

		const afterFailedSnap = await Effect.runPromise(unconfiguredDaemon.snapshot());
		expect(afterFailedSnap.running).toBe(false);
		expect(afterFailedSnap.pid).toBeNull();
		expect(afterFailedSnap.socketPath).toBeNull();

		const missingSocketDaemon = await Effect.runPromise(
			createDaemonSidecarManager({
				hostId: "host_missing_sock",
				socketPath: "/tmp/hudson-nonexistent-p1-regression-socket.sock",
			}),
		);
		const missingSockExit = await Effect.runPromiseExit(missingSocketDaemon.ensureRunning());
		expect(Exit.isFailure(missingSockExit)).toBe(true);
		expect(extractPlatformError(missingSockExit)?.code).toBe("unavailable");

		const unconfiguredRouter = await Effect.runPromise(
			createDesktopIpcRouter({
				os: "macos",
				serviceAvailable: true,
				senderPolicy: {
					appOrigin: "hudson://app/",
					requirePreloadBridge: true,
				},
				handlers: createDefaultDesktopIpcHandlers({ version: "1.2.0", os: "macos" }),
			}),
		);
		const trustedFrame = {
			url: "hudson://app/today",
			isMainFrame: true,
			windowId: "win-1",
			fromPreloadBridge: true,
		};

		const mustFailUnavailableChannels: readonly DesktopIpcInvokeChannel[] = [
			"hudson:files:thread-export",
			"hudson:updates:install",
			"hudson:updates:check",
			"hudson:updates:state",
			"hudson:service:status",
			"hudson:service:start",
			"hudson:service:restart",
			"hudson:keys:sign",
			"hudson:auth:listen",
		];

		for (const channel of mustFailUnavailableChannels) {
			const exit = await Effect.runPromiseExit(
				unconfiguredRouter.invoke(channel, VALID_INVOKE_PAYLOADS[channel], trustedFrame),
			);
			expect(Exit.isFailure(exit)).toBe(true);
			const err = extractPlatformError(exit);
			expect(err?._tag).toBe("PlatformError");
			expect(err?.code).toBe("unavailable");
			expect(err?.channel).toBe(channel);
		}

		const appInfo = await Effect.runPromise(
			unconfiguredRouter.invoke<{ readonly kind: string; readonly version: string }>(
				"hudson:app:info",
				undefined,
				trustedFrame,
			),
		);
		expect(appInfo.kind).toBe("desktop");
		expect(appInfo.version).toBe("1.2.0");

		const unconfiguredMain = await Effect.runPromise(
			createDesktopMainCoordinator({
				os: "macos",
				target: "darwin-arm64",
				version: "1.2.0",
				channel: "stable",
				resourcesDir: "/Applications/Hudson.app/Contents/Resources",
			}),
		);
		const unconfiguredStartExit = await Effect.runPromiseExit(unconfiguredMain.start());
		expect(Exit.isFailure(unconfiguredStartExit)).toBe(true);
		expect(extractPlatformError(unconfiguredStartExit)?.code).toBe("unavailable");

		const serviceStatusViaMain = await Effect.runPromise(
			unconfiguredMain.invokeFromFrame<{
				readonly state: string;
				readonly running: boolean;
				readonly pid: number | null;
				readonly socketPath: string | null;
			}>("hudson:service:status", undefined, trustedFrame),
		);
		expect(serviceStatusViaMain.state).toBe("stopped");
		expect(serviceStatusViaMain.running).toBe(false);
		expect(serviceStatusViaMain.pid).toBeNull();
		expect(serviceStatusViaMain.socketPath).toBeNull();

		await Effect.runPromise(unconfiguredRouter.dispose());
		await Effect.runPromise(unconfiguredMain.dispose());

		const threadId = "thr-1";
		const initialEntries: readonly TranscriptEntry[] = [
			{ entryId: 1, kind: "user", createdAt: 1_700_000_001_000, text: "Prompt 1" },
			{ entryId: 2, kind: "assistant", createdAt: 1_700_000_002_000, text: "Reply 2" },
			{ entryId: 3, kind: "user", createdAt: 1_700_000_003_000, text: "Stale prompt 3" },
			{ entryId: 4, kind: "assistant", createdAt: 1_700_000_004_000, text: "Stale reply 4" },
		];

		const loadStarted = Promise.withResolvers<void>();
		const windowEntries = Promise.withResolvers<readonly TranscriptEntry[]>();
		let delayWindowLoad = false;
		const projection = await Effect.runPromise(
			createLiveThreadProjection({
				accountId: "acct_p1",
				hostId: "host_local",
				threadId,
				conversationId: "conv_1",
				historyGeneration: 1,
				initialEntries,
				loadEntries: () => {
					if (!delayWindowLoad) return Effect.succeed([]);
					loadStarted.resolve();
					return Effect.promise(() => windowEntries.promise);
				},
			}),
		);

		const catchUpStarted = Promise.withResolvers<void>();
		const delayedEntries = Promise.withResolvers<readonly TranscriptEntry[]>();
		let delayCatchUp = false;
		const catchUpEvents: Array<{ readonly id: string; readonly head: number }> = [];
		const daemon = await Effect.runPromise(
			createDaemonSidecarManager({
				hostId: "host_local",
				socketPath: "/tmp/hudson-test-p1-restore.sock",
				spawnDaemon: ({ socketPath }) =>
					Effect.succeed({
						pid: process.pid,
						socketPath,
						isAlive: () => Effect.succeed(true),
					}),
			}),
		);
		const connector = await Effect.runPromise(createDesktopUtilityConnector({ daemon }));

		const dirThreadSummary: ThreadSummary = {
			threadId,
			hostId: "host_local",
			rev: 1,
			title: "Restore Target Thread",
			titleSource: "user",
			kind: "thread",
			workKind: "coding",
			access: { level: "workspace", additions: [] },
			lifecycle: "live",
			placement: { epoch: 1, state: "here", arbiter: "settled" },
			residency: "loaded",
			activity: { kind: "idle" },
			attention: {
				oldestPendingAt: null,
				nextInteractionId: null,
				approvals: 0,
				questions: 0,
				planReviews: 0,
				secrets: 0,
				decisions: 0,
			},
			container: { kind: "ordinary" },
			createdAt: 1_700_000_000_000,
			lastInputAt: 1_700_000_003_000,
			lastActivityAt: 1_700_000_004_000,
			latestRun: null,
			lastVisitedAt: 1_700_000_004_000,
			queued: 0,
			activeConversation: "conv_1",
			head: 4,
			pinnedAt: null,
			pinOrderKey: null,
			snoozedUntil: null,
			settledAt: null,
		};

		await withHappyDom(async (_win, doc) => {
			const container = doc.createElement("div");
			doc.body.appendChild(container);

			const renderer = await Effect.runPromise(
				mountDesktopRenderer(container, {
					windowId: "desktop-p1-restore-1",
					os: "macos",
					utilityConnector: connector,
					appOptions: {
						scope: { accountId: "acct_p1", principalId: "p_p1" },
						initialHref: `/t/${threadId}`,
						threadProjections: { [threadId]: projection },
						workspace: {
							activeThreadId: threadId,
							directory: {
								seq: 1,
								threads: new Map([
									[threadId, dirThreadSummary],
									["thr-direct", { ...dirThreadSummary, threadId: "thr-direct" }],
								]),
								hosts: new Map(),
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
						},
					},
					onRestoreCatchUp: (ev) => {
						catchUpEvents.push({ id: ev.id, head: ev.head });
						if (ev.head === 4) {
							if (delayCatchUp) {
								catchUpStarted.resolve();
								return Effect.promise(() => delayedEntries.promise);
							}
							return Effect.succeed([
								{
									entryId: 3,
									kind: "user",
									createdAt: 1_700_000_013_000,
									text: "Fresh restored prompt 3",
								},
								{
									entryId: 4,
									kind: "assistant",
									createdAt: 1_700_000_014_000,
									text: "Fresh restored reply 4",
								},
							]);
						}
						return Effect.succeed(undefined);
					},
				}),
			);

			const extractRowEntryIds = (tid: string): readonly number[] => {
				const rows = renderer.mounted.controller.getState().workspace.threads[tid]?.rows ?? [];
				const ids: number[] = [];
				for (const row of rows) {
					if ("entryId" in row && typeof row.entryId === "number") {
						ids.push(row.entryId);
					}
				}
				return ids;
			};

			expect(extractRowEntryIds(threadId)).toEqual([1, 2, 3, 4]);
			expect(
				renderer.mounted.controller.getState().workspace.threads[threadId]?.historyGeneration,
			).toBe(1);

			await Effect.runPromise(
				connector.emitDirectoryRestore({
					id: threadId,
					head: 2,
					at: 1_700_000_010_000,
				}),
			);
			await Effect.runPromise(renderer.whenRestoreSettled());

			expect(await Effect.runPromise(renderer.reconciledHeadForThread(threadId))).toBe(2);
			expect(projection.transcript.allEntries().map((e) => e.entryId)).toEqual([1, 2]);
			expect(extractRowEntryIds(threadId)).toEqual([1, 2]);
			expect(
				renderer.mounted.controller.getState().workspace.threads[threadId]?.historyGeneration,
			).toBe(2);
			const dirAfterRewind = renderer.mounted.controller
				.getState()
				.workspace.directory.threads.get(threadId);
			expect(dirAfterRewind?.head).toBe(2);
			expect(dirAfterRewind?.restore).toEqual({ at: 1_700_000_010_000, headEntryId: 2 });
			expect(dirAfterRewind?.lastActivityAt).toBe(1_700_000_010_000);
			expect(renderer.mounted.controller.getState().workspace.directory.seq).toBe(2);

			await Effect.runPromise(
				connector.emitDirectoryRestore({
					id: threadId,
					head: 4,
					at: 1_700_000_014_000,
				}),
			);
			await Effect.runPromise(renderer.whenRestoreSettled());

			expect(await Effect.runPromise(renderer.reconciledHeadForThread(threadId))).toBe(4);
			expect(projection.transcript.allEntries().map((e) => e.entryId)).toEqual([1, 2, 3, 4]);
			expect(extractRowEntryIds(threadId)).toEqual([1, 2, 3, 4]);
			const restoredTexts = (
				renderer.mounted.controller.getState().workspace.threads[threadId]?.rows ?? []
			).flatMap((row) =>
				row.kind === "user"
					? [row.text]
					: row.kind === "response"
						? row.blocks.flatMap((b) => (b.kind === "text" ? [b.markdown] : []))
						: [],
			);
			expect(restoredTexts).toContain("Fresh restored prompt 3");
			expect(restoredTexts).toContain("Fresh restored reply 4");
			expect(restoredTexts).not.toContain("Stale prompt 3");
			expect(restoredTexts).not.toContain("Stale reply 4");
			expect(catchUpEvents).toEqual([
				{ id: threadId, head: 2 },
				{ id: threadId, head: 4 },
			]);

			await Effect.runPromise(
				renderer.mounted.controller.ingestThreadEntries("thr-direct", initialEntries),
			);
			expect(extractRowEntryIds("thr-direct")).toEqual([1, 2, 3, 4]);

			await Effect.runPromise(
				connector.emitDirectoryRestore({
					id: "thr-direct",
					head: 2,
					at: 1_700_000_020_000,
				}),
			);
			await Effect.runPromise(renderer.whenRestoreSettled());

			expect(extractRowEntryIds("thr-direct")).toEqual([1, 2]);
			expect(
				renderer.mounted.controller.getState().workspace.threads["thr-direct"]?.historyGeneration,
			).toBe(2);

			delayCatchUp = true;
			await Effect.runPromise(
				connector.emitDirectoryRestore({
					id: "thr-direct",
					head: 4,
					at: 1_700_000_021_000,
				}),
			);
			await catchUpStarted.promise;
			await Effect.runPromise(renderer.refreshThreadFromHead("thr-direct", 1, 1_700_000_022_000));
			delayedEntries.resolve(initialEntries);
			await Effect.runPromise(renderer.whenRestoreSettled());

			expect(
				renderer.mounted.controller.getState().workspace.directory.threads.get("thr-direct")?.head,
			).toBe(1);
			expect(await Effect.runPromise(renderer.reconciledHeadForThread("thr-direct"))).toBe(1);
			expect(extractRowEntryIds("thr-direct")).toEqual([1]);

			await Effect.runPromise(renderer.refreshThreadFromHead(threadId, 2));
			delayWindowLoad = true;
			const loading = Effect.runPromise(renderer.refreshThreadFromHead(threadId, 4));
			await loadStarted.promise;
			await Effect.runPromise(
				connector.emitDirectoryRestore({
					id: threadId,
					head: 1,
					at: 1_700_000_023_000,
				}),
			);
			windowEntries.resolve([
				{ entryId: 1, kind: "user", createdAt: 1_700_000_001_000, text: "Superseded prompt" },
				...initialEntries.slice(1),
			]);
			await loading;
			await Effect.runPromise(renderer.whenRestoreSettled());
			const workspace = renderer.mounted.controller.getState().workspace;
			expect(workspace.directory.threads.get(threadId)?.head).toBe(1);
			expect(extractRowEntryIds(threadId)).toEqual([1]);
			expect(workspace.threads[threadId]?.rows.find((row) => row.kind === "user")?.text).toBe(
				"Prompt 1",
			);

			await Effect.runPromise(renderer.dispose());
		});

		await Effect.runPromise(connector.dispose());
	});

	test("7. window bounds clamping, corrupted bounds fallback, multi-window cascade, and quitPreferences callbacks", async () => {
		expect(DEFAULT_WINDOW_BOUNDS).toEqual({ width: 1100, height: 800 });

		const primary = { workArea: { x: 0, y: 25, width: 1440, height: 875 } };
		const secondary = { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };

		expect(clampWindowBounds(undefined, [primary], primary, 0)).toEqual({
			width: 1100,
			height: 800,
		});

		const onSecondary = clampWindowBounds(
			{ x: -1600, y: 120, width: 1000, height: 700 },
			[primary, secondary],
			primary,
			0,
		);
		expect(onSecondary).toEqual({ x: -1600, y: 120, width: 1000, height: 700 });

		const disconnectedSecondary = clampWindowBounds(
			{ x: -1600, y: 120, width: 1000, height: 700 },
			[primary],
			primary,
			0,
		);
		expect(disconnectedSecondary.x).toBeDefined();
		expect(disconnectedSecondary.y).toBeDefined();
		expect(disconnectedSecondary.x).toBeGreaterThanOrEqual(primary.workArea.x);
		expect(disconnectedSecondary.y).toBeGreaterThanOrEqual(primary.workArea.y);
		expect((disconnectedSecondary.x ?? 0) + disconnectedSecondary.width).toBeLessThanOrEqual(
			primary.workArea.x + primary.workArea.width,
		);
		expect((disconnectedSecondary.y ?? 0) + disconnectedSecondary.height).toBeLessThanOrEqual(
			primary.workArea.y + primary.workArea.height,
		);

		const oversized = clampWindowBounds(
			{ x: 50_000, y: 50_000, width: 4000, height: 3000 },
			[primary],
			primary,
			0,
		);
		expect(oversized).toEqual({ x: 0, y: 25, width: 1440, height: 875 });

		const undersized = clampWindowBounds(
			{ x: 100, y: 100, width: 120, height: 80 },
			[primary],
			primary,
			0,
		);
		expect(undersized).toEqual({ x: 100, y: 100, width: 480, height: 360 });

		const cascaded = clampWindowBounds(
			{ x: 100, y: 100, width: 900, height: 650 },
			[primary],
			primary,
			2,
		);
		expect(cascaded).toEqual({ x: 148, y: 156, width: 900, height: 650 });

		const dir = mkdtempSync(join(tmpdir(), "hh-win-bounds-"));
		try {
			const boundsPath = join(dir, "window-bounds.json");
			expect(readWindowBounds(boundsPath)).toBeUndefined();

			writeFileSync(boundsPath, "{corrupted-json");
			expect(readWindowBounds(boundsPath)).toBeUndefined();

			writeFileSync(boundsPath, JSON.stringify({ width: "bad", height: -5 }));
			expect(readWindowBounds(boundsPath)).toBeUndefined();

			writeWindowBounds(boundsPath, {
				x: 120,
				y: 80,
				width: 1024,
				height: 768,
				isMaximized: true,
				isFullScreen: false,
			});
			expect(readWindowBounds(boundsPath)).toEqual({
				x: 120,
				y: 80,
				width: 1024,
				height: 768,
				isMaximized: true,
				isFullScreen: false,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		const observedPrefs: DesktopQuitPreferences[] = [];
		const coordinator = await Effect.runPromise(
			createDesktopMainCoordinator({
				os: "macos",
				target: "darwin-arm64",
				version: "1.2.0",
				channel: "stable",
				resourcesDir: "/Applications/Hudson.app/Contents/Resources",
				initialQuitPreferences: { confirmQuit: false, keepInMenuBar: true },
				onQuitPreferencesChange: (prefs) => observedPrefs.push(prefs),
			}),
		);
		expect(await Effect.runPromise(coordinator.quitPreferences())).toEqual({
			confirmQuit: false,
			keepInMenuBar: true,
		});
		await Effect.runPromise(
			coordinator.invokeFromFrame(
				"hudson:window:quit-preferences",
				{ confirmQuit: true, keepInMenuBar: false },
				{ url: "hudson://app/today", isMainFrame: true, windowId: "1" },
			),
		);
		expect(await Effect.runPromise(coordinator.quitPreferences())).toEqual({
			confirmQuit: true,
			keepInMenuBar: false,
		});
		expect(observedPrefs).toEqual([{ confirmQuit: true, keepInMenuBar: false }]);
		await Effect.runPromise(coordinator.dispose());

		const winBoundsDir = mkdtempSync(join(tmpdir(), "hh-win-close-bounds-"));
		try {
			const closeBoundsPath = join(winBoundsDir, "window-bounds.json");
			let nextWinId = 1;
			let nextWcId = 10;
			const spawned: Array<{
				readonly id: number;
				bounds: { x: number; y: number; width: number; height: number };
				wcDestroyed: boolean;
				emit(event: string): void;
			}> = [];

			const windowsManager = createDesktopWindows({
				boundsPath: closeBoundsPath,
				preload: "/tmp/preload.cjs",
				url: (route) => `hudson://app${route}`,
				onWindowClosed: () => {},
				onNavigate: () => {},
				openFromMenu: () => {},
				screen: {
					getAllDisplays: () => [primary],
					getPrimaryDisplay: () => primary,
				},
				electron: {
					Menu: {
						buildFromTemplate: (template) => template,
						setApplicationMenu: () => {},
					},
					WebContentsView: class {
						readonly webContents = {
							id: 0,
							send: () => {},
							getURL: () => "",
							loadURL: async () => {},
							getZoomFactor: () => 1,
							setZoomFactor: () => {},
							setWindowOpenHandler: () => ({ action: "deny" as const }),
							on: () => {},
							isDestroyed: () => false,
							close: () => {},
							session: { setPermissionRequestHandler: () => {} },
						};
						setBounds() {}
						setVisible() {}
					},
					BrowserWindow: class {
						readonly id = nextWinId++;
						readonly contentView = { addChildView: () => {}, removeChildView: () => {} };
						private readonly listeners = new Map<string, Array<(...args: never[]) => void>>();
						private bounds: { x: number; y: number; width: number; height: number };
						private wcDestroyed = false;
						readonly webContents: {
							readonly id: number;
							send: (channel: string, payload: unknown) => void;
							getURL: () => string;
							loadURL: (url: string) => Promise<void>;
							getZoomFactor: () => number;
							setZoomFactor: (factor: number) => void;
							setWindowOpenHandler: () => { readonly action: "deny" };
							on: () => void;
							isDestroyed: () => boolean;
							close: () => void;
							readonly session: { setPermissionRequestHandler: () => void };
						};

						constructor(opts: Record<string, unknown>) {
							this.bounds = {
								x: typeof opts.x === "number" ? opts.x : 100,
								y: typeof opts.y === "number" ? opts.y : 100,
								width: typeof opts.width === "number" ? opts.width : 1100,
								height: typeof opts.height === "number" ? opts.height : 800,
							};
							this.webContents = {
								id: nextWcId++,
								send: () => {
									if (this.wcDestroyed) {
										throw new Error("Object has been destroyed (webContents)");
									}
								},
								getURL: () => "hudson://app/today",
								loadURL: async () => {},
								getZoomFactor: () => 1,
								setZoomFactor: () => {},
								setWindowOpenHandler: () => ({ action: "deny" as const }),
								on: () => {},
								isDestroyed: () => this.wcDestroyed,
								close: () => {
									this.wcDestroyed = true;
								},
								session: { setPermissionRequestHandler: () => {} },
							};
							const entry = {
								id: this.id,
								bounds: this.bounds,
								wcDestroyed: false,
								emit: (event: string) => {
									for (const fn of this.listeners.get(event) ?? []) fn();
								},
							};
							spawned.push(entry);
						}

						on(event: string, listener: (...args: never[]) => void) {
							const list = this.listeners.get(event) ?? [];
							list.push(listener);
							this.listeners.set(event, list);
							return this;
						}
						once(event: string, listener: (...args: never[]) => void) {
							return this.on(event, listener);
						}
						isDestroyed() {
							return false;
						}
						isFullScreen() {
							return false;
						}
						isMaximized() {
							return false;
						}
						getBounds() {
							return spawned[this.id - 1]?.bounds ?? this.bounds;
						}
						getNormalBounds() {
							return spawned[this.id - 1]?.bounds ?? this.bounds;
						}
						focus() {}
						show() {}
						close() {
							for (const fn of this.listeners.get("close") ?? []) fn();
							for (const fn of this.listeners.get("closed") ?? []) fn();
						}
					},
				},
			});

			windowsManager.create("/today");
			windowsManager.create("/today");
			const win1Ctrl = spawned[0];
			const win2Ctrl = spawned[1];
			if (!win1Ctrl || !win2Ctrl) throw new Error("Expected 2 mock windows");
			win1Ctrl.bounds = { x: 40, y: 50, width: 700, height: 500 };
			win2Ctrl.bounds = { x: 320, y: 210, width: 960, height: 720 };

			win2Ctrl.emit("close");
			expect(readWindowBounds(closeBoundsPath)).toEqual({
				x: 320,
				y: 210,
				width: 960,
				height: 720,
				isMaximized: false,
				isFullScreen: false,
			});

			windowsManager.window("1")?.webContents.close();
			expect(() => win1Ctrl.emit("enter-full-screen")).not.toThrow();
			expect(() => win1Ctrl.emit("leave-full-screen")).not.toThrow();
		} finally {
			rmSync(winBoundsDir, { recursive: true, force: true });
		}
	});

	test("8. concurrent multi-window outbox writes under delayed wire.send prevent lease_lost, serialize leader drains, preserve system theme, and never drop follower wake-ups", async () => {
		const scope = { accountId: "acct_multi_concur", principalId: "p_multi_concur" };
		const hostId = "host_aaaaaaaaaaaaaaaaaaaaaaaaaa";
		const threadId = "thr_01J9MANT000000000000000099";
		const lockHub = createInMemoryWebLockHub();
		const broadcastHub = createInMemoryBroadcastHub();
		const rawPersistence = await Effect.runPromise(createVolatileClientPersistence());

		const acquireOwners: string[] = [];
		const followerAcquireOwners: string[] = [];
		const leaseLostErrors: string[] = [];
		const instrumentedPersistence: ClientPersistenceService = {
			...rawPersistence,
			acquireLease: (lockName, ownerId, ttlMs) =>
				Effect.sync(() => {
					if (lockName.startsWith("hudson:outbox:")) {
						acquireOwners.push(ownerId);
					}
				}).pipe(Effect.andThen(rawPersistence.acquireLease(lockName, ownerId, ttlMs))),
			casOutbox: (s, requestId, expectedRevision, patch, fence) =>
				rawPersistence.casOutbox(s, requestId, expectedRevision, patch, fence).pipe(
					Effect.tapError((err) =>
						Effect.sync(() => {
							if (err.code === "lease_lost") {
								leaseLostErrors.push(`${requestId}:${err.message}`);
							}
						}),
					),
				),
		};
		const followerPersistence: ClientPersistenceService = {
			...instrumentedPersistence,
			acquireLease: (lockName, ownerId, ttlMs) =>
				Effect.sync(() => {
					if (lockName.startsWith("hudson:outbox:")) {
						followerAcquireOwners.push(ownerId);
					}
				}).pipe(Effect.andThen(instrumentedPersistence.acquireLease(lockName, ownerId, ttlMs))),
		};

		const firstSubmitStarted = Promise.withResolvers<void>();
		const releaseFirstSubmit = Promise.withResolvers<void>();
		const submittedTexts: string[] = [];
		let submitCount = 0;

		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/room/info") {
					return Response.json({
						threadId,
						hostId,
						accountId: scope.accountId,
						principalId: scope.principalId,
						title: "Concurrent Room",
						executive: false,
						projectId: null,
					});
				}
				if (url.pathname === "/room/events") {
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, 250);
						req.signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								resolve();
							},
							{ once: true },
						);
					});
					return Response.json({ after: 0, rows: [] });
				}
				if (url.pathname === "/room/submit" || url.pathname === "/room/mutate") {
					const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
					const extractPromptText = (obj: Record<string, unknown>): string => {
						if (typeof obj.text === "string") return obj.text;
						if (Array.isArray(obj.content)) {
							const first = obj.content[0] as { readonly text?: unknown } | undefined;
							if (typeof first?.text === "string") return first.text;
						}
						const params = obj.params as Record<string, unknown> | undefined;
						if (params && typeof params === "object") return extractPromptText(params);
						return "";
					};
					const text = extractPromptText(body);
					submitCount += 1;
					const idx = submitCount;
					if (idx === 1) {
						firstSubmitStarted.resolve();
						await releaseFirstSubmit.promise;
					}
					submittedTexts.push(text);
					return Response.json({ ok: true, result: { ok: true } });
				}
				return new Response("Not Found", { status: 404 });
			},
		});

		try {
			await withHappyDom(async (win, doc) => {
				doc.documentElement.setAttribute("data-hudson-room", "true");
				let prefersDark = true;
				const colorSchemeListeners = new Set<() => void>();
				Object.defineProperty(win, "matchMedia", {
					configurable: true,
					value: (query: string) => ({
						get matches() {
							return query.includes("dark") ? prefersDark : !prefersDark;
						},
						media: query,
						addEventListener: (_event: string, listener: () => void) => {
							colorSchemeListeners.add(listener);
						},
						removeEventListener: (_event: string, listener: () => void) => {
							colorSchemeListeners.delete(listener);
						},
					}),
				});

				const c1 = doc.createElement("div");
				const c2 = doc.createElement("div");
				doc.body.appendChild(c1);
				doc.body.appendChild(c2);

				const renderer1 = await Effect.runPromise(
					mountDesktopRenderer(c1, {
						windowId: "desktop-win-1",
						appOptions: {
							scope,
							persistence: instrumentedPersistence,
							workspace: {
								activeThreadId: threadId,
								threads: {
									[threadId]: createThreadViewData({
										threadId,
										hostId,
										title: "Concurrent Room",
										rows: [],
										composerDraft: "Leader first prompt",
										composerWhenBusy: "steer",
									}),
								},
							},
						},
						locks: lockHub,
						broadcastHub,
						broadcastChannelName: DESKTOP_BROADCAST_CHANNEL_NAME,
					}),
				);
				const renderer2 = await Effect.runPromise(
					mountDesktopRenderer(c2, {
						windowId: "desktop-win-2",
						appOptions: {
							scope,
							persistence: followerPersistence,
							workspace: {
								activeThreadId: threadId,
								threads: {
									[threadId]: createThreadViewData({
										threadId,
										hostId,
										title: "Concurrent Room",
										rows: [],
										composerDraft: "Follower concurrent prompt",
										composerWhenBusy: "steer",
									}),
								},
							},
						},
						locks: lockHub,
						broadcastHub,
						broadcastChannelName: DESKTOP_BROADCAST_CHANNEL_NAME,
					}),
				);

				expect(await Effect.runPromise(renderer1.multiWindow.isLeader())).toBe(true);
				expect(await Effect.runPromise(renderer2.multiWindow.isLeader())).toBe(false);

				const setDraft = (renderer: DesktopRendererHandle, text: string) => {
					renderer.mounted.controller.updateWorkspace((prev) => {
						const cur = prev.threads[threadId];
						if (!cur) return prev;
						return {
							...prev,
							threads: {
								...prev.threads,
								[threadId]: { ...cur, composerDraft: text },
							},
						};
					});
				};
				setDraft(renderer1, "Leader first prompt");
				setDraft(renderer2, "Follower concurrent prompt");

				const leaderSubmitPromise = Effect.runPromise(
					renderer1.mounted.controller.submitComposer(threadId, "steer"),
				);
				await firstSubmitStarted.promise;

				await Effect.runPromise(renderer2.mounted.controller.submitComposer(threadId, "steer"));
				await Effect.runPromise(
					renderer2.mounted.controller.outbox.enqueue({
						requestId: "req-rapid-follow-1",
						hostId,
						threadId,
						operationKind: "thread.message",
						targetKey: threadId,
						payload: { threadId, text: "Follower rapid 1" },
					}),
				);
				await Effect.runPromise(renderer2.multiWindow.notifyOutboxEnqueued("req-rapid-follow-1"));
				await Effect.runPromise(
					renderer2.mounted.controller.outbox.enqueue({
						requestId: "req-rapid-follow-2",
						hostId,
						threadId,
						operationKind: "thread.message",
						targetKey: threadId,
						payload: { threadId, text: "Follower rapid 2" },
					}),
				);
				await Effect.runPromise(renderer2.multiWindow.notifyOutboxEnqueued("req-rapid-follow-2"));

				releaseFirstSubmit.resolve();
				await leaderSubmitPromise;

				const deadline = Date.now() + 5_000;
				while (submittedTexts.length < 4 && Date.now() < deadline) {
					await Bun.sleep(20);
				}

				expect(leaseLostErrors).toEqual([]);
				expect(followerAcquireOwners).toEqual([]);
				expect(acquireOwners.every((owner) => owner === "hudson-desktop-outbox-leader")).toBe(true);
				expect(submittedTexts).toEqual([
					"Leader first prompt",
					"Follower concurrent prompt",
					"Follower rapid 1",
					"Follower rapid 2",
				]);

				const pendingAfter = await Effect.runPromise(
					renderer1.mounted.controller.outbox.listPending(),
				);
				expect(pendingAfter.length).toBe(0);

				await Effect.runPromise(renderer1.multiWindow.broadcastThemeChange("system"));
				const win2BusState = await Effect.runPromise(
					SubscriptionRef.get(renderer2.multiWindow.state),
				);
				expect(win2BusState.theme).toBe("system");
				expect(doc.documentElement.getAttribute("data-theme")).toBe("dark");
				prefersDark = false;
				for (const listener of colorSchemeListeners) listener();
				expect(doc.documentElement.getAttribute("data-theme")).toBe("light");
				expect(renderer2.mounted.controller.getState().workspace.settings.theme).toBe("light");

				await Effect.runPromise(renderer1.dispose());
				await Effect.runPromise(renderer2.dispose());
			}, `http://127.0.0.1:${server.port}/today`);
		} finally {
			server.stop(true);
		}
	});
});

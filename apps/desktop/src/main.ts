import type { PlatformOs } from "@hudson/platform/capabilities";
import type {
	DesktopIpcEventChannel,
	DesktopIpcEventMessage,
	DesktopIpcInvokeChannel,
} from "@hudson/platform/desktop-ipc";
import type { PlatformError } from "@hudson/platform/errors";
import { makePlatformError } from "@hudson/platform/errors";
import type { ReleaseTarget, StandardReleaseChannel } from "@hudson/protocol/release";
import type { TrustedEd25519ReleaseKey } from "@hudson/protocol/release-signing";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import {
	type ArtifactPageStoragePort,
	type ArtifactProtocolService,
	createArtifactProtocolService,
} from "./artifact-protocol.ts";
import type { AttachedArtifactWorldPayload, BrowserNativeViewDriver } from "./browser-view.ts";
import {
	type ApplySignedUpdateWithRollbackInput,
	applySignedUpdateWithRollback,
	auditElectronV1Fuses,
	DESKTOP_V1_FUSE_VERSION,
	DESKTOP_V1_FUSES,
	type DesktopReleaseStorePort,
	type DesktopUpdateApplyResult,
	type DesktopV1FuseAuditResult,
	type DesktopV1FuseName,
	type OfflinePackagedLayoutReport,
	type PackagedAssetProbe,
	verifyOfflinePackagedLayout,
} from "./fuses-and-packaging.ts";
import {
	createDefaultDesktopIpcHandlers,
	createDesktopIpcRouter,
	type DesktopIpcHandler,
	type DesktopIpcRouterService,
	type DesktopIpcSenderFrame,
	type SenderFrameValidationPolicy,
} from "./ipc-router.ts";
import {
	type CreateDaemonSidecarOptions,
	createDaemonSidecarManager,
	createDesktopUtilityConnector,
	type DaemonSidecarProcessPort,
	type DaemonSidecarReattachResult,
	type DaemonSidecarSnapshot,
	type DesktopUtilityConnectorService,
} from "./utility-connector.ts";

export interface ElectronHardenedWebPreferences {
	readonly contextIsolation: true;
	readonly nodeIntegration: false;
	readonly sandbox: true;
	readonly webSecurity: true;
	readonly allowRunningInsecureContent: false;
	readonly webviewTag: false;
	readonly navigateOnDragDrop: false;
}

export const DESKTOP_HARDENED_WEB_PREFERENCES: ElectronHardenedWebPreferences = Object.freeze({
	contextIsolation: true,
	nodeIntegration: false,
	sandbox: true,
	webSecurity: true,
	allowRunningInsecureContent: false,
	webviewTag: false,
	navigateOnDragDrop: false,
});

export interface DesktopWindowRecord {
	readonly windowId: string;
	readonly route: string;
	readonly focused: boolean;
	readonly fullscreen: boolean;
	readonly sidebarOpen: boolean;
	readonly webPreferences: ElectronHardenedWebPreferences;
	readonly createdAtMs: number;
}

export interface DesktopQuitPreferences {
	readonly confirmQuit: boolean;
	readonly keepInMenuBar: boolean;
}

export interface DesktopMainCoordinatorOptions {
	readonly os: PlatformOs;
	readonly target: ReleaseTarget;
	readonly version: string;
	readonly channel: StandardReleaseChannel;
	readonly resourcesDir: string;
	readonly senderPolicy?: SenderFrameValidationPolicy;
	readonly daemon?: DaemonSidecarProcessPort;
	readonly daemonOptions?: Omit<CreateDaemonSidecarOptions, "hostId" | "version">;
	readonly hostId?: string;
	readonly releaseStore?: DesktopReleaseStorePort;
	readonly trustedUpdateKeys?: readonly TrustedEd25519ReleaseKey[];
	readonly observedFuses?: Partial<Record<DesktopV1FuseName, boolean>>;
	readonly assetProbe?: PackagedAssetProbe;
	readonly customHandlers?: Partial<Record<DesktopIpcInvokeChannel, DesktopIpcHandler>>;
	readonly artifactProtocol?: ArtifactProtocolService | undefined;
	readonly pageStorage?: ArtifactPageStoragePort | undefined;
	readonly browserDriver?: BrowserNativeViewDriver | undefined;
	readonly onAttachArtifact?:
		| ((artifact: AttachedArtifactWorldPayload) => Promise<void> | void)
		| undefined;
	readonly initialQuitPreferences?: DesktopQuitPreferences;
	readonly onQuitPreferencesChange?: (prefs: DesktopQuitPreferences) => void;
	readonly acquireSingleInstanceLock?: () => boolean;
	readonly firstRun?: () => Effect.Effect<DesktopFirstRun | undefined, PlatformError>;
	readonly windows?: DesktopWindowPort;
	readonly onEvent?: (message: DesktopIpcEventMessage, windowId?: string) => Effect.Effect<void>;
}

export interface DesktopWindowPort {
	readonly open: (route: string) => string;
	readonly close: (windowId: string) => void;
}

export interface DesktopFirstRun {
	readonly accountId: string;
	readonly chiefThreadId: string;
	readonly signedIn: boolean;
}

export interface DesktopMainCoordinatorService {
	readonly router: DesktopIpcRouterService;
	readonly connector: DesktopUtilityConnectorService;
	readonly artifactProtocol: ArtifactProtocolService;
	readonly singleInstanceAcquired: boolean;
	readonly start: () => Effect.Effect<
		{
			readonly daemon: DaemonSidecarSnapshot;
			readonly primaryWindow: DesktopWindowRecord;
			readonly fusesAudit: DesktopV1FuseAuditResult;
			readonly firstRun?: DesktopFirstRun;
		},
		PlatformError
	>;
	readonly openWindow: (route?: string) => Effect.Effect<DesktopWindowRecord>;
	readonly closeWindow: (windowId: string) => Effect.Effect<boolean>;
	readonly setWindowFullscreen: (
		windowId: string,
		fullscreen: boolean,
	) => Effect.Effect<boolean, PlatformError>;
	readonly listWindows: () => Effect.Effect<readonly DesktopWindowRecord[]>;
	readonly handleSecondInstance: (deepLinkUrl?: string) => Effect.Effect<void, PlatformError>;
	readonly quitPreferences: () => Effect.Effect<DesktopQuitPreferences>;
	readonly quitGuiKeepingDaemonAlive: () => Effect.Effect<{
		readonly guiRunning: false;
		readonly closedWindowCount: number;
		readonly daemon: DaemonSidecarSnapshot;
	}>;
	readonly relaunchGui: (route?: string) => Effect.Effect<
		{
			readonly guiRunning: true;
			readonly window: DesktopWindowRecord;
			readonly reattach: DaemonSidecarReattachResult;
		},
		PlatformError
	>;
	readonly isGuiRunning: () => Effect.Effect<boolean>;
	readonly auditFuses: () => DesktopV1FuseAuditResult;
	readonly verifyPackagedLayout: (
		env?: Readonly<Record<string, string | undefined>>,
	) => OfflinePackagedLayoutReport;
	readonly applyUpdate: (input: {
		readonly manifest: unknown;
		readonly signature: Uint8Array | string;
		readonly bundleBytes: Uint8Array;
		readonly trustedPublicKeys?: readonly TrustedEd25519ReleaseKey[];
		readonly healthCheck?: ApplySignedUpdateWithRollbackInput["healthCheck"];
	}) => Effect.Effect<DesktopUpdateApplyResult, PlatformError>;
	readonly emitEvent: (
		channel: DesktopIpcEventChannel,
		payload: unknown,
		targetWindowId?: string,
	) => Effect.Effect<void, PlatformError>;
	readonly invokeFromFrame: <TResult = unknown>(
		channel: string,
		payload: unknown,
		frame: DesktopIpcSenderFrame,
	) => Effect.Effect<TResult, PlatformError>;
	readonly dispose: () => Effect.Effect<void>;
}

export class DesktopMainCoordinator extends Context.Service<
	DesktopMainCoordinator,
	DesktopMainCoordinatorService
>()("@hudson/desktop/DesktopMainCoordinator") {}

export function createDesktopMainCoordinator(
	options: DesktopMainCoordinatorOptions,
): Effect.Effect<DesktopMainCoordinatorService> {
	return Effect.gen(function* () {
		const singleInstanceAcquired = options.acquireSingleInstanceLock?.() ?? true;
		const serviceAvailable = options.os !== "windows";
		const daemon =
			options.daemon ??
			(yield* createDaemonSidecarManager({
				hostId: options.hostId ?? "host_local",
				version: options.version,
				...options.daemonOptions,
			}));
		const connector = yield* createDesktopUtilityConnector({ daemon });

		const windowsRef = yield* Ref.make<readonly DesktopWindowRecord[]>([]);
		const guiRunningRef = yield* Ref.make<boolean>(false);
		const quitPrefsRef = yield* Ref.make<DesktopQuitPreferences>(
			options.initialQuitPreferences ?? {
				confirmQuit: true,
				keepInMenuBar: true,
			},
		);
		const nextWinSeqRef = yield* Ref.make<number>(0);

		const openWindow = (route = "/today"): Effect.Effect<DesktopWindowRecord> =>
			Effect.gen(function* () {
				const seq = yield* Ref.updateAndGet(nextWinSeqRef, (n) => n + 1);
				const now = yield* Clock.currentTimeMillis;
				const record: DesktopWindowRecord = {
					windowId: options.windows?.open(route) ?? `desktop-win-${seq}`,
					route,
					focused: true,
					fullscreen: false,
					sidebarOpen: true,
					webPreferences: DESKTOP_HARDENED_WEB_PREFERENCES,
					createdAtMs: now,
				};
				yield* Ref.update(windowsRef, (prev) => [
					...prev.map((w) => ({ ...w, focused: false })),
					record,
				]);
				yield* Ref.set(guiRunningRef, true);
				return record;
			});

		const artifactProtocol =
			options.artifactProtocol ??
			(yield* createArtifactProtocolService({
				...(options.pageStorage !== undefined ? { storage: options.pageStorage } : {}),
			}));

		const defaultHandlers = createDefaultDesktopIpcHandlers({
			version: options.version,
			channel: options.channel,
			os: options.os,
			daemon,
			artifactProtocol,
			...(options.browserDriver !== undefined ? { browserDriver: options.browserDriver } : {}),
			...(options.onAttachArtifact !== undefined
				? { onAttachArtifact: options.onAttachArtifact }
				: {}),
			onQuitPreferencesChange: (prefs) => {
				Effect.runSync(Ref.set(quitPrefsRef, prefs));
				options.onQuitPreferencesChange?.(prefs);
			},
			onConnectorOpen: (request) => connector.openPort(request).pipe(Effect.asVoid),
			onConnectorNetwork: (payload) =>
				connector.sendControlToUtility({ kind: "hub:network", payload }),
			onWindowOpen: (route) => openWindow(route).pipe(Effect.asVoid),
		});

		const mergedHandlers: Partial<Record<DesktopIpcInvokeChannel, DesktopIpcHandler>> = {
			...defaultHandlers,
			...options.customHandlers,
		};

		const router = yield* createDesktopIpcRouter({
			os: options.os,
			serviceAvailable,
			senderPolicy: options.senderPolicy ?? {
				appOrigin: "hudson://app/",
				allowedOrigins: ["hudson-beta://app/", "hudson-dev://app/", "http://127.0.0.1:5173/"],
				allowFileProtocol: false,
			},
			handlers: mergedHandlers,
			...(options.onEvent !== undefined ? { onEventEmitted: options.onEvent } : {}),
		});

		const auditFuses = (): DesktopV1FuseAuditResult =>
			auditElectronV1Fuses(options.observedFuses ?? DESKTOP_V1_FUSES, DESKTOP_V1_FUSE_VERSION);

		return {
			router,
			connector,
			artifactProtocol,
			singleInstanceAcquired,

			start: () =>
				Effect.gen(function* () {
					const daemonSnap = yield* connector.start();
					const firstRun = options.firstRun ? yield* options.firstRun() : undefined;
					const primaryWindow = yield* openWindow(
						firstRun?.signedIn === false ? "/today" : "/needs-you",
					);
					const fusesAudit = auditFuses();
					return {
						daemon: daemonSnap,
						primaryWindow,
						fusesAudit,
						...(firstRun !== undefined ? { firstRun } : {}),
					};
				}),

			openWindow,

			closeWindow: (windowId) =>
				Ref.modify(windowsRef, (prev) => {
					options.windows?.close(windowId);
					const next = prev.filter((w) => w.windowId !== windowId);
					return [next.length !== prev.length, next] as const;
				}),

			setWindowFullscreen: (windowId, fullscreen) =>
				Effect.gen(function* () {
					const updated = yield* Ref.modify(windowsRef, (prev) => {
						let found = false;
						const next = prev.map((w) => {
							if (w.windowId !== windowId) return w;
							found = true;
							return { ...w, fullscreen };
						});
						return [found, next] as const;
					});
					if (updated) {
						yield* router.emitEvent("hudson:window:fullscreen", fullscreen, windowId);
					}
					return updated;
				}),

			listWindows: () => Ref.get(windowsRef),

			handleSecondInstance: (deepLinkUrl) =>
				Effect.gen(function* () {
					const windows = yield* Ref.get(windowsRef);
					if (windows.length === 0) {
						yield* openWindow("/needs-you");
					}
					if (deepLinkUrl !== undefined && deepLinkUrl.length > 0) {
						yield* router.emitEvent("hudson:auth:link", deepLinkUrl);
					}
				}),

			quitPreferences: () => Ref.get(quitPrefsRef),

			quitGuiKeepingDaemonAlive: () =>
				// invariant(BP06/Ring6A): Electron GUI quit closes windows and detaches ports while leaving the Bun host daemon and active agent turns running.
				Effect.gen(function* () {
					const windows = yield* Ref.get(windowsRef);
					yield* Ref.set(windowsRef, []);
					yield* Ref.set(guiRunningRef, false);
					const daemonSnap = yield* connector.detachForGuiQuit();
					return {
						guiRunning: false as const,
						closedWindowCount: windows.length,
						daemon: daemonSnap,
					};
				}),

			relaunchGui: (route = "/today") =>
				Effect.gen(function* () {
					const window = yield* openWindow(route);
					const reattach = yield* connector.relaunchAndReattach();
					yield* router.emitEvent("hudson:connector:ready", undefined, window.windowId);
					return {
						guiRunning: true as const,
						window,
						reattach,
					};
				}),

			isGuiRunning: () => Ref.get(guiRunningRef),

			auditFuses,

			verifyPackagedLayout: (env) =>
				verifyOfflinePackagedLayout({
					resourcesDir: options.resourcesDir,
					target: options.target,
					...(env !== undefined ? { env } : {}),
					...(options.assetProbe !== undefined ? { probe: options.assetProbe } : {}),
				}),

			applyUpdate: (input) =>
				Effect.gen(function* () {
					if (options.releaseStore === undefined) {
						return yield* Effect.fail(
							makePlatformError(
								"unavailable",
								"DesktopMainCoordinator requires a releaseStore to apply signed updates.",
								{ channel: "hudson:updates:install" },
							),
						);
					}
					const trustedPublicKeys = input.trustedPublicKeys ?? options.trustedUpdateKeys ?? [];
					const result = yield* applySignedUpdateWithRollback({
						store: options.releaseStore,
						manifest: input.manifest,
						signature: input.signature,
						trustedPublicKeys,
						expectedChannel: options.channel,
						target: options.target,
						bundleBytes: input.bundleBytes,
						...(input.healthCheck !== undefined ? { healthCheck: input.healthCheck } : {}),
					});
					yield* router.emitEvent("hudson:updates:changed", {
						outcome: result.outcome,
						activeVersion: result.activeVersion,
						candidateVersion: result.candidateVersion,
					});
					return result;
				}),

			emitEvent: (channel, payload, targetWindowId) =>
				router.emitEvent(channel, payload, targetWindowId).pipe(Effect.asVoid),

			invokeFromFrame: (channel, payload, frame) => router.invoke(channel, payload, frame),

			dispose: () =>
				Effect.gen(function* () {
					yield* Ref.set(windowsRef, []);
					yield* Ref.set(guiRunningRef, false);
					yield* connector.dispose();
					yield* router.dispose();
				}),
		};
	});
}

export function DesktopMainCoordinatorLive(
	options: DesktopMainCoordinatorOptions,
): Layer.Layer<DesktopMainCoordinator> {
	return Layer.effect(DesktopMainCoordinator, createDesktopMainCoordinator(options));
}

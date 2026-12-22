import {
	type AppPersistenceMode,
	type AppWorkspaceData,
	bindOwnerRoom,
	followSspStreamingThread,
	type HudsonAppController,
	type MountedHudsonApp,
	mountHudsonApp,
	ownerRoomOptions,
} from "@hudson/app";
import type { AccountScopeKey, ClientPersistenceService, SspSession } from "@hudson/client";
import type {
	MobileColdStartEvent,
	MobileRemoteVerifiedAnswerEvent,
	PlatformError,
} from "@hudson/platform";
import { openOwnerRoom } from "@hudson/platform/owner-room";
import { base64UrlDecode } from "@hudson/protocol/encoding";
import {
	accountIdFromGenesis,
	membershipEntryHash,
	verifyMembershipChainEffect,
} from "@hudson/protocol/trust";
import { getOverlayBackCoordinator, type ThemeMode } from "@hudson/ui";
import type { HostViewportFacts } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { linkEnrolledHosts, readNativeDevice } from "./device-session.ts";
import { createMobileDictationController, type MobileDictationController } from "./dictation.ts";

type NativeDevice = NonNullable<Effect.Success<ReturnType<typeof readNativeDevice>>>;

import {
	registerMobileCompactDock,
	resolveDirectLanCandidates,
	triggerForegroundResumeRace,
} from "./dock.ts";
import { createFocusModeController, type FocusModeController } from "./focus-mode.ts";
import { type MobileHubDirectoryOptions, watchHubDirectory } from "./hub-directory.ts";
import {
	type CapacitorListenerHandle,
	type CapacitorPluginsContainer,
	createIosMobileBridge,
	type IosMobileBridge,
	type IosSharedCaptureItem,
} from "./ios-bridge.ts";
import { parsePairingDeepLink } from "./pairing-wizard.ts";
import {
	createPrWorkbenchController,
	type PrWorkbenchController,
	type PrWorkbenchTransport,
} from "./pr-workbench.ts";
import { createSampleHostSession, type SampleHostSession } from "./sample-host.ts";
import {
	applyMobileViewportCssVars,
	clampNonNegative,
	readMobileViewportFacts,
} from "./viewport.ts";

interface MobileSafeAreaInsets {
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
	readonly left: number;
}

interface MobileRoutedEvent {
	readonly event: MobileColdStartEvent;
	readonly routeHref: string;
}

type MobileNativeBackResult =
	| { readonly handled: "overlay"; readonly overlayId: string }
	| { readonly handled: "compact_panel" }
	| { readonly handled: "history_back"; readonly href: string }
	| { readonly handled: "none" };

export const MOBILE_ROUTE_HOOKS = {
	inbox: "/needs-you",
	brief: "/today",
	projects: "/projects",
	prs: "/prs",
	pair: "/pair",
	demo: "/today?demo=1",
} as const;

interface BootMobileAppOptions {
	readonly container?: HTMLElement;
	readonly rootDocument?: Document;
	readonly initialHref?: string;
	readonly theme?: ThemeMode;
	readonly scope?: AccountScopeKey;
	readonly workspace?: Partial<AppWorkspaceData>;
	readonly persistence?: ClientPersistenceService;
	readonly persistenceMode?: AppPersistenceMode;
	readonly viewportFacts?: Partial<HostViewportFacts>;
	readonly plugins?: CapacitorPluginsContainer;
	readonly mobileBridge?: IosMobileBridge;
	readonly autoDrainColdStart?: boolean;
	readonly directory?: MobileHubDirectoryOptions;
	readonly cachedLanAddresses?: readonly string[];
	readonly hubEndpoints?: readonly string[];
	readonly prTransport?: PrWorkbenchTransport;
	readonly onForegroundResume?: (winner: "ping" | "dial") => void;
	readonly onSharedCapture?: (capture: IosSharedCaptureItem) => void;
	readonly onVerifiedAnswer?: (event: MobileRemoteVerifiedAnswerEvent) => void;
	readonly onColdStartEvent?: (routed: MobileRoutedEvent) => void;
}

interface MountedMobileApp {
	readonly app: MountedHudsonApp;
	readonly bridge: IosMobileBridge;
	readonly dictation: MobileDictationController;
	readonly prWorkbench: PrWorkbenchController;
	readonly focusMode: FocusModeController;
	readonly mobileRoutes: typeof MOBILE_ROUTE_HOOKS;
	readonly drainColdStartEvents: () => Effect.Effect<readonly MobileRoutedEvent[], PlatformError>;
	readonly routeColdStartEvent: (event: MobileColdStartEvent) => Effect.Effect<MobileRoutedEvent>;
	readonly getSharedCaptures: () => Effect.Effect<readonly IosSharedCaptureItem[]>;
	readonly getRoutedEvents: () => Effect.Effect<readonly MobileRoutedEvent[]>;
	readonly getSampleHost: () => SampleHostSession | null;
	readonly exitDemoMode: () => void;
	readonly getColdStartCandidates: () => readonly string[];
	readonly updateKeyboardInset: (keyboardInsetPx: number) => Effect.Effect<void>;
	readonly updateSafeAreaInsets: (insets: Partial<MobileSafeAreaInsets>) => Effect.Effect<void>;
	readonly handleNativeBack: () => Effect.Effect<MobileNativeBackResult>;
	readonly dispose: () => Effect.Effect<void>;
}

function resolveDeepLinkHref(deepLinkUrl: string, fallbackThreadId?: string): string {
	try {
		const parsed = new URL(deepLinkUrl);
		if (parsed.protocol !== "hudson:") {
			return "/today";
		}
		const host = parsed.hostname.toLowerCase();
		const pathSegments = parsed.pathname
			.replace(/^\/+/u, "")
			.split("/")
			.filter((segment) => segment.length > 0);
		const interaction = parsed.searchParams.get("i")?.trim();
		const item = parsed.searchParams.get("item")?.trim();

		if (host === "thread" || host === "t") {
			const threadId = pathSegments[0] ?? fallbackThreadId;
			if (threadId !== undefined && threadId.length > 0) {
				const query =
					interaction !== undefined && interaction.length > 0
						? `?i=${encodeURIComponent(interaction)}`
						: "";
				return `/t/${encodeURIComponent(threadId)}${query}`;
			}
			return "/today";
		}
		if (host === "needs-you") {
			return item !== undefined && item.length > 0
				? `/needs-you?item=${encodeURIComponent(item)}`
				: "/needs-you";
		}
		if (host === "chief") {
			return "/chief";
		}
		if (host === "today") {
			return "/today";
		}
		if (host === "projects" || host === "p") {
			const projectId = pathSegments[0];
			return projectId !== undefined && projectId.length > 0
				? `/p/${encodeURIComponent(projectId)}`
				: "/projects";
		}
		if (host === "hosts") {
			const hostId = pathSegments[0];
			return hostId !== undefined && hostId.length > 0
				? `/hosts/${encodeURIComponent(hostId)}`
				: "/hosts";
		}
		if (host === "settings") {
			const screen = pathSegments[0];
			return screen !== undefined && screen.length > 0
				? `/settings/${encodeURIComponent(screen)}`
				: "/settings/general";
		}
		if (host === "pair") {
			return parsePairingDeepLink(deepLinkUrl).kind === "demo"
				? MOBILE_ROUTE_HOOKS.demo
				: MOBILE_ROUTE_HOOKS.pair;
		}
	} catch {}
	if (
		fallbackThreadId !== undefined &&
		fallbackThreadId.length > 0 &&
		fallbackThreadId !== "deep_link"
	) {
		return `/t/${encodeURIComponent(fallbackThreadId)}`;
	}
	return "/today";
}

function extractVerifiedAnswerItem(plaintext: string): string | undefined {
	try {
		const parsed = JSON.parse(plaintext) as Readonly<Record<string, unknown>>;
		if (typeof parsed.req === "string" && parsed.req.trim().length > 0) {
			return parsed.req.trim();
		}
		if (typeof parsed.id === "string" && parsed.id.trim().length > 0) {
			return parsed.id.trim();
		}
	} catch {}
	return undefined;
}

export function resolveMobileColdStartRoute(event: MobileColdStartEvent): string {
	switch (event.kind) {
		case "remote_open":
			return resolveDeepLinkHref(event.deepLinkUrl, event.threadId);
		case "local_open":
			// invariant(BP05-2.3/B1): shared captures navigate to clean /chief without leaking capture text into history.state or URL query params.
			if (event.action === "shared_capture") {
				return "/chief";
			}
			return event.requestId.trim().length > 0
				? `/needs-you?item=${encodeURIComponent(event.requestId)}`
				: "/needs-you";
		case "remote_verified_answer": {
			const itemId =
				extractVerifiedAnswerItem(event.verifiedNotice.plaintext) ?? event.notificationId;
			return itemId.trim().length > 0
				? `/needs-you?item=${encodeURIComponent(itemId)}`
				: "/needs-you";
		}
	}
}

function eventDedupeKey(event: MobileColdStartEvent): string {
	switch (event.kind) {
		case "local_open":
			return `local:${event.action}:${event.notificationId}:${event.requestId}`;
		case "remote_open":
			return `remote:${event.notificationId}:${event.deepLinkUrl}`;
		case "remote_verified_answer":
			return `verified:${event.notificationId}:${event.action}`;
	}
}

const MembershipLogSchema = Schema.Struct({ entries: Schema.Array(Schema.Unknown) });

function bindNativeMobileStreaming(
	native: NativeDevice,
	controller: HudsonAppController,
	mobileScope: Scope.Scope,
): Effect.Effect<void> {
	return Effect.gen(function* () {
		const hostKeys = new Map<string, Uint8Array>();
		const sessions = new Map<string, SspSession>();
		const pending = new Map<string, Promise<SspSession | undefined>>();

		const resolveSession = (hostId: string): Promise<SspSession | undefined> => {
			const cached = sessions.get(hostId);
			if (cached !== undefined) return Promise.resolve(cached);
			const inflight = pending.get(hostId);
			if (inflight !== undefined) return inflight;
			const p = Effect.runPromise(
				Effect.gen(function* () {
					if (!hostKeys.has(hostId)) {
						const raw = yield* native.access.membershipLog().pipe(Effect.orElseSucceed(() => null));
						const log = Schema.decodeUnknownOption(MembershipLogSchema)(raw);
						const genesis = log._tag === "Some" ? log.value.entries[0] : undefined;
						if (
							log._tag === "Some" &&
							genesis !== undefined &&
							accountIdFromGenesis(genesis) === native.account
						) {
							const verified = yield* verifyMembershipChainEffect(
								membershipEntryHash(genesis),
								log.value.entries,
							).pipe(Effect.orElseSucceed(() => null));
							if (verified) {
								for (const entry of verified.principals.values()) {
									if (
										entry.revoked === undefined &&
										entry.record.kind === "host" &&
										entry.record.hostId
									) {
										hostKeys.set(entry.record.hostId, base64UrlDecode(entry.record.nx));
									}
								}
							}
						}
					}
					const key = hostKeys.get(hostId);
					if (key === undefined) return undefined;
					const session = yield* native
						.connectHostSession(hostId, key)
						.pipe(Effect.provideService(Scope.Scope, mobileScope));
					sessions.set(hostId, session);
					return session;
				}).pipe(Effect.orElseSucceed(() => undefined)),
			).finally(() => pending.delete(hostId));
			pending.set(hostId, p);
			return p;
		};

		let activeKey: string | null = null;
		let activeFiber: Fiber.Fiber<unknown, unknown> | undefined;
		const stopActive = () => {
			if (activeFiber !== undefined) Effect.runFork(Fiber.interrupt(activeFiber));
			activeFiber = undefined;
		};

		const syncActiveThread = () => {
			const ws = controller.getState().workspace;
			const threadId = ws.activeThreadId;
			const summary = threadId ? ws.directory.threads.get(threadId) : undefined;
			const hostId = summary?.hostId;
			if (!threadId || !hostId) {
				activeKey = null;
				stopActive();
				return;
			}
			const initialConversationId =
				summary.activeConversation ?? ws.threads[threadId]?.conversationId ?? "1";
			const initialHead = summary.head ?? 0;
			const nextKey = `${threadId}\0${hostId}\0${initialConversationId}`;
			if (nextKey === activeKey) return;
			activeKey = nextKey;
			stopActive();
			activeFiber = Effect.runSync(
				Effect.gen(function* () {
					const session = yield* Effect.promise(() => resolveSession(hostId));
					if (session !== undefined) {
						yield* followSspStreamingThread({
							session,
							controller,
							threadId,
							initialConversationId,
							initialHead,
							scope: mobileScope,
						});
					}
				}).pipe(Effect.ignore, Effect.forkIn(mobileScope)),
			);
		};

		const unsubscribe = controller.subscribe(syncActiveThread);
		yield* Scope.addFinalizer(
			mobileScope,
			Effect.sync(() => {
				unsubscribe();
				stopActive();
			}),
		);
		syncActiveThread();
	});
}

export function bootMobileApp(
	options: BootMobileAppOptions = {},
): Effect.Effect<MountedMobileApp, PlatformError> {
	return Effect.gen(function* () {
		registerMobileCompactDock();
		let sampleHost: SampleHostSession | null =
			options.initialHref?.includes("demo") === true ? createSampleHostSession() : null;
		const prWorkbench = createPrWorkbenchController({
			fetchDashboard: async (params) => {
				if (sampleHost !== null) return sampleHost.getPrDashboard();
				if (options.prTransport) return options.prTransport.fetchDashboard(params);
				return {
					fetchedAtMs: Date.now(),
					readyCount: 0,
					blockedCount: 0,
					inFlightCount: 0,
					openThreadCount: 0,
					truncated: false,
					moreHistory: false,
					prs: [],
					history: [],
				};
			},
			fetchCheckLog: async (params) => {
				if (sampleHost !== null) {
					return sampleHost.getPrCheckLog(params.prUrl, params.checkName, params.query);
				}
				return options.prTransport ? options.prTransport.fetchCheckLog(params) : null;
			},
			mergePr: async (params) => {
				if (sampleHost !== null) return sampleHost.mergePr(params);
				if (options.prTransport) return options.prTransport.mergePr(params);
				return {
					prUrl: params.prUrl,
					status: "blocked",
					method: params.method,
					message: "PR workbench transport unavailable offline",
					checkedAtMs: params.lastCheckedAtMs,
				};
			},
		});
		const focusMode = createFocusModeController();
		if (sampleHost !== null) {
			yield* Effect.promise(() => prWorkbench.refresh());
		}
		const doc = options.rootDocument ?? options.container?.ownerDocument ?? globalThis.document;
		if (doc === undefined || doc === null) {
			return yield* Effect.die(new Error("bootMobileApp requires a DOM document."));
		}
		const container = options.container ?? doc.getElementById("root");
		if (container === null) {
			return yield* Effect.die(
				new Error("bootMobileApp requires a container element or #root node."),
			);
		}
		const win =
			doc.defaultView ?? (typeof globalThis.window !== "undefined" ? globalThis.window : null);
		const mobileScope = yield* Scope.make();

		const bridge =
			options.mobileBridge ??
			(yield* createIosMobileBridge({
				...(options.plugins !== undefined ? { plugins: options.plugins } : {}),
			}).pipe(Effect.provideService(Scope.Scope, mobileScope)));

		const initialViewport = readMobileViewportFacts(win, options.viewportFacts);
		applyMobileViewportCssVars(doc, container, initialViewport);

		const room =
			win && doc.documentElement.hasAttribute("data-hudson-room")
				? yield* Effect.promise(() => openOwnerRoom(win))
				: undefined;
		const native =
			options.directory === undefined && room === undefined
				? yield* readNativeDevice(bridge).pipe(Effect.orElseSucceed(() => undefined))
				: undefined;
		const directory = options.directory ?? native?.directory;
		const mounted = yield* mountHudsonApp(container, {
			initialHref: options.initialHref ?? "/today",
			desktopSettingsModal: false,
			sidebarOpen: false,
			viewportFacts: initialViewport,
			rootDocument: doc,
			...(options.theme !== undefined ? { theme: options.theme } : {}),
			...(options.scope !== undefined ? { scope: options.scope } : {}),
			...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
			...(options.persistence !== undefined ? { persistence: options.persistence } : {}),
			...(options.persistenceMode !== undefined
				? { persistenceMode: options.persistenceMode }
				: {}),
			...(directory !== undefined ? { enrolled: true } : {}),
			...(native !== undefined ? { accountMail: native.accountMail } : {}),
			...ownerRoomOptions(room, options.workspace),
			...(room && win ? { initialHref: win.location.pathname } : {}),
		});
		const releaseRoom =
			room && win ? yield* bindOwnerRoom(win, doc, mounted, room, mobileScope) : undefined;

		if (native) {
			yield* linkEnrolledHosts(native, (item) =>
				mounted.controller.updateWorkspace((prev) => ({
					...prev,
					hosts: [
						...prev.hosts.filter((existing) => existing.host.hostId !== item.host.hostId),
						item,
					],
					reachByHost: new Map(prev.reachByHost).set(item.host.hostId, item.reach),
				})),
			).pipe(Effect.provideService(Scope.Scope, mobileScope), Effect.forkIn(mobileScope));
			yield* bindNativeMobileStreaming(native, mounted.controller, mobileScope);
		}

		if (directory)
			yield* Stream.runForEach(watchHubDirectory(directory), (listing) =>
				Effect.sync(() =>
					mounted.controller.updateWorkspace((prev) => ({
						...prev,
						directory: {
							...prev.directory,
							seq: prev.directory.seq + 1,
							threads: new Map(listing.threads.map((thread) => [thread.threadId, thread])),
						},
					})),
				),
			).pipe(Effect.forkIn(mobileScope));

		const sharedCapturesRef = yield* Ref.make<readonly IosSharedCaptureItem[]>([]);
		const routedEventsRef = yield* Ref.make<readonly MobileRoutedEvent[]>([]);
		const handledKeys = new Set<string>();

		const routeColdStartEvent = (event: MobileColdStartEvent): Effect.Effect<MobileRoutedEvent> =>
			Effect.gen(function* () {
				const resolved = resolveMobileColdStartRoute(event);
				if (resolved === MOBILE_ROUTE_HOOKS.demo && sampleHost === null) {
					sampleHost = createSampleHostSession();
					yield* Effect.promise(() => prWorkbench.refresh());
				}
				const routeHref =
					event.kind === "local_open" &&
					event.action === "shared_capture" &&
					room !== undefined &&
					!room.info.executive
						? `/t/${encodeURIComponent(room.info.threadId)}`
						: resolved;
				const key = eventDedupeKey(event);
				if (handledKeys.has(key)) {
					return { event, routeHref };
				}
				handledKeys.add(key);

				if (event.kind === "local_open" && event.action === "shared_capture") {
					const capture: IosSharedCaptureItem = {
						id: event.notificationId,
						text: event.reply ?? "",
					};
					yield* Ref.update(sharedCapturesRef, (items) => [...items, capture]);
					if (capture.text.trim().length > 0) {
						mounted.controller.updateWorkspace((prev) => {
							const targetId = room?.info.threadId ?? prev.activeThreadId;
							const target = targetId ? prev.threads[targetId] : undefined;
							if (!targetId || !target) return prev;
							const nextDraft =
								target.composerDraft.trim().length > 0
									? `${target.composerDraft.trimEnd()}\n${capture.text}`
									: capture.text;
							return {
								...prev,
								threads: {
									...prev.threads,
									[targetId]: { ...target, composerDraft: nextDraft },
								},
							};
						});
					}
					options.onSharedCapture?.(capture);
					yield* bridge.acknowledgeSharedCapture(capture.id).pipe(Effect.ignore);
				} else if (event.kind === "remote_verified_answer") {
					options.onVerifiedAnswer?.(event);
				}

				yield* mounted.controller.navigate(routeHref);
				const routed: MobileRoutedEvent = { event, routeHref };
				yield* Ref.update(routedEventsRef, (items) => [...items, routed]);
				options.onColdStartEvent?.(routed);
				return routed;
			});

		const drainColdStartEvents = (): Effect.Effect<readonly MobileRoutedEvent[], PlatformError> =>
			Effect.gen(function* () {
				const drained = yield* bridge.drainColdStartEvents();
				const routed: MobileRoutedEvent[] = [];
				for (const event of drained) {
					routed.push(yield* routeColdStartEvent(event));
				}
				return routed;
			});

		const updateKeyboardInset = (keyboardInsetPx: number): Effect.Effect<void> =>
			Effect.gen(function* () {
				const clamped = clampNonNegative(keyboardInsetPx);
				const nextLayout = yield* mounted.controller.setViewport({ keyboardInsetPx: clamped });
				applyMobileViewportCssVars(doc, container, nextLayout.facts);
			});

		const updateSafeAreaInsets = (insets: Partial<MobileSafeAreaInsets>): Effect.Effect<void> =>
			Effect.gen(function* () {
				const patch: Partial<HostViewportFacts> = {
					...(insets.top !== undefined ? { safeAreaTopPx: clampNonNegative(insets.top) } : {}),
					...(insets.right !== undefined
						? { safeAreaRightPx: clampNonNegative(insets.right) }
						: {}),
					...(insets.bottom !== undefined
						? { safeAreaBottomPx: clampNonNegative(insets.bottom) }
						: {}),
					...(insets.left !== undefined ? { safeAreaLeftPx: clampNonNegative(insets.left) } : {}),
				};
				const nextLayout = yield* mounted.controller.setViewport(patch);
				applyMobileViewportCssVars(doc, container, nextLayout.facts);
			});

		const handleNativeBack = (): Effect.Effect<MobileNativeBackResult> =>
			Effect.gen(function* () {
				const coordinator = getOverlayBackCoordinator(doc);
				let consumedId = coordinator.consumeBack("close-watcher");
				if (consumedId === null && mounted.controller.getState().history.compactPanelOpen) {
					yield* Effect.yieldNow;
					consumedId = coordinator.consumeBack("close-watcher");
				}
				if (consumedId !== null) {
					if (mounted.controller.getState().history.compactPanelOpen) {
						yield* mounted.controller.closeCompactPanel();
					}
					return { handled: "overlay", overlayId: consumedId } as const;
				}
				if (mounted.controller.getState().history.compactPanelOpen) {
					yield* mounted.controller.closeCompactPanel();
					return { handled: "compact_panel" } as const;
				}
				if (mounted.controller.getState().history.index > 0) {
					const next = yield* mounted.controller.back();
					return { handled: "history_back", href: next.current.href } as const;
				}
				return { handled: "none" } as const;
			});

		yield* bridge.registerColdStartListeners();

		yield* Stream.runForEach(bridge.coldStartEvents, (event) =>
			routeColdStartEvent(event).pipe(Effect.asVoid),
		).pipe(Effect.forkIn(mobileScope));

		yield* Effect.acquireRelease(
			Effect.sync(() => {
				const cleanups: Array<() => void> = [];
				const pluginContainer =
					options.plugins ??
					(win as { readonly Capacitor?: { readonly Plugins?: CapacitorPluginsContainer } } | null)
						?.Capacitor?.Plugins;

				const bindPluginListener = (
					plugin:
						| {
								readonly addListener?: (
									eventName: string,
									listener: (payload: unknown) => void,
								) => CapacitorListenerHandle | Promise<CapacitorListenerHandle>;
						  }
						| undefined,
					eventName: string,
					handler: (payload: unknown) => void,
				) => {
					if (typeof plugin?.addListener !== "function") return;
					const handle = plugin.addListener(eventName, handler);
					cleanups.push(() => {
						void Promise.resolve(handle)
							.then((resolved) => resolved?.remove?.())
							.catch(() => {});
					});
				};

				bindPluginListener(pluginContainer?.Keyboard, "keyboardWillShow", (payload) => {
					const height =
						typeof payload === "object" &&
						payload !== null &&
						"keyboardHeight" in payload &&
						typeof (payload as { readonly keyboardHeight?: unknown }).keyboardHeight === "number"
							? (payload as { readonly keyboardHeight: number }).keyboardHeight
							: 0;
					Effect.runFork(updateKeyboardInset(height));
				});

				bindPluginListener(pluginContainer?.Keyboard, "keyboardWillHide", () => {
					Effect.runFork(updateKeyboardInset(0));
				});

				bindPluginListener(pluginContainer?.App, "backButton", () => {
					Effect.runFork(handleNativeBack());
				});

				bindPluginListener(pluginContainer?.App, "appStateChange", (payload) =>
					triggerForegroundResumeRace(
						payload,
						sampleHost !== null,
						native !== undefined,
						options.cachedLanAddresses ?? [],
						options.hubEndpoints ?? [],
						options.onForegroundResume,
					),
				);

				if (win?.visualViewport !== undefined && win.visualViewport !== null) {
					const onVisualViewportResize = () => {
						const currentFacts = mounted.controller.getState().layout.facts;
						const vvHeight = win.visualViewport?.height;
						const vvOffsetTop = win.visualViewport?.offsetTop ?? 0;
						if (typeof vvHeight === "number" && Number.isFinite(vvHeight)) {
							const inset = clampNonNegative(
								currentFacts.viewportHeightPx - vvHeight - vvOffsetTop,
							);
							Effect.runFork(updateKeyboardInset(inset));
						}
					};
					win.visualViewport.addEventListener("resize", onVisualViewportResize);
					cleanups.push(() =>
						win.visualViewport?.removeEventListener("resize", onVisualViewportResize),
					);
				}

				return cleanups;
			}),
			(cleanups) =>
				Effect.sync(() => {
					for (const cleanup of cleanups) {
						cleanup();
					}
				}),
		).pipe(Effect.provideService(Scope.Scope, mobileScope));

		if (options.autoDrainColdStart !== false) {
			yield* drainColdStartEvents().pipe(Effect.ignore);
		}
		const dictation = yield* createMobileDictationController({
			...(options.plugins !== undefined ? { plugins: options.plugins } : {}),
			onTranscript: (text, isFinal) => {
				if (!isFinal) return;
				mounted.controller.updateWorkspace((prev) => {
					const id = room?.info.threadId ?? prev.activeThreadId;
					const target = id ? prev.threads[id] : undefined;
					return !id || !target
						? prev
						: {
								...prev,
								threads: {
									...prev.threads,
									[id]: {
										...target,
										composerDraft:
											target.composerDraft.trim().length > 0
												? `${target.composerDraft.trimEnd()} ${text}`
												: text,
									},
								},
							};
				});
			},
		});
		return {
			app: mounted,
			bridge,
			dictation,
			prWorkbench,
			focusMode,
			mobileRoutes: MOBILE_ROUTE_HOOKS,
			drainColdStartEvents,
			routeColdStartEvent,
			getSharedCaptures: () => Ref.get(sharedCapturesRef),
			getRoutedEvents: () => Ref.get(routedEventsRef),
			getSampleHost: () => sampleHost,
			exitDemoMode: () => {
				sampleHost?.dispose();
				sampleHost = null;
			},
			getColdStartCandidates: () =>
				sampleHost !== null
					? []
					: resolveDirectLanCandidates(
							options.cachedLanAddresses ?? [],
							options.hubEndpoints ?? [],
						),
			updateKeyboardInset,
			updateSafeAreaInsets,
			handleNativeBack,
			dispose: () =>
				Effect.gen(function* () {
					sampleHost?.dispose();
					sampleHost = null;
					yield* dictation.dispose();
					yield* Scope.close(mobileScope, Exit.void);
					releaseRoom?.();
					yield* mounted.dispose();
				}),
		};
	});
}

const bootedContainers = new WeakSet<HTMLElement>();

function autoBootMobileDocument(): void {
	if (typeof globalThis.document === "undefined") return;
	const doc = globalThis.document;
	if (doc.documentElement?.getAttribute("data-surface") !== "mobile") return;
	const root = doc.getElementById("root");
	if (root === null || bootedContainers.has(root)) return;
	bootedContainers.add(root);
	Effect.runFork(bootMobileApp({ container: root, rootDocument: doc }));
}

autoBootMobileDocument();

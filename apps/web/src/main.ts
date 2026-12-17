import type { AppPersistenceMode } from "@hudson/app/runtime";
import {
	type CreateHudsonAppControllerOptions,
	type HudsonAppController,
	type HudsonAppSsrResult,
	type MountedHudsonApp,
	mountHudsonApp,
	renderHudsonAppSsr,
} from "@hudson/app/shell";
import { HUDSON_USER_IDB_NAME } from "@hudson/client";
import {
	type BrowserPlatformOptions,
	type ColorScheme,
	makeBrowserPlatformLayer,
	makePlatformError,
	PlatformCapabilities,
	type PlatformCapabilitiesInfo,
	type PlatformError,
	ViewportPlatform,
	type ViewportPlatformService,
	WEB_NOTIFICATION_ACTION_MESSAGE_TYPE,
	WEB_THEME_COLORS,
	WebServiceWorkerPlatform,
	type WebServiceWorkerPlatformService,
	type WebThemeColor,
} from "@hudson/platform";
import { openOwnerRoom } from "@hudson/platform/owner-room";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import {
	createWebDeploymentController,
	DEFAULT_WEB_ENTRY_PATH,
	DEFAULT_WEB_SERVICE_WORKER_URL,
	detectPreferredColorScheme,
	normalizeLaunchPathname,
	type RegisterWebServiceWorkerOptions,
	WEB_META_CSP,
	type WebDeploymentController,
	type WebServiceWorkerRegistrationHandle,
} from "./web-deployment.ts";

const WEB_VIEWPORT_CONTENT =
	"width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" as const;

interface WebNotificationActionMessage {
	readonly type: typeof WEB_NOTIFICATION_ACTION_MESSAGE_TYPE;
	readonly notificationId: string;
	readonly action: string;
	readonly reply?: string;
}

interface BootWebAppOptions
	extends Omit<CreateHudsonAppControllerOptions, "ssrMode" | "viewportPlatform"> {
	readonly container?: HTMLElement;
	readonly targetWindow?: Window;
	readonly browserPlatformOptions?: BrowserPlatformOptions;
	readonly registerServiceWorker?: boolean;
	readonly serviceWorkerOptions?: RegisterWebServiceWorkerOptions;
	readonly persistForReload?: () => Effect.Effect<void, PlatformError>;
	readonly onReload?: () => Effect.Effect<void, PlatformError>;
	readonly onNotificationAction?: (message: WebNotificationActionMessage) => void;
}

interface BootedWebApp {
	readonly mounted: MountedHudsonApp;
	readonly controller: HudsonAppController;
	readonly deployment: WebDeploymentController;
	readonly capabilities: PlatformCapabilitiesInfo;
	readonly viewport: ViewportPlatformService;
	readonly serviceWorkerPlatform: WebServiceWorkerPlatformService;
	readonly serviceWorkerRegistration: WebServiceWorkerRegistrationHandle | null;
	readonly dispose: () => Effect.Effect<void>;
}

interface RenderWebAppSsrOptions
	extends Omit<CreateHudsonAppControllerOptions, "ssrMode" | "persistenceMode"> {
	readonly title?: string;
	readonly scriptSrc?: string;
	readonly workerSrc?: string;
	readonly manifestHref?: string;
	readonly csp?: string;
	readonly includeDocumentShell?: boolean;
}

interface WebAppSsrResult extends HudsonAppSsrResult {
	readonly documentHtml: string;
	readonly themeColor: WebThemeColor;
}

function escapeHtmlAttribute(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function escapeHtmlText(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function renderWebDocumentShell(options: {
	readonly appHtml: string;
	readonly title?: string;
	readonly scriptSrc?: string;
	readonly workerSrc?: string;
	readonly manifestHref?: string;
	readonly csp?: string;
}): string {
	const title = escapeHtmlText(options.title ?? "Hudson");
	const scriptSrc = escapeHtmlAttribute(options.scriptSrc ?? DEFAULT_WEB_ENTRY_PATH);
	const workerSrc = escapeHtmlAttribute(options.workerSrc ?? DEFAULT_WEB_SERVICE_WORKER_URL);
	const manifestHref = escapeHtmlAttribute(options.manifestHref ?? "/manifest.webmanifest");
	const csp = escapeHtmlAttribute(
		options.csp
			?.split(";")
			.map((directive) => directive.trim())
			.filter((directive) => directive && !/^frame-ancestors(?:\s|$)/i.test(directive))
			.join("; ") ?? WEB_META_CSP,
	);

	return [
		"<!doctype html>",
		`<html lang="en" data-surface="web" data-hudson-sw="${workerSrc}">`,
		"<head>",
		'<meta charset="utf-8" />',
		`<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
		'<meta name="referrer" content="no-referrer" />',
		`<meta name="hudson-worker" content="${workerSrc}" />`,
		'<link rel="stylesheet" href="/assets/globals.css" />',
		`<link rel="manifest" href="${manifestHref}" />`,
		'<link rel="icon" type="image/svg+xml" href="/icons/hudson-bell.svg" />',
		'<link rel="apple-touch-icon" href="/icons/icon-192.png" />',
		`<meta name="theme-color" media="(prefers-color-scheme: light)" content="${WEB_THEME_COLORS.light}" />`,
		`<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${WEB_THEME_COLORS.dark}" />`,
		`<meta name="viewport" content="${WEB_VIEWPORT_CONTENT}" />`,
		'<meta name="description" content="Hudson — durable AI agent workbench on your own machines." />',
		`<title>${title}</title>`,
		"</head>",
		"<body>",
		`<div id="root">${options.appHtml}</div>`,
		`<script type="module" src="${scriptSrc}"></script>`,
		"</body>",
		"</html>",
	].join("\n");
}

function parseNotificationActionMessage(data: unknown): WebNotificationActionMessage | null {
	if (typeof data !== "object" || data === null) {
		return null;
	}
	const record = data as {
		readonly type?: unknown;
		readonly notificationId?: unknown;
		readonly action?: unknown;
		readonly reply?: unknown;
	};
	if (
		record.type !== WEB_NOTIFICATION_ACTION_MESSAGE_TYPE ||
		typeof record.notificationId !== "string" ||
		typeof record.action !== "string"
	) {
		return null;
	}
	return {
		type: WEB_NOTIFICATION_ACTION_MESSAGE_TYPE,
		notificationId: record.notificationId,
		action: record.action,
		...(typeof record.reply === "string" ? { reply: record.reply } : {}),
	};
}

function resolveInitialHref(win: Window | null, explicitHref: string | undefined): string {
	if (explicitHref !== undefined) {
		return explicitHref;
	}
	if (win === null || win.location === undefined) {
		return "/";
	}
	const path = win.location.pathname || "/";
	return `${path}${win.location.search ?? ""}${win.location.hash ?? ""}`;
}

export function renderWebAppSsr(
	options: RenderWebAppSsrOptions = {},
): Effect.Effect<WebAppSsrResult> {
	return Effect.gen(function* () {
		const {
			title,
			scriptSrc,
			workerSrc,
			manifestHref,
			csp,
			includeDocumentShell: _includeDocumentShell,
			...controllerOptions
		} = options;
		const resolvedTheme: ColorScheme = options.theme ?? "light";
		const rendered = yield* renderHudsonAppSsr({
			...controllerOptions,
			theme: resolvedTheme,
			indexedDbName: options.indexedDbName ?? HUDSON_USER_IDB_NAME,
			persistenceMode: "volatile",
		});
		const documentHtml = renderWebDocumentShell({
			appHtml: rendered.html,
			...(title !== undefined ? { title } : {}),
			...(scriptSrc !== undefined ? { scriptSrc } : {}),
			...(workerSrc !== undefined ? { workerSrc } : {}),
			...(manifestHref !== undefined ? { manifestHref } : {}),
			...(csp !== undefined ? { csp } : {}),
		});
		return {
			...rendered,
			documentHtml,
			themeColor: resolvedTheme === "dark" ? WEB_THEME_COLORS.dark : WEB_THEME_COLORS.light,
		};
	});
}

export function bootWebApp(
	options: BootWebAppOptions = {},
): Effect.Effect<BootedWebApp, PlatformError> {
	return Effect.gen(function* () {
		const doc =
			options.rootDocument ??
			options.container?.ownerDocument ??
			(typeof globalThis.document !== "undefined" ? globalThis.document : undefined);
		if (doc === undefined) {
			return yield* Effect.fail(
				makePlatformError("unavailable", "Cannot boot Hudson web app without a Document."),
			);
		}
		const win =
			options.targetWindow ??
			doc.defaultView ??
			(typeof globalThis.window !== "undefined" ? globalThis.window : null);
		const container = options.container ?? doc.getElementById("root");
		if (container === null) {
			return yield* Effect.fail(
				makePlatformError(
					"unavailable",
					'Cannot boot Hudson web app: missing "#root" mount element.',
				),
			);
		}

		const appScope = yield* Scope.make();
		const initialScheme =
			options.theme ??
			options.browserPlatformOptions?.initialViewport?.colorScheme ??
			detectPreferredColorScheme(win, "light");
		const platformContext = yield* Layer.buildWithScope(
			makeBrowserPlatformLayer({
				kind: "web",
				...options.browserPlatformOptions,
				initialViewport: {
					colorScheme: initialScheme,
					...options.browserPlatformOptions?.initialViewport,
				},
			}),
			appScope,
		);

		const capabilities = Context.get(platformContext, PlatformCapabilities);
		const viewport = Context.get(platformContext, ViewportPlatform);
		const serviceWorkerPlatform = Context.get(platformContext, WebServiceWorkerPlatform);

		let mountedRef: MountedHudsonApp | null = null;
		const defaultReloadDrain: () => Effect.Effect<void, PlatformError> =
			options.persistForReload ??
			(() =>
				Effect.gen(function* () {
					if (mountedRef !== null) {
						yield* mountedRef.controller.whenIdle();
						yield* mountedRef.controller.outbox.listPending().pipe(
							Effect.mapError((cause) =>
								makePlatformError(
									"storage_failed",
									"Failed to drain durable outbox before reload.",
									{
										detail: String(cause),
									},
								),
							),
						);
					}
				}));

		const deployment = yield* createWebDeploymentController({
			service: serviceWorkerPlatform,
			initialScheme,
			targetDocument: doc,
			defaultDrain: defaultReloadDrain,
			...(options.onReload !== undefined ? { onReload: options.onReload } : {}),
		});

		if (win !== null) {
			normalizeLaunchPathname(win);
		}
		const persistenceMode: AppPersistenceMode = options.persistenceMode ?? "auto";
		const indexedDbName = options.indexedDbName ?? HUDSON_USER_IDB_NAME;

		const linkUsed = win !== null && /(?:^#|&)room=/u.test(win.location.hash);
		const room =
			win && doc.documentElement.hasAttribute("data-hudson-room")
				? yield* Effect.tryPromise({
						try: async () => {
							const surface = await import("@hudson/app/owner-surface");
							return { connection: await openOwnerRoom(win), surface };
						},
						catch: (cause) =>
							makePlatformError("unavailable", "Cannot open the owner room.", {
								detail: String(cause),
							}),
					}).pipe(
						Effect.tapError(() =>
							deployment.syncThemeColor(initialScheme, doc).pipe(
								Effect.andThen(Effect.promise(() => import("./room-unavailable.ts"))),
								Effect.map(({ renderRoomUnavailable }) =>
									renderRoomUnavailable(doc, container, linkUsed),
								),
							),
						),
					)
				: undefined;
		const initialHref = resolveInitialHref(win, options.initialHref);
		const mounted = yield* mountHudsonApp(container, {
			...(options.scope !== undefined ? { scope: options.scope } : {}),
			...(options.windowId !== undefined ? { windowId: options.windowId } : {}),
			initialHref,
			theme: initialScheme,
			...(options.keyPlatform !== undefined ? { keyPlatform: options.keyPlatform } : {}),
			...(options.desktopSettingsModal !== undefined
				? { desktopSettingsModal: options.desktopSettingsModal }
				: {}),
			...(options.viewportFacts !== undefined ? { viewportFacts: options.viewportFacts } : {}),
			viewportPlatform: viewport,
			platformLayer: Layer.succeedContext(platformContext),
			...(options.sidebarOpen !== undefined ? { sidebarOpen: options.sidebarOpen } : {}),
			...(options.sidebarPreferredWidthPx !== undefined
				? { sidebarPreferredWidthPx: options.sidebarPreferredWidthPx }
				: {}),
			...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
			...(options.threadProjections !== undefined
				? { threadProjections: options.threadProjections }
				: {}),
			...(options.paletteStaticItems !== undefined
				? { paletteStaticItems: options.paletteStaticItems }
				: {}),
			...(options.paletteSources !== undefined ? { paletteSources: options.paletteSources } : {}),
			...(options.persistence !== undefined ? { persistence: options.persistence } : {}),
			persistenceMode,
			indexedDbName,
			...(options.indexedDB !== undefined ? { indexedDB: options.indexedDB } : {}),
			...(options.atomRegistry !== undefined ? { atomRegistry: options.atomRegistry } : {}),
			...(options.outboxWire ? { outboxWire: options.outboxWire } : {}),
			...room?.surface.ownerRoomOptions(room.connection, options.workspace),
			rootDocument: doc,
			...(options.instrumentation !== undefined
				? { instrumentation: options.instrumentation }
				: {}),
		});
		mountedRef = mounted;

		const cleanups: Array<() => void> = [];
		if (room && win)
			cleanups.push(
				yield* room.surface.bindOwnerRoom(win, doc, mounted, room.connection, appScope),
			);
		if (win !== null) {
			const detachDeployment = deployment.attachWindow(win, doc, {
				defaultDrain: defaultReloadDrain,
				onNotice: (state) => {
					mounted.controller.setDeploymentNotice(state);
				},
			});
			cleanups.push(detachDeployment);

			const swContainer = win.navigator?.serviceWorker;
			if (swContainer && typeof swContainer.addEventListener === "function") {
				const onSwMessage = (event: MessageEvent) => {
					const action = parseNotificationActionMessage(event.data);
					if (action === null) {
						return;
					}
					options.onNotificationAction?.(action);
				};
				swContainer.addEventListener("message", onSwMessage);
				cleanups.push(() => {
					swContainer.removeEventListener?.("message", onSwMessage);
				});
			}
		} else {
			yield* deployment.syncThemeColor(initialScheme, doc);
		}

		const serviceWorkerRegistration =
			win !== null && !room && options.registerServiceWorker !== false
				? yield* deployment.registerServiceWorker(win, doc, options.serviceWorkerOptions)
				: null;

		return {
			mounted,
			controller: mounted.controller,
			deployment,
			capabilities,
			viewport,
			serviceWorkerPlatform,
			serviceWorkerRegistration,
			dispose: () =>
				Effect.gen(function* () {
					for (const cleanup of cleanups) {
						cleanup();
					}
					yield* mounted.dispose();
					yield* Scope.close(appScope, Exit.void);
				}),
		};
	});
}

function shouldAutoBootWebApp(): boolean {
	if (typeof globalThis.window === "undefined" || typeof globalThis.document === "undefined") {
		return false;
	}
	if ("happyDOM" in globalThis.window) {
		return false;
	}
	if (globalThis.document.documentElement?.getAttribute("data-surface") !== "web") {
		return false;
	}
	return globalThis.document.getElementById("root") !== null;
}

if (shouldAutoBootWebApp()) {
	void Effect.runPromise(bootWebApp());
}

import type { ColorScheme } from "@hudson/platform/capabilities";
import type { PlatformError } from "@hudson/platform/errors";
import {
	createWebServiceWorkerPlatform,
	type DeploymentNoticeState,
	isStaleChunkError,
	WEB_DEPLOYMENT_READY_MESSAGE,
	WEB_THEME_COLORS,
	type WebServiceWorkerPlatformService,
	type WebThemeColor,
} from "@hudson/platform/web-sw";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";

const WEB_SW_SKIP_WAITING_MESSAGE_TYPE = "SKIP_WAITING" as const;

export const WEB_META_CSP =
	"default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self'; connect-src 'self' https: wss:; frame-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'" as const;

export const WEB_DOCUMENT_CSP = `${WEB_META_CSP}; frame-ancestors 'none'` as const;

export const DEFAULT_WEB_SERVICE_WORKER_URL = "/sw.js" as const;
export const DEFAULT_WEB_ENTRY_PATH = "/assets/main.js" as const;

export { WEB_DEPLOYMENT_READY_MESSAGE, WEB_THEME_COLORS };

const LAUNCH_PATH_RE = /^\/assets\/launch-[a-f0-9]{24}(?:\.html)?$/;

interface WebServiceWorkerContainerLike {
	readonly register: (
		scriptURL: string | URL,
		options?: {
			readonly scope?: string;
			readonly type?: "classic" | "module";
			readonly updateViaCache?: "imports" | "all" | "none";
		},
	) => Promise<WebServiceWorkerRegistrationLike>;
	readonly addEventListener?: (type: string, listener: (event: MessageEvent) => void) => void;
	readonly removeEventListener?: (type: string, listener: (event: MessageEvent) => void) => void;
}

interface WebServiceWorkerInstanceLike {
	readonly postMessage: (message: unknown) => void;
}

interface WebServiceWorkerRegistrationLike {
	readonly scope?: string;
	readonly waiting?: WebServiceWorkerInstanceLike | null;
	readonly installing?: WebServiceWorkerInstanceLike | null;
	readonly active?: WebServiceWorkerInstanceLike | null;
	readonly update?: () => Promise<void>;
	readonly unregister?: () => Promise<boolean>;
}

export interface WebServiceWorkerRegistrationHandle {
	readonly scriptUrl: string;
	readonly registration: WebServiceWorkerRegistrationLike;
	readonly activateWaitingWorker: () => boolean;
}

export interface RegisterWebServiceWorkerOptions {
	readonly workerUrl?: string;
	readonly entryPath?: string;
	readonly scope?: string;
}

interface WebDeploymentAttachOptions {
	readonly onNotice?: (state: DeploymentNoticeState) => void;
	readonly onThemeColor?: (color: WebThemeColor) => void;
	readonly defaultDrain?: () => Effect.Effect<void, PlatformError>;
}

export interface WebDeploymentController {
	readonly service: WebServiceWorkerPlatformService;
	readonly deploymentNotice: SubscriptionRef.SubscriptionRef<DeploymentNoticeState>;
	readonly themeColor: SubscriptionRef.SubscriptionRef<WebThemeColor>;
	readonly currentNotice: () => Effect.Effect<DeploymentNoticeState>;
	readonly currentThemeColor: () => Effect.Effect<WebThemeColor>;
	readonly syncThemeColor: (scheme: ColorScheme, doc?: Document) => Effect.Effect<WebThemeColor>;
	readonly reportVersionSkew: (
		reason: string,
		drain?: () => Effect.Effect<void, PlatformError>,
	) => Effect.Effect<DeploymentNoticeState>;
	readonly confirmReload: () => Effect.Effect<boolean, PlatformError>;
	readonly dismissDeploymentNotice: () => Effect.Effect<void>;
	readonly attachWindow: (
		win: Window,
		doc: Document,
		options?: WebDeploymentAttachOptions,
	) => () => void;
	readonly registerServiceWorker: (
		win: Window,
		doc: Document,
		options?: RegisterWebServiceWorkerOptions,
	) => Effect.Effect<WebServiceWorkerRegistrationHandle | null>;
}

interface CreateWebDeploymentControllerOptions {
	readonly service?: WebServiceWorkerPlatformService;
	readonly initialScheme?: ColorScheme;
	readonly targetDocument?: Document;
	readonly defaultDrain?: () => Effect.Effect<void, PlatformError>;
	readonly onReload?: () => Effect.Effect<void, PlatformError>;
	readonly onDeploymentState?: (state: DeploymentNoticeState) => Effect.Effect<void>;
	readonly onThemeColor?: (color: WebThemeColor) => Effect.Effect<void>;
}

export function normalizeLaunchPathname(win: Pick<Window, "location" | "history">): boolean {
	if (!LAUNCH_PATH_RE.test(win.location.pathname)) {
		return false;
	}
	const target = `/${win.location.search}${win.location.hash}`;
	win.history.replaceState(win.history.state, "", target);
	return true;
}

export function detectPreferredColorScheme(
	win: Pick<Window, "matchMedia"> | null | undefined,
	fallback: ColorScheme = "light",
): ColorScheme {
	if (win === null || win === undefined || typeof win.matchMedia !== "function") {
		return fallback;
	}
	try {
		return win.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
	} catch {
		return fallback;
	}
}

function syncDocumentThemeColor(
	doc: Document | null | undefined,
	color: WebThemeColor,
	scheme?: ColorScheme,
): void {
	if (doc === null || doc === undefined) {
		return;
	}
	const resolvedScheme: ColorScheme =
		scheme ?? (color === WEB_THEME_COLORS.dark ? "dark" : "light");
	if (doc.documentElement !== null && doc.documentElement !== undefined) {
		doc.documentElement.style.colorScheme = resolvedScheme;
		doc.documentElement.dataset.theme = resolvedScheme;
		doc.documentElement.classList.toggle("dark", resolvedScheme === "dark");
	}
	const metas = doc.querySelectorAll('meta[name="theme-color"]');
	if (metas.length === 0) {
		if (doc.head !== null && doc.head !== undefined) {
			const meta = doc.createElement("meta");
			meta.setAttribute("name", "theme-color");
			meta.setAttribute("content", color);
			doc.head.appendChild(meta);
		}
		return;
	}
	for (const meta of metas) {
		meta.setAttribute("content", color);
	}
}

async function requestPersistentStorage(nav: Navigator): Promise<void> {
	try {
		const storage = nav.storage;
		if (!storage || typeof storage.persist !== "function") {
			return;
		}
		if (typeof storage.persisted === "function" && (await storage.persisted())) {
			return;
		}
		await storage.persist();
	} catch {}
}

function isStandaloneDisplayMode(win: Window): boolean {
	try {
		if (
			typeof win.matchMedia === "function" &&
			win.matchMedia("(display-mode: standalone)").matches
		) {
			return true;
		}
	} catch {}
	const navWithStandalone = win.navigator as Navigator & { readonly standalone?: unknown };
	return navWithStandalone.standalone === true;
}

function registerWebServiceWorker(
	win: Window,
	doc: Document,
	options: RegisterWebServiceWorkerOptions = {},
): Effect.Effect<WebServiceWorkerRegistrationHandle | null> {
	return Effect.gen(function* () {
		normalizeLaunchPathname(win);

		const swContainer = win.navigator.serviceWorker as unknown as
			| WebServiceWorkerContainerLike
			| undefined;
		if (!swContainer || typeof swContainer.register !== "function") {
			return null;
		}

		if (isStandaloneDisplayMode(win)) {
			void requestPersistentStorage(win.navigator);
		}

		const workerAttr =
			doc.documentElement?.getAttribute("data-hudson-sw") ??
			doc.querySelector("[data-hudson-sw]")?.getAttribute("data-hudson-sw");
		const workerMeta = doc
			.querySelector<HTMLMetaElement>('meta[name="hudson-worker"]')
			?.getAttribute("content");
		const moduleScript = doc
			.querySelector<HTMLScriptElement>('script[type="module"][src]')
			?.getAttribute("src");

		const rawWorkerUrl =
			options.workerUrl ?? workerAttr ?? workerMeta ?? DEFAULT_WEB_SERVICE_WORKER_URL;
		const rawEntrySrc = options.entryPath ?? moduleScript ?? DEFAULT_WEB_ENTRY_PATH;
		if (!rawWorkerUrl || !rawEntrySrc) {
			return null;
		}

		const origin =
			win.location.origin && win.location.origin !== "null"
				? win.location.origin
				: "https://hudson.local";
		const resolvedWorkerUrl = new URL(rawWorkerUrl, origin);
		const resolvedEntryPath = new URL(rawEntrySrc, origin).pathname;
		resolvedWorkerUrl.searchParams.set("entry", resolvedEntryPath);

		const registration = yield* Effect.tryPromise({
			try: async () => {
				try {
					return await swContainer.register(resolvedWorkerUrl.href, {
						scope: options.scope ?? "/",
						type: "module",
						updateViaCache: "none",
					});
				} catch (firstError) {
					if (options.scope !== undefined) {
						throw firstError;
					}
					return await swContainer.register(resolvedWorkerUrl.href, {
						type: "module",
						updateViaCache: "none",
					});
				}
			},
			catch: () => null,
		}).pipe(Effect.catch(() => Effect.succeed(null)));

		if (registration === null) {
			return null;
		}

		return {
			scriptUrl: resolvedWorkerUrl.href,
			registration,
			activateWaitingWorker: () => {
				const waiting = registration.waiting;
				if (!waiting || typeof waiting.postMessage !== "function") {
					return false;
				}
				waiting.postMessage({ type: WEB_SW_SKIP_WAITING_MESSAGE_TYPE });
				return true;
			},
		};
	});
}

export function createWebDeploymentController(
	options: CreateWebDeploymentControllerOptions = {},
): Effect.Effect<WebDeploymentController> {
	return Effect.gen(function* () {
		let activeDoc: Document | undefined = options.targetDocument;
		let activeWindow: Window | undefined;
		let activeRegistration: WebServiceWorkerRegistrationHandle | null = null;
		let activeDefaultDrain: () => Effect.Effect<void, PlatformError> =
			options.defaultDrain ?? (() => Effect.void);
		const noticeSubscribers = new Set<(state: DeploymentNoticeState) => void>();
		const themeSubscribers = new Set<(color: WebThemeColor) => void>();

		const notifyNotice = (state: DeploymentNoticeState): Effect.Effect<void> =>
			Effect.gen(function* () {
				for (const listener of noticeSubscribers) {
					listener(state);
				}
				if (options.onDeploymentState !== undefined) {
					yield* options.onDeploymentState(state);
				}
			});

		const notifyTheme = (color: WebThemeColor, scheme?: ColorScheme): Effect.Effect<void> =>
			Effect.gen(function* () {
				syncDocumentThemeColor(activeDoc, color, scheme);
				for (const listener of themeSubscribers) {
					listener(color);
				}
				if (options.onThemeColor !== undefined) {
					yield* options.onThemeColor(color);
				}
			});

		const service: WebServiceWorkerPlatformService =
			options.service ??
			(yield* createWebServiceWorkerPlatform(
				{
					applyThemeColorMeta: (color) => notifyTheme(color),
					onDeploymentState: (state) => notifyNotice(state),
					triggerReload: () =>
						Effect.gen(function* () {
							activeRegistration?.activateWaitingWorker();
							if (options.onReload !== undefined) {
								yield* options.onReload();
								return;
							}
							activeWindow?.location?.reload?.();
						}),
				},
				options.initialScheme ?? "light",
			));

		const isExternalService = options.service !== undefined;

		const syncThemeColor = (scheme: ColorScheme, doc?: Document): Effect.Effect<WebThemeColor> =>
			Effect.gen(function* () {
				if (doc !== undefined) {
					activeDoc = doc;
				}
				const color = yield* service.syncThemeColor(scheme);
				if (isExternalService) {
					yield* notifyTheme(color, scheme);
				} else {
					syncDocumentThemeColor(activeDoc, color, scheme);
				}
				return color;
			});

		const reportVersionSkew = (
			reason: string,
			drain?: () => Effect.Effect<void, PlatformError>,
		): Effect.Effect<DeploymentNoticeState> =>
			Effect.gen(function* () {
				const state = yield* service.reportVersionSkew(reason, drain ?? activeDefaultDrain);
				if (isExternalService) {
					yield* notifyNotice(state);
				}
				return state;
			});

		const confirmReload = (): Effect.Effect<boolean, PlatformError> =>
			Effect.gen(function* () {
				activeRegistration?.activateWaitingWorker();
				const reloaded = yield* service.confirmReload();
				if (isExternalService && options.onReload !== undefined) {
					yield* options.onReload();
				}
				return reloaded;
			});

		const dismissDeploymentNotice = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				yield* service.dismissDeploymentNotice();
				if (isExternalService) {
					const next = yield* SubscriptionRef.get(service.deploymentNotice);
					yield* notifyNotice(next);
				}
			});

		const attachWindow = (
			win: Window,
			doc: Document,
			attachOptions: WebDeploymentAttachOptions = {},
		): (() => void) => {
			activeWindow = win;
			activeDoc = doc;
			if (attachOptions.defaultDrain !== undefined) {
				activeDefaultDrain = attachOptions.defaultDrain;
			}
			const cleanups: Array<() => void> = [];

			if (attachOptions.onNotice !== undefined) {
				const listener = attachOptions.onNotice;
				noticeSubscribers.add(listener);
				cleanups.push(() => {
					noticeSubscribers.delete(listener);
				});
			}
			if (attachOptions.onThemeColor !== undefined) {
				const listener = attachOptions.onThemeColor;
				themeSubscribers.add(listener);
				cleanups.push(() => {
					themeSubscribers.delete(listener);
				});
			}

			const initialScheme = detectPreferredColorScheme(win, options.initialScheme ?? "light");
			Effect.runSync(syncThemeColor(initialScheme, doc));

			if (typeof win.matchMedia === "function") {
				const darkMql = win.matchMedia("(prefers-color-scheme: dark)");
				const onSchemeChange = () => {
					const nextScheme: ColorScheme = darkMql.matches ? "dark" : "light";
					Effect.runSync(syncThemeColor(nextScheme, doc));
				};
				if (typeof darkMql.addEventListener === "function") {
					darkMql.addEventListener("change", onSchemeChange);
					cleanups.push(() => {
						darkMql.removeEventListener?.("change", onSchemeChange);
					});
				}
			}

			const triggerSkew = (reason: string) => {
				void Effect.runPromise(reportVersionSkew(reason));
			};

			const onPreloadError = (event: Event) => {
				event.preventDefault();
				triggerSkew("vite:preloadError");
			};

			const onUnhandledRejection = (event: Event) => {
				const reason = (event as { readonly reason?: unknown }).reason;
				if (!isStaleChunkError(reason)) {
					return;
				}
				event.preventDefault();
				const detail = reason instanceof Error ? reason.message : String(reason);
				triggerSkew(detail);
			};

			const onAppInstalled = () => {
				void requestPersistentStorage(win.navigator);
			};

			win.addEventListener("vite:preloadError", onPreloadError);
			win.addEventListener("unhandledrejection", onUnhandledRejection);
			win.addEventListener("appinstalled", onAppInstalled);
			cleanups.push(() => {
				win.removeEventListener("vite:preloadError", onPreloadError);
				win.removeEventListener("unhandledrejection", onUnhandledRejection);
				win.removeEventListener("appinstalled", onAppInstalled);
			});

			return () => {
				for (const cleanup of cleanups) {
					cleanup();
				}
			};
		};

		const registerSw = (
			win: Window,
			doc: Document,
			regOptions?: RegisterWebServiceWorkerOptions,
		): Effect.Effect<WebServiceWorkerRegistrationHandle | null> =>
			registerWebServiceWorker(win, doc, regOptions).pipe(
				Effect.tap((handle) =>
					Effect.sync(() => {
						activeRegistration = handle;
					}),
				),
			);

		return {
			service,
			deploymentNotice: service.deploymentNotice,
			themeColor: service.themeColor,
			currentNotice: () => SubscriptionRef.get(service.deploymentNotice),
			currentThemeColor: () => SubscriptionRef.get(service.themeColor),
			syncThemeColor,
			reportVersionSkew,
			confirmReload,
			dismissDeploymentNotice,
			attachWindow,
			registerServiceWorker: registerSw,
		};
	});
}

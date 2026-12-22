import type { PlatformError } from "@hudson/platform/errors";
import {
	type ShellCacheActivationPlan as PlatformShellCachePlan,
	planShellCacheActivation,
	WEB_SHARE_SIGN_IN_ROUTE,
	WEB_SHELL_CACHE_PREFIX,
} from "@hudson/platform/web-sw";
import * as Effect from "effect/Effect";
import {
	installWebPushHandlers,
	type WebNotificationClickEventLike,
	type WebPushEventLike,
	type WebPushWorkerScopeLike,
	type WebWorkerClientsLike,
} from "./push.ts";
import {
	isShareTargetRequest,
	receiveWebShareTarget,
	WEB_SHARE_INTERCEPT_PATHS,
} from "./share-target.ts";

export { WEB_SHARE_SIGN_IN_ROUTE, WEB_SHELL_CACHE_PREFIX };

interface ShellCacheActivationPlan
	extends Omit<PlatformShellCachePlan, "generalOfflineNavigationFallback" | "interceptFetchPaths"> {
	readonly generalOfflineNavigationFallback: true;
	readonly interceptFetchPaths: readonly string[];
}

export interface WebShellManifest {
	readonly entryPath: string;
	readonly revision: string;
	readonly precache: readonly string[];
	readonly lazyPaths: readonly string[];
}

declare const HUDSON_WEB_SHELL: WebShellManifest;

export const WEB_SW_SKIP_WAITING_MESSAGE_TYPE = "SKIP_WAITING" as const;
const WEB_SW_HUDSON_SKIP_WAITING_TYPE = "hudson:skip-waiting" as const;

interface WebWorkerCacheLike {
	readonly addAll: (requests: Request[]) => Promise<void>;
	readonly match: (request: string | Request) => Promise<Response | undefined>;
	readonly put: (request: Request, response: Response) => Promise<void>;
}

interface WebWorkerCacheStorageLike {
	readonly open: (cacheName: string) => Promise<WebWorkerCacheLike>;
	readonly keys: () => Promise<readonly string[]>;
	readonly delete: (cacheName: string) => Promise<boolean>;
}

export interface WebWorkerInstallEventLike {
	readonly waitUntil: (promise: Promise<unknown>) => void;
}

export interface WebWorkerActivateEventLike {
	readonly waitUntil: (promise: Promise<unknown>) => void;
}

export interface WebWorkerFetchEventLike {
	readonly request: Request;
	readonly respondWith: (response: Promise<Response> | Response) => void;
}

export interface WebWorkerMessageEventLike {
	readonly data: unknown;
	readonly waitUntil?: (promise: Promise<unknown>) => void;
}

interface WebServiceWorkerClientsLike extends WebWorkerClientsLike {
	readonly claim: () => Promise<void>;
}

export interface WebServiceWorkerScopeLike extends WebPushWorkerScopeLike {
	readonly location: { readonly href: string; readonly origin: string };
	readonly caches: WebWorkerCacheStorageLike;
	readonly clients: WebServiceWorkerClientsLike;
	readonly skipWaiting: () => Promise<void>;
	readonly addEventListener: {
		(type: "install", listener: (event: WebWorkerInstallEventLike) => void): void;
		(type: "activate", listener: (event: WebWorkerActivateEventLike) => void): void;
		(type: "fetch", listener: (event: WebWorkerFetchEventLike) => void): void;
		(type: "message", listener: (event: WebWorkerMessageEventLike) => void): void;
		(type: "push", listener: (event: WebPushEventLike) => void): void;
		(type: "notificationclick", listener: (event: WebNotificationClickEventLike) => void): void;
	};
}

export function createWebCachePlan(
	entryPath: string,
	existingCacheNames: readonly string[],
	manifest?: WebShellManifest,
): Effect.Effect<ShellCacheActivationPlan, PlatformError> {
	return Effect.map(planShellCacheActivation(entryPath, existingCacheNames), (plan) => {
		const cacheName = manifest ? `${plan.cacheName}:${manifest.revision}` : plan.cacheName;
		return {
			...plan,
			cacheName,
			cachesToDelete: existingCacheNames.filter(
				(name) => name.startsWith(WEB_SHELL_CACHE_PREFIX) && name !== cacheName,
			),
			generalOfflineNavigationFallback: true as const,
			interceptFetchPaths: [
				...WEB_SHARE_INTERCEPT_PATHS,
				...(manifest?.precache ?? ["/", "/index.html", entryPath]),
				...(manifest?.lazyPaths ?? []),
			],
		};
	});
}

function isSkipWaitingMessage(data: unknown): boolean {
	if (data === WEB_SW_SKIP_WAITING_MESSAGE_TYPE || data === WEB_SW_HUDSON_SKIP_WAITING_TYPE) {
		return true;
	}
	if (typeof data !== "object" || data === null) {
		return false;
	}
	const record = data as { readonly type?: unknown };
	return (
		record.type === WEB_SW_SKIP_WAITING_MESSAGE_TYPE ||
		record.type === WEB_SW_HUDSON_SKIP_WAITING_TYPE
	);
}

export function installWebWorker(
	scope: WebServiceWorkerScopeLike,
	manifest?: WebShellManifest,
): ShellCacheActivationPlan {
	const workerUrl = new URL(scope.location.href);
	const entry = workerUrl.searchParams.get("entry") ?? manifest?.entryPath ?? "";
	if (manifest && entry !== manifest.entryPath) throw new Error("Mismatched Hudson shell entry.");
	const initialPlan = Effect.runSync(createWebCachePlan(entry, [], manifest));
	const precache = new Set(manifest?.precache ?? ["/", "/index.html", entry]);
	const lazy = new Set(manifest?.lazyPaths);
	installWebPushHandlers(scope);

	scope.addEventListener("install", (event) => {
		event.waitUntil(
			scope.caches.open(initialPlan.cacheName).then(async (cache) => {
				await cache.addAll(
					Array.from(
						precache,
						(path) => new Request(new URL(path, scope.location.origin), { cache: "reload" }),
					),
				);
				await scope.skipWaiting();
			}),
		);
	});

	scope.addEventListener("activate", (event) => {
		event.waitUntil(
			(async () => {
				const existingKeys = await scope.caches.keys();
				const activationPlan = await Effect.runPromise(
					createWebCachePlan(initialPlan.entryPath, existingKeys, manifest),
				);
				for (const obsoleteCache of activationPlan.cachesToDelete) {
					await scope.caches.delete(obsoleteCache);
				}
				await scope.clients.claim();
			})(),
		);
	});

	scope.addEventListener("fetch", (event) => {
		const { request } = event;
		const url = new URL(request.url);
		if (isShareTargetRequest(request, scope.location.origin)) {
			event.respondWith(receiveWebShareTarget(request, scope.location.origin));
			return;
		}
		if (
			url.origin !== scope.location.origin ||
			request.method !== "GET" ||
			request.headers.has("Range")
		)
			return;
		const path = url.pathname + url.search;
		if (precache.has(path) || lazy.has(path)) {
			event.respondWith(
				scope.caches.open(initialPlan.cacheName).then(async (cache) => {
					const hit = await cache.match(request);
					if (hit) return hit;
					try {
						const response = await fetch(request);
						if (response.ok && response.type === "basic" && !response.redirected) {
							await cache.put(request, response.clone()).catch(() => undefined);
						}
						return response;
					} catch {
						return Response.error();
					}
				}),
			);
		} else if (request.mode === "navigate") {
			event.respondWith(
				fetch(request).catch(async (error: unknown) => {
					const cache = await scope.caches.open(initialPlan.cacheName);
					const shell = (await cache.match("/")) ?? (await cache.match("/index.html"));
					if (!shell) throw error;
					return shell;
				}),
			);
		}
	});

	scope.addEventListener("message", (event) => {
		if (!isSkipWaitingMessage(event.data)) {
			return;
		}
		const work = scope.skipWaiting();
		if (typeof event.waitUntil === "function") {
			event.waitUntil(work);
		}
	});

	return initialPlan;
}

function isRealServiceWorkerGlobal(value: unknown): value is WebServiceWorkerScopeLike {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	if (!("ServiceWorkerGlobalScope" in globalThis)) {
		return false;
	}
	const candidate = value as {
		readonly skipWaiting?: unknown;
		readonly caches?: { readonly open?: unknown };
		readonly clients?: { readonly claim?: unknown };
		readonly registration?: { readonly showNotification?: unknown };
		readonly location?: { readonly href?: unknown; readonly origin?: unknown };
		readonly addEventListener?: unknown;
	};
	return (
		typeof candidate.skipWaiting === "function" &&
		typeof candidate.caches?.open === "function" &&
		typeof candidate.clients?.claim === "function" &&
		typeof candidate.registration?.showNotification === "function" &&
		typeof candidate.location?.href === "string" &&
		typeof candidate.location?.origin === "string" &&
		typeof candidate.addEventListener === "function"
	);
}

const globalScopeCandidate: unknown = globalThis;
if (isRealServiceWorkerGlobal(globalScopeCandidate)) {
	installWebWorker(
		globalScopeCandidate,
		typeof HUDSON_WEB_SHELL === "undefined" ? undefined : HUDSON_WEB_SHELL,
	);
}

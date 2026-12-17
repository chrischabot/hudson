import type { WebServiceWorkerScopeLike } from "./main.ts";
import { installWebPushHandlers } from "./push.ts";
import { isShareTargetRequest, receiveWebShareTarget, WEB_CHIEF_ROUTE } from "./share-target.ts";

declare const HUDSON_OWNER_SHELL: {
	revision: string;
	binding: string;
	routes: readonly string[];
	assets: readonly string[];
	entry: string;
};
const worker = globalThis as unknown as WebServiceWorkerScopeLike;
const cacheName = `hudson-owner-room-${HUDSON_OWNER_SHELL.revision}`;
installWebPushHandlers(worker, (threadId) =>
	HUDSON_OWNER_SHELL.routes.includes(`/t/${threadId}`)
		? `/t/${threadId}`
		: HUDSON_OWNER_SHELL.entry,
);
worker.addEventListener("install", (event) =>
	event.waitUntil(
		(async () => {
			const cache = await caches.open(cacheName);
			await cache.addAll([HUDSON_OWNER_SHELL.entry, ...HUDSON_OWNER_SHELL.assets]);
			await worker.skipWaiting();
		})(),
	),
);
worker.addEventListener("activate", (event) =>
	event.waitUntil(
		(async () => {
			for (const name of await caches.keys())
				if (name.startsWith("hudson-owner-room-") && name !== cacheName) await caches.delete(name);
			await worker.clients.claim();
		})(),
	),
);
worker.addEventListener("fetch", (event) => {
	const req = event.request,
		url = new URL(req.url);
	if (isShareTargetRequest(req, worker.location.origin)) {
		event.respondWith(
			receiveWebShareTarget(req, worker.location.origin).then((response) => {
				const location = response.headers.get("location");
				if (response.status !== 303 || !location) return response;
				const destination = new URL(location, worker.location.origin);
				if (
					destination.pathname === WEB_CHIEF_ROUTE &&
					!HUDSON_OWNER_SHELL.routes.includes(WEB_CHIEF_ROUTE)
				) {
					destination.pathname = HUDSON_OWNER_SHELL.entry;
					return Response.redirect(destination.href, 303);
				}
				return response;
			}),
		);
		return;
	}
	if (req.method !== "GET" || url.origin !== worker.location.origin) return;
	if (
		req.mode === "navigate" &&
		url.searchParams.has("roomBinding") &&
		url.searchParams.get("roomBinding") !== HUDSON_OWNER_SHELL.binding
	) {
		event.respondWith(
			Promise.resolve(new Response("This link belongs to a different room.", { status: 403 })),
		);
		return;
	}
	const nav =
		req.mode === "navigate" &&
		HUDSON_OWNER_SHELL.routes.includes(url.pathname.replace(/\/+$/u, ""));
	if (!nav && !HUDSON_OWNER_SHELL.assets.includes(url.pathname)) return;
	event.respondWith(
		(async () => {
			const key = nav ? HUDSON_OWNER_SHELL.entry : url.pathname;
			const cache = await caches.open(cacheName);
			if (!nav) {
				const saved = await cache.match(key);
				if (saved) return saved;
			}
			try {
				return await fetch(req);
			} catch {
				const saved = await cache.match(key);
				return saved ?? Response.error();
			}
		})(),
	);
});

import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type BuildWebAppResult, buildWebApp } from "./build.ts";
import { serveOwnerRoom } from "./owner-room.ts";

type Surface = "web" | "mobile" | "desktop";
type Room = Awaited<ReturnType<typeof serveOwnerRoom>>;
export function roomSupervisor(home: string, config = process.env) {
	const zone = config.HUDSON_ROOM_ZONE_ORIGIN;
	const port = Number(config.HUDSON_ROOM_INGRESS_PORT);
	if (zone && (!Number.isInteger(port) || port < 1024 || port > 65535))
		throw new Error("Configure the private room ingress port.");
	const routes = new Map<string, (r: Request) => Promise<Response>>();
	const gateway =
		zone &&
		Bun.serve({
			hostname: "127.0.0.1",
			port,
			maxRequestBodySize: 65536,
			async fetch(request) {
				const origin = request.headers.get("x-hudson-room-origin") ?? "";
				const route = routes.get(origin);
				if (!route) return new Response(null, { status: 404 });
				const url = new URL(request.url);
				const upstream = new URL(origin);
				upstream.pathname = url.pathname;
				upstream.search = url.search;
				const forwarded = new Request(upstream, request);
				forwarded.headers.delete("x-hudson-room-origin");
				return route(forwarded);
			},
		});
	const ingress = zone && {
		zone,
		register: (origin: string, forward: (r: Request) => Promise<Response>) => {
			routes.set(origin, forward);
			return () => {
				if (routes.get(origin) === forward) routes.delete(origin);
			};
		},
	};
	const rooms = new Map<string, { binding: string; scope?: string; room: Promise<Room> }>();
	const assets = new Map<Surface, Promise<BuildWebAppResult>>();
	let temporary: Promise<string> | undefined;
	const scratch = () => {
		temporary ??= mkdtemp(join(tmpdir(), "hudson-rooms-"));
		return temporary;
	};
	const load = (surface: Surface) => {
		const cached = assets.get(surface);
		if (cached) return cached;
		const execPath = existsSync(process.execPath)
			? realpathSync(process.execPath)
			: process.execPath;
		const packed = join(dirname(execPath), "owner-rooms", surface);
		const prebuilt = existsSync(join(packed, "room-assets.json"));
		const build = prebuilt
			? readFile(join(packed, "room-assets.json"), "utf8").then((s) => ({
					...JSON.parse(s),
					outDir: packed,
					indexHtmlPath: join(packed, "index.html"),
				}))
			: scratch().then((root) => buildWebApp(join(root, surface), { roomSurface: surface }));
		assets.set(surface, build);
		void build.catch(() => assets.delete(surface));
		return build;
	};
	const acquire = async (
		thread: string,
		binding: string,
		surface: Surface,
		rebind = false,
		scope?: string,
	) => {
		const key = `${thread}/${surface}`;
		const current = rooms.get(key);
		if (current?.binding === binding) {
			if (scope && !current.scope) current.scope = scope;
			return current.room;
		}
		const prior = current?.room.then(
			(handle) => handle.close(),
			() => undefined,
		);
		const room = Promise.resolve(prior)
			.then(() => load(surface))
			.then((assets) =>
				serveOwnerRoom({
					home,
					threadId: thread,
					surface,
					assets,
					rebind,
					...(ingress ? { ingress } : {}),
				}),
			);
		rooms.set(key, { binding, ...(scope ? { scope } : {}), room });
		void room.catch(() => {
			if (rooms.get(key)?.room === room) rooms.delete(key);
		});
		return room;
	};
	return {
		async open(thread: string, binding: string, surface: Surface, rebind = false, scope?: string) {
			const key = `${thread}/${surface}`;
			const room = await acquire(thread, binding, surface, rebind, scope);
			if (room.issueLink) return room.issueLink();
			const entry = rooms.get(key);
			const attached = await serveOwnerRoom({
				home,
				threadId: thread,
				surface,
				assets: await load(surface),
				rebind,
				...(ingress ? { ingress } : {}),
			});
			if (attached.issueLink) {
				if (entry && rooms.get(key) === entry) {
					rooms.set(key, {
						binding: entry.binding,
						...(entry.scope ? { scope: entry.scope } : {}),
						room: Promise.resolve(attached),
					});
					return attached.issueLink();
				}
				attached.close();
				const latest = await rooms.get(key)?.room;
				if (latest?.issueLink) return latest.issueLink();
				return latest?.url ?? attached.url;
			}
			attached.close();
			return attached.url;
		},
		async reconcile(seats: readonly { thread: string; binding: string; scope?: string }[]) {
			for (const [key, value] of rooms)
				if (
					!value.binding.startsWith("thread:") &&
					!seats.some((s) => key.startsWith(`${s.thread}/`) && value.binding === s.binding)
				) {
					rooms.delete(key);
					await value.room.then(
						(r) => r.close(),
						() => {},
					);
				}
			await Promise.allSettled(
				seats.map((s) => acquire(s.thread, s.binding, "web", false, s.scope)),
			);
		},
		async hasOrigin(scopeOrThread: string, origin: string) {
			if (!URL.canParse(origin) || new URL(origin).origin !== origin) return false;
			for (const [key, entry] of rooms) {
				if (!key.startsWith(`${scopeOrThread}/`) && entry.scope !== scopeOrThread) continue;
				const resolved = await entry.room.catch(() => null);
				if (!resolved) continue;
				if (resolved.origins?.includes(origin)) return true;
				try {
					if (new URL(resolved.url).origin === origin) return true;
				} catch {}
			}
			return false;
		},
		async origins() {
			const entries: {
				thread: string;
				surface: Surface;
				scope?: string;
				origin: string;
			}[] = [];
			for (const [key, entry] of rooms) {
				const slash = key.indexOf("/");
				if (slash < 1) continue;
				const thread = key.slice(0, slash);
				const surface = key.slice(slash + 1) as Surface;
				const resolved = await entry.room.catch(() => null);
				if (!resolved) continue;
				const list = resolved.origins ?? [new URL(resolved.url).origin];
				for (const origin of list) {
					entries.push({
						thread,
						surface,
						...(entry.scope ? { scope: entry.scope } : {}),
						origin,
					});
				}
			}
			return entries;
		},
		async close() {
			if (gateway) gateway.stop(true);
			await Promise.allSettled([...rooms.values()].map((e) => e.room.then((r) => r.close())));
			rooms.clear();
			if (temporary) await rm(await temporary, { recursive: true, force: true });
		},
	};
}

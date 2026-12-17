import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { makePlatformError } from "@hudson/platform/errors";
import { base32Encode } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import {
	attempt,
	type DesktopNativeContext,
	fail,
	idOf,
	type NativeHandlers,
	writeFileAtomic,
} from "./native.ts";

const COMPLETION_PAGE =
	"<!doctype html><meta charset=utf-8><title>Hudson</title><p>You can close this tab and return to Hudson.</p><script>history.replaceState(null,'','/')</script>";

export function makeShellHandlers(ctx: DesktopNativeContext): {
	readonly handlers: NativeHandlers;
	readonly deliverDeepLink: (url: string) => Effect.Effect<void>;
} {
	const readJson = <T>(name: string): T | undefined => {
		const path = join(ctx.userData, name);
		return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
	};
	const writeJson = (name: string, value: unknown) => {
		mkdirSync(ctx.userData, { recursive: true });
		writeFileAtomic(join(ctx.userData, name), new TextEncoder().encode(JSON.stringify(value)));
	};
	const appearance = readJson<{ readonly theme: "light" | "dark" | "system" }>("appearance.json");
	if (appearance !== undefined) ctx.electron.nativeTheme.themeSource = appearance.theme;

	const awake = new Set<string>();
	let blocker: number | undefined;
	const syncBlocker = () => {
		if (awake.size > 0 && blocker === undefined)
			blocker = ctx.electron.powerSaveBlocker.start("prevent-app-suspension");
		if (awake.size === 0 && blocker !== undefined) {
			ctx.electron.powerSaveBlocker.stop(blocker);
			blocker = undefined;
		}
	};

	const listeners = new Map<
		string,
		{ readonly windowId: string | undefined; readonly server: Server }
	>();
	const closeListener = (id: string) => {
		listeners.get(id)?.server.close();
		listeners.delete(id);
	};
	const linkSubscribers: string[] = [];
	const queuedLinks: string[] = [];
	const deliverDeepLink = (url: string) => {
		const target = linkSubscribers.at(-1);
		if (target === undefined) {
			queuedLinks.push(url);
			return Effect.void;
		}
		return ctx.emit("hudson:auth:link", url, target);
	};
	ctx.onWindowClosed((windowId) => {
		awake.delete(windowId);
		syncBlocker();
		for (const [id, entry] of listeners) if (entry.windowId === windowId) closeListener(id);
		linkSubscribers.splice(
			0,
			linkSubscribers.length,
			...linkSubscribers.filter((id) => id !== windowId),
		);
	});

	const serviceVerb = (verb: string) =>
		ctx.host.cliJson(verb === "update" ? ["update", "apply"] : ["service", verb], {
			timeoutMs: 120_000,
		});

	const handlers: NativeHandlers = {
		"hudson:service:install": () => serviceVerb("install"),
		"hudson:service:update": () => serviceVerb("update"),
		"hudson:service:logs": () =>
			Effect.flatMap(
				Effect.sync(() => mkdirSync(ctx.host.logsDir, { recursive: true })),
				() =>
					attempt("hudson:service:logs", () => ctx.electron.shell.openPath(ctx.host.logsDir)).pipe(
						Effect.flatMap((error) =>
							error ? fail("hudson:service:logs", error) : Effect.succeed(undefined),
						),
					),
			),
		"hudson:power:awake": (payload, sender) =>
			Effect.sync(() => {
				const owner = sender.windowId ?? "main";
				if (payload === true) awake.add(owner);
				else awake.delete(owner);
				syncBlocker();
				return undefined;
			}),
		"hudson:theme:set": (payload) =>
			Effect.sync(() => {
				const theme =
					typeof payload === "string"
						? (payload as "light" | "dark" | "system")
						: (payload as { readonly theme: "light" | "dark" | "system" }).theme;
				ctx.electron.nativeTheme.themeSource = theme;
				writeJson("appearance.json", { theme });
				return undefined;
			}),
		"hudson:app:local-author": () =>
			Effect.sync(() => {
				if (ctx.os === "windows") return null;
				const existing = readJson<{ readonly principalId: string; readonly hostname: string }>(
					"local-author.json",
				);
				if (existing !== undefined) return existing;
				const created = {
					principalId: `prn_local_${base32Encode(randomBytes(16)).toLowerCase()}`,
					hostname: hostname(),
				};
				writeJson("local-author.json", created);
				return created;
			}),
		"hudson:auth:listen": (_payload, sender) =>
			Effect.callback<Record<string, unknown>, ReturnType<typeof makePlatformError>>((resume) => {
				for (const [id, entry] of listeners)
					if (entry.windowId === sender.windowId) closeListener(id);
				const id = randomUUID();
				const server = createServer((request, response) => {
					const port = (server.address() as { readonly port: number }).port;
					if (request.method !== "GET" || request.headers.host !== `127.0.0.1:${port}`) {
						response.writeHead(400).end();
						return;
					}
					response.writeHead(200, {
						"Content-Type": "text/html; charset=utf-8",
						"Cache-Control": "no-store",
						"Referrer-Policy": "no-referrer",
					});
					response.end(COMPLETION_PAGE);
					Effect.runFork(
						ctx.emit(
							"hudson:auth:received",
							{ id, url: `http://127.0.0.1:${port}${request.url ?? "/"}` },
							sender.windowId,
						),
					);
				});
				server.requestTimeout = 15_000;
				server.once("error", (error) =>
					resume(
						Effect.fail(
							makePlatformError("unavailable", error.message, { channel: "hudson:auth:listen" }),
						),
					),
				);
				server.listen(0, "127.0.0.1", () => {
					listeners.set(id, { windowId: sender.windowId, server });
					const port = (server.address() as { readonly port: number }).port;
					resume(Effect.succeed({ id, url: `http://127.0.0.1:${port}/callback` }));
				});
			}),
		"hudson:auth:close": (payload) =>
			Effect.sync(() => {
				closeListener(idOf(payload ?? ""));
				return undefined;
			}),
		"hudson:auth:external": (payload) => {
			const url = URL.canParse(String(payload)) ? new URL(String(payload)) : undefined;
			if (
				url === undefined ||
				url.username ||
				url.password ||
				!(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
			)
				return Effect.fail(
					makePlatformError("permission_denied", "Only web links can be opened.", {
						channel: "hudson:auth:external",
					}),
				);
			return attempt("hudson:auth:external", () => ctx.electron.shell.openExternal(url.href)).pipe(
				Effect.as(undefined),
			);
		},
		"hudson:auth:subscribe": (_payload, sender) =>
			Effect.gen(function* () {
				if (sender.windowId !== undefined && !linkSubscribers.includes(sender.windowId))
					linkSubscribers.push(sender.windowId);
				for (const url of queuedLinks.splice(0)) yield* deliverDeepLink(url);
				return undefined;
			}),
	};
	return { handlers, deliverDeepLink };
}

import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { ThemeMode } from "@hudson/ui";
import * as Effect from "effect/Effect";
import { renderWorkbenchSsr } from "./fixtures.ts";
import { createFleetSimulator } from "./fleet-sim.ts";
import { renderLabSsr } from "./lab-root.ts";
import { createRpcAuditor } from "./rpc-auditor.ts";
import { getLabScene, LAB_SCENES, type LabSceneCategory, listLabScenes } from "./scenes.ts";

interface WorkbenchBundleArtifact {
	readonly path: string;
	readonly contentType: string;
	readonly body: Uint8Array;
}

interface WorkbenchBrowserBundle {
	readonly entryPath: string;
	readonly labEntryPath: string;
	readonly assets: ReadonlyMap<string, WorkbenchBundleArtifact>;
	readonly totalJsBytes: number;
	readonly reactBytes: number;
	readonly reactHits: readonly string[];
}

interface WorkbenchServerOptions {
	readonly hostname?: string;
	readonly port?: number;
	readonly theme?: ThemeMode;
}

export interface WorkbenchServerHandle {
	readonly url: string;
	readonly origin: string;
	readonly port: number;
	readonly bundle: WorkbenchBrowserBundle;
	readonly close: () => void;
}

const EXACT_ROUTES = new Set([
	"/",
	"/ui-spec",
	"/worst-case",
	"/m3-34",
	"/app",
	"/bench",
	"/b1-audit",
	"/lab",
]);

function isWorkbenchRoute(pathname: string): boolean {
	const clean = pathname.replace(/\/+$/u, "") || "/";
	return EXACT_ROUTES.has(clean) || clean.startsWith("/app/") || clean.startsWith("/lab/");
}

function isLabRoute(pathname: string): boolean {
	const clean = pathname.replace(/\/+$/u, "") || "/";
	return clean === "/lab" || clean.startsWith("/lab/");
}

function contentTypeFor(path: string): string {
	if (path.endsWith(".js") || path.endsWith(".mjs")) return "application/javascript; charset=utf-8";
	if (path.endsWith(".css")) return "text/css; charset=utf-8";
	if (path.endsWith(".woff2")) return "font/woff2";
	if (path.endsWith(".svg")) return "image/svg+xml";
	if (path.endsWith(".json") || path.endsWith(".map")) return "application/json; charset=utf-8";
	return "application/octet-stream";
}

function bundleWorkspaceStyles(repoRoot: string): Map<string, WorkbenchBundleArtifact> {
	const assets = new Map<string, WorkbenchBundleArtifact>();
	const globals = resolve(repoRoot, "packages/ui/src/styles/globals.css");
	const css = readFileSync(globals, "utf8").replace(
		/url\(\s*(["']?)([^"')]+\.woff2)\1\s*\)/gi,
		(_, _quote: string, reference: string) => {
			const source = reference.startsWith(".")
				? resolve(dirname(globals), reference)
				: Bun.resolveSync(reference, dirname(globals));
			const assetPath = `/assets/fonts/${basename(source)}`;
			assets.set(assetPath, {
				path: assetPath,
				contentType: "font/woff2",
				body: new Uint8Array(readFileSync(source)),
			});
			return `url("${assetPath}")`;
		},
	);
	assets.set("/assets/globals.css", {
		path: "/assets/globals.css",
		contentType: "text/css; charset=utf-8",
		body: new TextEncoder().encode(css),
	});
	return assets;
}

async function buildWorkbenchBrowserBundle(
	repoRoot = resolve(import.meta.dir, "../../.."),
): Promise<WorkbenchBrowserBundle> {
	const workbenchDir = resolve(repoRoot, "apps/workbench");
	const build = await Bun.build({
		entrypoints: [resolve(workbenchDir, "src/boot.ts"), resolve(workbenchDir, "src/lab-root.ts")],
		root: resolve(workbenchDir, "src"),
		target: "browser",
		format: "esm",
		splitting: true,
		minify: false,
		metafile: true,
		publicPath: "/assets/",
		naming: {
			entry: "[name].[ext]",
			chunk: "chunks/[name]-[hash].[ext]",
			asset: "files/[name]-[hash].[ext]",
		},
	});
	if (!build.success) {
		throw new Error(`Workbench browser bundle failed: ${JSON.stringify(build.logs)}`);
	}
	const assets = bundleWorkspaceStyles(repoRoot);
	const forbiddenFragments = [
		["node_modules", "/", "react", "/"].join(""),
		["node_modules", "/", "react", "-", "dom", "/"].join(""),
		["__SECRET_INTERNALS", "_DO_NOT_USE_OR_YOU_WILL_BE_FIRED"].join(""),
		["__CLIENT_INTERNALS", "_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"].join(""),
		["react", "-dom/client"].join(""),
	];
	const reactHits: string[] = [];
	for (const inputPath of Object.keys(build.metafile?.inputs ?? {})) {
		for (const fragment of forbiddenFragments) {
			if (inputPath.includes(fragment)) reactHits.push(`input:${inputPath}:${fragment}`);
		}
	}
	let totalJsBytes = 0;
	let reactBytes = 0;
	let entryPath = "/assets/boot.js";
	let labEntryPath = "/assets/lab-root.js";
	const decoder = new TextDecoder();
	for (const artifact of build.outputs) {
		const normalized = `/assets/${artifact.path.replace(/^\.\//u, "")}`;
		const body = new Uint8Array(await artifact.arrayBuffer());
		if (artifact.kind === "entry-point") {
			if (normalized.endsWith("/lab-root.js")) labEntryPath = normalized;
			else entryPath = normalized;
		}
		if (normalized.endsWith(".js")) {
			totalJsBytes += body.byteLength;
			const text = decoder.decode(body);
			for (const fragment of forbiddenFragments) {
				if (text.includes(fragment)) {
					reactHits.push(`output:${normalized}:${fragment}`);
					reactBytes += body.byteLength;
				}
			}
		}
		assets.set(normalized, {
			path: normalized,
			contentType: contentTypeFor(normalized),
			body,
		});
	}
	return { entryPath, labEntryPath, assets, totalJsBytes, reactBytes, reactHits };
}

function renderWorkbenchDocument(options: {
	readonly html: string;
	readonly entryPath: string;
	readonly theme: ThemeMode;
	readonly rootId?: string;
	readonly lang?: string;
	readonly dir?: "ltr" | "rtl";
}): string {
	const rootId = options.rootId ?? "workbench-root";
	const lang = options.lang ?? "en";
	const dir = options.dir ?? "ltr";
	return [
		"<!doctype html>",
		`<html lang="${lang}" dir="${dir}" data-surface="workbench" data-theme="${options.theme}">`,
		"<head>",
		'<meta charset="utf-8" />',
		'<meta name="viewport" content="width=device-width, initial-scale=1" />',
		'<meta name="referrer" content="no-referrer" />',
		"<title>Hudson Workbench</title>",
		'<link rel="stylesheet" href="/assets/globals.css" />',
		"</head>",
		"<body>",
		`<div id="${rootId}">${options.html}</div>`,
		`<script type="module" src="${options.entryPath}"></script>`,
		"</body>",
		"</html>",
	].join("\n");
}

export async function startWorkbenchServer(
	options: WorkbenchServerOptions = {},
): Promise<WorkbenchServerHandle> {
	const bundle = await buildWorkbenchBrowserBundle();
	if (bundle.reactHits.length > 0) {
		throw new Error(
			`Workbench bundle contains forbidden React references: ${bundle.reactHits.join(", ")}`,
		);
	}
	const defaultTheme: ThemeMode = options.theme ?? "dark";
	const auditor = createRpcAuditor();
	const fleetSim = createFleetSimulator({ threadCount: 120, seed: 42 });
	const headers = {
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
	};
	const server = Bun.serve({
		hostname: options.hostname ?? "127.0.0.1",
		port: options.port ?? 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (req.method !== "GET" && req.method !== "HEAD") {
				return new Response("Method Not Allowed", { status: 405, headers });
			}
			const asset = bundle.assets.get(url.pathname);
			if (asset !== undefined) {
				return new Response(Buffer.from(asset.body), {
					status: 200,
					headers: { ...headers, "Content-Type": asset.contentType },
				});
			}
			if (url.pathname === "/api/lab/scenes") {
				const category = url.searchParams.get("category") as LabSceneCategory | null;
				const scenes = listLabScenes(category ?? undefined);
				return Response.json(
					{ count: scenes.length, total: LAB_SCENES.length, scenes },
					{ status: 200, headers },
				);
			}
			if (url.pathname === "/api/lab/fleet") {
				const snap = fleetSim.snapshot();
				return Response.json(snap.stats, { status: 200, headers });
			}
			if (url.pathname === "/api/lab/audit") {
				return Response.json(
					{
						unanswered: auditor.getUnanswered(),
						calls: auditor.getRecords(),
					},
					{ status: 200, headers },
				);
			}
			if (!isWorkbenchRoute(url.pathname)) {
				return new Response("Not Found", { status: 404, headers });
			}
			if (isLabRoute(url.pathname)) {
				const pathScene = url.pathname.replace(/^\/lab\/?/u, "").split("/")[0] ?? "";
				const sceneId = pathScene || url.searchParams.get("scene") || "today-desktop-dark";
				const showHud = url.searchParams.get("hud") !== "0";
				const scene = getLabScene(sceneId);
				const labSsr = await renderLabSsr({ sceneId: scene.id, showHud });
				if (labSsr.failures.length > 0) {
					return new Response(`Lab SSR failures: ${JSON.stringify(labSsr.failures)}`, {
						status: 500,
						headers,
					});
				}
				return new Response(
					renderWorkbenchDocument({
						html: labSsr.html,
						entryPath: bundle.labEntryPath,
						theme: scene.theme,
						rootId: "lab-root",
						lang: scene.locale,
						dir: scene.rtl ? "rtl" : "ltr",
					}),
					{
						status: 200,
						headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
					},
				);
			}
			const themeParam = url.searchParams.get("theme");
			const theme: ThemeMode =
				themeParam === "light" ? "light" : themeParam === "dark" ? "dark" : defaultTheme;
			const ssr = await Effect.runPromise(
				renderWorkbenchSsr({
					initialPathname: url.pathname,
					theme,
				}),
			);
			if (ssr.failures.length > 0) {
				return new Response(`SSR failures: ${JSON.stringify(ssr.failures)}`, {
					status: 500,
					headers,
				});
			}
			return new Response(
				renderWorkbenchDocument({
					html: ssr.html,
					entryPath: bundle.entryPath,
					theme,
				}),
				{
					status: 200,
					headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
				},
			);
		},
	});
	const origin = server.url.origin;
	return {
		url: origin,
		origin,
		port: server.port ?? 0,
		bundle,
		close: () => {
			server.stop(true);
		},
	};
}

if (import.meta.main) {
	const port = Number(process.env.PORT ?? 4175);
	const handle = await startWorkbenchServer({ port: Number.isFinite(port) ? port : 4175 });
	console.log(`Hudson Workbench listening on ${handle.url}`);
}

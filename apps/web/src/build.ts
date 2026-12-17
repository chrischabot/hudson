import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { minifyCss } from "@hudson/shared/css";
import type { WebShellManifest } from "../worker/main.ts";
import {
	DEFAULT_WEB_ENTRY_PATH,
	DEFAULT_WEB_SERVICE_WORKER_URL,
	WEB_DOCUMENT_CSP,
} from "./web-deployment.ts";

interface BuildWebAppOptions {
	readonly roomSurface?: "web" | "desktop" | "mobile";
	readonly repoRoot?: string;
	readonly entryPath?: string;
	readonly workerUrl?: string;
}

export interface BuildWebAppResult {
	readonly outDir: string;
	readonly indexHtmlPath: string;
	readonly entryScriptPath: string;
	readonly workerScriptPath: string;
	readonly manifestPath: string;
	readonly globalsCssPath: string;
	readonly iconPaths: readonly string[];
	readonly outputFiles: readonly string[];
}

export function webBundleOptions(appWebDir: string): Bun.BuildConfig {
	return {
		entrypoints: [resolve(appWebDir, "src/main.ts"), resolve(appWebDir, "worker/main.ts")],
		root: appWebDir,
		target: "browser",
		format: "esm",
		splitting: true,
		minify: true,
		publicPath: "/",
		naming: {
			entry: "[dir]/[name].[ext]",
			chunk: "assets/[name]-[hash].[ext]",
			asset: "assets/[name]-[hash].[ext]",
		},
	};
}

function bundleWorkspaceStyles(appWebDir: string) {
	const assets = new Map<string, Blob>();
	const globals = resolve(appWebDir, "../../packages/ui/src/styles/globals.css");
	const rawCss = readFileSync(globals, "utf8").replace(
		/url\(\s*(["']?)([^"')]+\.woff2)\1\s*\)/gi,
		(_, _quote: string, reference: string) => {
			const source = reference.startsWith(".")
				? resolve(dirname(globals), reference)
				: Bun.resolveSync(reference, dirname(globals));
			const path = `/assets/fonts/${basename(source)}`;
			assets.set(path, Bun.file(source));
			return `url("${path}")`;
		},
	);
	const css = minifyCss(rawCss);
	assets.set("/assets/globals.css", new Blob([css]));
	return { assets, css };
}

function buildProductionIndexHtml(
	sourceHtml: string,
	entryPath: string,
	workerUrl: string,
): string {
	return sourceHtml
		.replace('src="/src/main.ts"', `src="${entryPath}"`)
		.replaceAll(`"${DEFAULT_WEB_SERVICE_WORKER_URL}"`, `"${workerUrl}"`)
		.replace('href="/src/theme.css"', 'href="/assets/globals.css"');
}

export const APP_ENTRY = "./src/main.js";
export const WORKER_ENTRY = "./worker/main.js";

export function collectStaticClosure(
	entry: string | undefined,
	outputs: Bun.BuildMetafile["outputs"],
): Set<string> {
	const closure = new Set<string>();
	const pending = entry ? [entry] : [];
	for (const path of pending) {
		if (closure.has(path)) continue;
		closure.add(path);
		for (const dependency of outputs[path]?.imports ?? []) {
			if (dependency.kind !== "dynamic-import" && outputs[dependency.path]) {
				pending.push(dependency.path);
			}
		}
	}
	return closure;
}

export async function prepareWebShell(
	build: Bun.BuildOutput,
	appWebDir: string,
	entryPath: string,
	workerUrl: string,
) {
	if (!build.success || !build.metafile) {
		throw new Error(`buildWebApp failed: ${JSON.stringify(build.logs)}`);
	}
	const { assets: shell, css } = bundleWorkspaceStyles(appWebDir);
	const iconsDir = join(appWebDir, "public/icons");
	const icons = readdirSync(iconsDir)
		.sort()
		.map((name) => `/icons/${name}`);
	for (const path of icons) shell.set(path, Bun.file(join(appWebDir, "public", path)));
	shell.set("/manifest.webmanifest", Bun.file(join(appWebDir, "manifest.webmanifest")));
	shell.set(
		"/index.html",
		new Blob([
			buildProductionIndexHtml(
				readFileSync(join(appWebDir, "index.html"), "utf8"),
				entryPath,
				workerUrl,
			),
		]),
	);
	const closure = collectStaticClosure(APP_ENTRY, build.metafile.outputs);
	const files = new Map(shell);
	const lazyPaths: string[] = [];
	for (const artifact of build.outputs) {
		if (artifact.path === WORKER_ENTRY) continue;
		const path = artifact.path === APP_ENTRY ? entryPath : artifact.path.replace(/^\.\//, "/");
		files.set(path, artifact);
		if (closure.has(artifact.path) || path.endsWith(".css")) shell.set(path, artifact);
		else lazyPaths.push(path);
	}
	const worker = build.outputs.find((artifact) => artifact.path === WORKER_ENTRY);
	if (!worker || !shell.has(entryPath)) throw new Error("Web shell entry missing from bundle");
	const precache = ["/", ...shell.keys()].sort();
	const sortedShell = [...shell].sort(([left], [right]) => left.localeCompare(right, "en"));
	const assetDigests = await Promise.all(
		sortedShell.map(async ([path, asset]) => {
			const bytes = new Uint8Array(await asset.arrayBuffer());
			return [path, createHash("sha256").update(bytes).digest()] as const;
		}),
	);
	const version = createHash("sha256");
	for (const [path, digest] of assetDigests) {
		version.update(path).update("\0").update(digest);
	}
	const manifest = {
		entryPath,
		revision: version.digest("hex"),
		precache,
		lazyPaths: lazyPaths.sort(),
	} satisfies WebShellManifest;
	const workerScript = new Blob([`const HUDSON_WEB_SHELL=${JSON.stringify(manifest)};\n`, worker]);
	files.set(workerUrl, workerScript);
	files.set("/_headers", new Blob([`/*\n  Content-Security-Policy: ${WEB_DOCUMENT_CSP}\n`]));
	return { files, icons, workerScript, css };
}

type RoomSurface = "web" | "desktop" | "mobile";

interface SharedWebShellBuild {
	readonly repoRoot: string;
	readonly appWebDir: string;
	readonly entryPath: string;
	readonly workerUrl: string;
	readonly files: Map<string, Blob>;
	readonly icons: readonly string[];
	readonly css: string;
}

async function bundleRoomEntry(repoRoot: string, entry: string): Promise<Bun.BuildArtifact> {
	const result = await Bun.build({
		entrypoints: [resolve(repoRoot, entry)],
		target: "browser",
		format: "esm",
		minify: true,
		splitting: false,
	});
	if (!result.success || !result.outputs[0]) {
		throw new Error(`Owner room build failed: ${result.logs.join("\n")}`);
	}
	return result.outputs[0];
}

async function buildSharedWebShell(
	options: Omit<BuildWebAppOptions, "roomSurface"> = {},
): Promise<SharedWebShellBuild> {
	const repoRoot = options.repoRoot ?? resolve(import.meta.dir, "../../..");
	const appWebDir = resolve(repoRoot, "apps/web");
	const entryPath = options.entryPath ?? DEFAULT_WEB_ENTRY_PATH;
	const workerUrl = options.workerUrl ?? DEFAULT_WEB_SERVICE_WORKER_URL;
	const [build, roomWorker] = await Promise.all([
		Bun.build({ ...webBundleOptions(appWebDir), metafile: true }),
		bundleRoomEntry(repoRoot, "apps/web/worker/room.ts"),
	]);
	const { files, icons, css } = await prepareWebShell(build, appWebDir, entryPath, workerUrl);
	files.set("/assets/owner-room-worker.js", roomWorker);
	return { repoRoot, appWebDir, entryPath, workerUrl, files, icons, css };
}

async function writeWebOutputFiles(
	resolvedOutDir: string,
	files: ReadonlyMap<string, Blob>,
): Promise<void> {
	const writeEntries: Array<{ readonly destination: string; readonly blob: Blob }> = [];
	const parentDirs = new Set<string>();
	for (const [path, blob] of files) {
		const destination = join(resolvedOutDir, path);
		if (relative(resolvedOutDir, destination).split(/[\\/]/)[0] === "..") {
			throw new Error(`Web bundle output escapes its destination: ${path}`);
		}
		parentDirs.add(dirname(destination));
		writeEntries.push({ destination, blob });
	}
	for (const dir of parentDirs) {
		mkdirSync(dir, { recursive: true });
	}
	const chunkSize = 32;
	for (let i = 0; i < writeEntries.length; i += chunkSize) {
		const chunk = writeEntries.slice(i, i + chunkSize);
		await Promise.all(chunk.map(({ destination, blob }) => Bun.write(destination, blob)));
	}
}

function toBuildWebAppResult(
	resolvedOutDir: string,
	entryPath: string,
	workerUrl: string,
	icons: readonly string[],
	files: ReadonlyMap<string, Blob>,
): BuildWebAppResult {
	return {
		outDir: resolvedOutDir,
		indexHtmlPath: join(resolvedOutDir, "index.html"),
		entryScriptPath: join(resolvedOutDir, entryPath),
		workerScriptPath: join(resolvedOutDir, workerUrl),
		manifestPath: join(resolvedOutDir, "manifest.webmanifest"),
		globalsCssPath: join(resolvedOutDir, "assets/globals.css"),
		iconPaths: icons.map((path) => join(resolvedOutDir, path)),
		outputFiles: Array.from(files.keys(), (path) => path.replace(/^\/+/, "")).sort(),
	};
}

export async function buildWebApp(
	outDir: string,
	options: BuildWebAppOptions = {},
): Promise<BuildWebAppResult> {
	const repoRoot = options.repoRoot ?? resolve(import.meta.dir, "../../..");
	const resolvedOutDir = resolve(outDir);
	const surface = options.roomSurface;
	const surfaceEntry =
		surface === "mobile"
			? "apps/mobile/src/main.ts"
			: surface === "desktop"
				? "apps/desktop/src/room-entry.ts"
				: undefined;
	const [shared, surfaceBundle] = await Promise.all([
		buildSharedWebShell({ ...options, repoRoot }),
		surfaceEntry ? bundleRoomEntry(repoRoot, surfaceEntry) : Promise.resolve(undefined),
	]);
	const files = new Map(shared.files);
	if (surface && surfaceBundle) {
		files.set(`/${surface}-room.js`, surfaceBundle);
	}
	await writeWebOutputFiles(resolvedOutDir, files);
	return toBuildWebAppResult(
		resolvedOutDir,
		shared.entryPath,
		shared.workerUrl,
		shared.icons,
		files,
	);
}

export async function buildWebRoomSurfaces(
	surfaces: Readonly<Record<RoomSurface, string>>,
	options: Omit<BuildWebAppOptions, "roomSurface"> = {},
): Promise<Record<RoomSurface, BuildWebAppResult>> {
	const repoRoot = options.repoRoot ?? resolve(import.meta.dir, "../../..");
	const [shared, desktopBundle, mobileBundle] = await Promise.all([
		buildSharedWebShell({ ...options, repoRoot }),
		bundleRoomEntry(repoRoot, "apps/desktop/src/room-entry.ts"),
		bundleRoomEntry(repoRoot, "apps/mobile/src/main.ts"),
	]);
	const surfaceFiles: Record<RoomSurface, Map<string, Blob>> = {
		web: new Map(shared.files),
		desktop: new Map(shared.files),
		mobile: new Map(shared.files),
	};
	surfaceFiles.desktop.set("/desktop-room.js", desktopBundle);
	surfaceFiles.mobile.set("/mobile-room.js", mobileBundle);

	const resolvedDirs: Record<RoomSurface, string> = {
		web: resolve(surfaces.web),
		desktop: resolve(surfaces.desktop),
		mobile: resolve(surfaces.mobile),
	};
	await Promise.all(
		(["web", "desktop", "mobile"] as const).map((surface) =>
			writeWebOutputFiles(resolvedDirs[surface], surfaceFiles[surface]),
		),
	);
	return {
		web: toBuildWebAppResult(
			resolvedDirs.web,
			shared.entryPath,
			shared.workerUrl,
			shared.icons,
			surfaceFiles.web,
		),
		desktop: toBuildWebAppResult(
			resolvedDirs.desktop,
			shared.entryPath,
			shared.workerUrl,
			shared.icons,
			surfaceFiles.desktop,
		),
		mobile: toBuildWebAppResult(
			resolvedDirs.mobile,
			shared.entryPath,
			shared.workerUrl,
			shared.icons,
			surfaceFiles.mobile,
		),
	};
}

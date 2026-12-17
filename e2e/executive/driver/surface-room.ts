import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";
import { serveOwnerRoom } from "@hudson/web/owner-room";
import { _electron, chromium, type ElectronApplication, type Page } from "playwright";
import { buildDesktopRoom } from "../../../apps/desktop/src/build-owner-room.ts";
import { traceRoomPage } from "./front-room.ts";
import type { startHost } from "./host.ts";
import { recordTrace } from "./trace.ts";

const bin = async (dir: string) => {
	if (process.env.HUDSON_ELECTRON_EXECUTABLE) return process.env.HUDSON_ELECTRON_EXECUTABLE;
	try {
		const pkg = Bun.resolveSync("electron", import.meta.dir);
		const path = require(pkg);
		if (typeof path === "string" && existsSync(path)) return path;
	} catch {}
	if (process.platform === "darwin") {
		const root = join(homedir(), "Library/Caches/electron");
		for (const hash of await readdir(root)) {
			const archive = join(root, hash, `electron-v45.3.4-darwin-${process.arch}.zip`);
			if (existsSync(archive)) {
				const p = Bun.spawn(["ditto", "-xk", archive, dir]);
				if ((await p.exited) === 0) return join(dir, "Electron.app/Contents/MacOS/Electron");
			}
		}
	}
	throw new Error("Install the workspace Electron runtime or set HUDSON_ELECTRON_EXECUTABLE.");
};
export async function surfaceRoom(
	stack: AsyncDisposableStack,
	host: Awaited<ReturnType<typeof startHost>>,
	threadId: string,
	surface: "desktop" | "mobile",
) {
	const root = await mkdtemp(join(tmpdir(), "hudson-surface-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const assets = await buildWebApp(join(root, "www"), { roomSurface: surface });
	let room = await serveOwnerRoom({ home: host.home, threadId, assets, surface });
	stack.defer(() => room.close());
	let page: Page;
	let reopen: (() => Promise<Page>) | undefined;
	let electron: ElectronApplication | undefined;
	if (surface === "desktop") {
		const executablePath = await bin(root);
		const distribution = await buildDesktopRoom(join(root, "distribution"));
		const launch = (initial: boolean) =>
			_electron.launch({
				executablePath,
				timeout: 15000,
				args: [distribution, `--user-data-dir=${join(root, "profile")}`],
				env: {
					HUDSON_HOME: initial ? join(root, "unpaired") : host.home,
					HOME: homedir(),
					PATH: process.env.PATH ?? "",
					LANG: "en_US.UTF-8",
				},
			});
		let app = await launch(true);
		electron = app;
		stack.defer(() => app.close());
		reopen = async () => {
			recordTrace("desktop.reopen", { stage: "closing" });
			await app.close();
			await Bun.sleep(200);
			recordTrace("desktop.reopen", { stage: "launching" });
			app = await launch(false);
			electron = app;
			recordTrace("desktop.reopen", { stage: "launched" });
			const errors: string[] = [];
			app
				.process()
				.stderr?.on("data", (s) =>
					errors.push(String(s).replace(/#room=[0-9a-f]+/gu, "#room=<redacted>")),
				);
			const restored = await app.firstWindow().catch((e) => {
				throw new Error(`Desktop reopen failed. ${errors.join("").slice(-2000)}`, { cause: e });
			});
			traceRoomPage(restored, surface);
			restored.setDefaultTimeout(12000);
			return restored;
		};
		page = await app.firstWindow({ timeout: 15000 });
		page.setDefaultTimeout(12000);
		await page.getByLabel("Room link").fill(room.url);
		await page.getByRole("button", { name: "Open room" }).click();
	} else {
		const browser = await chromium.launch();
		stack.defer(() => browser.close());
		page = await browser.newPage({
			isMobile: true,
			hasTouch: true,
			viewport: { width: 393, height: 852 },
		});
		await page.goto(room.url, { waitUntil: "domcontentloaded" });
	}
	traceRoomPage(page, surface);
	page.setDefaultTimeout(12000);
	return {
		reopen,
		page,
		electron: () => electron,
		disconnect: () => room.close(),
		reconnect: async () => {
			room = await serveOwnerRoom({ home: host.home, threadId, assets, surface });
		},
		nativeRoom: async () => {
			const native = await serveOwnerRoom({ home: host.home, threadId, surface: "mobile", assets });
			stack.defer(native.close);
			return native.url;
		},
	};
}

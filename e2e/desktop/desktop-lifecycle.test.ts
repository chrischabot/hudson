import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import { roomSupervisor } from "@hudson/web/room-supervisor";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { buildDesktopRoom } from "../../apps/desktop/src/build-owner-room.ts";
import { until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";

const CLI = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

async function electronRuntime(dir: string) {
	if (process.env.HUDSON_ELECTRON_EXECUTABLE) return process.env.HUDSON_ELECTRON_EXECUTABLE;
	const cache = join(homedir(), "Library/Caches/electron");
	for (const hash of existsSync(cache) ? await readdir(cache) : []) {
		const archive = join(cache, hash, `electron-v45.3.4-darwin-${process.arch}.zip`);
		if (existsSync(archive) && (await Bun.spawn(["ditto", "-xk", archive, dir]).exited) === 0)
			return join(dir, "Electron.app/Contents/MacOS/Electron");
	}
	throw new Error("Install the workspace Electron runtime or set HUDSON_ELECTRON_EXECUTABLE.");
}

const bridge = <T = unknown>(page: Page, channel: string, payload?: unknown) =>
	page.evaluate(
		([c, p]) =>
			(
				window as unknown as {
					hudsonDesktop: { invoke(channel: string, payload?: unknown): Promise<unknown> };
				}
			).hudsonDesktop.invoke(c as string, p),
		[channel, payload] as const,
	) as Promise<T>;

async function closeAppSafely(app: ElectronApplication | undefined): Promise<void> {
	if (app === undefined) return;
	await Promise.race([
		app.close().catch(() => undefined),
		Bun.sleep(3_000).then(() => {
			try {
				app.process().kill("SIGKILL");
			} catch {}
		}),
	]);
}

async function prepareLifecycleEnv(
	stack: AsyncDisposableStack,
	prefix: string,
	options: { readonly hudsonHome?: string } = {},
) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const executablePath = await electronRuntime(root);
	const distribution = await buildDesktopRoom(join(root, "distribution"));
	const userHome = join(root, "user-home");
	const xdgConfig = join(userHome, ".config");
	const hudsonHome = options.hudsonHome ?? join(root, "hudson-home");
	const profileDir = join(root, "profile");
	const fakeBin = join(root, "fakebin");
	mkdirSync(userHome, { recursive: true });
	mkdirSync(xdgConfig, { recursive: true });
	mkdirSync(profileDir, { recursive: true });
	mkdirSync(fakeBin, { recursive: true });
	for (const tool of ["launchctl", "systemctl"]) {
		const shim = join(fakeBin, tool);
		writeFileSync(shim, "#!/bin/sh\nexit 0\n");
		chmodSync(shim, 0o755);
	}
	const cli = join(root, "hudson-cli");
	writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
	chmodSync(cli, 0o755);
	if (!options.hudsonHome) {
		stack.defer(async () => {
			const daemon = join(hudsonHome, "daemon.json");
			if (!existsSync(daemon)) return;
			const { pid } = JSON.parse(readFileSync(daemon, "utf8")) as { readonly pid: number };
			try {
				process.kill(pid, "SIGTERM");
			} catch {}
		});
	}
	return {
		root,
		executablePath,
		distribution,
		userHome,
		xdgConfig,
		hudsonHome,
		profileDir,
		launch: async (extraArgs: readonly string[] = []) => {
			const app = await _electron.launch({
				executablePath,
				args: [distribution, `--user-data-dir=${profileDir}`, "--use-mock-keychain", ...extraArgs],
				env: {
					HUDSON_HOME: hudsonHome,
					HUDSON_CLI: cli,
					HOME: userHome,
					XDG_CONFIG_HOME: xdgConfig,
					PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
					LANG: "en_US.UTF-8",
				},
			});
			stack.defer(() => closeAppSafely(app));
			const page = await app.firstWindow({ timeout: 20_000 });
			await page.waitForLoadState();
			page.setDefaultTimeout(15_000);
			return { app, page };
		},
	};
}

test("DIR-05: Electron persists and restores window bounds, clamps off-screen bounds, and falls back on corrupted JSON", async () => {
	await using stack = new AsyncDisposableStack();
	const env = await prepareLifecycleEnv(stack, "hh-desktop-bounds-");
	const boundsPath = join(env.profileDir, "window-bounds.json");

	const first = await env.launch();
	expect(first.page.url()).toBe("hudson-desktop://app/pair");

	const adjustedBounds = await first.app.evaluate(({ BrowserWindow, screen }) => {
		const win = BrowserWindow.getAllWindows()[0];
		if (!win) throw new Error("Missing primary window");
		const workArea = screen.getPrimaryDisplay().workArea;
		const target = {
			x: workArea.x + Math.min(60, Math.max(0, workArea.width - 760)),
			y: workArea.y + Math.min(50, Math.max(0, workArea.height - 560)),
			width: Math.min(920, Math.max(540, workArea.width - 80)),
			height: Math.min(660, Math.max(420, workArea.height - 80)),
		};
		win.setBounds(target);
		return win.getNormalBounds();
	});

	const persisted = await until(async () => {
		if (!existsSync(boundsPath)) return undefined;
		try {
			const parsed = JSON.parse(readFileSync(boundsPath, "utf8")) as {
				readonly x?: number;
				readonly y?: number;
				readonly width?: number;
				readonly height?: number;
			};
			return parsed.width === adjustedBounds.width && parsed.height === adjustedBounds.height
				? parsed
				: undefined;
		} catch {
			return undefined;
		}
	}, 10_000);
	expect(persisted).toMatchObject({
		x: adjustedBounds.x,
		y: adjustedBounds.y,
		width: adjustedBounds.width,
		height: adjustedBounds.height,
	});
	await closeAppSafely(first.app);

	const restored = await env.launch();
	const restoredBounds = await restored.app.evaluate(({ BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows()[0];
		return win ? win.getNormalBounds() : undefined;
	});
	expect(restoredBounds).toMatchObject({
		x: adjustedBounds.x,
		y: adjustedBounds.y,
		width: adjustedBounds.width,
		height: adjustedBounds.height,
	});
	await closeAppSafely(restored.app);

	writeFileSync(boundsPath, JSON.stringify({ x: 50_000, y: 50_000, width: 5000, height: 4000 }));
	const clamped = await env.launch();
	const clampedCheck = await clamped.app.evaluate(({ BrowserWindow, screen }) => {
		const win = BrowserWindow.getAllWindows()[0];
		if (!win) throw new Error("Missing clamped window");
		const bounds = win.getBounds();
		const display = screen.getDisplayMatching(bounds).workArea;
		return { bounds, display };
	});
	expect(clampedCheck.bounds.width).toBeGreaterThanOrEqual(480);
	expect(clampedCheck.bounds.height).toBeGreaterThanOrEqual(360);
	expect(clampedCheck.bounds.x).toBeGreaterThanOrEqual(clampedCheck.display.x);
	expect(clampedCheck.bounds.y).toBeGreaterThanOrEqual(clampedCheck.display.y);
	expect(clampedCheck.bounds.x + clampedCheck.bounds.width).toBeLessThanOrEqual(
		clampedCheck.display.x + clampedCheck.display.width,
	);
	expect(clampedCheck.bounds.y + clampedCheck.bounds.height).toBeLessThanOrEqual(
		clampedCheck.display.y + clampedCheck.display.height,
	);
	await closeAppSafely(clamped.app);

	writeFileSync(boundsPath, "{corrupted-json");
	const fallback = await env.launch();
	const fallbackCheck = await fallback.app.evaluate(({ BrowserWindow, screen }) => {
		const win = BrowserWindow.getAllWindows()[0];
		if (!win) throw new Error("Missing fallback window");
		const bounds = win.getBounds();
		const workArea = screen.getPrimaryDisplay().workArea;
		return { bounds, workArea };
	});
	expect(fallbackCheck.bounds.width).toBe(Math.min(1100, fallbackCheck.workArea.width));
	expect(fallbackCheck.bounds.height).toBe(Math.min(800, fallbackCheck.workArea.height));
	await closeAppSafely(fallback.app);
}, 120_000);

test("DIR-05: Electron stays resident on window-all-closed, reopens on activate and Tray, and persists quit-preferences", async () => {
	await using stack = new AsyncDisposableStack();
	const env = await prepareLifecycleEnv(stack, "hh-desktop-tray-");
	const quitPrefsPath = join(env.profileDir, "quit-preferences.json");

	const first = await env.launch();
	const menuLabels = await first.app.evaluate(({ Menu }) => {
		const appMenu = Menu.getApplicationMenu();
		return appMenu ? appMenu.items.map((item: { readonly label: string }) => item.label) : [];
	});
	expect(menuLabels).toContain("Hudson");

	await first.app.evaluate(({ BrowserWindow, Tray }) => {
		const g = globalThis as { destroyedStartupTray?: number };
		g.destroyedStartupTray = 0;
		const origDestroy = Tray.prototype.destroy;
		Tray.prototype.destroy = function (this: InstanceType<typeof Tray>) {
			g.destroyedStartupTray = (g.destroyedStartupTray ?? 0) + 1;
			return origDestroy.call(this);
		};
		for (const win of BrowserWindow.getAllWindows()) win.close();
	});

	await until(async () => {
		const count = await first.app.evaluate(
			({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
		);
		return count === 0 ? true : undefined;
	});
	await Bun.sleep(200);
	expect(first.app.process().exitCode).toBeNull();

	const reopenedPromise = first.app.waitForEvent("window", { timeout: 15_000 });
	await first.app.evaluate(({ app }) => {
		app.emit("activate");
	});
	const reopened = await reopenedPromise;
	await reopened.waitForLoadState();
	await expect(bridge(reopened, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });

	await bridge(reopened, "hudson:window:quit-preferences", {
		confirmQuit: false,
		keepInMenuBar: false,
	});
	expect(JSON.parse(readFileSync(quitPrefsPath, "utf8"))).toEqual({
		confirmQuit: false,
		keepInMenuBar: false,
	});
	const destroyedStartupTray = await first.app.evaluate(
		() => (globalThis as { destroyedStartupTray?: number }).destroyedStartupTray ?? 0,
	);
	expect(destroyedStartupTray).toBeGreaterThanOrEqual(1);
	await closeAppSafely(first.app);

	const second = await env.launch();
	await second.app.evaluate(({ Tray }) => {
		const g = globalThis as {
			createdTrays?: Array<{
				tooltip?: string;
				menuLabels?: string[];
				triggerOpen?: () => void;
				triggerClick?: () => void;
			}>;
		};
		g.createdTrays = [];
		const origSetToolTip = Tray.prototype.setToolTip;
		const origSetContextMenu = Tray.prototype.setContextMenu;
		const origOn = Tray.prototype.on;
		Tray.prototype.setToolTip = function (this: InstanceType<typeof Tray>, tip: string) {
			const record = { tooltip: tip, menuLabels: [] as string[] };
			g.createdTrays?.push(record);
			return origSetToolTip.call(this, tip);
		};
		Tray.prototype.setContextMenu = function (
			this: InstanceType<typeof Tray>,
			menu: {
				readonly items: readonly {
					readonly label: string;
					readonly type: string;
					readonly click: (...args: unknown[]) => void;
				}[];
			} | null,
		) {
			const current = g.createdTrays?.at(-1);
			if (current && menu) {
				current.menuLabels = menu.items.map((item) => item.label || item.type);
				const openItem = menu.items.find((item) => item.label === "Open Hudson");
				if (openItem) {
					current.triggerOpen = () => openItem.click(openItem, undefined, {});
				}
			}
			return origSetContextMenu.call(this, menu as never);
		};
		Tray.prototype.on = function (
			this: InstanceType<typeof Tray>,
			event: string,
			listener: (...args: never[]) => void,
		) {
			const current = g.createdTrays?.at(-1);
			if (event === "click" && current) {
				current.triggerClick = () => listener();
			}
			return origOn.call(this, event as never, listener);
		};
	});

	await bridge(second.page, "hudson:window:quit-preferences", {
		confirmQuit: false,
		keepInMenuBar: true,
	});
	const trayMeta = await until(async () => {
		const list = await second.app.evaluate(
			() =>
				(
					globalThis as {
						createdTrays?: Array<{ tooltip?: string; menuLabels?: string[] }>;
					}
				).createdTrays ?? [],
		);
		return list.length >= 1 ? list[0] : undefined;
	});
	expect(trayMeta.tooltip).toBe("Hudson");
	expect(trayMeta.menuLabels).toEqual(["Open Hudson", "New Window", "separator", "Quit Hudson"]);

	await second.app.evaluate(({ BrowserWindow }) => {
		for (const win of BrowserWindow.getAllWindows()) win.close();
	});
	await until(async () => {
		const count = await second.app.evaluate(
			({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
		);
		return count === 0 ? true : undefined;
	});

	const trayReopenPromise = second.app.waitForEvent("window", { timeout: 15_000 });
	await second.app.evaluate(() => {
		const list = (
			globalThis as {
				createdTrays?: Array<{ triggerOpen?: () => void }>;
			}
		).createdTrays;
		list?.[0]?.triggerOpen?.();
	});
	const trayReopened = await trayReopenPromise;
	await trayReopened.waitForLoadState();
	await expect(bridge(trayReopened, "hudson:app:info")).resolves.toMatchObject({ kind: "desktop" });

	await closeAppSafely(second.app);
}, 120_000);

test("DIR-05: live Electron room wires multi-window.ts with distinct windowIds, BroadcastChannel theme sync, single-leader outbox dispatch, and pagehide failover", async () => {
	await using stack = new AsyncDisposableStack();
	const daemonHome = await mkdtemp(join(tmpdir(), "hh-desktop-multiwin-daemon-"));
	stack.defer(() => rm(daemonHome, { recursive: true, force: true }));
	chmodSync(daemonHome, 0o700);

	const runtimeScope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(runtimeScope, Exit.void)));
	const supervisor = roomSupervisor(daemonHome);
	const runtime = await Effect.runPromise(
		startDaemonRuntime({
			homePath: daemonHome,
			version: "1.0.0",
			autoSpawnRunners: false,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
			rooms: supervisor,
		}).pipe(Scope.provide(runtimeScope)),
	);
	const discovery = JSON.parse(readFileSync(join(daemonHome, "daemon.json"), "utf8")) as {
		readonly ownerSock: string;
		readonly ownerToken: string;
	};
	const call = openOwnerSocket(discovery);
	const account = `acct_${"f".repeat(26)}`;
	const chiefThreadId = "thr_01J9MANT000000000000000095";
	await call("mission.network.configure", {
		projectId: account,
		profileId,
		homeHostId: runtime.identity.hostId,
		ops: { threadId: "thr_01J9MANT000000000000000094", hostId: runtime.identity.hostId, epoch: 1 },
		peers: [],
	});
	await call("account.op", {
		op: "setup",
		args: {
			accountId: account,
			profileId,
			chiefThreadId,
			ownerName: "Owner",
			timezone: "UTC",
		},
	});

	const env = await prepareLifecycleEnv(stack, "hh-desktop-multiwin-", {
		hudsonHome: daemonHome,
	});
	const { app, page: page1 } = await env.launch();
	await page1.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/(?:needs-you|chief|today|t\/)/u, {
		timeout: 30_000,
	});
	await page1.getByRole("button", { name: "Chief", exact: true }).click();
	await page1.locator('[data-slot="composer-textarea"]').waitFor({ timeout: 20_000 });
	await until(async () => {
		const locks = await page1.evaluate(async () => {
			const snap = await navigator.locks.query();
			return (snap.held ?? []).filter((lock) =>
				(lock.name ?? "").startsWith("hudson-outbox-leader:"),
			);
		});
		return locks.length === 1 ? locks[0] : undefined;
	}, 10_000);
	await page1.evaluate(() => {
		const g = window as unknown as {
			busLog?: Array<Record<string, unknown>>;
		};
		g.busLog = [];
		const ch = new BroadcastChannel("hudson-desktop-bus");
		ch.addEventListener("message", (ev) => {
			g.busLog?.push(ev.data as Record<string, unknown>);
		});
	});

	const secondWindowPromise = app.waitForEvent("window", { timeout: 20_000 });
	await bridge(page1, "hudson:window:open", "/today");
	const page2 = await secondWindowPromise;
	await page2.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/(?:needs-you|chief|today|t\/)/u, {
		timeout: 30_000,
	});
	await page2.locator('[data-slot="composer-textarea"]').waitFor({ timeout: 20_000 });

	expect(new URL(page2.url()).origin).toBe(new URL(page1.url()).origin);

	const state1 = await bridge<{ readonly windowId: string }>(page1, "hudson:window:state");
	const state2 = await bridge<{ readonly windowId: string }>(page2, "hudson:window:state");
	expect(typeof state1.windowId).toBe("string");
	expect(typeof state2.windowId).toBe("string");
	expect(state1.windowId).not.toBe(state2.windowId);

	await page2.evaluate(() => {
		const g = window as unknown as {
			busLog?: Array<Record<string, unknown>>;
		};
		g.busLog = [];
		const ch = new BroadcastChannel("hudson-desktop-bus");
		ch.addEventListener("message", (ev) => {
			g.busLog?.push(ev.data as Record<string, unknown>);
		});
	});

	const heldLock = await until(async () => {
		const locks = await page1.evaluate(async () => {
			const snap = await navigator.locks.query();
			return (snap.held ?? []).filter((lock) =>
				(lock.name ?? "").startsWith("hudson-outbox-leader:"),
			);
		});
		return locks.length === 1 ? locks[0] : undefined;
	}, 10_000);
	expect(heldLock.name).toMatch(new RegExp(`^hudson-outbox-leader:${account}:p_`));

	const initialTheme1 = await page1.evaluate(
		() =>
			document.querySelector('[data-slot="hudson-app-shell"]')?.getAttribute("data-theme") ??
			document.documentElement.getAttribute("data-theme") ??
			"dark",
	);
	const nextTheme = initialTheme1 === "light" ? "dark" : "light";
	await app.evaluate(({ BrowserWindow }, winId) => {
		const win1 = BrowserWindow.fromId(Number(winId));
		if (win1 && !win1.isDestroyed()) {
			win1.webContents.send("hudson:window:command", "app.settings");
		}
	}, state1.windowId);
	await page1.locator('[data-settings-screen-link="appearance"]').click();
	const themeLabel = nextTheme === "light" ? "Light" : "Dark";
	await page1.getByRole("button", { name: themeLabel }).click();

	await until(async () => {
		const snap = await page2.evaluate(() => ({
			root: document.documentElement.getAttribute("data-theme"),
			shell: document.querySelector('[data-slot="hudson-app-shell"]')?.getAttribute("data-theme"),
		}));
		return snap.root === nextTheme && snap.shell === nextTheme ? snap : undefined;
	}, 10_000);
	const themeMsgOnWin2 = await until(async () => {
		const log = await page2.evaluate(
			() => (window as unknown as { busLog?: Array<Record<string, unknown>> }).busLog ?? [],
		);
		return log.find((msg) => msg.kind === "theme.changed" && msg.theme === nextTheme);
	}, 10_000);
	expect(themeMsgOnWin2.windowId).toBe(state1.windowId);

	await page2.locator('[data-slot="composer-textarea"]').fill("Multi-window follower prompt");
	await page2.locator('[data-slot="composer-textarea"]').press("Enter");

	const leaderReceiptOnWin2 = await until(async () => {
		const log = await page2.evaluate(
			() => (window as unknown as { busLog?: Array<Record<string, unknown>> }).busLog ?? [],
		);
		return log.find((msg) => msg.kind === "outbox.receipt" && msg.status === "applied");
	}, 15_000);
	expect(leaderReceiptOnWin2.windowId).toBe(state1.windowId);

	const page1Errors: string[] = [];
	const page2Errors: string[] = [];
	page1.on("pageerror", (err) => page1Errors.push(err.message));
	page2.on("pageerror", (err) => page2Errors.push(err.message));

	await page1.locator('[data-slot="dialog-close"]').click();
	await page1.locator('[data-settings-open="false"]').waitFor({ timeout: 10_000 });
	await page1.locator('[data-slot="composer-textarea"]').waitFor({ timeout: 10_000 });

	const firstSubmitHeld = Promise.withResolvers<void>();
	const releaseFirstSubmit = Promise.withResolvers<void>();
	const releaseLastSubmit = Promise.withResolvers<void>();
	const requests: { requestId: string; text: string }[] = [];
	const requestKey = Schema.decodeUnknownSync(Schema.String);
	const message = Schema.decodeUnknownSync(
		Schema.Struct({ content: Schema.NonEmptyArray(Schema.Struct({ text: Schema.String })) }),
	);
	const appliedReceipts = () =>
		page2.evaluate(
			() =>
				(window as Window & { busLog?: Array<Record<string, unknown>> }).busLog
					?.filter((msg) => msg.kind === "outbox.receipt" && msg.status === "applied")
					.map((msg) => ({ requestId: msg.requestId, windowId: msg.windowId })) ?? [],
		);
	const queued = async () => {
		const result = (await call("thread.queue.list", { threadId: chiefThreadId })) as {
			readonly items: readonly { request_id: string; payload_json: string }[];
		};
		return result.items.map(({ request_id, payload_json }) => ({
			requestId: request_id,
			text: message(JSON.parse(payload_json)).content[0].text,
		}));
	};
	await page1.route("**/room/submit", async (route) => {
		const body = route.request().postDataJSON();
		requests.push({ requestId: requestKey(body.requestId), text: message(body).content[0].text });
		if (requests.length === 1) {
			firstSubmitHeld.resolve();
			await releaseFirstSubmit.promise;
		} else if (requests.length === 3) {
			await releaseLastSubmit.promise;
		}
		await route.continue();
	});

	await page1.locator('[data-slot="composer-textarea"]').fill("Concurrent leader delayed prompt");
	await page1.locator('[data-slot="composer-textarea"]').press("Enter");
	await Promise.race([
		firstSubmitHeld.promise,
		Bun.sleep(15_000).then(() => {
			throw new Error("Timed out waiting for intercepted /room/submit on leader page1");
		}),
	]);

	await page2.locator('[data-slot="composer-textarea"]').fill("Concurrent follower prompt 1");
	await page2.locator('[data-slot="composer-textarea"]').press("Enter");
	await until(async () => {
		const value = await page2.locator('[data-slot="composer-textarea"]').inputValue();
		return value === "" ? true : undefined;
	}, 5_000);
	await page2.locator('[data-slot="composer-textarea"]').fill("Concurrent follower prompt 2");
	await page2.locator('[data-slot="composer-textarea"]').press("Enter");
	await until(async () => {
		const value = await page2.locator('[data-slot="composer-textarea"]').inputValue();
		return value === "" ? true : undefined;
	}, 5_000);

	const initial = {
		requestId: requestKey(leaderReceiptOnWin2.requestId),
		text: "Multi-window follower prompt",
	};
	const expectedReceipts = () =>
		[initial, ...requests].map(({ requestId }) => ({ requestId, windowId: state1.windowId }));
	const deadline = performance.now() + 35_000;
	releaseFirstSubmit.resolve();
	try {
		await until(
			async () => (requests.length >= 3 ? true : undefined),
			deadline - performance.now(),
		).catch(async (cause) => {
			const progress = {
				requests,
				queue: await queued(),
				applied: await appliedReceipts(),
				page1Errors,
				page2Errors,
			};
			throw new Error(`Incomplete desktop delivery. ${JSON.stringify(progress)}`, { cause });
		});
		expect(requests.map((r) => r.text)).toEqual([
			"Concurrent leader delayed prompt",
			"Concurrent follower prompt 1",
			"Concurrent follower prompt 2",
		]);
		expect(await queued()).toEqual([initial, ...requests.slice(0, 2)]);
		await until(
			async () => ((await appliedReceipts()).length >= 3 ? true : undefined),
			2_000,
		).catch(async () => {
			throw new Error(
				`A blocked message delayed an earlier confirmation. Received ${JSON.stringify(await appliedReceipts())}`,
			);
		});
		expect(await appliedReceipts()).toEqual(expectedReceipts().slice(0, 3));
	} finally {
		releaseLastSubmit.resolve();
	}
	await until(
		async () => ((await appliedReceipts()).length >= 4 ? true : undefined),
		deadline - performance.now(),
	);
	expect(requests).toHaveLength(3);
	expect(new Set([initial, ...requests].map((row) => row.requestId)).size).toBe(4);
	expect(await queued()).toEqual([initial, ...requests]);
	expect(await appliedReceipts()).toEqual(expectedReceipts());
	await page1.unroute("**/room/submit");
	expect(page1Errors.filter((m) => m.includes("lease_lost"))).toEqual([]);
	expect(page2Errors.filter((m) => m.includes("lease_lost"))).toEqual([]);

	const inFlight = "Accepted before the sending window closes";
	const sentAfter = "Post-failover prompt";
	const follower = page2.locator('[data-slot="composer-textarea"]');
	const secondWindowIds: string[] = [];
	page2.on("request", (request) => {
		if (request.url().endsWith("/room/submit"))
			secondWindowIds.push(requestKey(request.postDataJSON().requestId));
	});
	await follower.fill(inFlight);
	await follower.press("Enter");
	const accepted = await until(
		async () => (await queued()).find((row) => row.text === inFlight),
		10_000,
	);
	expect(await appliedReceipts()).toEqual(expectedReceipts());
	expect(secondWindowIds).toEqual([]);
	await page1.close();

	const leadership = () =>
		page2.evaluate(
			() =>
				(window as Window & { busLog?: Array<Record<string, unknown>> }).busLog
					?.filter((msg) => msg.kind === "leader.released" || msg.kind === "leader.announced")
					.map((msg) => ({ kind: msg.kind, windowId: msg.windowId })) ?? [],
		);
	const takeover = await until(async () => {
		const events = await leadership();
		return events.some((msg) => msg.kind === "leader.released") &&
			events.some((msg) => msg.kind === "leader.announced" && msg.windowId === state2.windowId)
			? events
			: undefined;
	}, 10_000).catch(async (cause) => {
		const progress = { events: await leadership(), secondWindowIds, queue: await queued() };
		throw new Error(`Incomplete desktop handoff. ${JSON.stringify(progress)}`, { cause });
	});
	expect(takeover.filter((msg) => msg.kind === "leader.released")).toEqual([
		{ kind: "leader.released", windowId: state1.windowId },
	]);
	expect(takeover.filter((msg) => msg.windowId === state2.windowId)).toEqual([
		{ kind: "leader.announced", windowId: state2.windowId },
	]);

	const heldAfterFailover = await until(async () => {
		const locks = await page2.evaluate(async () => {
			const snap = await navigator.locks.query();
			return (snap.held ?? []).filter((lock) =>
				(lock.name ?? "").startsWith("hudson-outbox-leader:"),
			);
		});
		return locks.length === 1 ? locks[0] : undefined;
	}, 10_000);
	expect(heldAfterFailover.name).toBe(heldLock.name);

	await follower.fill(sentAfter);
	await follower.press("Enter");
	await until(async () => ((await appliedReceipts()).length >= 6 ? true : undefined), 20_000);
	const queueAfterFailover = await queued();
	expect(secondWindowIds).toHaveLength(2);
	expect(secondWindowIds[0]).toBe(accepted.requestId);
	expect(queueAfterFailover).toEqual([
		initial,
		...requests,
		accepted,
		{ requestId: requestKey(secondWindowIds[1]), text: sentAfter },
	]);
	expect(new Set(queueAfterFailover.map((row) => row.requestId)).size).toBe(6);
	expect(await appliedReceipts()).toEqual([
		...expectedReceipts(),
		...secondWindowIds.map((requestId) => ({ requestId, windowId: state2.windowId })),
	]);
	const postFailoverBroadcast = await page2.evaluate(
		() =>
			((window as unknown as { busLog?: Array<Record<string, unknown>> }).busLog ?? []).filter(
				(msg) => msg.kind === "outbox.receipt",
			).length,
	);
	expect(postFailoverBroadcast).toBe(6);
	expect(page2Errors).toEqual([]);

	await closeAppSafely(app);
}, 180_000);

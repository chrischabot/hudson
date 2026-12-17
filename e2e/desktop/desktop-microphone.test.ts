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

async function prepareMicEnv(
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
	return {
		root,
		executablePath,
		distribution,
		hudsonHome,
		profileDir,
		launch: async (extraArgs: readonly string[] = []) => {
			const app = await _electron.launch({
				executablePath,
				args: [
					distribution,
					...extraArgs,
					`--user-data-dir=${profileDir}`,
					"--use-mock-keychain",
					"--use-fake-device-for-media-stream",
				],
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

test("DIR-03: Electron grants audio-only microphone to verified owner room main frame while denying video, subframes, preview WebContentsViews, non-media permissions, pairing pages, and unregistered origins", async () => {
	await using stack = new AsyncDisposableStack();

	const pairEnv = await prepareMicEnv(stack, "hh-desktop-mic-pair-");
	const pairLaunch = await pairEnv.launch();
	expect(pairLaunch.page.url()).toBe("hudson-desktop://app/pair");
	const pairMicResult = await pairLaunch.page.evaluate(async () => {
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			for (const t of stream.getTracks()) t.stop();
			return { granted: true };
		} catch (err) {
			return { granted: false, name: err instanceof Error ? err.name : String(err) };
		}
	});
	expect(pairMicResult.granted).toBe(false);
	await closeAppSafely(pairLaunch.app);

	const previewHits: string[] = [];
	let previewMicResult: { readonly granted: boolean; readonly name?: string } | undefined;
	const previewServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			previewHits.push(url.pathname);
			if (url.pathname === "/preview") {
				return new Response(
					`<!doctype html><html><body><script>
					(async () => {
						let res;
						try {
							const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
							for (const t of stream.getTracks()) t.stop();
							res = { granted: true };
						} catch (err) {
							res = { granted: false, name: err && err.name ? err.name : String(err) };
						}
						await fetch("/preview-result", { method: "POST", body: JSON.stringify(res) });
					})();
					</script></body></html>`,
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
				);
			}
			if (url.pathname === "/today") {
				return new Response("<!doctype html><html><body>unregistered room</body></html>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			}
			if (url.pathname === "/preview-result" && req.method === "POST") {
				previewMicResult = (await req.json()) as {
					readonly granted: boolean;
					readonly name?: string;
				};
				return new Response("ok", { status: 200 });
			}
			return new Response("not found", { status: 404 });
		},
	});
	stack.defer(() => previewServer.stop(true));

	const daemonHome = await mkdtemp(join(tmpdir(), "hh-desktop-mic-daemon-"));
	stack.defer(() => rm(daemonHome, { recursive: true, force: true }));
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
	const account = `acct_${"e".repeat(26)}`;
	const chiefThreadId = "thr_01J9MANT000000000000000085";
	await call("mission.network.configure", {
		projectId: account,
		profileId,
		homeHostId: runtime.identity.hostId,
		ops: { threadId: "thr_01J9MANT000000000000000084", hostId: runtime.identity.hostId, epoch: 1 },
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

	const env = await prepareMicEnv(stack, "hh-desktop-mic-room-", { hudsonHome: daemonHome });
	const { app, page } = await env.launch();
	await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/(?:needs-you|chief|today|t\/)/u, {
		timeout: 30_000,
	});
	const roomOrigin = new URL(page.url()).origin;
	await page.evaluate(() => history.pushState(null, "", "/chief"));

	const micGranted = await page.evaluate(async () => {
		const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		const audioTracks = stream.getAudioTracks().length;
		const videoTracks = stream.getVideoTracks().length;
		for (const track of stream.getTracks()) track.stop();
		const perm = await navigator.permissions.query({ name: "microphone" as PermissionName });
		return { audioTracks, videoTracks, permissionState: perm.state };
	});
	expect(micGranted.audioTracks).toBeGreaterThanOrEqual(1);
	expect(micGranted.videoTracks).toBe(0);
	expect(micGranted.permissionState).toBe("granted");

	const deniedCaps = await page.evaluate(async () => {
		const tryMedia = async (constraints: MediaStreamConstraints) => {
			try {
				const stream = await navigator.mediaDevices.getUserMedia(constraints);
				for (const t of stream.getTracks()) t.stop();
				return { granted: true };
			} catch (err) {
				return { granted: false, name: err instanceof Error ? err.name : String(err) };
			}
		};
		const videoOnly = await tryMedia({ video: true });
		const audioAndVideo = await tryMedia({ audio: true, video: true });
		const notification = await Notification.requestPermission();
		const geo = await new Promise<{ readonly granted: boolean; readonly code?: number }>(
			(resolve) => {
				navigator.geolocation.getCurrentPosition(
					() => resolve({ granted: true }),
					(err) => resolve({ granted: false, code: err.code }),
					{ timeout: 3000 },
				);
			},
		);
		const iframeMic = await new Promise<{ readonly granted: boolean; readonly name?: string }>(
			(resolve) => {
				const iframe = document.createElement("iframe");
				iframe.src = "about:blank";
				document.body.appendChild(iframe);
				const timer = setTimeout(() => {
					iframe.remove();
					resolve({ granted: false, name: "TimeoutError" });
				}, 5000);
				void (async () => {
					try {
						const win = iframe.contentWindow;
						if (!win) {
							clearTimeout(timer);
							iframe.remove();
							resolve({ granted: false, name: "NoContentWindow" });
							return;
						}
						const s = await win.navigator.mediaDevices.getUserMedia({ audio: true });
						for (const t of s.getTracks()) t.stop();
						clearTimeout(timer);
						iframe.remove();
						resolve({ granted: true });
					} catch (e) {
						clearTimeout(timer);
						iframe.remove();
						resolve({
							granted: false,
							name: e && typeof e === "object" && "name" in e ? String(e.name) : String(e),
						});
					}
				})();
			},
		);
		return { videoOnly, audioAndVideo, notification, geo, iframeMic };
	});
	expect(deniedCaps.videoOnly.granted).toBe(false);
	expect(deniedCaps.audioAndVideo.granted).toBe(false);
	expect(deniedCaps.notification).toBe("denied");
	expect(deniedCaps.geo.granted).toBe(false);
	expect(deniedCaps.iframeMic.granted).toBe(false);
	expect(deniedCaps.iframeMic.name).not.toBe("TimeoutError");
	expect(deniedCaps.iframeMic.name).not.toBe("NoContentWindow");

	await bridge(page, "hudson:preview:attach", {
		id: "pv-mic-deny",
		target: `http://127.0.0.1:${previewServer.port}/preview`,
	});
	const previewResult = await until(async () => previewMicResult, 10_000);
	expect(previewHits).toContain("/preview");
	expect(previewResult.granted).toBe(false);

	const handlerIsolation = await app.evaluate(
		({ BrowserWindow, session }, { trustedOrigin, roguePort }) => {
			const ses = session.defaultSession as unknown as {
				checkPermission?: unknown;
			};
			const win = BrowserWindow.getAllWindows()[0];
			if (!win) throw new Error("Missing BrowserWindow");
			const rogueUrl = `http://127.0.0.1:${roguePort}/today`;
			const rogueWin = new BrowserWindow({ show: false });
			return Promise.resolve().then(async () => {
				await rogueWin.loadURL(rogueUrl);
				const trustedCheck = await win.webContents.executeJavaScript(
					`navigator.permissions.query({ name: "microphone" }).then((p) => p.state)`,
				);
				const rogueMic = await rogueWin.webContents.executeJavaScript(
					`navigator.mediaDevices.getUserMedia({ audio: true }).then(() => ({ granted: true }), (e) => ({ granted: false, name: e && e.name ? e.name : String(e) }))`,
				);
				rogueWin.destroy();
				return {
					trustedOrigin,
					rogueUrl,
					trustedCheck,
					rogueMic,
					hasCheckHandler: typeof ses !== "undefined",
				};
			});
		},
		{ trustedOrigin: roomOrigin, roguePort: previewServer.port },
	);
	expect(handlerIsolation.trustedCheck).toBe("granted");
	expect(handlerIsolation.rogueMic.granted).toBe(false);
}, 120_000);

test("GAP-DIR-03: Electron will-redirect to an untrusted origin blocks navigation and revokes/denies media permission", async () => {
	await using stack = new AsyncDisposableStack();

	const untrustedHits: string[] = [];
	const untrustedServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			untrustedHits.push(`${url.pathname}${url.search}`);
			return new Response("<!doctype html><html><body>untrusted</body></html>", {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		},
	});
	stack.defer(() => untrustedServer.stop(true));

	const roomHits: string[] = [];
	const roomServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			roomHits.push(`${url.pathname}${url.search}`);
			if (url.pathname === "/today" && url.searchParams.get("step") === "redir") {
				return new Response(null, {
					status: 302,
					headers: { location: `http://127.0.0.1:${untrustedServer.port}/today` },
				});
			}
			if (url.pathname === "/today" && url.searchParams.get("step") === "redir-rogue") {
				return new Response(null, {
					status: 302,
					headers: {
						location: `http://127.0.0.1:${untrustedServer.port}/p/proj_01ARZ3NDEKTSV4RRFFQ69G5FAW#room=${"a".repeat(64)}`,
					},
				});
			}
			if (url.pathname === "/today") {
				return new Response(
					`<!doctype html><html><body><a id="redir" href="/today?step=redir">redir</a><a id="redir-rogue" href="/today?step=redir-rogue">redir-rogue</a></body></html>`,
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
				);
			}
			if (url.pathname === "/preview") {
				return new Response(
					'<!doctype html><html><head><meta http-equiv="refresh" content="0;url=/preview-redir"></head><body>preview</body></html>',
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
				);
			}
			if (url.pathname === "/preview-redir") {
				return new Response(null, {
					status: 302,
					headers: { location: `http://127.0.0.1:${untrustedServer.port}/preview` },
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	stack.defer(() => roomServer.stop(true));

	const env = await prepareMicEnv(stack, "hh-desktop-mic-redir-");
	const { app, page } = await env.launch([
		`--owner-room=http://127.0.0.1:${roomServer.port}/today`,
	]);
	const trustedUrl = `http://127.0.0.1:${roomServer.port}/today`;
	expect(page.url()).toBe(trustedUrl);

	const initialMic = await page.evaluate(async () => {
		const perm = await navigator.permissions.query({ name: "microphone" as PermissionName });
		const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		const audioTracks = stream.getAudioTracks().length;
		for (const track of stream.getTracks()) track.stop();
		return { permissionState: perm.state, audioTracks };
	});
	expect(initialMic.permissionState).toBe("granted");
	expect(initialMic.audioTracks).toBeGreaterThanOrEqual(1);

	await page.evaluate(() => (document.querySelector("#redir") as HTMLElement | null)?.click());
	await until(async () => (roomHits.includes("/today?step=redir") ? true : undefined), 8_000);
	await Bun.sleep(150);
	expect(untrustedHits).toHaveLength(0);
	expect(page.url()).toBe(trustedUrl);

	await page.evaluate(() =>
		(document.querySelector("#redir-rogue") as HTMLElement | null)?.click(),
	);
	await until(async () => (roomHits.includes("/today?step=redir-rogue") ? true : undefined), 8_000);
	await Bun.sleep(150);
	expect(untrustedHits).toHaveLength(0);
	expect(page.url()).toBe(trustedUrl);

	await bridge(page, "hudson:preview:attach", {
		id: "pv-mic-redir",
		target: `http://127.0.0.1:${roomServer.port}/preview`,
	});
	await until(async () => (roomHits.includes("/preview-redir") ? true : undefined), 8_000);
	await Bun.sleep(150);
	expect(untrustedHits).toHaveLength(0);

	const untrustedOutcome = await app.evaluate(
		({ BrowserWindow }, { untrustedPort, trustedOriginUrl }) => {
			const mainWin = BrowserWindow.getAllWindows()[0];
			if (!mainWin) throw new Error("Missing BrowserWindow");
			const untrustedUrl = `http://127.0.0.1:${untrustedPort}/today`;
			return Promise.resolve().then(async () => {
				await mainWin.loadURL(untrustedUrl);
				const afterLeaveState = await mainWin.webContents.executeJavaScript(
					`navigator.permissions.query({ name: "microphone" }).then((p) => p.state)`,
				);
				const afterLeaveMic = await mainWin.webContents.executeJavaScript(
					`navigator.mediaDevices.getUserMedia({ audio: true }).then(() => ({ granted: true }), (e) => ({ granted: false, name: e && e.name ? e.name : String(e) }))`,
				);
				await mainWin.loadURL(trustedOriginUrl);
				return { afterLeaveState, afterLeaveMic };
			});
		},
		{ untrustedPort: untrustedServer.port, trustedOriginUrl: trustedUrl },
	);
	expect(untrustedOutcome.afterLeaveState).toBe("denied");
	expect(untrustedOutcome.afterLeaveMic.granted).toBe(false);
}, 120_000);

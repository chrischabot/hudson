import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, type ElectronApplication } from "playwright";
import { buildDesktopRoom } from "../../apps/desktop/src/build-owner-room.ts";
import { createAccount } from "../edge/admin.ts";
import { hudson, startDaemon } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";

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

async function closeApp(app: ElectronApplication) {
	await Promise.race([
		app.close().catch(() => undefined),
		Bun.sleep(3_000).then(() => {
			try {
				app.process().kill("SIGKILL");
			} catch {}
		}),
	]);
}

async function enrolledDesktop(stack: AsyncDisposableStack, daemonEnv: Record<string, string>) {
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	await owner.enableDeviceCodes();
	const home = await mkdtemp(join(tmpdir(), "hh-desktop-remote-host-"));
	stack.defer(() => rm(home, { recursive: true, force: true }));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	await startDaemon(stack, home, { HUDSON_RTC_ICE_SERVERS: "", ...daemonEnv });

	const root = await mkdtemp(join(tmpdir(), "hh-desktop-remote-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const executablePath = await electronRuntime(root);
	const distribution = await buildDesktopRoom(join(root, "distribution"));
	const userHome = join(root, "user-home");
	const fakeBin = join(root, "fakebin");
	for (const dir of [userHome, join(userHome, ".config"), join(root, "profile"), fakeBin])
		mkdirSync(dir, { recursive: true });
	for (const tool of ["launchctl", "systemctl"]) {
		writeFileSync(join(fakeBin, tool), "#!/bin/sh\nexit 0\n");
		chmodSync(join(fakeBin, tool), 0o755);
	}
	const cli = join(root, "hudson-cli");
	writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
	chmodSync(cli, 0o755);
	const app = await _electron.launch({
		executablePath,
		args: [
			distribution,
			`--user-data-dir=${join(root, "profile")}`,
			"--use-mock-keychain",
			"--disable-features=WebRtcHideLocalIpsWithMdns,LocalNetworkAccessChecks",
		],
		env: {
			HUDSON_HOME: join(root, "hudson-home"),
			HUDSON_CLI: cli,
			HOME: userHome,
			XDG_CONFIG_HOME: join(userHome, ".config"),
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
			LANG: "en_US.UTF-8",
		},
	});
	stack.defer(() => closeApp(app));
	const page = await app.firstWindow({ timeout: 20_000 });
	await page.waitForURL("hudson-desktop://app/pair");
	await page.locator('input[name="origin"]').fill(cp.origin);
	await page.locator('input[name="account"]').fill(owner.account);
	await page.getByRole("button", { name: "Get a device code" }).click();
	const code = page.locator('[data-slot="device-code"]');
	await code.waitFor({ timeout: 30_000 });
	await owner.approveDeviceCode(
		(await code.getAttribute("data-attempt-id")) ?? "",
		(await code.textContent()) ?? "",
	);
	await page.waitForURL("hudson-desktop://app/remote", { timeout: 30_000 });
	const badges = page.locator('[data-slot="hosts-screen"] [data-slot="host-badges"]');
	await badges.getByText("Connected").waitFor({ timeout: 45_000 });
	return badges;
}

test("a desktop enrolled by typed device code reaches the account's host over the hub relay and moves to WebRTC", async () => {
	await using stack = new AsyncDisposableStack();
	const badges = await enrolledDesktop(stack, {});
	await badges.getByText("rtc", { exact: true }).waitFor({ timeout: 45_000 });
}, 240_000);

test("a desktop enrolled by typed device code learns the host's LAN listener and moves its session onto the LAN carrier", async () => {
	await using stack = new AsyncDisposableStack();
	const badges = await enrolledDesktop(stack, { HUDSON_LAN_LISTEN: "127.0.0.1:0" });
	await badges.getByText("lan", { exact: true }).waitFor({ timeout: 45_000 });
}, 240_000);

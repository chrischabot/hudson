import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "playwright";
import { buildDesktopRoom } from "../../apps/desktop/src/build-owner-room.ts";

const CLI = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

export async function electronRuntime(dir: string) {
	if (process.env.HUDSON_ELECTRON_EXECUTABLE) return process.env.HUDSON_ELECTRON_EXECUTABLE;
	const cache = join(homedir(), "Library/Caches/electron");
	for (const hash of existsSync(cache) ? await readdir(cache) : []) {
		const archive = join(cache, hash, `electron-v45.3.4-darwin-${process.arch}.zip`);
		if (existsSync(archive) && (await Bun.spawn(["ditto", "-xk", archive, dir]).exited) === 0)
			return join(dir, "Electron.app/Contents/MacOS/Electron");
	}
	throw new Error("Install the workspace Electron runtime or set HUDSON_ELECTRON_EXECUTABLE.");
}

export async function prepareIsolatedDesktopEnv(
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
	const cliLog = join(root, "cli-calls.jsonl");
	const cli = join(root, "hudson-cli");
	writeFileSync(
		cli,
		`#!/bin/sh\nprintf '%s\\n' "$(${process.execPath} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@")" >> "${cliLog}"\nexec "${process.execPath}" "${CLI}" "$@"\n`,
	);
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
		fakeBin,
		cli,
		cliLog,
		launch: async (
			extraArgs: readonly string[] = [],
			extraEnv: Readonly<Record<string, string>> = {},
		) => {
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
					...extraEnv,
				},
			});
			stack.defer(() =>
				Promise.race([
					app.close(),
					Bun.sleep(3_000).then(() => {
						try {
							app.process().kill("SIGKILL");
						} catch {}
					}),
				]),
			);
			const page = await app.firstWindow({ timeout: 20_000 });
			await page.waitForLoadState();
			page.setDefaultTimeout(15_000);
			return { app, page };
		},
	};
}

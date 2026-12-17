import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeCall } from "@hudson/host/fleet";
import * as Effect from "effect/Effect";

const main = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url).pathname;

const script = async (path: string, argv: readonly string[]) => {
	await writeFile(path, `#!/bin/sh\nexec ${argv.map((a) => `'${a}'`).join(" ")} "$@"\n`);
	await chmod(path, 0o755);
};

export async function installDoubles(clean: AsyncDisposableStack) {
	const dir = await mkdtemp(join(tmpdir(), "hh-env-"));
	const previous = process.env.PATH;
	process.env.PATH = `${dir}:${previous ?? "/usr/bin:/bin"}`;
	clean.defer(async () => {
		process.env.PATH = previous;
		await rm(dir, { recursive: true, force: true });
	});
	await script(join(dir, "hudson"), [process.execPath, main]);
	await script(join(dir, "ssh"), [process.execPath, fixture("ssh.ts"), dir]);
	await script(join(dir, "docker"), [process.execPath, fixture("engine.ts"), dir, "docker"]);
	await script(join(dir, "container"), [process.execPath, fixture("engine.ts"), dir, "container"]);
	await writeFile(join(dir, "ssh-hosts.json"), "{}");
	const lines = async (name: string) =>
		(await readFile(join(dir, name), "utf8").catch(() => ""))
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	return {
		dir,
		sshHost: async (
			alias: string,
			home:
				| string
				| {
						readonly home: string;
						readonly bare?: boolean;
						readonly password?: string;
						readonly fingerprint?: string;
				  },
		) => {
			const hosts = JSON.parse(await readFile(join(dir, "ssh-hosts.json"), "utf8"));
			await writeFile(join(dir, "ssh-hosts.json"), JSON.stringify({ ...hosts, [alias]: home }));
		},
		askpassPrompts: () => lines("askpass.log"),
		execs: () => lines("exec.log"),
		engineCalls: (binary = "docker") => lines(`${binary}.log`),
		engineState: async (binary = "docker") =>
			JSON.parse(await readFile(join(dir, `${binary}-state.json`), "utf8")) as {
				boxes: Record<string, { running: boolean; pid?: number; cpus?: string; memory?: string }>;
				volumes: string[];
			},
		cli: async (home: string, args: readonly string[], stdin?: string) => {
			const proc = Bun.spawn([process.execPath, main, ...args], {
				env: { PATH: process.env.PATH, HUDSON_HOME: home, LANG: "en_US.UTF-8" },
				stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { stdout, stderr, code };
		},
		viaProxy: (home: string, host: string) => (method: string, params: Record<string, unknown>) =>
			Effect.runPromise(
				routeCall(
					[
						"env",
						`PATH=${process.env.PATH}`,
						`HUDSON_HOME=${home}`,
						process.execPath,
						main,
						"proxy",
						"--host",
						host,
					],
					method,
					params,
					60_000,
				),
			),
	};
}

import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnerSocketRefusal, openOwnerSocket } from "@hudson/client/owner-socket";

const main = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

export async function startParent(
	clean: AsyncDisposableStack,
	env: Readonly<Record<string, string>> = {},
) {
	const home = await mkdtemp(join(tmpdir(), "hh-ssh-parent-"));
	const daemon = Bun.spawn([process.execPath, main, "daemon", "run"], {
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HUDSON_HOME: home,
			LANG: "en_US.UTF-8",
			...env,
		},
		stdout: "ignore",
		stderr: "pipe",
	});
	clean.defer(async () => {
		daemon.kill("SIGTERM");
		await daemon.exited;
		await rm(home, { recursive: true, force: true });
	});
	const deadline = performance.now() + 30_000;
	while (!existsSync(join(home, "daemon.json"))) {
		if (daemon.exitCode !== null || performance.now() > deadline)
			throw new Error(await new Response(daemon.stderr).text());
		await Bun.sleep(100);
	}
	const discovery = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
	const call = openOwnerSocket(discovery, 240_000);
	const routes: string[] = [];
	clean.defer(() => {
		for (const path of routes) rmSync(path, { force: true });
	});
	return {
		home,
		hostId: (JSON.parse(readFileSync(join(home, "identity.json"), "utf8")) as { hostId: string })
			.hostId,
		identityPem: (
			JSON.parse(readFileSync(join(home, "identity.json"), "utf8")) as {
				ed25519PublicKeyPem: string;
			}
		).ed25519PublicKeyPem,
		call,
		forgetMaster: async (host: string) => {
			const { route } = (await call("host.route", { host })) as { route: string[] };
			const option = route.find((part) => part.startsWith("ControlPath="));
			if (option) routes.push(option.slice("ControlPath=".length));
		},
	};
}

export const refusal = async (pending: Promise<unknown>) => {
	const error = await pending.then(
		() => undefined,
		(cause: unknown) => cause,
	);
	if (!(error instanceof OwnerSocketRefusal)) throw new Error(`Expected a refusal, got ${error}`);
	const details = error.details as {
		readonly message: string;
		readonly details?: Record<string, unknown>;
	};
	return { code: error.code, message: details.message, details: details.details ?? {} };
};

export const stopTarget = (home: string) => {
	const record = join(home, "daemon.json");
	if (!existsSync(record)) return;
	try {
		process.kill((JSON.parse(readFileSync(record, "utf8")) as { pid: number }).pid, "SIGKILL");
	} catch {}
};

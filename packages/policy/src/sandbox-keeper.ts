import { dlopen, FFIType } from "bun:ffi";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { applyLinuxExternalPreExecConfinement } from "./sandbox-linux.ts";

const PR_SET_DUMPABLE = 4;
const PR_SET_CHILD_SUBREAPER = 36;

export const SANDBOX_KEEPER_ROLE_FLAG = "--role=sandbox-keeper";

interface KeeperSpawnSpec {
	readonly executable: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly cwd: string;
}

export function buildKeeperSpawnSpec(options: {
	readonly cliExecutable: string;
	readonly childArgv: readonly [string, ...string[]];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	readonly externalTurn?: boolean;
}): KeeperSpawnSpec {
	const keeperEnv: Record<string, string> = {
		...options.env,
		HUDSON_KEEPER_ARG_COUNT: String(options.childArgv.length),
		...(options.externalTurn ? { HUDSON_EXTERNAL_TURN: "1" } : {}),
	};
	for (let i = 0; i < options.childArgv.length; i++) {
		const arg = options.childArgv[i];
		if (arg !== undefined) {
			keeperEnv[`HUDSON_KEEPER_ARG_${i}`] = arg;
		}
	}
	return {
		executable: options.cliExecutable,
		args: [SANDBOX_KEEPER_ROLE_FLAG],
		env: keeperEnv,
		cwd: options.cwd,
	};
}

export function readKeeperChildArgv(
	env: Readonly<Record<string, string | undefined>>,
): readonly [string, ...string[]] | undefined {
	const rawCount = env.HUDSON_KEEPER_ARG_COUNT;
	if (!rawCount || !/^\d+$/u.test(rawCount)) return undefined;
	const count = Number(rawCount);
	if (!Number.isSafeInteger(count) || count < 1 || count > 4096) return undefined;
	const argv: string[] = [];
	for (let i = 0; i < count; i++) {
		const val = env[`HUDSON_KEEPER_ARG_${i}`];
		if (val === undefined) return undefined;
		argv.push(val);
	}
	return argv as [string, ...string[]];
}

const openKeeperLib = () =>
	dlopen("libc.so.6", {
		prctl: {
			args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
			returns: FFIType.i32,
		},
	});

export function configureLinuxKeeperProcess(externalTurn: boolean): void {
	if (process.platform !== "linux") return;
	let lib: ReturnType<typeof openKeeperLib>;
	try {
		lib = openKeeperLib();
	} catch {
		return;
	}
	const { prctl } = lib.symbols;
	prctl(PR_SET_CHILD_SUBREAPER, 1n, 0n, 0n, 0n);
	if (externalTurn) {
		prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n);
	}
}

export function isToolSessionEnviron(environBytes: Uint8Array): boolean {
	const entries = new TextDecoder("utf-8", { fatal: false }).decode(environBytes).split("\0");
	for (const entry of entries) {
		if (
			entry.startsWith("HUDSON_TOOL_SESSION=") ||
			entry.startsWith("HUDSON_EXTERNAL_TURN=") ||
			entry.startsWith("HUDSON_KEEPER_ARG_COUNT=")
		) {
			return true;
		}
	}
	return false;
}

export function isPidToolSessionSync(pid: number): boolean {
	if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 1) return false;
	try {
		return isToolSessionEnviron(readFileSync(`/proc/${pid}/environ`));
	} catch {
		return false;
	}
}

export async function runSandboxKeeperCli(): Promise<number> {
	const childArgv = readKeeperChildArgv(process.env);
	if (!childArgv) {
		process.stderr.write("sandbox-keeper: missing child argv environment\n");
		return 2;
	}
	const externalTurn = process.env.HUDSON_EXTERNAL_TURN === "1";
	configureLinuxKeeperProcess(externalTurn);
	if (externalTurn) {
		applyLinuxExternalPreExecConfinement();
	}

	const childEnv: Record<string, string | undefined> = { ...process.env };
	delete childEnv.HUDSON_KEEPER_ARG_COUNT;
	for (const key of Object.keys(childEnv)) {
		if (key.startsWith("HUDSON_KEEPER_ARG_")) {
			delete childEnv[key];
		}
	}
	childEnv.HUDSON_TOOL_SESSION = "1";

	const child = spawn(childArgv[0], childArgv.slice(1), {
		cwd: process.cwd(),
		env: childEnv,
		stdio: "inherit",
		detached: true,
	});

	const forwardSignal = (sig: NodeJS.Signals) => {
		if (child.pid && child.pid > 1) {
			try {
				process.kill(-child.pid, sig);
			} catch {
				try {
					child.kill(sig);
				} catch {}
			}
		}
	};
	for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
		process.on(sig, () => forwardSignal(sig));
	}

	return await new Promise<number>((resolve) => {
		child.once("error", () => resolve(127));
		child.once("close", (code, sig) => {
			if (code !== null) resolve(code);
			else if (sig !== null) resolve(128);
			else resolve(1);
		});
	});
}

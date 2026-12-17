import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { terminateProcessGroup, trackSubprocess } from "../process-group.ts";

const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

export function hudsonProcess(
	home: string,
	args: readonly string[],
	stdin?: string,
	extraEnv?: Readonly<Record<string, string>>,
	options?: { readonly detached?: boolean },
) {
	return Bun.spawn([process.execPath, MAIN, ...args], {
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HUDSON_HOME: home,
			LANG: "en_US.UTF-8",
			...extraEnv,
		},
		...(options?.detached !== undefined ? { detached: options.detached } : {}),
		stdin: stdin !== undefined ? new TextEncoder().encode(stdin) : "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
}

export async function hudson(home: string, args: readonly string[], stdin?: string) {
	const proc = hudsonProcess(home, args, stdin);
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
}

export async function readLines(
	stream: ReadableStream<Uint8Array>,
	until: (lines: readonly string[]) => boolean,
): Promise<string[]> {
	const lines: string[] = [];
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	while (!until(lines)) {
		const { value, done } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const parts = buffer.split("\n");
		buffer = parts.pop() ?? "";
		lines.push(...parts);
	}
	reader.releaseLock();
	return lines;
}

export async function waitFor<T>(
	probe: () => Promise<T | undefined> | T | undefined,
	timeoutMs = 20_000,
) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("Timed out waiting for journey state");
		await Bun.sleep(50);
	}
}

export interface Discovery {
	readonly pid: number;
	readonly hostId: string;
	readonly daemonSock: string;
	readonly ownerSock: string;
	readonly token: string;
	readonly ownerToken: string;
	readonly sspWebSocket?: string;
	readonly lanAddresses?: readonly string[];
}

export async function startDaemon(
	stack: AsyncDisposableStack,
	home: string,
	extraEnv?: Readonly<Record<string, string>>,
) {
	const proc = hudsonProcess(home, ["daemon", "run"], undefined, extraEnv, { detached: true });
	trackSubprocess(proc);
	const stderr = new Response(proc.stderr).text();
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		await terminateProcessGroup(proc, 10_000);
	};
	stack.defer(stop);
	try {
		const discovery = await waitFor(async () => {
			if (proc.exitCode !== null) throw new Error(`daemon exited: ${await stderr}`);
			const path = join(home, "daemon.json");
			if (!existsSync(path)) return undefined;
			try {
				const record = JSON.parse(readFileSync(path, "utf8")) as Discovery;
				return record.pid === proc.pid ? record : undefined;
			} catch {
				return undefined;
			}
		}, 60_000);
		return { proc, discovery, stop, stderr };
	} catch (err) {
		await stop();
		throw err;
	}
}

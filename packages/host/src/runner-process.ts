import { readProcessIdentitySync } from "@hudson/store/fs";
import { awaitPidExit, killGroupUntilEmptySync } from "@hudson/store/proc-lifecycle";
import * as Effect from "effect/Effect";
import { HostStoreError } from "./errors.ts";

const RUNNER_STDERR_TAIL_BYTES = 4_096;

interface RunnerSpawnedProcess {
	readonly pid: number;
	readonly bootId: string;
	readonly processStart: string;
	readonly exited: Promise<number>;
	readonly exitSignal?: () => NodeJS.Signals | number | null;
	readonly stderrTail: () => string;
	readonly kill: (signal: "SIGTERM" | "SIGKILL") => void;
	readonly isAlive: () => boolean;
}

interface RunnerProcessSpawnSpec {
	readonly executable: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly cwd?: string;
	readonly stdin?: string;
}

export function signalProcessOrGroupSync(pid: number, signal: "SIGTERM" | "SIGKILL"): boolean {
	if (signal === "SIGKILL" && pid > 1) {
		return killGroupUntilEmptySync(pid, { leaderPid: pid });
	}
	try {
		process.kill(process.platform !== "win32" && pid > 1 ? -pid : pid, signal);
		return true;
	} catch {
		return false;
	}
}

export function awaitRunnerOsExit(pid: number, timeoutMs: number): Effect.Effect<void> {
	return awaitPidExit(pid, timeoutMs).pipe(Effect.asVoid);
}

export function defaultProcessSpawner(
	spec: RunnerProcessSpawnSpec,
): Effect.Effect<RunnerSpawnedProcess, HostStoreError> {
	return Effect.try({
		try: () => {
			// invariant(R12/runners): spawn child with narrow clean environment (never inheriting ambient secrets) and retain only last 4 KiB of stderr.
			const proc = Bun.spawn([spec.executable, ...spec.args], {
				...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
				env: { ...spec.env },
				stdin: spec.stdin === undefined ? "ignore" : new Blob([spec.stdin]),
				stdout: "ignore",
				stderr: "pipe",
				detached: process.platform !== "win32",
			});
			const ident = readProcessIdentitySync(proc.pid);
			let stderrBuf = "";
			let alive = true;
			void (async () => {
				try {
					const reader = proc.stderr.getReader();
					const decoder = new TextDecoder();
					while (true) {
						const step = await reader.read();
						if (step.done) break;
						stderrBuf += decoder.decode(step.value, { stream: true });
						if (stderrBuf.length > RUNNER_STDERR_TAIL_BYTES) {
							stderrBuf = stderrBuf.slice(stderrBuf.length - RUNNER_STDERR_TAIL_BYTES);
						}
					}
				} catch {}
			})();
			const exited = proc.exited.then((code) => {
				alive = false;
				return code;
			});
			return {
				pid: proc.pid,
				bootId: ident.bootId,
				processStart: ident.processStart,
				exited,
				stderrTail: () => stderrBuf,
				exitSignal: () => proc.signalCode,
				kill: (signal) => {
					if (signal === "SIGKILL" && proc.pid > 1) {
						killGroupUntilEmptySync(proc.pid, { leaderPid: proc.pid });
						return;
					}
					try {
						if (process.platform !== "win32" && proc.pid > 1) process.kill(-proc.pid, signal);
						else proc.kill(signal);
					} catch {
						try {
							proc.kill(signal);
						} catch {}
					}
				},
				isAlive: () => alive,
			};
		},
		catch: (error) =>
			new HostStoreError({
				code: "io",
				message: `Failed spawning OS process ${spec.executable}: ${error instanceof Error ? error.message : String(error)}`,
				cause: error,
			}),
	});
}

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OwnerSocketRefusal, openOwnerSocket } from "@hudson/client/owner-socket";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import * as Effect from "effect/Effect";
import { scheduleClockTimeout } from "./whiteboard/session-gate.ts";

export interface HudsonCliResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface HudsonCliOptions {
	readonly stdin?: string;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly onStdoutLine?: (line: string) => void;
	readonly onStderrLine?: (line: string) => void;
}

export interface DaemonDiscovery {
	readonly pid: number;
	readonly hostId: string;
	readonly ownerSock: string;
	readonly ownerToken: string;
}

export interface DesktopHostBridge {
	readonly home: string;
	readonly command: readonly string[];
	readonly logsDir: string;
	readonly discovery: () => DaemonDiscovery | undefined;
	readonly cli: (
		args: readonly string[],
		options?: HudsonCliOptions,
	) => Effect.Effect<HudsonCliResult, PlatformError>;
	readonly cliJson: <T = Record<string, unknown>>(
		args: readonly string[],
		options?: HudsonCliOptions,
	) => Effect.Effect<T, PlatformError>;
	readonly owner: (
		method: string,
		params?: Record<string, unknown>,
	) => Effect.Effect<Record<string, unknown>, PlatformError>;
}

export function resolveHudsonCommand(input: {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly packaged: boolean;
	readonly resourcesPath: string;
	readonly platform: string;
}): readonly string[] {
	if (input.env.HUDSON_CLI) return [input.env.HUDSON_CLI];
	if (input.packaged) {
		const bundled =
			input.platform === "darwin"
				? join(input.resourcesPath, "host", "Hudson Host.app", "Contents", "MacOS", "hudson")
				: join(input.resourcesPath, "host", "hudson");
		if (existsSync(bundled)) return [bundled];
	}
	return ["hudson"];
}

const lines = (onLine: ((line: string) => void) | undefined) => {
	let buffer = "";
	return (chunk: string) => {
		if (onLine === undefined) return;
		buffer += chunk;
		const parts = buffer.split("\n");
		buffer = parts.pop() ?? "";
		for (const part of parts) onLine(part);
	};
};

export function makeDesktopHostBridge(options: {
	readonly home: string;
	readonly command: readonly string[];
	readonly env?: Readonly<Record<string, string | undefined>>;
}): DesktopHostBridge {
	const [executable, ...prefix] = options.command;
	const discovery = (): DaemonDiscovery | undefined => {
		try {
			return JSON.parse(readFileSync(join(options.home, "daemon.json"), "utf8")) as DaemonDiscovery;
		} catch {
			return undefined;
		}
	};
	const cli = (args: readonly string[], run: HudsonCliOptions = {}) =>
		Effect.callback<HudsonCliResult, PlatformError>((resume) => {
			const child = spawn(executable ?? "hudson", [...prefix, ...args], {
				env: { ...process.env, ...options.env, HUDSON_HOME: options.home },
				stdio: ["pipe", "pipe", "pipe"],
				...(run.signal !== undefined ? { signal: run.signal } : {}),
			});
			let stdout = "";
			let stderr = "";
			const outLines = lines(run.onStdoutLine);
			const errLines = lines(run.onStderrLine);
			const timer = scheduleClockTimeout(run.timeoutMs ?? 60_000, () => child.kill("SIGTERM"));
			child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
				if (stdout.length < 262_144) stdout += chunk;
				outLines(chunk);
			});
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
				if (stderr.length < 262_144) stderr += chunk;
				errLines(chunk);
			});
			child.stdin.end(run.stdin ?? "");
			child.once("error", (error) => {
				timer.cancel();
				resume(
					Effect.fail(
						makePlatformError(
							run.signal?.aborted ? "aborted" : "unavailable",
							run.signal?.aborted
								? "The Hudson command was cancelled."
								: "Hudson CLI is unavailable.",
							{ detail: error.message },
						),
					),
				);
			});
			child.once("close", (code) => {
				timer.cancel();
				resume(Effect.succeed({ code: code ?? 1, stdout, stderr }));
			});
			return Effect.sync(() => {
				if (child.exitCode === null) child.kill("SIGTERM");
			});
		});
	const cliJson = <T>(args: readonly string[], run?: HudsonCliOptions) =>
		cli([...args, "--json"], run).pipe(
			Effect.flatMap((result) => {
				const last = result.stdout.trim().split("\n").at(-1) ?? "";
				if (result.code !== 0)
					return Effect.fail(
						makePlatformError(
							run?.signal?.aborted ? "aborted" : "unavailable",
							result.stderr.trim().split("\n").at(-1) || `hudson ${args[0]} failed.`,
							{ detail: `exit ${result.code}` },
						),
					);
				return Effect.try({
					try: () => JSON.parse(last) as T,
					catch: () =>
						makePlatformError("bridge_failed", `hudson ${args[0]} returned no JSON result.`),
				});
			}),
		);
	const owner = (method: string, params: Record<string, unknown> = {}) =>
		Effect.tryPromise({
			try: () => {
				const info = discovery();
				if (info === undefined) throw new Error("The Hudson daemon is not running.");
				return openOwnerSocket(info, 30_000)(method, params, randomUUID());
			},
			catch: (error) =>
				makePlatformError(
					error instanceof OwnerSocketRefusal && error.code === "not_authorised"
						? "permission_denied"
						: "unavailable",
					error instanceof Error ? error.message : String(error),
					{ detail: method },
				),
		});
	return {
		home: options.home,
		command: options.command,
		logsDir: join(options.home, "logs"),
		discovery,
		cli,
		cliJson,
		owner,
	};
}

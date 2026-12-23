import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostLayout } from "@hudson/host/layout";
import { ThreadId } from "@hudson/protocol/ids";
import * as Schema from "effect/Schema";
import type { BaselineCliRootVerb } from "../arguments.ts";

export interface CliIo {
	readonly stdin: ReadableStream<Uint8Array> | Uint8Array | string;
	readonly stdout: (chunk: string | Uint8Array) => void;
	readonly stderr: (chunk: string | Uint8Array) => void;
	readonly env: NodeJS.ProcessEnv;
	readonly cwd: string;
	readonly isTty: boolean;
}

interface ChildPipeRequest {
	readonly command: readonly string[];
	readonly stdin: Uint8Array;
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

interface ChildPipeResult {
	readonly stdout: Uint8Array;
	readonly stderr: Uint8Array;
	readonly exitCode: number;
}

export async function runChildPipe(request: ChildPipeRequest): Promise<ChildPipeResult> {
	request.signal?.throwIfAborted();
	const proc = Bun.spawn([...request.command], {
		...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
		...(request.env !== undefined ? { env: request.env } : {}),
		stdin: request.stdin.byteLength > 0 ? request.stdin : "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	if (request.stdin.byteLength === 0 && proc.stdin && typeof proc.stdin !== "number") {
		await proc.stdin.end();
	}
	const onAbort = (): void => {
		try {
			proc.kill("SIGINT");
		} catch {}
	};
	request.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const [stdoutBuf, stderrBuf, rawExitCode] = await Promise.all([
			new Response(proc.stdout).arrayBuffer(),
			new Response(proc.stderr).arrayBuffer(),
			proc.exited,
		]);
		return {
			stdout: new Uint8Array(stdoutBuf),
			stderr: new Uint8Array(stderrBuf),
			exitCode: rawExitCode,
		};
	} finally {
		request.signal?.removeEventListener("abort", onAbort);
	}
}

// invariant(02-agent-runner-inference-and-harnesses): a diagnostic line whose reader has gone, such as a runner's daemon after a crash, is dropped, whether the write fails at once or later; it is not a crash of this process.
const dropWithoutReader = (error: unknown): void => {
	if ((error as { code?: unknown }).code !== "EPIPE") throw error;
};

export function createProcessCliIo(): CliIo {
	process.stderr.off("error", dropWithoutReader).on("error", dropWithoutReader);
	return {
		stdin: Bun.stdin.stream(),
		stdout: (chunk) => {
			if (typeof chunk === "string") {
				process.stdout.write(chunk);
			} else {
				process.stdout.write(chunk);
			}
		},
		stderr: (chunk) => {
			try {
				process.stderr.write(chunk);
			} catch (error) {
				dropWithoutReader(error);
			}
		},
		env: process.env,
		cwd: process.cwd(),
		isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
	};
}

export function writeOutLine(io: CliIo, line: string): void {
	io.stdout(`${line}\n`);
}

export function writeErrLine(io: CliIo, line: string): void {
	io.stderr(`${line}\n`);
}

export async function readStdinBytes(stdin: CliIo["stdin"]): Promise<Uint8Array> {
	if (stdin instanceof Uint8Array) {
		return stdin;
	}
	if (typeof stdin === "string") {
		return new TextEncoder().encode(stdin);
	}
	const buf = await new Response(stdin).arrayBuffer();
	return new Uint8Array(buf);
}

export function hasFlag(args: readonly string[], flag: string): boolean {
	return args.includes(flag);
}

export function readFlagValue(args: readonly string[], flag: string): string | undefined {
	for (let i = 0; i < args.length; i += 1) {
		const current = args[i];
		if (current === flag) {
			return args[i + 1];
		}
		if (current?.startsWith(`${flag}=`)) {
			return current.slice(flag.length + 1);
		}
	}
	return undefined;
}

export function stripFlags(
	args: readonly string[],
	valueFlags: ReadonlySet<string>,
	boolFlags: ReadonlySet<string>,
): readonly string[] {
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		if (token === undefined) continue;
		if (boolFlags.has(token)) continue;
		if (valueFlags.has(token)) {
			i += 1;
			continue;
		}
		let matchedEq = false;
		for (const vf of valueFlags) {
			if (token.startsWith(`${vf}=`)) {
				matchedEq = true;
				break;
			}
		}
		if (matchedEq) continue;
		positionals.push(token);
	}
	return positionals;
}

export const isThreadId = Schema.is(ThreadId);

export function listLocalThreadIds(threadsDir: string): readonly string[] {
	if (!existsSync(threadsDir)) return [];
	return readdirSync(threadsDir)
		.filter((name) => isThreadId(name) && existsSync(join(threadsDir, name, "thread.sqlite")))
		.sort();
}

export function readJsonStateFile<T>(filePath: string, fallback: T): T {
	if (!existsSync(filePath)) return fallback;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return fallback;
	}
}

export function emitOutput(
	io: CliIo,
	json: boolean,
	payload: Readonly<Record<string, unknown>>,
	humanLine: string,
): void {
	writeOutLine(io, json ? JSON.stringify(payload) : humanLine);
}

export interface VerbContext {
	readonly command: CliVerb;
	readonly args: readonly string[];
	readonly io: CliIo;
	readonly signal: AbortSignal;
	readonly version: string;
	readonly json: boolean;
	readonly home: string;
	readonly layout: HostLayout;
}

export type CliVerb = Exclude<BaselineCliRootVerb, "runner" | "doctor" | "sqlite-reader">;

export type VerbHandler = (context: VerbContext) => Promise<number>;

export type VerbHandlers = Partial<Record<CliVerb, VerbHandler>>;

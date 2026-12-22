import { killGroupUntilEmptySync } from "@hudson/store/proc-lifecycle";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const PIPED_EXEC_MAX_BYTES = 1_048_576;
const PIPED_EXEC_CHUNK_BYTES = 65_536;
const PIPED_EXEC_POST_EXIT_DRAIN_MS = 2_000;

class PipedExecError extends Data.TaggedError("PipedExecError")<{
	readonly message: string;
	readonly code: "stdin_too_large" | "spawn_failed" | "timeout";
}> {}

interface PipedExecSpec {
	readonly argv: readonly [string, ...string[]];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly stdin?: string | Uint8Array;
	readonly maxBytes?: number;
	readonly timeoutMs?: number;
	readonly postExitDrainMs?: number;
}

export interface PipedExecResult {
	readonly exitCode: number | null;
	readonly signalCode: string | null;
	readonly stdout: Uint8Array;
	readonly stderr: Uint8Array;
	readonly stdoutTruncated: boolean;
	readonly stderrTruncated: boolean;
	readonly timedOut: boolean;
	readonly durationMs: number;
}

export class PipedExec extends Context.Service<
	PipedExec,
	{
		readonly exec: (spec: PipedExecSpec) => Effect.Effect<PipedExecResult, PipedExecError>;
	}
>()("@hudson/runner/PipedExec") {}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

async function readBoundedPipe(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	onOverflow: () => void,
	abortSignal: AbortSignal,
): Promise<{ readonly data: Uint8Array; readonly truncated: boolean }> {
	if (!stream) return { data: new Uint8Array(0), truncated: false };
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	const onAbort = () => {
		void reader.cancel().catch(() => undefined);
	};
	abortSignal.addEventListener("abort", onAbort, { once: true });
	try {
		while (!abortSignal.aborted) {
			const { value, done } = await reader.read();
			if (done || !value) break;
			let offset = 0;
			while (offset < value.byteLength) {
				const sliceEnd = Math.min(offset + PIPED_EXEC_CHUNK_BYTES, value.byteLength);
				const piece = value.subarray(offset, sliceEnd);
				if (total + piece.byteLength > maxBytes) {
					const remaining = maxBytes - total;
					if (remaining > 0) {
						chunks.push(piece.subarray(0, remaining).slice());
						total += remaining;
					}
					truncated = true;
					onOverflow();
					await reader.cancel().catch(() => undefined);
					return { data: concatChunks(chunks, total), truncated };
				}
				chunks.push(piece.slice());
				total += piece.byteLength;
				offset = sliceEnd;
			}
		}
	} catch {
	} finally {
		abortSignal.removeEventListener("abort", onAbort);
		try {
			reader.releaseLock();
		} catch {}
	}
	return { data: concatChunks(chunks, total), truncated };
}

export function runPipedCommand(
	spec: PipedExecSpec,
): Effect.Effect<PipedExecResult, PipedExecError> {
	return Effect.tryPromise({
		try: async (signal) => {
			const startedMs = performance.now();
			const maxBytes = Math.min(spec.maxBytes ?? PIPED_EXEC_MAX_BYTES, PIPED_EXEC_MAX_BYTES);
			const drainMs = spec.postExitDrainMs ?? PIPED_EXEC_POST_EXIT_DRAIN_MS;
			const stdinBytes =
				spec.stdin === undefined
					? undefined
					: typeof spec.stdin === "string"
						? new TextEncoder().encode(spec.stdin)
						: spec.stdin;
			if (stdinBytes && stdinBytes.byteLength > maxBytes) {
				throw new PipedExecError({
					code: "stdin_too_large",
					message: `Piped stdin exceeds ${maxBytes} byte limit`,
				});
			}

			const env: Record<string, string | undefined> = { ...(spec.env ?? process.env) };
			const proc = Bun.spawn([...spec.argv], {
				...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
				env,
				stdin: stdinBytes ? new Blob([Uint8Array.from(stdinBytes)]) : "ignore",
				stdout: "pipe",
				stderr: "pipe",
				detached: process.platform !== "win32",
			});

			let killed = false;
			let timedOut = false;
			const killGroup = () => {
				if (killed) return;
				killed = true;
				if (proc.pid > 1) {
					killGroupUntilEmptySync(proc.pid, { leaderPid: proc.pid });
				} else {
					try {
						proc.kill("SIGKILL");
					} catch {}
				}
			};

			const onAbort = () => killGroup();
			signal.addEventListener("abort", onAbort, { once: true });
			const timeoutTimer =
				spec.timeoutMs !== undefined && spec.timeoutMs > 0
					? setTimeout(() => {
							timedOut = true;
							killGroup();
						}, spec.timeoutMs)
					: undefined;

			const pipeAbort = new AbortController();
			const stdoutPromise = readBoundedPipe(proc.stdout, maxBytes, killGroup, pipeAbort.signal);
			const stderrPromise = readBoundedPipe(proc.stderr, maxBytes, killGroup, pipeAbort.signal);

			let exitCode: number | null = null;
			let signalCode: string | null = null;
			let drainTimer: ReturnType<typeof setTimeout> | undefined;
			try {
				exitCode = await proc.exited;
				const rawSig = proc.signalCode;
				signalCode = rawSig === null ? null : String(rawSig);
				drainTimer = setTimeout(() => {
					pipeAbort.abort();
				}, drainMs);
				const [stdoutRes, stderrRes] = await Promise.all([stdoutPromise, stderrPromise]);
				if (timedOut) {
					throw new PipedExecError({
						code: "timeout",
						message: `Piped command timed out after ${spec.timeoutMs}ms`,
					});
				}
				return {
					exitCode,
					signalCode,
					stdout: stdoutRes.data,
					stderr: stderrRes.data,
					stdoutTruncated: stdoutRes.truncated,
					stderrTruncated: stderrRes.truncated,
					timedOut,
					durationMs: Math.round(performance.now() - startedMs),
				};
			} finally {
				if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
				if (drainTimer !== undefined) clearTimeout(drainTimer);
				signal.removeEventListener("abort", onAbort);
			}
		},
		catch: (error) =>
			error instanceof PipedExecError
				? error
				: new PipedExecError({
						code: "spawn_failed",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export const PipedExecLive: Layer.Layer<PipedExec> = Layer.succeed(PipedExec, {
	exec: runPipedCommand,
});

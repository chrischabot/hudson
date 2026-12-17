import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { ToolExecutionError, type ToolExecutionResult } from "@hudson/agent/types";
import type { CommandSnapshot } from "@hudson/runner/commands";
import { sliceUtf8Tail } from "@hudson/shared/output";
import * as Effect from "effect/Effect";
import type { RunnerPortContext, RunnerPortMount } from "./context.ts";

const DEFAULT_YIELD_MS = 10_000;
const BYTES_PER_TOKEN = 4;
const DEFAULT_MAX_OUTPUT_TOKENS = 2_000;

const size = (bytes: number) =>
	bytes < 1024
		? `${bytes} B`
		: bytes < 1024 * 1024
			? `${Number((bytes / 1024).toFixed(1))} KiB`
			: `${Number((bytes / (1024 * 1024)).toFixed(1))} MiB`;

function commandResult(
	snapshot: CommandSnapshot,
	maxTokens: number,
	part: "all" | "delta",
): ToolExecutionResult {
	const session = snapshot.taskId;
	const running = snapshot.state === "running" || snapshot.state === "admitted";
	const status = running
		? `Process running with session ID ${session}`
		: snapshot.state === "exited"
			? `Process exited with code ${snapshot.exitCode ?? 0}`
			: snapshot.lastSignal
				? `Process terminated by signal ${snapshot.lastSignal}`
				: `Process interrupted: ${snapshot.stopReason ?? snapshot.reconciliationReason ?? snapshot.state}`;
	const text = part === "delta" ? snapshot.deltaOutput : snapshot.output;
	const kept = sliceUtf8Tail(text, Math.max(1, maxTokens) * BYTES_PER_TOKEN);
	const truncated = kept.truncated || (part === "all" && snapshot.truncated);
	const omittedBytes = (part === "all" ? snapshot.outBytes : Buffer.byteLength(text)) - kept.bytes;
	const body = truncated ? `…${kept.text}` : kept.text;
	const preview = truncated ? "Output is a preview.\n" : "";
	const refused = snapshot.interruptedBeforeWrite === true;
	const delivery = refused ? "Input was not sent. The command is no longer accepting input.\n" : "";
	const notice = running
		? `[Running (session ${session}). Use await to wait for exit, or write_stdin with session_id ${session} to send input/terminate.]`
		: `[Full output: cmd:${snapshot.cmdId} (${size(snapshot.outBytes)}). Read it with read path="cmd:${snapshot.cmdId}".]`;
	const wallTimeSeconds = Number(
		(Math.max(0, (snapshot.endedMs ?? Date.now()) - snapshot.startedMs) / 1000).toFixed(4),
	);
	return {
		content: [
			{
				type: "text",
				text: `Wall time: ${wallTimeSeconds.toFixed(4)} seconds\n${status}\n${delivery}Output:\n${body}\n${preview}${notice}`,
			},
		],
		isError: refused || (!running && snapshot.state !== "exited"),
		truncated,
		...(truncated && !running && snapshot.spilledBlobSha256
			? { savedRef: `cmd:${snapshot.cmdId}` }
			: {}),
		structured: {
			output: body,
			sessionId: session,
			state: snapshot.state,
			...(snapshot.exitCode !== null ? { exitCode: snapshot.exitCode } : {}),
			commandId: snapshot.cmdId,
			...(refused ? { interruptedBeforeWrite: true } : {}),
			cursorBytes: snapshot.cursorBytes,
			wallTimeSeconds,
			bytes: snapshot.outBytes,
			truncated,
			...(truncated ? { omittedBytes: Math.max(0, omittedBytes) } : {}),
			...(snapshot.reconciliationReason
				? { reconciliationReason: snapshot.reconciliationReason }
				: {}),
		},
	};
}

interface ToolsRouteFields {
	readonly socket: string;
	readonly threadId: string;
	readonly sandboxId: string;
	readonly hostRoot: string;
	readonly guestRoot: string;
	readonly tokenFile: string;
}

const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);

export const toolsRouteCommand =
	(route: ToolsRouteFields) =>
	(command: string, cwd: string): Effect.Effect<readonly [string, ...string[]], string> => {
		const rel = relative(real(route.hostRoot), real(cwd));
		if (rel.startsWith("..") || isAbsolute(rel))
			return Effect.fail("The command directory is outside the sandbox workspace.");
		const script = process.argv[1];
		return Effect.succeed([
			process.execPath,
			...(script && /\.[cm]?[jt]s$/u.test(script) ? [script] : []),
			"sandbox",
			"tools-command",
			route.threadId,
			"--sandbox",
			route.sandboxId,
			"--socket",
			route.socket,
			"--token-file",
			route.tokenFile,
			"--cwd",
			rel === "" ? route.guestRoot : posix.join(route.guestRoot, ...rel.split(sep)),
			"--",
			"/bin/sh",
			"-c",
			command,
		]);
	};

const tokens = (value: unknown) =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: DEFAULT_MAX_OUTPUT_TOKENS;

const cmdOfSession = (context: RunnerPortContext, sessionId: number) =>
	context.journal
		.read((tx) =>
			tx.get<{ cmd_id: string }>(
				"SELECT cmd_id FROM thread_commands WHERE task_id=? ORDER BY started_ms DESC LIMIT 1",
				sessionId,
			),
		)
		.pipe(Effect.map((row) => row?.cmd_id));

const savedCursor = (context: RunnerPortContext, cmdId: string) =>
	context.journal
		.read(
			(tx) =>
				tx.get<{ cursor: number | null }>(
					"SELECT json_extract(payload_json,'$.result.structured.cursorBytes') AS cursor FROM thread_entries WHERE kind='tool_result' AND json_extract(payload_json,'$.result.structured.commandId')=? ORDER BY id DESC LIMIT 1",
					cmdId,
				)?.cursor ?? 0,
		)
		.pipe(Effect.orElseSucceed(() => 0));

export const mountCommandPorts: RunnerPortMount = (context) => {
	const { commands, deny, ToolExecutionError } = context;
	const cursors = new Map<string, number>();
	const failed = (toolName: string, message: string) =>
		new ToolExecutionError({ code: "failed", toolName, message });
	return {
		readSaved: (ref, ctx) =>
			Effect.gen(function* () {
				const read = ref.startsWith("cmd:")
					? yield* context.blobs.readCommandOutput(ctx.conversationId, ref.slice(4))
					: yield* context.blobs.read(ref.slice(5));
				return read.status === "available" ? read.bytes : undefined;
			}).pipe(Effect.mapError((error) => failed("read", error.message))),
		command: (toolName, args, ctx) =>
			Effect.gen(function* () {
				if (toolName === "exec_command") {
					const cwd = typeof args.workdir === "string" ? resolve(ctx.cwd, args.workdir) : ctx.cwd;
					const argv = context.sandboxCommand
						? yield* context
								.sandboxCommand(String(args.cmd), cwd, ctx.taskId)
								.pipe(Effect.mapError((message) => failed(toolName, message)))
						: undefined;
					const maxTokens = tokens(args.max_output_tokens);
					const ttlMs =
						typeof args.timeout_s === "number" &&
						Number.isFinite(args.timeout_s) &&
						args.timeout_s > 0
							? Math.floor(args.timeout_s * 1000)
							: undefined;
					const snapshot = yield* commands
						.startCommand({
							requestId: ctx.effectKey ?? `${ctx.taskId}:${ctx.callId}`,
							conversationId: ctx.conversationId,
							taskId: ctx.taskId,
							callId: ctx.callId,
							command: String(args.cmd),
							...(argv !== undefined ? { argv } : {}),
							cwd,
							env: {
								...context.commandEnv,
								...((args.env as Record<string, string> | undefined) ?? {}),
							},
							waitMs:
								typeof args.yield_time_ms === "number" ? args.yield_time_ms : DEFAULT_YIELD_MS,
							maxOutputBytes: maxTokens * BYTES_PER_TOKEN,
							...(ttlMs !== undefined ? { ttlMs } : {}),
							...(ctx.signal ? { signal: ctx.signal } : {}),
						})
						.pipe(Effect.mapError((error) => failed(toolName, error.message)));
					cursors.set(snapshot.cmdId, snapshot.cursorBytes);
					return commandResult(snapshot, maxTokens, "all");
				}
				const cmdId = yield* cmdOfSession(context, Number(args.session_id)).pipe(
					Effect.mapError(() => failed(toolName, "Unable to read the command journal.")),
				);
				if (!cmdId) return yield* deny(toolName, `No session ${String(args.session_id)} exists.`);
				const snapshot = yield* commands
					.writeStdin({
						cmdId,
						cursorBytes: cursors.get(cmdId) ?? (yield* savedCursor(context, cmdId)),
						...(typeof args.chars === "string" ? { chars: args.chars } : {}),
						yieldTimeMs: typeof args.yield_time_ms === "number" ? args.yield_time_ms : 250,
						...(args.terminate === true
							? { terminate: true, stopKey: ctx.callId, stopReason: "terminate" as const }
							: {}),
						writeKey: ctx.callId,
						...(ctx.signal ? { signal: ctx.signal } : {}),
					})
					.pipe(Effect.mapError((error) => failed(toolName, error.message)));
				cursors.set(cmdId, snapshot.cursorBytes);
				return commandResult(snapshot, tokens(args.max_output_tokens), "delta");
			}),
	};
};

export const reattachCommand = (
	commands: RunnerPortContext["commands"],
	input: {
		readonly toolName: string;
		readonly args: Record<string, unknown>;
		readonly command?: { readonly cmdId: string };
	},
): Effect.Effect<ToolExecutionResult | undefined, ToolExecutionError> =>
	Effect.gen(function* () {
		const cmdId = input.command?.cmdId;
		if (input.toolName !== "exec_command" || !cmdId) return undefined;
		const yieldMs =
			typeof input.args.yield_time_ms === "number" ? input.args.yield_time_ms : DEFAULT_YIELD_MS;
		const deadline = Date.now() + yieldMs;
		for (;;) {
			const snapshot = yield* commands.inspectCommand(cmdId).pipe(
				Effect.mapError(
					(error) =>
						new ToolExecutionError({
							code: "reattach_lost",
							toolName: input.toolName,
							message: error.message,
						}),
				),
			);
			if (!snapshot) return undefined;
			const running = snapshot.state === "running" || snapshot.state === "admitted";
			if (!running || Date.now() >= deadline)
				return commandResult(snapshot, tokens(input.args.max_output_tokens), "all");
			yield* Effect.sleep(100);
		}
	});

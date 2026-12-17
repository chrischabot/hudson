import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ThreadIdString } from "@hudson/protocol/ids";
import type { SspParams } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { contracted, ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

const MAX_CONCURRENT_TERMINALS = 16;

interface TerminalSession {
	readonly terminalId: string;
	readonly threadId: string;
	readonly write: (data: string) => void;
	readonly resize: (cols: number, rows: number) => void;
	readonly close: () => void;
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const OpenParams = Schema.Struct({
	threadId: ThreadIdString,
	cols: PositiveInt,
	rows: PositiveInt,
});
const WriteParams = Schema.Struct({
	terminalId: Schema.NonEmptyString,
	data: Schema.String,
});
const ResizeParams = Schema.Struct({
	terminalId: Schema.NonEmptyString,
	cols: PositiveInt,
	rows: PositiveInt,
});
const CloseParams = Schema.Struct({
	terminalId: Schema.NonEmptyString,
});

function resolveThreadCwd(directoryPath: string): string {
	const workspace = join(directoryPath, "workspace");
	try {
		if (existsSync(workspace) && statSync(workspace).isDirectory()) return workspace;
	} catch {}
	try {
		if (existsSync(directoryPath) && statSync(directoryPath).isDirectory()) return directoryPath;
	} catch {}
	return homedir();
}

function buildTerminalEnv(threadId: string, shell: string): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: process.env.HOME ?? homedir(),
		USER: process.env.USER ?? "hudson",
		SHELL: shell,
		TERM: "xterm-256color",
		LANG: process.env.LANG ?? "en_US.UTF-8",
		HUDSON_THREAD_ID: threadId,
	};
}

interface HostTerminalRegistry {
	readonly handlers: SspHandlers;
	readonly closeAll: () => void;
	readonly threadFor: (terminalId: string) => string | undefined;
}

export const makeTerminalRegistry = (
	deps: Pick<SspDeps, "store" | "publisher">,
): HostTerminalRegistry => {
	const sessions = new Map<string, TerminalSession>();

	const closeSession = (terminalId: string) => {
		const session = sessions.get(terminalId);
		if (!session) return;
		sessions.delete(terminalId);
		session.close();
	};

	const closeAll = () => {
		for (const terminalId of [...sessions.keys()]) {
			closeSession(terminalId);
		}
	};

	const decode = <S extends Schema.Top & { DecodingServices: never }>(schema: S, raw: unknown) =>
		Schema.decodeUnknownEffect(schema)(raw).pipe(
			Effect.mapError(
				() =>
					new HostCallError({ code: "invalid", message: "Invalid terminal request parameters." }),
			),
		);

	const handlers: SspHandlers = {
		"terminal.open": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const parsed = yield* decode(OpenParams, params);
				if (sessions.size >= MAX_CONCURRENT_TERMINALS) {
					return yield* new HostCallError({
						code: "busy",
						message: "Too many open terminal sessions.",
					});
				}
				const cols = Math.max(1, Math.min(500, parsed.cols));
				const rows = Math.max(1, Math.min(500, parsed.rows));
				const row = yield* deps.store
					.read((tx) =>
						tx.get<{ readonly directory_path: string }>(
							"SELECT directory_path FROM threads WHERE thread_id = ? AND placement_state = 'here' AND lifecycle IN ('live','active','parked','archived')",
							parsed.threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!row) {
					return yield* new HostCallError({
						code: "unknown_thread",
						message: "Thread is unavailable here",
					});
				}
				if (sessions.size >= MAX_CONCURRENT_TERMINALS) {
					return yield* new HostCallError({
						code: "busy",
						message: "Too many open terminal sessions.",
					});
				}
				const terminalId = `term_${crypto.randomUUID().replaceAll("-", "")}`;
				const shell =
					typeof process.env.SHELL === "string" &&
					process.env.SHELL.length > 0 &&
					existsSync(process.env.SHELL)
						? process.env.SHELL
						: "/bin/sh";
				const cwd = resolveThreadCwd(row.directory_path);
				const env = buildTerminalEnv(parsed.threadId, shell);
				const channel = `terminal:${terminalId}`;
				const channelStream = deps.publisher.getOrCreateChannel(channel);
				let channelClosed = false;
				const closeChannel = () => {
					if (channelClosed) return;
					channelClosed = true;
					channelStream.closeAll("terminal_closed");
				};

				const session = yield* Effect.try({
					try: (): TerminalSession => {
						let closed = false;
						const proc = Bun.spawn([shell], {
							cwd,
							env,
							terminal: {
								cols,
								rows,
								data(_terminal, chunk) {
									if (closed || chunk.byteLength === 0) return;
									const copy = new Uint8Array(new ArrayBuffer(chunk.byteLength));
									copy.set(chunk);
									deps.publisher.publish(channel, copy);
								},
							},
						});
						const pty = proc.terminal;
						const finish = () => {
							if (closed) return;
							closed = true;
							sessions.delete(terminalId);
							closeChannel();
							try {
								pty?.close();
							} catch {}
							try {
								proc.kill();
							} catch {}
						};
						void proc.exited.finally(() => {
							closed = true;
							sessions.delete(terminalId);
							closeChannel();
							try {
								pty?.close();
							} catch {}
						});
						return {
							terminalId,
							threadId: parsed.threadId,
							write: (data) => {
								if (!closed) pty?.write(data);
							},
							resize: (nextCols, nextRows) => {
								if (!closed) pty?.resize(nextCols, nextRows);
							},
							close: finish,
						};
					},
					catch: (error) => {
						closeChannel();
						return new HostCallError({
							code: "unavailable",
							message: error instanceof Error ? error.message : "Failed to open terminal PTY.",
						});
					},
				});

				sessions.set(terminalId, session);
				return { terminalId };
			}),
		),
		"terminal.write": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const parsed = yield* decode(WriteParams, params);
				const session = sessions.get(parsed.terminalId);
				if (!session) {
					return yield* new HostCallError({
						code: "not_found",
						message: `Terminal ${parsed.terminalId} is not open.`,
					});
				}
				session.write(parsed.data);
				return {};
			}),
		),
		"terminal.resize": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const parsed = yield* decode(ResizeParams, params);
				const session = sessions.get(parsed.terminalId);
				if (!session) {
					return yield* new HostCallError({
						code: "not_found",
						message: `Terminal ${parsed.terminalId} is not open.`,
					});
				}
				session.resize(
					Math.max(1, Math.min(500, parsed.cols)),
					Math.max(1, Math.min(500, parsed.rows)),
				);
				return {};
			}),
		),
		"terminal.close": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const parsed = yield* decode(CloseParams, params);
				closeSession(parsed.terminalId);
				return {};
			}),
		),
		"terminal.info": ownerOnly(
			contracted(({ params }) =>
				Effect.gen(function* () {
					const { terminalId } = params as SspParams<"terminal.info">;
					const session = sessions.get(terminalId);
					if (!session) {
						return yield* new HostCallError({
							code: "not_found",
							message: `Terminal ${terminalId} is not open.`,
						});
					}
					return { terminalId: session.terminalId, threadId: session.threadId };
				}),
			),
		),
	};

	return {
		handlers,
		closeAll,
		threadFor: (terminalId) => sessions.get(terminalId)?.threadId,
	};
};

export const makeTerminalHandlers = (deps: SspDeps): SspHandlers =>
	makeTerminalRegistry(deps).handlers;

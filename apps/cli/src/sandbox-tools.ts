import { spawn } from "node:child_process";
import {
	closeSync,
	fchmodSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	type Stats,
	statSync,
	writeSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { constants as osConstants } from "node:os";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { toolsSocketPath } from "@hudson/host/environments";
import { FlyMachines } from "@hudson/host/sandbox-fly";
import { encodeToolsHeader, type ToolsHeader, validToolsHeader } from "@hudson/host/tools-socket";
import { buildKeeperSpawnSpec } from "@hudson/policy/sandbox-keeper";
import {
	buildSystemdScopeArgv,
	buildTransientScopeUnit,
	buildTransientSubSliceUnit,
} from "@hudson/policy/sandbox-linux";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import type { FsEntryKind, ProcessSignal } from "@hudson/protocol/tools-proxy";
import {
	connectSandboxProxy,
	createStreamTransport,
	type SandboxProxyBackend,
	type ServerProcHandle,
	serveSandboxProxy,
} from "@hudson/runner/sandbox-proxy";
import { SandboxProxyError } from "@hudson/runner/types";
import { killGroupUntilEmptySync } from "@hudson/store/proc-lifecycle";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { VerbContext } from "./verbs/support.ts";

const READ_CAP_BYTES = 8 * 1024 * 1024;
const LIST_LIMIT = 1_000;

const failed = (message: string) => new SandboxProxyError({ code: "command_failed", message });

const attempt = <A>(work: () => A) =>
	Effect.try({
		try: work,
		catch: (error) => failed(error instanceof Error ? error.message : String(error)),
	});

const captureOutput = (readable: Readable | null) => {
	if (readable === null) return Stream.empty;
	return Stream.fromAsyncIterable<Uint8Array, SandboxProxyError>(
		Readable.toWeb(readable),
		(error) => failed(error instanceof Error ? error.message : String(error)),
	);
};

const socketTransport = (socket: Socket) =>
	createStreamTransport({
		readable: Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
		write: (bytes) =>
			new Promise<void>((done, fail) =>
				socket.write(bytes, (error) => (error ? fail(error) : done())),
			),
		close: () => {
			socket.end();
		},
	});

const stdioTransport = (readable: ReadableStream<Uint8Array>) =>
	createStreamTransport({
		readable,
		write: (bytes) =>
			new Promise<void>((done, fail) =>
				process.stdout.write(bytes, (error) => (error ? fail(error) : done())),
			),
	});

const openSocket = (path: string, header: ToolsHeader) =>
	new Promise<Socket>((done, fail) => {
		const socket = connect({ path, allowHalfOpen: true });
		socket.once("error", fail);
		socket.once("connect", () => {
			socket.off("error", fail);
			socket.write(encodeToolsHeader(header));
			done(socket);
		});
	});

const entryKind = (info: Stats): FsEntryKind =>
	info.isFile()
		? "file"
		: info.isDirectory()
			? "directory"
			: info.isSymbolicLink()
				? "symlink"
				: info.isFIFO()
					? "fifo"
					: info.isSocket()
						? "socket"
						: info.isBlockDevice() || info.isCharacterDevice()
							? "device"
							: "other";

const exitStatus = (exitCode: number | null, signal: string | null) =>
	exitCode ??
	(signal !== null && signal in osConstants.signals
		? processExitCodes.signal(osConstants.signals[signal as keyof typeof osConstants.signals])
		: processExitCodes.failed);

const escapesRoot = (rootDir: string, candidate: string) => {
	const rel = relative(rootDir, candidate);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};

const localBackend = (rootPath: string): SandboxProxyBackend => {
	const root = realpathSync(rootPath);
	const inside = (path: string, options?: { readonly allowLeafSymlink?: boolean }) => {
		if (path.includes("\0")) {
			throw new Error(`${path} contains a NUL byte`);
		}
		const target = resolve(root, path);
		if (escapesRoot(root, target)) {
			throw new Error(`${path} is outside the sandbox workspace`);
		}
		const rel = relative(root, target);
		if (rel !== "") {
			const parts = rel.split(sep);
			let cur = root;
			for (let i = 0; i < parts.length; i += 1) {
				const part = parts[i];
				if (!part) continue;
				cur = resolve(cur, part);
				const st = lstatSync(cur, { throwIfNoEntry: false });
				if (st === undefined) break;
				if (st.isSymbolicLink() && !(i === parts.length - 1 && options?.allowLeafSymlink)) {
					throw new Error(`${path} traverses a symbolic link inside the sandbox workspace`);
				}
			}
		}
		return target;
	};
	const procExec: SandboxProxyBackend["procExec"] = (params) =>
		Effect.gen(function* () {
			const startedMs = performance.now();
			const cwd = yield* attempt(() => inside(params.cwd ?? "."));
			const baseEnv = params.clearEnv ? { ...params.env } : { ...process.env, ...params.env };
			let execCmd = params.command;
			let execArgs: string[] = [...params.args];
			let execEnv: Record<string, string | undefined> = baseEnv;
			if (process.platform === "linux" && baseEnv.HUDSON_LINUX_SUBSLICE === "1") {
				const cleanEnv: Record<string, string> = {};
				for (const [k, v] of Object.entries(baseEnv)) if (v !== undefined) cleanEnv[k] = v;
				const keeper = buildKeeperSpawnSpec({
					cliExecutable: process.execPath,
					childArgv: [params.command, ...params.args],
					cwd,
					env: cleanEnv,
					externalTurn: baseEnv.HUDSON_EXTERNAL_TURN === "1",
				});
				const scopeArgv = buildSystemdScopeArgv({
					scopeUnit: buildTransientScopeUnit(crypto.randomUUID()),
					subSlice: buildTransientSubSliceUnit("pid", String(process.pid)),
					...(baseEnv.HUDSON_OWNER_UNIT !== undefined
						? { ownerUnit: baseEnv.HUDSON_OWNER_UNIT }
						: {}),
					cwd,
					commandArgv: [keeper.executable, ...keeper.args],
				});
				execCmd = scopeArgv[0];
				execArgs = scopeArgv.slice(1);
				execEnv = keeper.env;
			}
			const child = spawn(execCmd, execArgs, {
				cwd,
				env: execEnv,
				stdio: [params.stdinMode === "stream" ? "pipe" : "ignore", "pipe", "pipe"],
				detached: true,
			});
			child.stdin?.on("error", () => undefined);
			const stdout = captureOutput(child.stdout);
			const stderr = captureOutput(child.stderr);
			const closed = new Promise<{ exitCode: number | null; signal: string | null }>((done) =>
				child.once("close", (exitCode, signal) => done({ exitCode, signal })),
			);
			const pid = yield* Effect.callback<number, SandboxProxyError>((resume) => {
				child.once("spawn", () => resume(Effect.succeed(child.pid ?? 0)));
				child.once("error", (error) => resume(Effect.fail(failed(error.message))));
			});
			let timedOut = false;
			const deliver = (signal: ProcessSignal) => {
				if (signal === "SIGKILL" && pid > 1) {
					return killGroupUntilEmptySync(pid, { leaderPid: pid });
				}
				try {
					process.kill(-pid, signal);
					return true;
				} catch {
					return child.kill(signal);
				}
			};
			const timer =
				params.timeoutMs === undefined
					? undefined
					: setTimeout(() => {
							timedOut = true;
							deliver("SIGKILL");
						}, params.timeoutMs);
			const exited = closed.finally(() => clearTimeout(timer));
			const handle: ServerProcHandle = {
				pid,
				stdout,
				stderr,
				...(child.stdin
					? {
							writeStdin: (chunk: Uint8Array, eof: boolean) =>
								Effect.callback<void, SandboxProxyError>((resume) => {
									const stdin = child.stdin;
									if (!stdin || stdin.destroyed || stdin.writableEnded) {
										resume(Effect.void);
										return;
									}
									let settled = false;
									const finish = (error?: Error | null) => {
										if (settled) return;
										settled = true;
										stdin.off("error", onError);
										resume(error ? Effect.fail(failed(error.message)) : Effect.void);
									};
									const onError = (error: Error) => {
										finish(error);
									};
									stdin.once("error", onError);
									try {
										if (eof) stdin.end(chunk, () => finish());
										else stdin.write(chunk, finish);
									} catch (error) {
										finish(error instanceof Error ? error : new Error(String(error)));
									}
								}),
						}
					: {}),
				waitExit: Effect.promise(() => exited).pipe(
					Effect.map((exit) => ({
						...exit,
						timedOut,
						durationMs: Math.round(performance.now() - startedMs),
					})),
				),
				signal: (signal) => Effect.sync(() => deliver(signal)),
				close: Effect.sync(() => {
					if (child.exitCode === null && child.signalCode === null) deliver("SIGKILL");
				}),
			};
			return handle;
		});
	return {
		fsRead: (params) =>
			attempt(() => {
				const fd = openSync(
					inside(params.path),
					fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
				);
				try {
					const info = fstatSync(fd);
					if (!info.isFile()) {
						throw new Error(`${params.path} is not a regular file`);
					}
					const offset = params.offset ?? 0;
					const want = Math.max(
						0,
						Math.min(
							params.length ?? Number.POSITIVE_INFINITY,
							params.maxBytes ?? Number.POSITIVE_INFINITY,
							READ_CAP_BYTES,
							info.size - offset,
						),
					);
					const body = new Uint8Array(want);
					let read = 0;
					while (read < want) {
						const n = readSync(fd, body, read, want - read, offset + read);
						if (n === 0) break;
						read += n;
					}
					return {
						result: {
							bytesRead: read,
							eof: offset + read >= info.size,
							totalSize: info.size,
							mtimeMs: Math.trunc(info.mtimeMs),
						},
						body: body.subarray(0, read),
					};
				} finally {
					closeSync(fd);
				}
			}),
		fsWrite: (params, body) =>
			attempt(() => {
				const target = inside(params.path);
				if (params.mkdirp && target !== root) mkdirSync(dirname(target), { recursive: true });
				const createFlag = params.create === false ? 0 : fsConstants.O_CREAT;
				const flags = params.exclusive
					? fsConstants.O_WRONLY |
						fsConstants.O_CREAT |
						fsConstants.O_EXCL |
						fsConstants.O_NOFOLLOW |
						fsConstants.O_NONBLOCK
					: params.truncate
						? fsConstants.O_WRONLY |
							createFlag |
							fsConstants.O_TRUNC |
							fsConstants.O_NOFOLLOW |
							fsConstants.O_NONBLOCK
						: fsConstants.O_WRONLY | createFlag | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
				const fd = openSync(target, flags);
				try {
					const preInfo = fstatSync(fd);
					if (!preInfo.isFile()) {
						throw new Error(`${params.path} is not a regular file`);
					}
					let written = 0;
					while (written < body.length)
						written += writeSync(
							fd,
							body,
							written,
							body.length - written,
							(params.offset ?? 0) + written,
						);
					if (params.mode !== undefined) fchmodSync(fd, params.mode);
					const info = fstatSync(fd);
					return { bytesWritten: written, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
				} finally {
					closeSync(fd);
				}
			}),
		fsStat: (params) =>
			attempt(() => {
				const target = inside(params.path, { allowLeafSymlink: params.followSymlinks === false });
				const info = params.followSymlinks === false ? lstatSync(target) : statSync(target);
				return {
					kind: entryKind(info),
					size: info.size,
					mode: info.mode & 0o7777,
					mtimeMs: Math.trunc(info.mtimeMs),
					ctimeMs: Math.trunc(info.ctimeMs),
					inode: info.ino,
				};
			}),
		fsList: (params) =>
			attempt(() => {
				const target = inside(params.path);
				const names = readdirSync(target)
					.filter((name) => params.includeHidden === true || !name.startsWith("."))
					.sort();
				const start = Number(params.cursor ?? 0) || 0;
				const limit = Math.min(params.limit ?? LIST_LIMIT, LIST_LIMIT);
				const page = names.slice(start, start + limit);
				return {
					entries: page.map((name) => {
						const info = lstatSync(resolve(target, name));
						return {
							name,
							kind: entryKind(info),
							size: info.size,
							mtimeMs: Math.trunc(info.mtimeMs),
						};
					}),
					nextCursor: start + limit < names.length ? String(start + limit) : null,
					truncated: start + limit < names.length,
				};
			}),
		procExec,
	};
};

const flyBackend = (access: {
	readonly endpoint: string;
	readonly token: string;
	readonly app: string;
	readonly machine: string;
	readonly root: string;
}): SandboxProxyBackend => {
	const api = new FlyMachines(access);
	const inside = (path: string) => {
		const target = posix.resolve(access.root, path);
		if (target !== access.root && !target.startsWith(`${access.root}/`))
			throw new Error(`${path} is outside the sandbox workspace`);
		return target;
	};
	const run = (script: string, args: readonly string[], stdin?: string, timeoutMs?: number) =>
		api
			.exec(access.machine, ["/bin/sh", "-c", script, "hudson-tools", ...args], {
				...(stdin === undefined ? {} : { stdin }),
				...(timeoutMs === undefined ? {} : { timeoutMs }),
			})
			.pipe(Effect.mapError((error) => failed(error.message)));
	const checked = (script: string, args: readonly string[], stdin?: string) =>
		run(script, args, stdin).pipe(
			Effect.flatMap((out) =>
				out.exitCode === 0
					? Effect.succeed(out.stdout)
					: Effect.fail(failed(out.stderr.trim() || `exit ${out.exitCode}`)),
			),
		);
	const STAMP = 'wc -c < "$1" && date -r "$1" +%s';
	const stamp = (lines: readonly string[]) => ({
		size: Number(lines[0]?.trim()) || 0,
		mtimeMs: (Number(lines[1]?.trim()) || 0) * 1000,
	});
	return {
		fsRead: (params) =>
			Effect.gen(function* () {
				const path = yield* attempt(() => inside(params.path));
				const lines = (yield* checked(`${STAMP} && base64 < "$1"`, [path])).split("\n");
				const info = stamp(lines);
				const all = Buffer.from(lines.slice(2).join(""), "base64");
				const offset = params.offset ?? 0;
				const end = Math.min(
					all.length,
					offset + Math.min(params.length ?? all.length, params.maxBytes ?? all.length),
				);
				const body = new Uint8Array(all.subarray(Math.min(offset, end), end));
				return {
					result: {
						bytesRead: body.length,
						eof: end >= all.length,
						totalSize: info.size,
						mtimeMs: info.mtimeMs,
					},
					body,
				};
			}),
		fsWrite: (params, body) =>
			Effect.gen(function* () {
				const path = yield* attempt(() => inside(params.path));
				if ((params.offset ?? 0) !== 0)
					return yield* failed("Fly sandboxes write whole files; offset writes are unsupported");
				const script = [
					params.mkdirp ? 'mkdir -p -- "$(dirname -- "$1")"' : undefined,
					params.exclusive ? '{ [ ! -e "$1" ] || { echo "$1 exists" >&2; exit 17; }; }' : undefined,
					'base64 -d > "$1"',
					params.mode === undefined ? undefined : `chmod ${params.mode.toString(8)} -- "$1"`,
					STAMP,
				]
					.filter((part) => part !== undefined)
					.join(" && ");
				const info = stamp(
					(yield* checked(script, [path], Buffer.from(body).toString("base64"))).split("\n"),
				);
				return { bytesWritten: body.length, size: info.size, mtimeMs: info.mtimeMs };
			}),
		procExec: (params, ctx) =>
			Effect.gen(function* () {
				const cwd = yield* attempt(() => inside(params.cwd ?? "."));
				const env = Object.entries(params.env ?? {}).map(([key, value]) => `${key}=${value}`);
				const startedMs = performance.now();
				const result = Effect.runPromise(
					run(
						'cd -- "$1" || exit 125; shift; exec "$@"',
						[
							cwd,
							"env",
							...(params.clearEnv ? ["-i"] : []),
							...env,
							params.command,
							...params.args,
						],
						undefined,
						params.timeoutMs,
					).pipe(
						Effect.catch((error) =>
							Effect.succeed({ exitCode: 125, stdout: "", stderr: `${error.message}\n` }),
						),
					),
					{ signal: ctx.signal },
				);
				const bytes = (pick: "stdout" | "stderr") =>
					Stream.fromEffect(Effect.promise(() => result)).pipe(
						Stream.map((out) => new TextEncoder().encode(out[pick])),
						Stream.filter((chunk) => chunk.length > 0),
					);
				const handle: ServerProcHandle = {
					pid: 1,
					stdout: bytes("stdout"),
					stderr: bytes("stderr"),
					writeStdin: (chunk) =>
						chunk.length === 0
							? Effect.void
							: Effect.fail(failed("Fly exec takes no streamed standard input")),
					waitExit: Effect.promise(() => result).pipe(
						Effect.map((out) => ({
							exitCode: out.exitCode,
							signal: null,
							timedOut: false,
							durationMs: Math.round(performance.now() - startedMs),
						})),
					),
				};
				return handle;
			}),
	};
};

const MAX_PREAMBLE_BYTES = 64 * 1024;
const TOKEN_HEX_RE = /^[a-f0-9]{64}$/u;

const readTokenFile = (path: string): string | undefined => {
	try {
		if (!lstatSync(path).isFile()) return undefined;
		const token = readFileSync(path, "utf8").trim();
		return TOKEN_HEX_RE.test(token) ? token : undefined;
	} catch {
		return undefined;
	}
};

const isFlyAccess = (value: unknown): value is Parameters<typeof flyBackend>[0] => {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.endpoint === "string" &&
		typeof record.token === "string" &&
		typeof record.app === "string" &&
		typeof record.machine === "string" &&
		typeof record.root === "string"
	);
};

const readPreamble = async (input: ReadableStream<Uint8Array>) => {
	const reader = input.getReader();
	let buffered = new Uint8Array(0);
	for (;;) {
		const newline = buffered.indexOf(0x0a);
		if (newline >= 0) {
			const line = new TextDecoder().decode(buffered.subarray(0, newline));
			buffered.fill(0, 0, newline);
			const rest = buffered.slice(newline + 1);
			return {
				line,
				readable: new ReadableStream<Uint8Array>({
					start: (controller) => {
						if (rest.length > 0) controller.enqueue(rest);
					},
					pull: async (controller) => {
						const next = await reader.read();
						if (next.done) controller.close();
						else controller.enqueue(next.value);
					},
					cancel: (reason) => reader.cancel(reason),
				}),
			};
		}
		const next = await reader.read();
		if (next.done) throw new Error("The tools stream closed before its provider access");
		if (buffered.length + next.value.length > MAX_PREAMBLE_BYTES) {
			await reader.cancel();
			throw new Error("The tools stream preamble exceeded the size limit");
		}
		const joined = new Uint8Array(buffered.length + next.value.length);
		joined.set(buffered);
		joined.set(next.value, buffered.length);
		buffered = joined;
	}
};

const serve = async (context: VerbContext, provider: string | undefined) => {
	let line: string;
	let readable: ReadableStream<Uint8Array>;
	try {
		({ line, readable } = await readPreamble(Bun.stdin.stream()));
	} catch {
		return processExitCodes.usage;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return processExitCodes.usage;
	}
	if (!parsed || typeof parsed !== "object") return processExitCodes.usage;
	const payload = parsed as { readonly token?: unknown; readonly fly?: unknown };
	if (typeof payload.token !== "string" || !TOKEN_HEX_RE.test(payload.token)) {
		return processExitCodes.usage;
	}
	if (provider === "fly" && !isFlyAccess(payload.fly)) {
		return processExitCodes.usage;
	}
	const { backend, root } =
		provider === "fly"
			? {
					backend: flyBackend(payload.fly as Parameters<typeof flyBackend>[0]),
					root: (payload.fly as Parameters<typeof flyBackend>[0]).root,
				}
			: {
					backend: localBackend(context.io.cwd),
					root: realpathSync(context.io.cwd),
				};
	await Effect.runPromise(
		Effect.scoped(
			serveSandboxProxy({
				transport: stdioTransport(readable),
				authToken: payload.token,
				workspaceRoot: root,
				permits: () => true,
				backend,
				capabilities: { pty: false, watch: false },
			}).pipe(Effect.flatMap((server) => server.waitClosed)),
		),
	);
	return processExitCodes.clean;
};

const bridge = async (
	context: VerbContext,
	header: ToolsHeader,
	stdinStream: ReadableStream<Uint8Array> = Bun.stdin.stream(),
) => {
	const socket = await openSocket(toolsSocketPath(context.layout.home), header);
	const ended = new Promise<void>((done, fail) => {
		socket.once("end", done);
		socket.once("error", fail);
	});
	socket.pipe(process.stdout, { end: false });
	const input = Readable.fromWeb(stdinStream as never);
	input.pipe(socket);
	await ended;
	input.unpipe(socket);
	input.destroy();
	await new Promise<void>((done) => process.stdout.write("", () => done()));
	return processExitCodes.clean;
};

export const toolsProxy = async (context: VerbContext): Promise<number> => {
	const [, first, ...rest] = context.args;
	if (first === "serve") {
		let tokenStdin = false;
		let provider: "fly" | undefined;
		for (let i = 0; i < rest.length; i += 1) {
			const arg = rest[i];
			if (arg === "--token-stdin") {
				if (tokenStdin) return processExitCodes.usage;
				tokenStdin = true;
			} else if (arg === "--provider") {
				const value = rest[i + 1];
				if (provider !== undefined || value !== "fly") return processExitCodes.usage;
				provider = value;
				i += 1;
			} else {
				return processExitCodes.usage;
			}
		}
		if (!tokenStdin) return processExitCodes.usage;
		return serve(context, provider);
	}
	const pinned = rest[0] === "--sandbox";
	const tailArgs = pinned ? rest.slice(2) : rest;
	if (tailArgs[0] !== "serve") return processExitCodes.usage;
	const flag = tailArgs[1];
	if (flag === "--token-stdin") {
		if (tailArgs.length !== 2) return processExitCodes.usage;
		let line: string;
		let readable: ReadableStream<Uint8Array>;
		try {
			({ line, readable } = await readPreamble(Bun.stdin.stream()));
		} catch {
			return processExitCodes.usage;
		}
		let token = line.trim();
		if (token.startsWith("{")) {
			try {
				const parsed = JSON.parse(token) as { readonly token?: unknown };
				token = typeof parsed.token === "string" ? parsed.token : "";
			} catch {
				return processExitCodes.usage;
			}
		}
		const header: ToolsHeader = {
			threadId: first ?? "",
			token,
			...(pinned ? { pin: rest[1] ?? "" } : {}),
		};
		if (!validToolsHeader(header)) return processExitCodes.usage;
		return bridge(context, header, readable);
	}
	if (flag === "--token-file") {
		const tokenPath = tailArgs[2];
		if (!tokenPath || tailArgs.length !== 3) return processExitCodes.usage;
		const header: ToolsHeader = {
			threadId: first ?? "",
			token: readTokenFile(tokenPath) ?? "",
			...(pinned ? { pin: rest[1] ?? "" } : {}),
		};
		if (!validToolsHeader(header)) return processExitCodes.usage;
		return bridge(context, header);
	}
	return processExitCodes.usage;
};

const flagValue = (args: readonly string[], name: string) => {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
};

export const toolsCommand = async (context: VerbContext): Promise<number> => {
	const split = context.args.indexOf("--");
	const head = split >= 0 ? context.args.slice(0, split) : context.args;
	const argv = split >= 0 ? context.args.slice(split + 1) : [];
	const [command, ...commandArgs] = argv;
	const tokenFile = flagValue(head, "--token-file");
	const header: ToolsHeader = {
		threadId: head[1] ?? "",
		token: tokenFile ? (readTokenFile(tokenFile) ?? "") : "",
		pin: flagValue(head, "--sandbox") ?? "",
	};
	const socketPath = flagValue(head, "--socket") ?? toolsSocketPath(context.layout.home);
	const cwd = flagValue(head, "--cwd");
	if (!command || !cwd || !tokenFile || !validToolsHeader(header)) {
		context.io.stderr(
			"Usage: hudson sandbox tools-command THREAD --sandbox SANDBOX --token-file PATH [--socket PATH] --cwd DIR -- COMMAND [ARGS...]\n",
		);
		return processExitCodes.usage;
	}
	const program = Effect.gen(function* () {
		const socket = yield* Effect.tryPromise({
			try: () => openSocket(socketPath, header),
			catch: (error) => failed(`The tools socket is unavailable: ${String(error)}`),
		});
		const client = yield* connectSandboxProxy({
			transport: socketTransport(socket),
			authToken: header.token,
			clientName: "hudson-tools-command",
			handshakeTimeout: "120 seconds",
		});
		const proc = yield* client.exec(
			{ command, args: commandArgs, cwd, stdinMode: "stream" },
			{ autoGrantCredit: true },
		);
		const forward = (signal: ProcessSignal) => () => {
			void Effect.runPromise(proc.signal(signal).pipe(Effect.ignore));
		};
		const handlers = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map(
			(signal) => [signal, forward(signal)] as const,
		);
		for (const [signal, handler] of handlers) process.on(signal, handler);
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				for (const [signal, handler] of handlers) process.off(signal, handler);
			}),
		);
		yield* Effect.forkScoped(
			Stream.runForEach(
				Stream.fromReadableStream({
					evaluate: () => Bun.stdin.stream(),
					onError: (e) => failed(String(e)),
				}),
				(chunk) => proc.writeStdin(chunk),
			).pipe(Effect.andThen(proc.writeStdin(new Uint8Array(0), { eof: true })), Effect.ignore),
		);
		const pump = (stream: typeof proc.stdout, write: (chunk: Uint8Array) => void) =>
			Stream.runForEach(stream, (chunk) => Effect.sync(() => write(chunk)));
		yield* Effect.all(
			[
				pump(proc.stdout, (chunk) => process.stdout.write(chunk)),
				proc.stderr ? pump(proc.stderr, (chunk) => process.stderr.write(chunk)) : Effect.void,
			],
			{ concurrency: "unbounded" },
		);
		const exit = yield* proc.waitExit;
		return exitStatus(exit.exitCode, exit.signal);
	});
	return Effect.runPromise(
		Effect.scoped(program).pipe(
			Effect.catch((error) =>
				Effect.sync(() => {
					context.io.stderr(`hudson sandbox tools-command: ${error.message}\n`);
					return processExitCodes.serviceUnavailable;
				}),
			),
		),
	);
};

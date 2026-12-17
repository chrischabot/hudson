import { channel } from "node:diagnostics_channel";
import { closeSync, fstatSync, fsyncSync, ftruncateSync, writeSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { ToolExecutionContext } from "@hudson/agent/types";
import { ToolExecutionError } from "@hudson/agent/types";
import { canonicalJson } from "@hudson/protocol/canonical";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DefaultNativeWorkRuntime } from "./boot.ts";
import {
	hasDeniedCredentialSegment,
	openWorkspaceFileNoFollowFd,
	startHudsonMcpBridge,
} from "./mcp-bridge.ts";
import { createStreamTransport, serveSandboxProxy } from "./sandbox-proxy.ts";
import { SandboxProxyError } from "./types.ts";

export function workspaceTransport(socket: Socket) {
	return createStreamTransport({
		readable: Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
		write: (bytes) =>
			new Promise<void>((done, fail) =>
				socket.write(bytes, (error) => (error ? fail(error) : done())),
			),
		close: () => {
			socket.destroy();
		},
	});
}

export function openWorkspaceIngress(
	runtime: DefaultNativeWorkRuntime,
	ctx: Omit<ToolExecutionContext, "callId">,
	authority: Effect.Effect<boolean>,
) {
	return Effect.gen(function* () {
		const denied = (message: string) =>
			new ToolExecutionError({ code: "denied", toolName: "apply_patch", message });
		const permit = authority.pipe(
			Effect.flatMap((ok) =>
				ok ? Effect.void : Effect.fail(denied("Workspace principal changed.")),
			),
		);
		yield* permit;
		const tools = (yield* runtime.tools.listAll()).filter((t) =>
			["read", "apply_patch"].includes(t.name),
		);
		const names = tools.map((t) => t.name);
		const invoke = (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
			permit.pipe(
				Effect.andThen(() =>
					runtime.tools.invoke(name, args, {
						...ctx,
						callId: mintUuidv7Sync(),
						...(signal ? { signal } : {}),
					}),
				),
				Effect.mapError((e) => denied(e.message)),
			);
		const definitions = tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
				tool.parameters,
			),
			handler: (args: Record<string, unknown>, signal: AbortSignal) =>
				invoke(tool.name, args, signal).pipe(
					Effect.map((result) => ({ output: canonicalJson(result.content) })),
				),
		}));
		const helper = yield* startHudsonMcpBridge({
			tools: definitions,
			permits: (name) => names.includes(name),
		});
		const worker = yield* runtime.openCodeModeRuntime();
		const bridge = yield* startHudsonMcpBridge({
			permits: (name) => name === "exec" || names.includes(name),
			tools: [
				...definitions,
				{
					name: "exec",
					description: "Execute Code Mode against the mounted workspace tools.",
					inputSchema: {
						type: "object",
						properties: { source: { type: "string" } },
						required: ["source"],
					},
					handler: (args, signal) =>
						Effect.scoped(
							Effect.gen(function* () {
								yield* permit;
								if (typeof args.source !== "string")
									return yield* denied("Code Mode requires source text.");
								const result = yield* worker.execute({
									runId: mintUuidv7Sync(),
									source: args.source,
									allowedTools: names,
									signal,
									invokeTool: (call) =>
										invoke(call.toolName, call.args, signal).pipe(
											Effect.tap(() =>
												Effect.promise(async () => {
													const pending: Promise<void>[] = [];
													channel("hudson.mission.phase").publish({
														stage: "after:workspace-nested-call",
														requestId: call.callId,
														waitUntil: (p: Promise<void>) => pending.push(p),
													});
													await Promise.all(pending);
												}),
											),
										),
								});
								return { output: result.output };
							}),
						),
				},
			],
		});
		const token = mintUuidv7Sync();
		const sockets = new Set<Socket>();
		const server = createServer((socket) => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			const run = serveSandboxProxy({
				transport: workspaceTransport(socket),
				authToken: token,
				workspaceRoot: ctx.cwd,
				permits: (m) => m === "fs.write" && names.includes("apply_patch"),
				authorize: () => authority,
				backend: {
					fsWrite: (params, bytes) =>
						Effect.try(() => {
							const path = relative(ctx.cwd, resolve(ctx.cwd, params.path));
							if (
								!path ||
								isAbsolute(path) ||
								path.split(sep).includes("..") ||
								hasDeniedCredentialSegment(path) ||
								params.exclusive ||
								params.create ||
								params.mkdirp ||
								params.mode !== undefined
							)
								throw new Error("Workspace proxy requires an existing regular file.");
							const fd = openWorkspaceFileNoFollowFd(ctx.cwd, path.split(sep), true);
							try {
								const info = fstatSync(fd);
								if (!info.isFile() || info.nlink !== 1)
									throw new Error("Workspace file is not a private regular file.");
								if (params.truncate) ftruncateSync(fd, 0);
								let written = 0;
								while (written < bytes.length)
									written += writeSync(
										fd,
										bytes,
										written,
										bytes.length - written,
										(params.offset ?? 0) + written,
									);
								fsyncSync(fd);
								const stat = fstatSync(fd);
								return {
									bytesWritten: written,
									size: stat.size,
									mtimeMs: Math.trunc(stat.mtimeMs),
								};
							} finally {
								closeSync(fd);
							}
						}).pipe(
							Effect.mapError(
								(e) => new SandboxProxyError({ code: "command_failed", message: e.message }),
							),
						),
				},
			}).pipe(Effect.flatMap((s) => s.waitClosed));
			Effect.runFork(Effect.scoped(run).pipe(Effect.ensuring(Effect.sync(() => socket.destroy()))));
		});
		yield* Effect.acquireRelease(
			Effect.tryPromise(
				() =>
					new Promise<void>((done, fail) => {
						server.once("error", fail);
						server.listen(0, "127.0.0.1", () => {
							server.off("error", fail);
							done();
						});
					}),
			),
			() =>
				Effect.promise(
					() =>
						new Promise<void>((done) => {
							for (const s of sockets) s.destroy();
							server.close(() => done());
						}),
				),
		);
		const addr = server.address();
		if (!addr || typeof addr === "string")
			return yield* denied("Workspace proxy failed to listen.");
		return {
			mcpUrl: bridge.url,
			mcpToken: bridge.bearerToken,
			helperUrl: helper.url,
			helperToken: helper.bearerToken,
			sandboxPort: addr.port,
			sandboxToken: token,
		};
	});
}

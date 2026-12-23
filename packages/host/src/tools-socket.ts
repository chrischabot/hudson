import { spawn } from "node:child_process";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { SandboxIdString, ThreadIdString } from "@hudson/protocol/ids";
import { encodeToolsProxyFrame } from "@hudson/protocol/tools-proxy";
import { assertPrivateDirectorySync, ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type SandboxController, toolsSocketPath } from "./environments.ts";
import { HostCallError } from "./errors.ts";
import { createPeerInspector, type PeerUidInspector } from "./peer-inspector.ts";

const isThread = Schema.is(ThreadIdString);
const isSandbox = Schema.is(SandboxIdString);
const TOKEN = /^[a-f0-9]{64}$/u;
const HEADER_BYTES = 94;
const PIN_BYTES = 30;

export interface ToolsHeader {
	readonly threadId: string;
	readonly token: string;
	readonly pin?: string;
}

export const validToolsHeader = (header: ToolsHeader) =>
	isThread(header.threadId) &&
	TOKEN.test(header.token) &&
	(header.pin === undefined || isSandbox(header.pin));

export const encodeToolsHeader = (header: ToolsHeader) =>
	header.pin === undefined
		? `${header.threadId}${header.token}`
		: `!${header.threadId.slice(1)}${header.token}${header.pin}`;

const refused = (message: string) => new HostCallError({ code: "not_authorised", message });

const readHeader = (socket: Socket) =>
	Effect.callback<ToolsHeader & { readonly rest: Buffer }, HostCallError>((resume) => {
		let buffered = Buffer.alloc(0);
		const finish = () => {
			socket.off("data", onData);
			socket.off("end", onEnd);
		};
		const onEnd = () => {
			finish();
			resume(Effect.fail(refused("The tools connection closed before its header")));
		};
		const onData = (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			const pinned = buffered[0] === 0x21;
			const need = HEADER_BYTES + (pinned ? PIN_BYTES : 0);
			if (buffered.length < need) return;
			finish();
			socket.pause();
			const text = buffered.subarray(0, need).toString("latin1");
			const header: ToolsHeader = pinned
				? {
						threadId: `t${text.slice(1, 30)}`,
						token: text.slice(30, HEADER_BYTES),
						pin: text.slice(HEADER_BYTES),
					}
				: { threadId: text.slice(0, 30), token: text.slice(30, HEADER_BYTES) };
			resume(
				validToolsHeader(header)
					? Effect.succeed({ ...header, rest: buffered.subarray(need) })
					: Effect.fail(refused("The tools connection header is malformed")),
			);
		};
		socket.on("data", onData);
		socket.once("end", onEnd);
		return Effect.sync(finish);
	});

const refuse = (socket: Socket, error: { readonly message: string; readonly code?: string }) =>
	Effect.sync(() => {
		if (socket.destroyed) return;
		socket.end(
			encodeToolsProxyFrame({
				_tag: "Close",
				header: {
					code:
						error.code === "not_found"
							? "not_found"
							: error.code === "not_authorised"
								? "unauthorized"
								: "io_error",
					reason: error.message || "The tools sandbox is unavailable",
					clean: false,
				},
			}),
		);
	});

const serveConnection = (sandboxes: SandboxController, socket: Socket, uidOk: boolean) =>
	Effect.gen(function* () {
		if (!uidOk) {
			return yield* Effect.fail(refused("Unauthorized tools socket peer"));
		}
		const header = yield* readHeader(socket).pipe(
			Effect.timeoutOrElse({
				duration: Duration.seconds(10),
				orElse: () => Effect.fail(refused("The tools connection header timed out")),
			}),
		);
		const stream = yield* sandboxes.openTools(header);
		const child = yield* Effect.acquireRelease(
			Effect.sync(() =>
				spawn(stream.argv[0] ?? "", stream.argv.slice(1), {
					env: process.env,
					stdio: ["pipe", "pipe", "ignore"],
				}),
			),
			(proc) =>
				Effect.sync(() => {
					if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
				}),
		);
		const childClosed = Effect.callback<void>((resume) => {
			child.once("close", () => resume(Effect.void));
			child.once("error", () => resume(Effect.void));
			child.stdin.on("error", () => {});
			child.stdout.on("error", () => {});
			if (stream.preamble !== undefined) child.stdin.write(stream.preamble);
			if (header.rest.length > 0) child.stdin.write(header.rest);
			socket.pipe(child.stdin);
			child.stdout.pipe(socket);
			socket.resume();
		});
		const socketClosed = Effect.callback<void>((resume) => {
			socket.once("close", () => resume(Effect.void));
		});
		yield* Effect.raceFirst(
			childClosed,
			socketClosed.pipe(Effect.andThen(Effect.sleep(Duration.seconds(10)))),
		);
	}).pipe(
		Effect.scoped,
		Effect.catch((error) => refuse(socket, error)),
		Effect.ensuring(Effect.sync(() => socket.end())),
	);

interface ServeToolsSocketOptions {
	readonly peerInspector?: PeerUidInspector;
}

export const serveToolsSocket = (
	sandboxes: SandboxController,
	home: string,
	options?: ServeToolsSocketOptions,
) => {
	const path = toolsSocketPath(home);
	const peerInspector = options?.peerInspector ?? createPeerInspector();
	const expectedUid = process.getuid?.();
	return Effect.acquireRelease(
		Effect.callback<Server, HostCallError>((resume) => {
			try {
				ensurePrivateDirectorySync(dirname(path), { recursive: true });
				assertPrivateDirectorySync(dirname(path));
			} catch (error) {
				resume(
					Effect.fail(
						new HostCallError({
							code: "unavailable",
							message: `Failed preparing private directory for tools socket at ${path}: ${error instanceof Error ? error.message : String(error)}`,
						}),
					),
				);
				return;
			}
			if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
			const server = createServer({ allowHalfOpen: true }, (socket) => {
				socket.on("error", () => socket.destroy());
				const sockFd = (socket as { readonly _handle?: { readonly fd?: number } })._handle?.fd;
				const inspectedUid = peerInspector.inspectPeerUid(sockFd);
				const uidOk =
					expectedUid !== undefined && inspectedUid !== null && inspectedUid === expectedUid;
				Effect.runFork(serveConnection(sandboxes, socket, uidOk));
			});
			server.once("error", (error) =>
				resume(
					Effect.fail(
						new HostCallError({
							code: "unavailable",
							message: `Failed binding the tools socket at ${path}: ${error.message}`,
						}),
					),
				),
			);
			server.listen(path, () => {
				chmodSync(path, 0o600);
				resume(Effect.succeed(server));
			});
		}),
		(server) =>
			Effect.sync(() => {
				server.close();
				if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
			}),
	);
};

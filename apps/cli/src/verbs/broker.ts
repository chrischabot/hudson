import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { decodeEnvelope, type WireHeader } from "@hudson/protocol/codec";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { encodeFramedEnvelope } from "@hudson/protocol/frame";
import * as Schema from "effect/Schema";
import { resolvePackagedToolboxPaths } from "../local-doctor.ts";
import {
	type CliIo,
	emitOutput,
	readFlagValue,
	readStdinBytes,
	runChildPipe,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";

const OwnerDiscovery = Schema.Struct({ ownerSock: Schema.String, ownerToken: Schema.String });
const MAX_HELLO_BYTES = 64 * 1024;

const stdinReader = (stdin: CliIo["stdin"]) =>
	(stdin instanceof ReadableStream
		? stdin
		: new Blob([typeof stdin === "string" ? stdin : Uint8Array.from(stdin)]).stream()
	).getReader();

const rewriteHello = (buffered: Uint8Array, stamp: (hello: WireHeader) => WireHeader) => {
	if (buffered.byteLength < 4) return undefined;
	const length = new DataView(buffered.buffer, buffered.byteOffset, 4).getUint32(0);
	if (length < 1 || length > MAX_HELLO_BYTES) throw new Error("Invalid first frame.");
	if (buffered.byteLength < 4 + length) return undefined;
	const envelope = decodeEnvelope(Uint8Array.from(buffered.subarray(4, 4 + length)));
	if (envelope.header.t !== "hello") throw new Error("The first frame must be hello.");
	return Buffer.concat([
		encodeFramedEnvelope(stamp(envelope.header), envelope.body, envelope.encoding),
		buffered.subarray(4 + length),
	]);
};

const bridge = (
	io: CliIo,
	signal: AbortSignal,
	open: () => Socket,
	stampHello?: (hello: WireHeader) => WireHeader,
) =>
	new Promise<number>((done) => {
		let settled = false;
		const finish = (code: number, message?: string) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", abort);
			if (message) writeErrLine(io, message);
			socket.destroy();
			void reader?.cancel().catch(() => undefined);
			done(code);
		};
		const abort = () => finish(processExitCodes.failed, "Proxy aborted.");
		const reader = stdinReader(io.stdin);
		const socket = open();
		signal.addEventListener("abort", abort, { once: true });
		socket.on("data", (chunk: Buffer) => io.stdout(new Uint8Array(chunk)));
		socket.on("error", (error) => finish(processExitCodes.serviceUnavailable, error.message));
		socket.on("close", () => finish(processExitCodes.clean));
		socket.on("connect", () => {
			void (async () => {
				let pending: Uint8Array | undefined = stampHello ? new Uint8Array(0) : undefined;
				try {
					while (reader) {
						const next = await reader.read();
						if (next.done) break;
						let chunk: Uint8Array = next.value;
						if (pending && stampHello) {
							const joined = Buffer.concat([pending, chunk]);
							const stamped = rewriteHello(joined, stampHello);
							if (!stamped) {
								pending = joined;
								continue;
							}
							pending = undefined;
							chunk = stamped;
						}
						if (!socket.write(chunk)) await new Promise((resume) => socket.once("drain", resume));
					}
					if (pending && pending.byteLength > 0)
						return finish(
							processExitCodes.serviceUnavailable,
							"Input ended inside the hello frame.",
						);
					socket.end();
				} catch (error) {
					finish(
						processExitCodes.serviceUnavailable,
						error instanceof Error ? error.message : String(error),
					);
				}
			})();
		});
	});

export const brokerVerbs = {
	broker: async ({ args, io, signal }) => {
		if (args.length > 0) {
			writeErrLine(io, "Usage: hudson broker (takes no arguments; control JSONL on stdin)");
			return processExitCodes.usage;
		}
		const { runSupervisedBroker } = await import("../broker-process.ts");
		return runSupervisedBroker(signal, {
			stdin: io.stdin,
			stdout: (chunk) => io.stdout(chunk),
			stderr: (chunk) => io.stderr(chunk),
			env: io.env,
		});
	},
	proxy: async ({ args, io, layout, signal }) => {
		const hostArg = readFlagValue(args, "--host");
		const tcpArg = readFlagValue(args, "--tcp");
		if (
			tcpArg !== undefined &&
			(!/^\d+$/u.test(tcpArg) || Number(tcpArg) < 1 || Number(tcpArg) > 65535)
		) {
			writeErrLine(io, `Invalid --tcp port: ${tcpArg}`);
			return processExitCodes.usage;
		}
		if (hostArg !== undefined) {
			const { proxyToHost } = await import("./host.ts");
			return proxyToHost(io, signal, layout, hostArg, tcpArg);
		}
		if (tcpArg !== undefined)
			return bridge(io, signal, () => connect({ host: "127.0.0.1", port: Number(tcpArg) }));
		let discovery: { readonly ownerSock: string; readonly ownerToken: string };
		try {
			discovery = Schema.decodeUnknownSync(OwnerDiscovery)(
				JSON.parse(readFileSync(layout.daemonJson, "utf8")),
			);
		} catch {
			writeErrLine(io, "The local Hudson host is not running.");
			return processExitCodes.serviceUnavailable;
		}
		return bridge(
			io,
			signal,
			() => connect(discovery.ownerSock),
			(hello) => ({
				...hello,
				auth: discovery.ownerToken,
			}),
		);
	},
	helper: async ({ args, io, signal, json }) => {
		const sub = args[0];
		if (sub === undefined) {
			writeErrLine(io, "Usage: hudson helper <policy-budgets|resolve|pipe> [arguments]");
			return processExitCodes.usage;
		}
		if (sub === "resolve") {
			const resourcesDir =
				readFlagValue(args.slice(1), "--resources") ?? io.env.HUDSON_RESOURCES_DIR;
			if (resourcesDir === undefined) {
				writeErrLine(io, "Missing --resources <dir> or HUDSON_RESOURCES_DIR.");
				return processExitCodes.usage;
			}
			const resolved = resolvePackagedToolboxPaths({ resourcesDir, env: io.env });
			emitOutput(io, json, { ...resolved }, resolved.rgPath);
			return processExitCodes.clean;
		}
		if (sub === "pipe") {
			const cmdArgs = args.slice(1);
			if (cmdArgs.length === 0) {
				writeErrLine(io, "Usage: hudson helper pipe <command> [args...]");
				return processExitCodes.usage;
			}
			const stdinBytes = await readStdinBytes(io.stdin);
			const res = await runChildPipe({
				command: cmdArgs,
				stdin: stdinBytes,
				cwd: io.cwd,
				env: io.env,
				signal,
			});
			if (res.stdout.byteLength > 0) io.stdout(res.stdout);
			if (res.stderr.byteLength > 0) io.stderr(res.stderr);
			return res.exitCode;
		}
		if (sub === "policy-budgets") {
			if (args.length > 1) {
				writeErrLine(io, "Usage: hudson helper policy-budgets");
				return processExitCodes.usage;
			}
			const { runPolicyBudgets } = await import("../policy-budgets.ts");
			return runPolicyBudgets(io, signal);
		}
		writeErrLine(io, `Unknown helper subcommand: ${sub}`);
		return processExitCodes.usage;
	},
} satisfies VerbHandlers;

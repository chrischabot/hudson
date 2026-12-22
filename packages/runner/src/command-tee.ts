import { type ChildProcess, spawn } from "node:child_process";
import {
	closeSync,
	constants,
	createReadStream,
	fstatSync,
	lstatSync,
	openSync,
	rmSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { SecretHandleId } from "@hudson/protocol/ids";
import { isCompiledBinaryUrl } from "@hudson/shared/worker-entry";
import {
	assertPrivateDirectorySync,
	atomicPublishSync,
	openPrivateFileSync,
} from "@hudson/store/fs";
import { createRedactor } from "@hudson/telemetry/redact";
import { createByteRedactionStream } from "@hudson/telemetry/redact-stream";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
	checkSpillDiskFloor,
	createPrivateFifo,
	DEFAULT_MAX_SPILL_TOTAL_BYTES,
	ensureCommandDiskPaths,
	writeAllSync,
} from "./command-spill.ts";

const COMMAND_TEE_FLAG = "--hudson-command-tee";
const FLOOR_CHECK_INTERVAL_BYTES = 65_536;

export interface TeeSecretInput {
	readonly handle: string;
	readonly value: Redacted.Redacted<string> | string;
}

interface SerializedTeeSecret {
	readonly handle: string;
	readonly value: string;
}

type TeeControlMessage =
	| {
			readonly type: "init";
			readonly fifoPath: string;
			readonly outPath: string;
			readonly cmdDir: string;
			readonly secrets: readonly SerializedTeeSecret[];
	  }
	| { readonly type: "child_spawned" }
	| { readonly type: "secrets"; readonly secrets: readonly SerializedTeeSecret[] }
	| { readonly type: "abort" };

export interface DetachedCommandTee {
	readonly fifoPath: string;
	readonly stdout: Readable | null;
	readonly doneDeferred: Deferred.Deferred<void>;
	readonly openWriteFd: () => number;
	readonly notifyChildSpawned: () => void;
	readonly updateSecrets: (secrets: readonly TeeSecretInput[]) => void;
	readonly abort: () => void;
	readonly dispose: () => void;
}

function closeQuietly(fd: number | undefined): void {
	if (fd === undefined) return;
	try {
		closeSync(fd);
	} catch {
		// invariant(commands): ignore closing an already-closed descriptor.
	}
}

function serializeSecrets(secrets: readonly TeeSecretInput[]): readonly SerializedTeeSecret[] {
	return secrets.map((item) => ({
		handle: item.handle,
		value: Redacted.isRedacted(item.value) ? Redacted.value(item.value) : item.value,
	}));
}

export function startDetachedCommandTee(options: {
	readonly threadDir: string;
	readonly cmdId: string;
	readonly secrets?: readonly TeeSecretInput[];
}): Effect.Effect<DetachedCommandTee, Error> {
	return Effect.gen(function* () {
		const paths = ensureCommandDiskPaths(options.threadDir, options.cmdId);
		const fifoPath = join(paths.dir, "raw.pipe");
		yield* Effect.try({
			try: () => createPrivateFifo(fifoPath),
			catch: (err) => (err instanceof Error ? err : new Error(String(err))),
		});

		const teeCmd: readonly [string, ...string[]] = isCompiledBinaryUrl(import.meta.url)
			? [process.execPath, "--role=command-tee"]
			: [process.execPath, fileURLToPath(import.meta.url), COMMAND_TEE_FLAG];
		const teeChild: ChildProcess = yield* Effect.try({
			try: () =>
				spawn(teeCmd[0], teeCmd.slice(1), {
					cwd: paths.dir,
					env: process.env,
					detached: true,
					stdio: ["pipe", "pipe", "pipe", "pipe"],
				}),
			catch: (err) => {
				rmSync(fifoPath, { force: true });
				return err instanceof Error ? err : new Error(String(err));
			},
		});

		const doneDeferred = yield* Deferred.make<void>();
		teeChild.once("error", () => Deferred.doneUnsafe(doneDeferred, Effect.void));
		teeChild.once("close", () => Deferred.doneUnsafe(doneDeferred, Effect.void));

		const sendControl = (msg: TeeControlMessage): void => {
			if (!teeChild.stdin || teeChild.stdin.destroyed || teeChild.stdin.writableEnded) return;
			try {
				teeChild.stdin.write(`${JSON.stringify(msg)}\n`);
			} catch {
				// invariant(commands): tee control pipe may already be closed if sidecar exited.
			}
		};

		yield* Effect.callback<void, Error>((resume) => {
			let settled = false;
			let stderrText = "";
			let readyBuf = "";
			const readyPipe = teeChild.stdio[3];
			const fail = (err: Error): void => {
				if (settled) return;
				settled = true;
				rmSync(fifoPath, { force: true });
				resume(Effect.fail(err));
			};
			const succeed = (): void => {
				if (settled) return;
				settled = true;
				resume(Effect.void);
			};

			teeChild.stderr?.on("data", (chunk: Buffer) => {
				if (stderrText.length < 4096) stderrText += chunk.toString("utf8");
			});
			teeChild.once("error", fail);
			teeChild.once("close", (code) =>
				fail(
					new Error(`Command tee exited before ready (code=${String(code)}): ${stderrText.trim()}`),
				),
			);
			if (!readyPipe || !("on" in readyPipe)) {
				fail(new Error("Command tee readiness pipe unavailable"));
				return;
			}
			readyPipe.on("data", (chunk: Buffer) => {
				readyBuf += chunk.toString("utf8");
				if (readyBuf.includes("ready\n")) succeed();
			});
			sendControl({
				type: "init",
				fifoPath,
				outPath: paths.outPath,
				cmdDir: paths.dir,
				secrets: serializeSecrets(options.secrets ?? []),
			});
		});

		const openWriteFd = (): number => {
			const fd = openSync(fifoPath, constants.O_WRONLY | constants.O_NOFOLLOW);
			try {
				if (!fstatSync(fd).isFIFO()) throw new Error(`Expected FIFO descriptor at ${fifoPath}`);
				return fd;
			} catch (err) {
				closeQuietly(fd);
				throw err;
			}
		};
		const endControl = (): void => {
			if (!teeChild.stdin || teeChild.stdin.destroyed || teeChild.stdin.writableEnded) return;
			try {
				teeChild.stdin.end();
			} catch {
				// invariant(commands): ignore closing control pipe if sidecar already exited.
			}
		};

		return {
			fifoPath,
			stdout: teeChild.stdout,
			doneDeferred,
			openWriteFd,
			notifyChildSpawned: () => sendControl({ type: "child_spawned" }),
			updateSecrets: (secrets) =>
				sendControl({ type: "secrets", secrets: serializeSecrets(secrets) }),
			abort: () => {
				sendControl({ type: "abort" });
				endControl();
				rmSync(fifoPath, { force: true });
			},
			dispose: endControl,
		};
	});
}

export async function runCommandTeeCli(): Promise<number> {
	process.on("SIGPIPE", () => {});
	let lineBuffer = "";
	let onMessage: (msg: TeeControlMessage) => void = () => {};
	let onClosed: () => void = () => {};

	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		lineBuffer += chunk;
		for (let nl = lineBuffer.indexOf("\n"); nl !== -1; nl = lineBuffer.indexOf("\n")) {
			const line = lineBuffer.slice(0, nl).trim();
			lineBuffer = lineBuffer.slice(nl + 1);
			if (line.length === 0) continue;
			try {
				const parsed: unknown = JSON.parse(line);
				if (parsed !== null && typeof parsed === "object" && "type" in parsed) {
					onMessage(parsed as TeeControlMessage);
				}
			} catch {}
		}
	});
	for (const ev of ["end", "close"] as const) process.stdin.on(ev, () => onClosed());

	const initMsg = await new Promise<TeeControlMessage | undefined>((resolve) => {
		onMessage = (msg) => resolve(msg);
		onClosed = () => resolve(undefined);
	});
	if (initMsg?.type !== "init") {
		process.stderr.write("Expected init message for command-tee\n");
		return 1;
	}

	assertPrivateDirectorySync(initMsg.cmdDir);
	const expectedUid = process.getuid?.();
	const fifoStat = lstatSync(initMsg.fifoPath, { bigint: true });
	if (
		fifoStat.isSymbolicLink() ||
		!fifoStat.isFIFO() ||
		(expectedUid !== undefined && Number(fifoStat.uid) !== expectedUid) ||
		(Number(fifoStat.mode) & 0o7777) !== 0o600
	) {
		throw new Error(`Invalid FIFO security attributes at ${initMsg.fifoPath}`);
	}

	let keeperFd: number | undefined = openSync(
		initMsg.fifoPath,
		constants.O_RDWR | constants.O_NOFOLLOW,
	);
	const readFd = openSync(initMsg.fifoPath, constants.O_RDONLY | constants.O_NOFOLLOW);
	const openStat = fstatSync(readFd, { bigint: true });
	if (!openStat.isFIFO() || openStat.dev !== fifoStat.dev || openStat.ino !== fifoStat.ino) {
		closeQuietly(readFd);
		closeQuietly(keeperFd);
		throw new Error(`FIFO inode changed while opening ${initMsg.fifoPath}`);
	}

	let outBytes = 0;
	let bytesSinceFloorCheck = 0;
	let diskStopped = !checkSpillDiskFloor(initMsg.cmdDir, 0).ok;
	let outFd: number | undefined = diskStopped
		? undefined
		: openPrivateFileSync(
				initMsg.outPath,
				constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
				initMsg.cmdDir,
			);

	const redactor = createRedactor();
	const syncSecrets = (secrets: readonly SerializedTeeSecret[]): void => {
		for (const item of secrets) {
			const decoded = Schema.decodeUnknownOption(SecretHandleId)(item.handle);
			if (decoded._tag === "Some" && item.value.length > 0) {
				Effect.runSync(redactor.register(decoded.value, Redacted.make(item.value)));
			}
		}
	};
	syncSecrets(initMsg.secrets);
	const byteStream = createByteRedactionStream(redactor.threadByteStream());

	atomicPublishSync(join(initMsg.cmdDir, "tee.pid"), `${process.pid}\n`, initMsg.cmdDir);
	writeSync(3, "ready\n");
	closeQuietly(3);

	let stdoutOpen = true;
	const readStream = createReadStream("", { fd: readFd, autoClose: true });
	const closeKeeper = (): void => {
		const fd = keeperFd;
		keeperFd = undefined;
		closeQuietly(fd);
	};
	const disableStdout = (): void => {
		stdoutOpen = false;
		readStream.resume();
	};
	process.stdout.on("error", disableStdout);
	process.stdout.on("close", disableStdout);

	const writeOutput = (bytes: Uint8Array): void => {
		if (bytes.byteLength === 0) return;
		if (outFd !== undefined && !diskStopped) {
			bytesSinceFloorCheck += bytes.byteLength;
			const needCheck = bytesSinceFloorCheck >= FLOOR_CHECK_INTERVAL_BYTES || outBytes === 0;
			if (needCheck) bytesSinceFloorCheck = 0;
			if (
				outBytes + bytes.byteLength > DEFAULT_MAX_SPILL_TOTAL_BYTES ||
				(needCheck && !checkSpillDiskFloor(initMsg.cmdDir, bytes.byteLength).ok)
			) {
				diskStopped = true;
			} else {
				try {
					writeAllSync(outFd, bytes);
					outBytes += bytes.byteLength;
				} catch {
					diskStopped = true;
				}
			}
		}
		if (!stdoutOpen) return;
		try {
			if (!process.stdout.write(bytes) && stdoutOpen) {
				readStream.pause();
				process.stdout.once("drain", () => readStream.resume());
			}
		} catch {
			disableStdout();
		}
	};

	let finished = false;
	const finish = async (): Promise<void> => {
		if (finished) return;
		finished = true;
		closeKeeper();
		writeOutput(byteStream.flush());
		const fd = outFd;
		outFd = undefined;
		closeQuietly(fd);
		rmSync(initMsg.fifoPath, { force: true });
		atomicPublishSync(join(initMsg.cmdDir, "tee.done"), "1\n", initMsg.cmdDir);
		Effect.runSync(redactor.dispose());
		if (stdoutOpen) {
			await new Promise<void>((resolve) => {
				for (const ev of ["finish", "close", "error"] as const) process.stdout.once(ev, resolve);
				process.stdout.end();
			});
		}
		process.stdin.destroy();
	};

	onClosed = () => {
		closeKeeper();
		disableStdout();
	};
	onMessage = (msg) => {
		if (msg.type === "child_spawned") closeKeeper();
		else if (msg.type === "secrets") syncSecrets(msg.secrets);
		else if (msg.type === "abort") {
			closeKeeper();
			readStream.destroy();
			void finish();
		}
	};

	await new Promise<void>((resolve) => {
		readStream.on("data", (chunk: Buffer | string) => {
			const raw = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			writeOutput(byteStream.push(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)));
		});
		readStream.once("end", () => finish().then(resolve, resolve));
		readStream.once("error", () => finish().then(resolve, resolve));
	});
	return 0;
}

if (import.meta.main && process.argv.includes(COMMAND_TEE_FLAG)) {
	runCommandTeeCli().then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		},
	);
}

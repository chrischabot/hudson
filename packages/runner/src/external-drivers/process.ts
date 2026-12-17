import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { ExternalProcessIdentity } from "../types.ts";
import {
	MAX_NDJSON_LINE_BYTES,
	MAX_STDERR_TAIL_BYTES,
	type ProcessExitInfo,
	type ProcessIdentityProbe,
	type ProcessStartInfo,
	type ProcessTransport,
	type SpawnedProcessHandle,
	type TerminateProcessGroupOptions,
} from "./types.ts";

function readNdjsonStream(
	readable: ReadableStream<Uint8Array> | null,
	maxLineBytes: number,
): Stream.Stream<string> {
	if (!readable) return Stream.empty;
	return Stream.callback<string>((queue) =>
		Effect.gen(function* () {
			const reader = readable.getReader();
			const decoder = new TextDecoder("utf-8");
			let cancelled = false;

			const pump = Effect.tryPromise({
				try: async () => {
					let buffer = "";
					let droppingOversize = false;
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						if (cancelled) break;
						buffer += decoder.decode(value, { stream: true });
						let start = 0;
						for (;;) {
							const nl = buffer.indexOf("\n", start);
							if (nl < 0) break;
							const rawLine = buffer.slice(start, nl);
							start = nl + 1;
							if (droppingOversize || rawLine.length > maxLineBytes) {
								droppingOversize = false;
								continue;
							}
							Queue.offerUnsafe(queue, rawLine);
						}
						if (start > 0) buffer = buffer.slice(start);
						if (buffer.length > maxLineBytes) {
							buffer = "";
							droppingOversize = true;
						}
					}
					const tail = buffer + decoder.decode();
					if (!cancelled && !droppingOversize && tail.length > 0 && tail.length <= maxLineBytes) {
						Queue.offerUnsafe(queue, tail);
					}
					Queue.endUnsafe(queue);
				},
				catch: () => undefined,
			}).pipe(Effect.ensuring(Effect.sync(() => Queue.endUnsafe(queue))));

			const fiber = yield* Effect.forkDetach(pump);
			yield* Effect.addFinalizer(() =>
				Effect.gen(function* () {
					cancelled = true;
					yield* Effect.promise(() => reader.cancel().catch(() => {}));
					yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
				}),
			);
		}),
	);
}

function readProcessStartSignatureFromOs(pid: number): Effect.Effect<ProcessStartInfo | null> {
	if (!Number.isSafeInteger(pid) || pid <= 1) return Effect.succeed(null);
	return Effect.tryPromise({
		try: async () => {
			const proc = Bun.spawn(["/bin/ps", "-o", "pgid=,lstart=,comm=", "-p", String(pid)], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
				env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
			});
			const stdout = await new Response(proc.stdout).text();
			const code = await proc.exited;
			if (code !== 0) return null;
			const line = stdout.trim();
			if (!line) return null;
			const match =
				/^(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/u.exec(
					line,
				);
			if (!match) return null;
			return {
				pgid: Number(match[1]),
				startSignature: match[2] ?? "",
				command: (match[3] ?? "").trim(),
			};
		},
		catch: () => null,
	}).pipe(
		Effect.timeoutOption(Duration.seconds(3)),
		Effect.map((opt) => (opt._tag === "Some" ? opt.value : null)),
		Effect.orElseSucceed(() => null),
	);
}

const systemProcessProbe: ProcessIdentityProbe = {
	readStartSignature: readProcessStartSignatureFromOs,
	sendGroupSignal: (targetPidOrPgid, signal) => {
		try {
			process.kill(targetPidOrPgid, signal);
			return true;
		} catch {
			return false;
		}
	},
};

export function terminateProcessGroup(
	identity: ExternalProcessIdentity,
	options?: TerminateProcessGroupOptions,
): Effect.Effect<boolean> {
	return Effect.gen(function* () {
		const probe = options?.probe ?? systemProcessProbe;
		const graceMs = options?.graceMs ?? 2_000;
		const liveHandle = options?.liveHandle;

		// invariant(01 §2.1): verify bootId, valid pgid/pid > 1, and startSignature before signaling a process group; never recover from PID alone or signal pgid <= 1.
		if (
			options?.expectedBootId !== undefined &&
			(!identity.bootId || identity.bootId !== options.expectedBootId)
		) {
			return false;
		}
		if (!Number.isSafeInteger(identity.pid) || identity.pid <= 1) {
			return false;
		}
		if (
			process.platform !== "win32" &&
			(!Number.isSafeInteger(identity.pgid) || identity.pgid <= 1)
		) {
			return false;
		}
		if (liveHandle) {
			yield* liveHandle.closeStdin().pipe(Effect.ignore);
		}
		const target = process.platform === "win32" ? identity.pid : -identity.pgid;

		if (liveHandle?.isExited()) {
			const sentTerm = probe.sendGroupSignal(target, "SIGTERM");
			if (!sentTerm) return true;
			yield* Effect.sleep(Duration.millis(Math.min(graceMs, 250)));
			probe.sendGroupSignal(target, "SIGKILL");
			return true;
		}

		if (!liveHandle && !identity.startSignature) {
			return false;
		}

		const current = yield* probe.readStartSignature(identity.pid);
		if (!current) {
			if (!liveHandle) return false;
			probe.sendGroupSignal(target, "SIGKILL");
			return true;
		}
		if (identity.startSignature && current.startSignature !== identity.startSignature) {
			return false;
		}

		const signaled = probe.sendGroupSignal(target, "SIGTERM");
		if (!signaled) return false;

		if (liveHandle) {
			const exitedInGrace = yield* liveHandle.exited.pipe(
				Effect.as(true),
				Effect.timeoutOption(Duration.millis(graceMs)),
				Effect.map((opt) => opt._tag === "Some"),
			);
			if (exitedInGrace) {
				probe.sendGroupSignal(target, "SIGKILL");
				return true;
			}
		} else {
			yield* Effect.sleep(Duration.millis(graceMs));
		}

		const remaining = yield* probe.readStartSignature(identity.pid);
		if (!remaining) {
			probe.sendGroupSignal(target, "SIGKILL");
			return true;
		}
		if (identity.startSignature && remaining.startSignature !== identity.startSignature) {
			return true;
		}
		probe.sendGroupSignal(target, "SIGKILL");
		return true;
	});
}

function createBunProcessTransport(
	probe: ProcessIdentityProbe = systemProcessProbe,
): ProcessTransport {
	return {
		spawn: (request) =>
			Effect.acquireRelease(
				Effect.gen(function* () {
					const runInstanceId = hexEncode(randomBytes(8));
					const childEnv: Record<string, string> = {
						...request.env,
						HUDSON_HARNESS_TAG: runInstanceId,
					};
					const dropToHarnessUser =
						request.containerHost === true &&
						process.platform !== "win32" &&
						process.getuid?.() === 0;
					const targetUser = request.harnessUser ?? "harness";
					const cmd = dropToHarnessUser
						? [
								"sudo",
								"-n",
								"-u",
								targetUser,
								`--preserve-env=${Object.keys(childEnv).join(",")}`,
								"--",
								request.binary,
								...request.args,
							]
						: [request.binary, ...request.args];

					const proc = yield* Effect.try({
						try: () =>
							Bun.spawn(cmd, {
								cwd: request.cwd,
								env: childEnv,
								stdin: "pipe",
								stdout: "pipe",
								stderr: "pipe",
								detached: process.platform !== "win32",
							}),
						catch: (error) =>
							error instanceof Error ? error : new Error(`Failed to spawn ${request.binary}`),
					});

					const pid = proc.pid;
					if (!Number.isSafeInteger(pid) || pid <= 0) {
						return yield* Effect.fail(
							new Error(`Failed to spawn harness binary ${request.binary}`),
						);
					}

					const info = yield* probe.readStartSignature(pid);
					const identity: ExternalProcessIdentity = {
						pid,
						pgid: info?.pgid ?? pid,
						...(request.bootId !== undefined ? { bootId: request.bootId } : {}),
						startSignature: info?.startSignature ?? "",
						binaryPath: request.binary,
						runInstanceId,
					};

					let exitedState = false;
					const exitDeferred = yield* Deferred.make<ProcessExitInfo>();
					void proc.exited.then(
						(code) => {
							exitedState = true;
							const exitInfo: ProcessExitInfo = {
								exitCode: typeof code === "number" ? code : null,
								signalCode: typeof proc.signalCode === "string" ? proc.signalCode : null,
							};
							void Effect.runPromise(Deferred.succeed(exitDeferred, exitInfo).pipe(Effect.ignore));
						},
						() => {
							exitedState = true;
							void Effect.runPromise(
								Deferred.succeed(exitDeferred, { exitCode: null, signalCode: null }).pipe(
									Effect.ignore,
								),
							);
						},
					);

					const handle: SpawnedProcessHandle = {
						identity,
						writeStdin: (chunk) =>
							Effect.try({
								try: () => {
									if (exitedState) {
										throw new Error(`Child process ${request.binary} has already exited`);
									}
									proc.stdin.write(chunk);
									if (exitedState) {
										throw new Error(`Child process ${request.binary} exited during stdin write`);
									}
								},
								catch: (error) => (error instanceof Error ? error : new Error(String(error))),
							}),
						closeStdin: () =>
							Effect.sync(() => {
								try {
									proc.stdin.end();
								} catch {
									// workaround(bun-stdin): stdin may already be closed during process exit
								}
							}),
						stdoutLines: readNdjsonStream(proc.stdout, MAX_NDJSON_LINE_BYTES),
						stderrLines: readNdjsonStream(proc.stderr, MAX_STDERR_TAIL_BYTES),
						exited: Deferred.await(exitDeferred),
						isExited: () => exitedState,
					};

					return handle;
				}),
				(handle) =>
					terminateProcessGroup(handle.identity, {
						liveHandle: handle,
						probe,
					}).pipe(Effect.asVoid),
			),
		execCapture: (request) =>
			Effect.gen(function* () {
				const timeoutMs = request.timeoutMs ?? 5_000;
				return yield* Effect.acquireUseRelease(
					Effect.try({
						try: () =>
							Bun.spawn([request.binary, ...request.args], {
								...(request.cwd ? { cwd: request.cwd } : {}),
								env: { ...request.env },
								stdin: "ignore",
								stdout: "pipe",
								stderr: "pipe",
							}),
						catch: (error) =>
							error instanceof Error ? error : new Error(`Failed to execute ${request.binary}`),
					}),
					(proc) =>
						Effect.tryPromise({
							try: async () => {
								const [stdout, stderr, exitCode] = await Promise.all([
									new Response(proc.stdout).text(),
									new Response(proc.stderr).text(),
									proc.exited,
								]);
								return {
									exitCode: typeof exitCode === "number" ? exitCode : null,
									stdout,
									stderr,
								};
							},
							catch: (error) => (error instanceof Error ? error : new Error(String(error))),
						}).pipe(
							Effect.timeoutOption(Duration.millis(timeoutMs)),
							Effect.flatMap((opt) =>
								opt._tag === "Some"
									? Effect.succeed(opt.value)
									: Effect.fail(
											new Error(`Command ${request.binary} timed out after ${timeoutMs}ms`),
										),
							),
						),
					(proc) =>
						Effect.sync(() => {
							try {
								proc.kill();
							} catch {
								// workaround(bun-proc): child may already have exited cleanly
							}
						}),
				);
			}),
	};
}

export const bunProcessTransport: ProcessTransport = createBunProcessTransport();

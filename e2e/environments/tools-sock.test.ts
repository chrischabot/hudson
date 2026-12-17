import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectSandboxProxy, createStreamTransport } from "@hudson/runner/sandbox-proxy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

const main = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const image = `registry.example/hudson-tools@sha256:${"d".repeat(64)}`;

const bridge = (home: string, args: readonly string[], cwd?: string) =>
	Bun.spawn([process.execPath, main, "sandbox", "tools-proxy", ...args], {
		...(cwd ? { cwd } : {}),
		env: { PATH: process.env.PATH, HUDSON_HOME: home, LANG: "en_US.UTF-8" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});

const session = <A, E>(
	home: string,
	args: readonly string[],
	authToken: string,
	use: (
		client: Effect.Success<ReturnType<typeof connectSandboxProxy>>,
	) => Effect.Effect<A, E, Scope.Scope>,
) => {
	const local = args[0] === "serve" && args[1] === "--token-stdin";
	const proc = bridge(home, args, local ? home : undefined);
	if (local) {
		proc.stdin.write(`${JSON.stringify({ token: authToken })}\n`);
		proc.stdin.flush();
	}
	return Effect.runPromise(
		Effect.scoped(
			connectSandboxProxy({
				transport: createStreamTransport({
					readable: proc.stdout,
					write: (bytes) => {
						proc.stdin.write(bytes);
						proc.stdin.flush();
					},
					close: () => {
						proc.stdin.end();
					},
				}),
				authToken,
				handshakeTimeout: "30 seconds",
			}).pipe(Effect.flatMap(use)),
		),
	).finally(() => proc.kill());
};

test("a burst of short sandbox commands preserves stdout and stderr even when the reader waits for exit", async () => {
	await using clean = new AsyncDisposableStack();
	const home = await mkdtemp(join(tmpdir(), "hudson-short-commands-"));
	clean.defer(() => rm(home, { recursive: true, force: true }));
	const output = await session(home, ["serve", "--token-stdin"], "c".repeat(64), (client) =>
		Effect.forEach(
			Array.from({ length: 40 }, (_, index) => index),
			(index) =>
				Effect.scoped(
					Effect.gen(function* () {
						const proc = yield* client.exec(
							{
								command: "/bin/sh",
								args: [
									"-c",
									'printf "%s" "$1"; printf "%s" "$2" >&2',
									"report",
									`out ${index} 🧭`,
									`err ${index} 東京`,
								],
								stdinMode: "closed",
							},
							{ autoGrantCredit: true },
						);
						const exit = yield* proc.waitExit;
						if (!proc.stderr) throw new Error("Missing sandbox stderr stream");
						const out = yield* Stream.runCollect(proc.stdout);
						const err = yield* Stream.runCollect(proc.stderr);
						return {
							code: exit.exitCode,
							stdout: Buffer.concat(out).toString(),
							stderr: Buffer.concat(err).toString(),
						};
					}),
				),
			{ concurrency: 8 },
		),
	);
	for (const [index, result] of output.entries())
		expect(result).toEqual({ code: 0, stdout: `out ${index} 🧭`, stderr: `err ${index} 東京` });
}, 60000);

test("the sandbox returns every byte on both streams across small receive windows", async () => {
	await using clean = new AsyncDisposableStack();
	const home = await mkdtemp(join(tmpdir(), "hudson-stream-windows-"));
	clean.defer(() => rm(home, { recursive: true, force: true }));
	const data = Buffer.from(`start\n${"résumé 🧭 東京\n".repeat(65536)}end!`);
	await writeFile(join(home, "sample.txt"), data);
	const { out, err, exit } = await session(
		home,
		["serve", "--token-stdin"],
		"d".repeat(64),
		(client) =>
			Effect.gen(function* () {
				const proc = yield* client.exec(
					{
						command: "/bin/sh",
						args: ["-c", "cat sample.txt; cat sample.txt >&2"],
						stdinMode: "closed",
						stdoutWindowBytes: 4093,
						stderrWindowBytes: 8191,
					},
					{ autoGrantCredit: true },
				);
				if (!proc.stderr) throw new Error("Missing sandbox stderr stream");
				return yield* Effect.all(
					{
						out: Stream.runCollect(proc.stdout),
						err: Stream.runCollect(proc.stderr),
						exit: proc.waitExit,
					},
					{ concurrency: "unbounded" },
				);
			}).pipe(Effect.timeout("15 seconds")),
	);
	expect(exit.exitCode).toBe(0);
	for (const chunks of [out, err]) {
		const received = Buffer.concat(chunks);
		expect(received.byteLength).toBe(data.byteLength);
		expect(received.equals(data)).toBe(true);
	}
}, 30000);

test("SYS-30: the thread's tools.sock serves file operations and commands to the authenticated thread and refuses a wrong token or sandbox pin", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	let releaseTurn!: () => void;
	const turnGate = new Promise<void>((resolve) => {
		releaseTurn = resolve;
	});
	clean.defer(() => releaseTurn());
	const { endpoint } = startResponses(async () => {
		await turnGate;
		return "Ready.";
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const [host] = project.hosts;
	if (!host) throw new Error("Expected a host");

	const threadId = "thr_01J9MANT000000000000000F41";
	await host.call("thread.create", {
		threadId,
		projectId,
		title: "Tools socket",
		inferenceProfileId: profileId,
		placement: {
			sandbox: { mode: "tools", provider: "docker", image: { kind: "oci", ref: image } },
		},
	});
	const { sandboxes } = (await host.call("environment.list")) as {
		sandboxes: { sandboxId: string; threadId: string }[];
	};
	const sandboxId = sandboxes.find((s) => s.threadId === threadId)?.sandboxId ?? "";
	const directory = join(host.home, "threads", threadId);
	const workspace = join(directory, "workspace");
	const tokenScratch = await mkdtemp(join(tmpdir(), "hh-tools-tok-"));
	clean.defer(() => rm(tokenScratch, { recursive: true, force: true }));

	await host.call("thread.submit", { threadId, text: "Open sandbox tools" });
	const runnerTokenFile = join(directory, "tools.token");
	const token = await until(async () => {
		try {
			const raw = (await readFile(runnerTokenFile, "utf8")).trim();
			return /^[a-f0-9]{64}$/u.test(raw) ? raw : undefined;
		} catch {
			return undefined;
		}
	}, 30_000);
	expect((await lstat(runnerTokenFile)).mode & 0o777).toBe(0o600);
	const tokenFile = join(tokenScratch, "valid.token");
	await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
	await chmod(tokenFile, 0o600);
	const wrongTokenFile = join(tokenScratch, "wrong.token");
	const wrongTokenValue = "f".repeat(64);
	await writeFile(wrongTokenFile, `${wrongTokenValue}\n`, { mode: 0o600 });
	await chmod(wrongTokenFile, 0o600);

	const { written, read, ran } = await session(
		host.home,
		[threadId, "--sandbox", sandboxId, "serve", "--token-file", tokenFile],
		token,
		(client) =>
			Effect.gen(function* () {
				const written = yield* client.writeFile(
					{ path: "notes/hello.txt", mkdirp: true, truncate: true },
					new TextEncoder().encode("through the socket\n"),
				);
				const read = yield* client.readFile({ path: "notes/hello.txt" });
				const proc = yield* client.exec(
					{ command: "/bin/sh", args: ["-c", "cat notes/hello.txt; pwd"], stdinMode: "closed" },
					{ autoGrantCredit: true },
				);
				const chunks = yield* Stream.runCollect(proc.stdout);
				const exit = yield* proc.waitExit;
				return {
					written,
					read: new TextDecoder().decode(read.bytes),
					ran: {
						out: new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c)))),
						exit,
					},
				};
			}),
	);
	expect(written.bytesWritten).toBe(19);
	expect(read).toBe("through the socket\n");
	expect(await readFile(join(workspace, "notes", "hello.txt"), "utf8")).toBe(
		"through the socket\n",
	);
	expect(ran.exit.exitCode).toBe(0);
	expect(ran.out).toContain("through the socket");
	expect(ran.out.trim()).toEndWith(`/${threadId}/workspace`);
	expect(existsSync(join(directory, "notes", "hello.txt"))).toBe(false);
	const served = (await doubles.execs()) as { command: string[] }[];
	expect(served.at(-1)?.command).toEqual([
		"hudson",
		"sandbox",
		"tools-proxy",
		"serve",
		"--token-stdin",
	]);
	expect(served.at(-1)?.command).not.toContain("--token");

	const wrongToken = await session(
		host.home,
		[threadId, "serve", "--token-file", wrongTokenFile],
		wrongTokenValue,
		(client) => client.stat({ path: "notes/hello.txt" }),
	).catch((error: Error) => error);
	expect(wrongToken).toBeInstanceOf(Error);
	expect(String(wrongToken)).toContain("Invalid tools sandbox token");

	const otherSandbox = "sbx_01J9MANT000000000000000F99";
	const wrongPin = await session(
		host.home,
		[threadId, "--sandbox", otherSandbox, "serve", "--token-file", tokenFile],
		token,
		(client) => client.stat({ path: "notes/hello.txt" }),
	).catch((error: Error) => error);
	expect(String(wrongPin)).toContain(`is not placed on sandbox ${otherSandbox}`);

	const unplaced = await session(
		host.home,
		["thr_01J9MANT000000000000000F42", "serve", "--token-file", tokenFile],
		token,
		(client) => client.stat({ path: "." }),
	).catch((error: Error) => error);
	expect(String(unplaced)).toContain("has no tools sandbox");

	const argvTokenRejected = bridge(host.home, [threadId, "serve", "--token", token]);
	expect(await argvTokenRejected.exited).toBe(64);

	const malformedFile = join(tokenScratch, "bad.token");
	await writeFile(malformedFile, "NOT-HEX\n", { mode: 0o600 });
	const malformed = bridge(host.home, [threadId, "serve", "--token-file", malformedFile]);
	expect(await malformed.exited).toBe(64);

	releaseTurn();
	await until(async () => {
		const { entries } = (await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: { kind: string; payload: Record<string, unknown> }[] };
		return entries.some((e) => e.kind === "assistant" && e.payload.text) ? true : undefined;
	}, 30_000);
}, 180000);

test("local tools-proxy blocks dangling and escaping symlinks, permits ..notes and mkdirp, and survives child stdin EPIPE", async () => {
	await using clean = new AsyncDisposableStack();
	const scratch = await mkdtemp(join(tmpdir(), "hh-tools-plan013-"));
	clean.defer(() => rm(scratch, { recursive: true, force: true }));
	const workspace = join(scratch, "workspace");
	const outside = join(scratch, "outside");
	const outsideDir = join(outside, "dir");
	const home = join(scratch, "home");
	await mkdir(workspace, { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await mkdir(home, { recursive: true });

	const outsideSecret = join(outside, "secret.txt");
	await writeFile(outsideSecret, "SECRET_OUTSIDE_CONTENT\n");
	const danglingTarget = join(outside, "dangling-target.txt");
	await symlink(danglingTarget, join(workspace, "dangling.txt"));
	await symlink(outsideSecret, join(workspace, "escape-read.txt"));
	await symlink(outsideDir, join(workspace, "escape-dir"));

	const token = "a".repeat(64);
	const proc = Bun.spawn(
		[process.execPath, main, "sandbox", "tools-proxy", "serve", "--token-stdin"],
		{
			cwd: workspace,
			env: { PATH: process.env.PATH, HUDSON_HOME: home, LANG: "en_US.UTF-8" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	clean.defer(() => {
		proc.kill();
	});
	proc.stdin.write(`${JSON.stringify({ token })}\n`);
	proc.stdin.flush();

	await Effect.runPromise(
		Effect.scoped(
			connectSandboxProxy({
				transport: createStreamTransport({
					readable: proc.stdout,
					write: (bytes) => {
						proc.stdin.write(bytes);
						proc.stdin.flush();
					},
					close: () => {
						proc.stdin.end();
					},
				}),
				authToken: token,
				handshakeTimeout: "30 seconds",
			}).pipe(
				Effect.flatMap((client) =>
					Effect.gen(function* () {
						const danglingWrite = yield* Effect.exit(
							client.writeFile(
								{ path: "dangling.txt", truncate: true },
								new TextEncoder().encode("pwned\n"),
							),
						);
						expect(Exit.isFailure(danglingWrite)).toBe(true);
						expect(existsSync(danglingTarget)).toBe(false);

						const parentEscapeWrite = yield* Effect.exit(
							client.writeFile(
								{ path: "escape-dir/pwn.txt", mkdirp: true, truncate: true },
								new TextEncoder().encode("pwned\n"),
							),
						);
						expect(Exit.isFailure(parentEscapeWrite)).toBe(true);
						expect(existsSync(join(outsideDir, "pwn.txt"))).toBe(false);

						const escapeRead = yield* Effect.exit(client.readFile({ path: "escape-read.txt" }));
						expect(Exit.isFailure(escapeRead)).toBe(true);

						const escapeStatDefault = yield* Effect.exit(client.stat({ path: "escape-read.txt" }));
						expect(Exit.isFailure(escapeStatDefault)).toBe(true);

						const escapeStatNoFollow = yield* client.stat({
							path: "escape-read.txt",
							followSymlinks: false,
						});
						expect(escapeStatNoFollow.kind).toBe("symlink");

						const dotDotWrite = yield* client.writeFile(
							{ path: "..notes", truncate: true },
							new TextEncoder().encode("valid double-dot name\n"),
						);
						expect(dotDotWrite.bytesWritten).toBe(22);
						const dotDotRead = yield* client.readFile({ path: "..notes" });
						expect(new TextDecoder().decode(dotDotRead.bytes)).toBe("valid double-dot name\n");

						const nestedWrite = yield* client.writeFile(
							{ path: "nested/sub/ok.txt", mkdirp: true, truncate: true },
							new TextEncoder().encode("nested ok\n"),
						);
						expect(nestedWrite.bytesWritten).toBe(10);
						const nestedRead = yield* client.readFile({ path: "nested/sub/ok.txt" });
						expect(new TextDecoder().decode(nestedRead.bytes)).toBe("nested ok\n");

						const largePayload = new Uint8Array(64 * 1024).fill(0x41);
						for (let i = 0; i < 5; i += 1) {
							const handle = yield* client.exec(
								{ command: "/bin/sh", args: ["-c", "exit 0"], stdinMode: "stream" },
								{ autoGrantCredit: true },
							);
							yield* Effect.promise(() => new Promise((done) => setTimeout(done, 20)));
							yield* Effect.ignore(handle.writeStdin(largePayload, { eof: true }));
							yield* handle.waitExit;
						}

						const afterEpipe = yield* client.readFile({ path: "..notes" });
						expect(new TextDecoder().decode(afterEpipe.bytes)).toBe("valid double-dot name\n");
					}),
				),
			),
		),
	);
}, 60_000);

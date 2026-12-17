import { expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ContainerController,
	type ContainerEngine,
	ensureHostLayoutSync,
	type HostLayout,
	type HostStoreWorkerService,
	loadOrCreateHostIdentity,
	openHostStoreWorker,
	SandboxController,
	toolsSocketPath,
} from "@hudson/host";
import { encodeToolsHeader, serveToolsSocket, type ToolsHeader } from "@hudson/host/tools-socket";
import { ToolsProxyFrameReader } from "@hudson/protocol/tools-proxy";
import { connectSandboxProxy, createStreamTransport } from "@hudson/runner/sandbox-proxy";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { collectLocalDoctorReport } from "../../apps/cli/src/local-doctor.ts";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

const main = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const image = `registry.example/hudson-tools@sha256:${"e".repeat(64)}`;

const connectRawToolsHeader = (sockPath: string, header: ToolsHeader) =>
	new Promise<{ readonly code?: string; readonly reason?: string; readonly closed: boolean }>(
		(resolve, reject) => {
			const socket = connect({ path: sockPath, allowHalfOpen: true });
			const reader = new ToolsProxyFrameReader();
			let settled = false;
			const done = (result: {
				readonly code?: string;
				readonly reason?: string;
				readonly closed: boolean;
			}) => {
				if (settled) return;
				settled = true;
				socket.destroy();
				resolve(result);
			};
			socket.once("error", (err) => {
				if (!settled) {
					settled = true;
					reject(err);
				}
			});
			socket.once("connect", () => {
				socket.write(encodeToolsHeader(header));
			});
			socket.on("data", (chunk: Buffer) => {
				for (const frame of reader.push(new Uint8Array(chunk))) {
					if (frame._tag === "Close") {
						done({ code: frame.header.code, reason: frame.header.reason, closed: true });
						return;
					}
				}
			});
			socket.once("end", () => done({ closed: true }));
			socket.once("close", () => done({ closed: true }));
		},
	);

const createHarnessEnv = async (
	clean: AsyncDisposableStack,
	options?: { readonly engineOverrides?: Partial<ContainerEngine> },
) => {
	const home = await mkdtemp(join(tmpdir(), "hh-tools-auth-"));
	clean.defer(() => rm(home, { recursive: true, force: true }));
	const { layout } = ensureHostLayoutSync(home);
	const identity = await Effect.runPromise(loadOrCreateHostIdentity(layout));
	const startCalls: string[] = [];
	const runningBoxes = new Map<string, boolean>();
	const engine: ContainerEngine = {
		kind: "docker",
		probe: () =>
			Effect.succeed({
				engine: "docker",
				product: "docker",
				version: "27.0.0",
				os: "linux",
				arch: "arm64",
				rootless: false,
				supportsLiveLimits: true,
				defaultIdleSeconds: null,
			}),
		create: (spec) =>
			Effect.sync(() => {
				const id = `hudson-${spec.containerHostId}`;
				runningBoxes.set(id, true);
				return id;
			}),
		start: (id) =>
			Effect.sync(() => {
				runningBoxes.set(id, true);
				startCalls.push(id);
			}),
		stop: (id) =>
			Effect.sync(() => {
				runningBoxes.set(id, false);
			}),
		remove: () => Effect.void,
		removeVolumes: () => Effect.void,
		volumeExists: () => Effect.succeed(false),
		inspect: (id) => Effect.succeed({ id, running: runningBoxes.get(id) ?? false, labels: {} }),
		exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
		processes: () => Effect.succeed(1),
		update: () => Effect.void,
		attach: (id, _object, command, workdir) =>
			Effect.succeed([
				"docker",
				"exec",
				"-i",
				"--workdir",
				workdir ?? "/",
				`hudson-${id}`,
				...command,
			]),
		...options?.engineOverrides,
	};
	const runWithStore = async <A, E>(
		use: (ctx: {
			readonly sandboxes: SandboxController;
			readonly store: HostStoreWorkerService;
			readonly layout: HostLayout;
		}) => Effect.Effect<A, E, Scope.Scope>,
	) =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* openHostStoreWorker({ databasePath: layout.hostDb });
					const containers = new ContainerController(
						store,
						{ hostId: identity.hostId, keyPem: identity.ed25519PrivateKeyPem },
						[engine],
					);
					const sandboxes = new SandboxController(store, containers, identity);
					return yield* use({ sandboxes, store, layout });
				}),
			),
		);
	return { home, layout, startCalls, runWithStore };
};

test("tools.sock rejects foreign or unknown peer UIDs before reading header or resuming sandboxes, and enforces 0600 inside 0700", async () => {
	await using clean = new AsyncDisposableStack();
	const { layout, startCalls, runWithStore } = await createHarnessEnv(clean);

	const threadId = "thr_01J9MANT000000000000000A11";
	const sandboxId = "sbx_01J9MANT000000000000000A11";

	await runWithStore(({ sandboxes }) =>
		Effect.gen(function* () {
			yield* sandboxes.create({
				requestId: "req-1",
				sandboxId,
				threadId,
				provider: "docker",
				mode: "tools",
				imageRef: image,
				workspace: layout.threadsDir,
			});
			yield* sandboxes.pause(sandboxId);
			startCalls.length = 0;
			const token = yield* sandboxes.issueToolsToken(threadId, sandboxId);
			expect(token).toMatch(/^[a-f0-9]{64}$/u);

			yield* serveToolsSocket(sandboxes, layout.home, {
				peerInspector: { inspectPeerUid: () => 65534 },
			});
			const sockPath = toolsSocketPath(layout.home);
			const dirMode = (yield* Effect.promise(() => lstat(layout.home))).mode & 0o777;
			const sockMode = (yield* Effect.promise(() => lstat(sockPath))).mode & 0o777;
			expect(dirMode).toBe(0o700);
			expect(sockMode).toBe(0o600);

			const foreign = yield* Effect.promise(() =>
				connectRawToolsHeader(sockPath, { threadId, token, pin: sandboxId }),
			);
			expect(foreign.code).toBe("unauthorized");
			expect(foreign.reason).toContain("Unauthorized tools socket peer");
			expect(startCalls).toEqual([]);
		}),
	);

	await runWithStore(({ sandboxes }) =>
		Effect.gen(function* () {
			const token = yield* sandboxes.issueToolsToken(threadId, sandboxId);
			yield* serveToolsSocket(sandboxes, layout.home, {
				peerInspector: { inspectPeerUid: () => null },
			});
			const unknownUid = yield* Effect.promise(() =>
				connectRawToolsHeader(toolsSocketPath(layout.home), { threadId, token, pin: sandboxId }),
			);
			expect(unknownUid.code).toBe("unauthorized");
			expect(startCalls).toEqual([]);
		}),
	);
});

test("openTools verifies SHA-256 token hash before calling resume/start and preserves Fly API token in preamble", async () => {
	await using clean = new AsyncDisposableStack();
	const { layout, startCalls, runWithStore } = await createHarnessEnv(clean);

	const threadA = "thr_01J9MANT000000000000000A21";
	const sandboxA = "sbx_01J9MANT000000000000000A21";
	const threadB = "thr_01J9MANT000000000000000A22";
	const sandboxB = "sbx_01J9MANT000000000000000A22";

	await runWithStore(({ sandboxes }) =>
		Effect.gen(function* () {
			yield* sandboxes.create({
				requestId: "req-a",
				sandboxId: sandboxA,
				threadId: threadA,
				provider: "docker",
				mode: "tools",
				imageRef: image,
				workspace: layout.threadsDir,
			});
			yield* sandboxes.create({
				requestId: "req-b",
				sandboxId: sandboxB,
				threadId: threadB,
				provider: "docker",
				mode: "tools",
				imageRef: image,
				workspace: layout.threadsDir,
			});
			yield* sandboxes.pause(sandboxA);
			startCalls.length = 0;
			const tokenA = yield* sandboxes.issueToolsToken(threadA, sandboxA);
			const tokenB = yield* sandboxes.issueToolsToken(threadB, sandboxB);

			const forgedErr = yield* Effect.flip(
				sandboxes.openTools({ threadId: threadA, token: "a".repeat(64), pin: sandboxA }),
			);
			expect(forgedErr.code).toBe("not_authorised");
			expect(startCalls).toEqual([]);
			expect((yield* sandboxes.row(sandboxA)).state).toBe("paused");

			const swappedErr = yield* Effect.flip(
				sandboxes.openTools({ threadId: threadB, token: tokenA, pin: sandboxB }),
			);
			expect(swappedErr.code).toBe("not_authorised");

			const badPinErr = yield* Effect.flip(
				sandboxes.openTools({ threadId: threadA, token: tokenA, pin: sandboxB }),
			);
			expect(badPinErr.code).toBe("not_authorised");
			expect(startCalls).toEqual([]);

			const streamA = yield* sandboxes.openTools({
				threadId: threadA,
				token: tokenA,
				pin: sandboxA,
			});
			expect(streamA.argv).toContain("--token-stdin");
			expect(streamA.argv).not.toContain("--token");
			expect(streamA.argv.join(" ")).not.toContain(tokenA);
			expect(JSON.parse((streamA.preamble ?? "").trim())).toEqual({ token: tokenA });
			expect(startCalls).toHaveLength(1);

			yield* sandboxes.revokeToolsToken(sandboxB);
			const revokedErr = yield* Effect.flip(
				sandboxes.openTools({ threadId: threadB, token: tokenB, pin: sandboxB }),
			);
			expect(revokedErr.code).toBe("not_authorised");
		}),
	);

	const flyEnv = await createHarnessEnv(clean);
	const flyApiToken = "FlyV1 test_fly_provider_api_secret";
	const flyServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (req.method === "GET" && url.pathname.endsWith("/volumes")) {
				return Response.json([]);
			}
			if (req.method === "POST" && url.pathname.endsWith("/volumes")) {
				return Response.json({
					id: "vol_1",
					name: "sbx_01j9mant000000000000000f01",
					region: "iad",
					state: "created",
				});
			}
			if (req.method === "GET" && url.pathname.endsWith("/machines")) {
				return Response.json([]);
			}
			if (req.method === "POST" && url.pathname.endsWith("/machines")) {
				return Response.json({
					id: "mach_1",
					name: "sbx-1",
					state: "started",
					region: "iad",
					config: { metadata: { hudson_sandbox: "sbx_01J9MANT000000000000000F01" } },
				});
			}
			if (req.method === "GET" && url.pathname.includes("/machines/mach_1")) {
				return Response.json({
					id: "mach_1",
					name: "sbx-1",
					state: "started",
					region: "iad",
					config: { metadata: { hudson_sandbox: "sbx_01J9MANT000000000000000F01" } },
				});
			}
			return Response.json({});
		},
	});
	clean.defer(() => flyServer.stop(true));
	const flyPort = flyServer.port ?? 0;

	await flyEnv.runWithStore(({ sandboxes, store }) =>
		Effect.gen(function* () {
			yield* store.setKv("host:settings", {
				"sandbox.fly.endpoint": `http://127.0.0.1:${flyPort}`,
			});
			yield* sandboxes.keys.set("fly", flyApiToken);
			const flyThread = "thr_01J9MANT000000000000000F01";
			const flySandbox = "sbx_01J9MANT000000000000000F01";
			yield* sandboxes.create({
				requestId: "req-fly",
				sandboxId: flySandbox,
				threadId: flyThread,
				provider: "fly",
				mode: "tools",
				imageRef: image,
				workspace: null,
			});
			const flyToolsToken = yield* sandboxes.issueToolsToken(flyThread, flySandbox);
			const stream = yield* sandboxes.openTools({
				threadId: flyThread,
				token: flyToolsToken,
				pin: flySandbox,
			});
			expect(stream.argv).toContain("--token-stdin");
			expect(stream.argv).toContain("--provider");
			expect(stream.argv).toContain("fly");
			expect(stream.argv).not.toContain("--token");
			const preamble = JSON.parse((stream.preamble ?? "").trim()) as {
				token: string;
				fly: { token: string; machine: string; root: string; endpoint: string };
			};
			expect(preamble.token).toBe(flyToolsToken);
			expect(preamble.fly.token).toBe(flyApiToken);
			expect(preamble.fly.machine).toBe("mach_1");
			expect(preamble.fly.root).toBe("/workspace");
		}),
	);
});

test("tools.sock enforces cross-thread token isolation, revocation on release/delete, --token-stdin bridge, and doctor 0600 check", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	let releaseTurn!: () => void;
	const turnGate = new Promise<void>((resolve) => {
		releaseTurn = resolve;
	});
	clean.defer(() => releaseTurn());
	const { endpoint } = startResponses(async (request) => {
		const input = request.input as { type?: string }[];
		if (input.at(-1)?.type === "function_call_output") {
			await turnGate;
			return "Done.";
		}
		return [{ name: "exec_command", args: { cmd: "pwd" }, id: `call-${input.length}` }];
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const [host] = project.hosts;
	if (!host) throw new Error("Expected a host");

	const threadA = "thr_01J9MANT000000000000000C11";
	const threadB = "thr_01J9MANT000000000000000C22";
	for (const threadId of [threadA, threadB]) {
		await host.call("thread.create", {
			threadId,
			projectId,
			title: `Thread ${threadId}`,
			inferenceProfileId: profileId,
			placement: {
				sandbox: { mode: "tools", provider: "docker", image: { kind: "oci", ref: image } },
			},
		});
	}
	const { sandboxes } = (await host.call("environment.list")) as {
		sandboxes: { sandboxId: string; threadId: string }[];
	};
	const sandboxA = sandboxes.find((s) => s.threadId === threadA)?.sandboxId ?? "";
	const sandboxB = sandboxes.find((s) => s.threadId === threadB)?.sandboxId ?? "";

	await host.call("thread.submit", { threadId: threadA, text: "Run command in A" });
	const tokenPathA = join(host.home, "threads", threadA, "tools.token");
	const tokenA = await until(async () => {
		try {
			const raw = (await readFile(tokenPathA, "utf8")).trim();
			return /^[a-f0-9]{64}$/u.test(raw) ? raw : undefined;
		} catch {
			return undefined;
		}
	}, 30_000);

	await until(async () => ((await doubles.execs()).length >= 1 ? true : undefined), 30_000);
	const initialExecs = (await doubles.execs()) as { command: string[] }[];
	expect(initialExecs[0]?.command).toEqual([
		"hudson",
		"sandbox",
		"tools-proxy",
		"serve",
		"--token-stdin",
	]);
	expect(initialExecs[0]?.command.join(" ")).not.toContain(tokenA);

	const sockPath = toolsSocketPath(host.home);
	const swapToB = await connectRawToolsHeader(sockPath, {
		threadId: threadB,
		token: tokenA,
		pin: sandboxB,
	});
	expect(swapToB.code).toBe("unauthorized");

	const forged = await connectRawToolsHeader(sockPath, {
		threadId: threadA,
		token: "b".repeat(64),
		pin: sandboxA,
	});
	expect(forged.code).toBe("unauthorized");

	const execCountBeforeRejected = (await doubles.execs()).length;
	expect(execCountBeforeRejected).toBe(1);

	const proc = Bun.spawn(
		[
			process.execPath,
			main,
			"sandbox",
			"tools-proxy",
			threadA,
			"--sandbox",
			sandboxA,
			"serve",
			"--token-stdin",
		],
		{
			env: { PATH: process.env.PATH, HUDSON_HOME: host.home, LANG: "en_US.UTF-8" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	proc.stdin.write(`${JSON.stringify({ token: tokenA })}\n`);
	proc.stdin.flush();
	try {
		const out = await Effect.runPromise(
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
					authToken: tokenA,
					handshakeTimeout: "30 seconds",
				}).pipe(
					Effect.flatMap((client) =>
						Effect.gen(function* () {
							const child = yield* client.exec(
								{ command: "/bin/sh", args: ["-c", "echo ok"], stdinMode: "closed" },
								{ autoGrantCredit: true },
							);
							const chunks = yield* Stream.runCollect(child.stdout);
							yield* child.waitExit;
							return new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
						}),
					),
				),
			),
		);
		expect(out.trim()).toBe("ok");
	} finally {
		proc.kill();
	}

	const healthyReport = await collectLocalDoctorReport("native", {
		environment: { ...process.env, HUDSON_HOME: host.home },
	});
	expect(healthyReport.rows.find((row) => row.code === "daemon.reachable")?.status).toBe("ok");

	await chmod(sockPath, 0o644);
	const unsafeReport = await collectLocalDoctorReport("native", {
		environment: { ...process.env, HUDSON_HOME: host.home },
	});
	expect(unsafeReport.rows.find((row) => row.code === "daemon.reachable")?.status).toBe("fail");
	await chmod(sockPath, 0o600);

	releaseTurn();
	await until(async () => {
		const { entries } = (await host.call("thread.entries", {
			thread: threadA,
			conversation: "active",
			bodies: "full",
		})) as { entries: { kind: string; payload: Record<string, unknown> }[] };
		return entries.some((e) => e.kind === "assistant" && e.payload.text) ? true : undefined;
	}, 30_000);

	await host.call("sandbox.release", { sandboxId: sandboxA });
	const afterRelease = await connectRawToolsHeader(sockPath, {
		threadId: threadA,
		token: tokenA,
		pin: sandboxA,
	});
	expect(["not_found", "unauthorized"]).toContain(afterRelease.code ?? "");

	await host.call("thread.submit", { threadId: threadB, text: "Run command in B" });
	const tokenPathB = join(host.home, "threads", threadB, "tools.token");
	const tokenB = await until(async () => {
		try {
			const raw = (await readFile(tokenPathB, "utf8")).trim();
			return /^[a-f0-9]{64}$/u.test(raw) ? raw : undefined;
		} catch {
			return undefined;
		}
	}, 30_000);

	await host.call("thread.delete", { threadId: threadB });
	const afterDelete = await connectRawToolsHeader(sockPath, {
		threadId: threadB,
		token: tokenB,
		pin: sandboxB,
	});
	expect(["not_found", "unauthorized"]).toContain(afterDelete.code ?? "");
}, 180000);

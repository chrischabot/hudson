import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { defaultProcessSpawner, type ProcessSpawner, startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { RP_PROTOCOL_VERSION, rpMethodTable } from "@hudson/protocol/rp";
import {
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	sspMethodTable,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import {
	IdentityFactory,
	IdentityFactoryLive,
	isUuidv7,
	makeTestIdentityFactory,
	mintPrefixedId,
	mintUuidv7,
} from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { installDoubles } from "../environments/doubles.ts";
import { terminateProcessGroup, trackProcessGroup } from "../process-group.ts";

const OWNED_SSP_METHODS = [
	"commerce.handoff.get",
	"commerce.identity.get",
	"commerce.identity.sign",
	"device.call",
	"host.resolveDependent",
	"interaction.list",
	"thread.prepare",
	"thread.runner",
	"thread.suspend",
	"workspace.ports",
	"workspace.read",
	"workspace.search",
] as const;

const OWNED_RP_METHODS = [
	"command.started",
	"commerce.cart.undo.apply",
	"commerce.cart.undo.inspect",
	"commerce.handoff.put",
	"commerce.identity.get",
	"commerce.identity.sign",
	"interaction.request",
	"sandbox.budgetDecision",
	"sandbox.toolsBoundary",
	"thread.mcpSecrets",
	"workspace.checkpoint",
	"workspace.diff",
	"workspace.handoff",
	"workspace.restore",
	"workspace.status",
] as const;

interface RawSspClient {
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => Promise<
		| { readonly ok: true; readonly result: unknown }
		| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
	>;
	readonly close: () => void;
}

function connectRawSsp(socketPath: string, authToken: string): Promise<RawSspClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder();
		const socket = connect(socketPath);
		let nextId = 1;
		const pending = new Map<
			number,
			(
				res:
					| { readonly ok: true; readonly result: unknown }
					| {
							readonly ok: false;
							readonly error: { readonly code: string; readonly message: string };
					  },
			) => void
		>();

		socket.on("error", rejectClient);
		socket.on("connect", () => {
			socket.write(
				encodeFramedEnvelope({
					t: "hello",
					protocol: SSP_PROTOCOL_MAJOR,
					minor: SSP_PROTOCOL_MINOR,
					role: "client",
					auth: authToken,
					features: [],
					compression: [],
					calls: sspSessionDefaults.calls,
					limits: sspSessionDefaults.limits,
					time: Date.now(),
				}),
			);
		});
		socket.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			decoder.push(bytes, (rawFrame) => {
				const env = decodeEnvelope(rawFrame);
				const hdr = env.header as Record<string, unknown>;
				if (hdr.t === "hello.ack") {
					resolveClient({
						call: (method, params = {}, body) =>
							new Promise((resolveCall) => {
								const id = nextId++;
								pending.set(id, resolveCall);
								socket.write(
									encodeFramedEnvelope(
										{
											t: "call",
											id,
											method,
											params,
											requestId: Effect.runSync(mintUuidv7),
										},
										body,
									),
								);
							}),
						close: () => {
							socket.end();
						},
					});
					return;
				}
				if (hdr.t === "res" && typeof hdr.id === "number") {
					const cb = pending.get(hdr.id);
					if (cb) {
						pending.delete(hdr.id);
						if (hdr.ok === true) {
							cb({ ok: true, result: hdr.result });
						} else {
							const err = (hdr.error ?? {}) as Record<string, unknown>;
							cb({
								ok: false,
								error: {
									code: String(err.code ?? "unavailable"),
									message: String(err.message ?? "SSP call failed"),
								},
							});
						}
					}
					return;
				}
				if (hdr.t === "bye") {
					rejectClient(new Error(`SSP bye: ${String(hdr.reason)}`));
				}
			});
		});
	});
}

interface RawRpClient {
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => Promise<
		| { readonly ok: true; readonly result: unknown }
		| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
	>;
	readonly close: () => void;
}

function connectRawRp(
	socketPath: string,
	helloParams: Record<string, unknown>,
	onServerCall?: (method: string, params: Record<string, unknown>) => unknown,
): Promise<RawRpClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder();
		const socket: Socket = connect(socketPath);
		let nextId = 1;
		const pending = new Map<
			number,
			(
				res:
					| { readonly ok: true; readonly result: unknown }
					| {
							readonly ok: false;
							readonly error: { readonly code: string; readonly message: string };
					  },
			) => void
		>();

		socket.on("error", rejectClient);
		socket.on("connect", () => {
			const helloId = nextId++;
			pending.set(helloId, (res) => {
				if (!res.ok) {
					rejectClient(
						new Error(
							`RP hello failed (${String(helloParams.threadId)} / ${String(helloParams.runnerInstanceId)}): ${res.error.code}: ${res.error.message}`,
						),
					);
					return;
				}
				resolveClient({
					call: (method, params = {}, body) =>
						new Promise((resolveCall) => {
							const id = nextId++;
							pending.set(id, resolveCall);
							socket.write(encodeFramedEnvelope({ jsonrpc: "2.0", id, method, params }, body));
						}),
					close: () => {
						socket.end();
					},
				});
			});
			socket.write(
				encodeFramedEnvelope({
					jsonrpc: "2.0",
					id: helloId,
					method: "runner.hello",
					params: helloParams,
				}),
			);
		});
		socket.on("data", (chunk: Buffer) => {
			const bytes = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			bytes.set(chunk);
			decoder.push(bytes, (rawFrame) => {
				const env = decodeEnvelope(rawFrame);
				const hdr = env.header as Record<string, unknown>;
				if (typeof hdr.method === "string" && typeof hdr.id === "number") {
					const reply = onServerCall
						? onServerCall(hdr.method, (hdr.params ?? {}) as Record<string, unknown>)
						: { ok: true };
					socket.write(encodeFramedEnvelope({ jsonrpc: "2.0", id: hdr.id, result: reply }));
					return;
				}
				if (typeof hdr.id === "number") {
					const cb = pending.get(hdr.id);
					if (!cb) return;
					pending.delete(hdr.id);
					if (hdr.ok === true || hdr.error === undefined) {
						cb({ ok: true, result: hdr.result });
					} else {
						const err = (hdr.error ?? {}) as Record<string, unknown>;
						const data = (err.data ?? {}) as Record<string, unknown>;
						cb({
							ok: false,
							error: {
								code: String(data.code ?? err.code ?? "unavailable"),
								message: String(err.message ?? "RP call failed"),
							},
						});
					}
				}
			});
		});
	});
}

function initGitRepo(dir: string): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const env = {
		PATH: process.env.PATH,
		LC_ALL: "C",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@hudson.local",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@hudson.local",
	};
	const run = (args: readonly string[]) => {
		const res = spawnSync("git", ["-C", dir, ...args], { env });
		if (res.status !== 0) {
			throw new Error(`git ${args.join(" ")} failed: ${res.stderr?.toString("utf8")}`);
		}
		return res.stdout.toString("utf8").trim();
	};
	run(["init", "-b", "main"]);
	writeFileSync(join(dir, "README.md"), "# Workspace\n");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "app.ts"), "export const version = 1;\n");
	mkdirSync(join(dir, "docs"), { recursive: true });
	writeFileSync(join(dir, "docs", "guide.md"), "Hudson guide\n");
	run(["add", "-A"]);
	run(["commit", "-m", "initial commit"]);
	return run(["rev-parse", "HEAD"]);
}

describe("commerce, identity and workspace methods over the daemon wire", () => {
	let root = "";
	let home = "";
	let outsideFile = "";
	let scope: Scope.Closeable;
	let runtime: Effect.Success<ReturnType<typeof startDaemonRuntime>>;
	let ssp: RawSspClient;
	let clean: AsyncDisposableStack;
	const pendingServerCallbacks = new Map<
		string,
		((method: string, params: Record<string, unknown>) => unknown) | undefined
	>();
	const spawnedRunners = new Map<
		string,
		Promise<{ readonly rp: RawRpClient; readonly runnerInstanceId: string }>
	>();
	const spawnClosers = new Set<() => void>();

	const testSpawner: ProcessSpawner = (spec) => {
		const boot = spec.stdin
			? (JSON.parse(spec.stdin) as {
					readonly threadDir?: string;
					readonly runnerInstanceId?: string;
					readonly spawnSecret?: string;
					readonly socketPath?: string;
					readonly placementEpoch?: number;
					readonly writerEpoch?: number;
					readonly mode?: "work" | "read";
				})
			: undefined;
		if (!boot && !spec.env.HUDSON_RUNNER_INSTANCE) {
			return defaultProcessSpawner(spec);
		}
		return Effect.sync(() => {
			const argValue = (prefix: string) =>
				spec.args.find((a) => a.startsWith(prefix))?.slice(prefix.length);
			const threadId = boot
				? basename(boot.threadDir ?? "")
				: (spec.env.HUDSON_THREAD_ID ?? argValue("--thread=") ?? "");
			const runnerInstanceId = boot?.runnerInstanceId ?? spec.env.HUDSON_RUNNER_INSTANCE ?? "";
			const spawnSecret = boot?.spawnSecret ?? spec.env.HUDSON_RUNNER_SECRET ?? "";
			const socketPath =
				boot?.socketPath ?? spec.env.HUDSON_RUNNER_SOCKET ?? runtime.layout.runnerSock;
			const mode = (boot?.mode ?? argValue("--mode=") ?? "work") as "work" | "read";
			const placementEpoch = boot?.placementEpoch ?? Number(argValue("--placement-epoch=") ?? "1");
			const writerEpoch = boot?.writerEpoch ?? Number(argValue("--writer-epoch=") ?? "1");
			let alive = true;
			let resolveExited!: (code: number) => void;
			const exited = new Promise<number>((resolveExit) => {
				resolveExited = resolveExit;
			});
			let connectedRp: RawRpClient | undefined;
			const closeProc = (code = 0) => {
				if (!alive) return;
				alive = false;
				connectedRp?.close();
				resolveExited(code);
			};
			spawnClosers.add(() => closeProc(0));
			const rpPromise = (async () => {
				await Bun.sleep(15);
				if (!alive) {
					throw new Error("Runner closed before connecting");
				}
				const rp = await connectRawRp(
					socketPath,
					{
						runnerInstanceId,
						threadId,
						secret: spawnSecret,
						mode,
						pid: process.pid,
						identity: {
							bootId: runtime.identity.bootId,
							processStart: runtime.identity.processStart,
						},
						version: "1.0.0",
						rp: [RP_PROTOCOL_VERSION],
						writerEpoch,
						placementEpoch,
						wake: { active: false },
					},
					(method, params) =>
						pendingServerCallbacks.get(threadId)?.(method, params) ?? { ok: true },
				);
				connectedRp = rp;
				return { rp, runnerInstanceId };
			})();
			void rpPromise.catch(() => {});
			if (mode === "work") spawnedRunners.set(threadId, rpPromise);
			return {
				pid: process.pid,
				bootId: runtime.identity.bootId,
				processStart: runtime.identity.processStart,
				exited,
				stderrTail: () => "",
				kill: () => closeProc(0),
				isAlive: () => alive,
			};
		});
	};

	const connectBoundRunner = async (
		threadId: string,
		_placementEpoch: number,
		onServerCall?: (method: string, params: Record<string, unknown>) => unknown,
	) => {
		pendingServerCallbacks.set(threadId, onServerCall);
		if (!spawnedRunners.has(threadId)) {
			await sspCallOk("thread.prepare", { threadId });
		}
		const pending = spawnedRunners.get(threadId);
		if (!pending) throw new Error(`Missing spawned runner for ${threadId}`);
		return await pending;
	};

	beforeAll(async () => {
		clean = new AsyncDisposableStack();
		await installDoubles(clean);
		root = mkdtempSync(join(tmpdir(), "hh-29-"));
		chmodSync(root, 0o700);
		home = join(root, "home");
		mkdirSync(home, { mode: 0o700 });
		outsideFile = join(root, "outside-secret.txt");
		writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE_WORKSPACE");

		scope = Effect.runSync(Scope.make());
		runtime = await Effect.runPromise(
			startDaemonRuntime({
				homePath: home,
				version: "1.0.0",
				spawner: testSpawner,
				brokerCall: ({ method, params }) =>
					Effect.succeed(
						method === "computer.status"
							? {
									hosts: [
										{
											host: runtime.identity.hostId,
											state: "ready",
											surfaces: ["browser"],
										},
									],
								}
							: {
									state: "not_installed",
									host: runtime.identity.hostId,
									reason: `stub broker double saw ${method} for ${String(params.threadId)}`,
								},
					),
			}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(scope)),
		);
		const discovery = JSON.parse(readFileSync(runtime.layout.daemonJson, "utf8")) as {
			readonly ownerSock: string;
			readonly ownerToken: string;
		};
		ssp = await connectRawSsp(discovery.ownerSock, discovery.ownerToken);
	}, 90_000);

	afterAll(async () => {
		for (const close of spawnClosers) close();
		spawnClosers.clear();
		ssp?.close();
		if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
		await clean?.disposeAsync();
		if (root) rmSync(root, { recursive: true, force: true });
	}, 90_000);
	const verifiedSsp = new Set<string>();
	const verifiedRp = new Set<string>();

	const sspCallOkWith = async <M extends keyof typeof sspMethodTable>(
		client: RawSspClient,
		method: M,
		params: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => {
		const descriptor = sspMethodTable[method];
		expect(Schema.is(descriptor.params as Schema.Codec<unknown>)(params)).toBe(true);
		const reply = await client.call(method, params, body);
		expect(reply).toMatchObject({ ok: true });
		if (!reply.ok) throw new Error(`${method} failed: ${reply.error.code}: ${reply.error.message}`);
		expect({
			method,
			conforms: Schema.is(descriptor.result as Schema.Codec<unknown>)(reply.result),
		}).toEqual({ method, conforms: true });
		verifiedSsp.add(method);
		return reply.result as Record<string, unknown>;
	};

	const sspCallOk = async <M extends keyof typeof sspMethodTable>(
		method: M,
		params: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => sspCallOkWith(ssp, method, params, body);

	const rpCallOk = async <M extends keyof typeof rpMethodTable>(
		rp: RawRpClient,
		method: M,
		params: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => {
		const descriptor = rpMethodTable[method];
		if (!descriptor) throw new Error(`Unknown RP method: ${String(method)}`);
		expect(Schema.is(descriptor.params as Schema.Codec<unknown>)(params)).toBe(true);
		const reply = await rp.call(method, params, body);
		expect(reply).toMatchObject({ ok: true });
		if (!reply.ok) throw new Error(`${method} failed: ${reply.error.code}: ${reply.error.message}`);
		if ("result" in descriptor && descriptor.result) {
			expect({
				method,
				conforms: Schema.is(descriptor.result as Schema.Codec<unknown>)(reply.result),
			}).toEqual({ method, conforms: true });
		}
		verifiedRp.add(method);
		return reply.result as Record<string, unknown>;
	};

	test(
		"Group A: Commerce identity, ES256 signing, handoff put/get, cart undo, and interaction requests",
		async () => {
			const accountId = "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa";
			const threadId = Effect.runSync(mintPrefixedId("thr_"));
			const created = await ssp.call("thread.create", {
				threadId,
				accountId,
				title: "Shopping errand",
			});
			expect(created.ok).toBe(true);

			const { rp } = await connectBoundRunner(threadId, 1);
			try {
				await ssp.call("host.settings.set", {
					settings: {
						"commerce.signatureTags": {
							"https://merchant.example": "hudson-agent-1",
						},
					},
				});

				const sspProfile = await sspCallOk("commerce.identity.get", {});
				const rpProfile = await rpCallOk(rp, "commerce.identity.get", {});
				expect(sspProfile).toEqual(rpProfile);
				expect(sspProfile.keyId).toBe(runtime.identity.commerceSigningKeyThumbprint);
				expect(sspProfile.keyId).not.toBe(runtime.identity.signingKeyThumbprint);
				expect(sspProfile.tags).toEqual({ "https://merchant.example": "hudson-agent-1" });

				const sigBase = new TextEncoder().encode(
					`"@authority": merchant.example\n"@signature-params": ("@authority");created=1700000000;keyid="${String(sspProfile.keyId)}";tag="web-bot-auth"`,
				);
				const sigBody = new Uint8Array(new ArrayBuffer(sigBase.byteLength));
				sigBody.set(sigBase);

				const sspSig = await sspCallOk("commerce.identity.sign", {}, sigBody);
				const rpSig = await rpCallOk(rp, "commerce.identity.sign", {}, sigBody);
				const sspSigBytes = base64UrlDecode(String(sspSig.signature));
				const rpSigBytes = base64UrlDecode(String(rpSig.signature));
				expect(runtime.identity.verifyCommerceEs256(sigBody, sspSigBytes)).toBe(true);
				expect(runtime.identity.verifyCommerceEs256(sigBody, rpSigBytes)).toBe(true);
				expect(runtime.identity.verifyEs256(sigBody, sspSigBytes)).toBe(false);
				expect(runtime.identity.verifyEs256(sigBody, rpSigBytes)).toBe(false);

				const emptySignErr = await ssp.call("commerce.identity.sign", {});
				expect(emptySignErr).toMatchObject({ ok: false, error: { code: "invalid" } });

				const handoffReqId = Effect.runSync(mintUuidv7);
				const badHandoff = await rp.call(
					"commerce.handoff.put",
					{ handoffId: "ho_bad", requestId: handoffReqId },
					new TextEncoder().encode("javascript://alert(1)") as Uint8Array<ArrayBuffer>,
				);
				expect(badHandoff).toMatchObject({ ok: false, error: { code: "invalid" } });

				const handoffUrl = "https://merchant.example/checkout/session-42";
				const putBody = new Uint8Array(new ArrayBuffer(handoffUrl.length));
				putBody.set(new TextEncoder().encode(handoffUrl));
				const putRes = await rpCallOk(
					rp,
					"commerce.handoff.put",
					{ handoffId: "ho_session_42", requestId: handoffReqId },
					putBody,
				);
				expect(putRes.handoffId).toBe("ho_session_42");

				const replayPut = await rpCallOk(
					rp,
					"commerce.handoff.put",
					{ handoffId: "ho_session_42", requestId: handoffReqId },
					putBody,
				);
				expect(replayPut.handoffId).toBe("ho_session_42");

				const conflictBody = new Uint8Array(new ArrayBuffer(36));
				conflictBody.set(new TextEncoder().encode("https://merchant.example/different01"));
				const conflictPut = await rp.call(
					"commerce.handoff.put",
					{ handoffId: "ho_session_42", requestId: handoffReqId },
					conflictBody,
				);
				expect(conflictPut).toMatchObject({ ok: false, error: { code: "idempotency_conflict" } });

				const getRes = await sspCallOk("commerce.handoff.get", {
					threadId,
					handoffId: "ho_session_42",
				});
				expect(getRes.continueUrl).toBe(handoffUrl);

				const missingHandoff = await ssp.call("commerce.handoff.get", {
					threadId,
					handoffId: "ho_missing",
				});
				expect(missingHandoff).toMatchObject({ ok: false, error: { code: "not_found" } });

				const inspectBefore = await rpCallOk(rp, "commerce.cart.undo.inspect", {
					conversationId: 1,
					runStart: 10,
					entryId: 12,
				});
				expect(inspectBefore.available).toBe(true);

				const undoReqId = Effect.runSync(mintUuidv7);
				const applyRes = await rpCallOk(rp, "commerce.cart.undo.apply", {
					conversationId: 1,
					runStart: 10,
					entryId: 12,
					requestId: undoReqId,
				});
				expect(applyRes.applied).toBe(true);

				const replayApply = await rpCallOk(rp, "commerce.cart.undo.apply", {
					conversationId: 1,
					runStart: 10,
					entryId: 12,
					requestId: undoReqId,
				});
				expect(replayApply.applied).toBe(true);

				const doubleApply = await rp.call("commerce.cart.undo.apply", {
					conversationId: 1,
					runStart: 10,
					entryId: 12,
					requestId: Effect.runSync(mintUuidv7),
				});
				expect(doubleApply).toMatchObject({ ok: false, error: { code: "conflict" } });

				const inspectAfter = await rpCallOk(rp, "commerce.cart.undo.inspect", {
					conversationId: 1,
					runStart: 10,
					entryId: 12,
				});
				expect(inspectAfter.available).toBe(false);

				const interactionId = Effect.runSync(mintPrefixedId("int_"));
				expect(
					await rpCallOk(rp, "interaction.request", {
						interaction: {
							id: interactionId,
							threadId,
							status: "open",
							payload: { kind: "policy.confirm", title: "Approve cart checkout" },
						},
					}),
				).toEqual({ interactionId, status: "open" });
				const listed = await sspCallOk("interaction.list", { threadId });
				expect(listed.interactions).toEqual([
					expect.objectContaining({
						id: interactionId,
						threadId,
						status: "open",
						revision: 1,
						payload: { kind: "policy.confirm", title: "Approve cart checkout" },
					}),
				]);
			} finally {
				rp.close();
			}
		},
		{ timeout: 90_000 },
	);

	test(
		"Group B: Workspace read/search containment, ports, status, shadow checkpoint, diff, restore, and handoff",
		async () => {
			const escapedCreate = await ssp.call("thread.create", {
				threadId: Effect.runSync(mintPrefixedId("thr_")),
				title: "Escaped thread",
				directoryPath: join(root, "repo-ws"),
			});
			expect(escapedCreate).toMatchObject({ ok: false, error: { code: "invalid" } });

			const threadId = Effect.runSync(mintPrefixedId("thr_"));
			const workspaceDir = join(runtime.layout.threadsDir, threadId);
			const created = await ssp.call("thread.create", {
				threadId,
				title: "Workspace thread",
				directoryPath: workspaceDir,
			});
			expect(created.ok).toBe(true);
			const initialHead = initGitRepo(workspaceDir);
			const sspWorkspaceDir = join(workspaceDir, "workspace");
			mkdirSync(join(sspWorkspaceDir, "src"), { recursive: true });
			writeFileSync(join(sspWorkspaceDir, "src", "app.ts"), "export const version = 1;\n");
			mkdirSync(join(sspWorkspaceDir, "docs"), { recursive: true });
			writeFileSync(join(sspWorkspaceDir, "docs", "guide.md"), "Hudson guide\n");
			symlinkSync(outsideFile, join(sspWorkspaceDir, "escape-link.txt"));

			const readRes = await sspCallOk("workspace.read", {
				threadId,
				path: "src/app.ts",
			});
			expect(readRes.path).toBe("src/app.ts");
			const blobMeta = readRes.blob as {
				readonly hash: string;
				readonly size: number;
				readonly mime: string;
			};
			const fetchedBlob = await ssp.call("blob.get", { hash: blobMeta.hash });
			expect(fetchedBlob.ok).toBe(true);
			if (fetchedBlob.ok) {
				const data = base64UrlDecode(
					String((fetchedBlob.result as Record<string, unknown>).dataBase64Url),
				);
				expect(new TextDecoder().decode(data)).toBe("export const version = 1;\n");
			}

			for (const badPath of [
				"../outside-secret.txt",
				"../README.md",
				outsideFile,
				"escape-link.txt",
			]) {
				const res = await ssp.call("workspace.read", { threadId, path: badPath });
				expect(res).toMatchObject({ ok: false, error: { code: "forbidden" } });
			}

			const searchRes = await sspCallOk("workspace.search", {
				threadId,
				query: "guide",
			});
			expect(searchRes.entries).toEqual([
				{ name: "guide.md", path: "docs/guide.md", kind: "file" },
			]);
			expect(searchRes.hasMore).toBe(false);

			const searchAll = await sspCallOk("workspace.search", {
				threadId,
				query: "",
				limit: 1,
			});
			expect((searchAll.entries as unknown[]).length).toBe(1);
			expect(searchAll.hasMore).toBe(true);

			const searchEscape = await ssp.call("workspace.search", {
				threadId,
				query: "../outside",
			});
			expect(searchEscape).toMatchObject({ ok: false, error: { code: "forbidden" } });

			const searchSymlink = await sspCallOk("workspace.search", {
				threadId,
				query: "escape-link",
			});
			expect(searchSymlink.entries).toEqual([]);

			const { rp } = await connectBoundRunner(threadId, 1);
			try {
				const liveCmdId = Effect.runSync(mintPrefixedId("cmd_"));
				const expiredCmdId = Effect.runSync(mintPrefixedId("cmd_"));
				await rpCallOk(rp, "command.started", {
					cmdId: liveCmdId,
					taskId: 1,
					pid: process.pid,
					ttlAt: Date.now() + 60_000,
					ports: [8080, 4173],
				});
				await rpCallOk(rp, "command.started", {
					cmdId: expiredCmdId,
					taskId: 2,
					pid: process.pid,
					ttlAt: 1,
					ports: [9999],
				});

				const portsRes = await sspCallOk("workspace.ports", { threadId });
				expect(portsRes.ports).toEqual([
					{ port: 4173, cmdId: liveCmdId },
					{ port: 8080, cmdId: liveCmdId },
				]);

				const statusRes = await rpCallOk(rp, "workspace.status", {
					bindingId: threadId,
					conversationId: 1,
				});
				expect(statusRes.branch).toBe("main");
				expect(statusRes.head).toBe(initialHead);
				expect(statusRes.ports).toEqual([
					{ port: 4173, cmdId: liveCmdId },
					{ port: 8080, cmdId: liveCmdId },
				]);

				const cp1 = await rpCallOk(rp, "workspace.checkpoint", {
					requestId: Effect.runSync(mintUuidv7),
					bindingId: threadId,
					conversationId: 1,
					kind: "pre_run",
				});
				expect(typeof cp1.commit).toBe("string");
				expect(cp1.seq).toBe(1);

				writeFileSync(join(workspaceDir, "src", "app.ts"), "export const version = 2;\n");
				writeFileSync(join(workspaceDir, "temp.txt"), "temporary file\n");

				const cp2 = await rpCallOk(rp, "workspace.checkpoint", {
					requestId: Effect.runSync(mintUuidv7),
					bindingId: threadId,
					conversationId: 1,
					kind: "post_run",
				});
				expect(cp2.seq).toBe(2);

				const diffCommits = await rpCallOk(rp, "workspace.diff", {
					bindingId: threadId,
					from: String(cp1.commit),
					to: String(cp2.commit),
					includePatch: true,
				});
				expect(diffCommits.files).toEqual([
					{ path: "src/app.ts", status: "modified" },
					{ path: "temp.txt", status: "added" },
				]);
				const patchBlob = await ssp.call("blob.get", {
					hash: (diffCommits.patch as { readonly hash: string }).hash,
				});
				expect(patchBlob.ok).toBe(true);
				if (patchBlob.ok) {
					const patchText = new TextDecoder().decode(
						base64UrlDecode(String((patchBlob.result as Record<string, unknown>).dataBase64Url)),
					);
					expect(patchText).toContain("version = 2");
				}

				writeFileSync(join(workspaceDir, "owner-note.txt"), "do not overwrite my edit\n");

				const diffWorktree = await rpCallOk(rp, "workspace.diff", {
					bindingId: threadId,
					from: String(cp2.commit),
					to: "worktree",
				});
				expect(diffWorktree.files).toEqual([{ path: "owner-note.txt", status: "added" }]);

				const restoreRes = await rpCallOk(rp, "workspace.restore", {
					requestId: Effect.runSync(mintUuidv7),
					bindingId: threadId,
					conversationId: 1,
					target: String(cp1.commit),
				});
				expect(restoreRes.restored).toEqual(["src/app.ts"]);
				expect(restoreRes.removed).toEqual(["temp.txt"]);
				expect(restoreRes.skippedUserEdits).toEqual(["owner-note.txt"]);
				expect(readFileSync(join(workspaceDir, "src", "app.ts"), "utf8")).toBe(
					"export const version = 1;\n",
				);
				expect(existsSync(join(workspaceDir, "temp.txt"))).toBe(false);
				expect(existsSync(join(workspaceDir, "owner-note.txt"))).toBe(true);

				const handoffRes = await rpCallOk(rp, "workspace.handoff", {
					bindingId: "bind_worktree_1",
					conversationId: 1,
					predecessorRoot: workspaceDir,
					requestId: Effect.runSync(mintUuidv7),
				});
				expect(handoffRes.handoff).toBe("completed");
				expect(handoffRes.head).toBe(initialHead);
				expect(existsSync(String(handoffRes.checkout))).toBe(true);

				const nonGitDir = join(root, "plain-dir");
				mkdirSync(nonGitDir, { recursive: true });
				const forbiddenHandoff = await rp.call("workspace.handoff", {
					bindingId: "bind_plain_forbidden",
					conversationId: 1,
					predecessorRoot: nonGitDir,
					requestId: Effect.runSync(mintUuidv7),
				});
				expect(forbiddenHandoff).toMatchObject({ ok: false, error: { code: "forbidden" } });

				const plainThreadId = Effect.runSync(mintPrefixedId("thr_"));
				const plainCreated = await ssp.call("thread.create", {
					threadId: plainThreadId,
					title: "Plain non-git thread",
				});
				expect(plainCreated.ok).toBe(true);
				const { rp: plainRp } = await connectBoundRunner(plainThreadId, 1);
				try {
					const authorizedPlainDir = join(runtime.layout.threadsDir, plainThreadId, "plain-dir");
					mkdirSync(authorizedPlainDir, { recursive: true });
					const unavailableHandoff = await rpCallOk(plainRp, "workspace.handoff", {
						bindingId: "bind_plain",
						conversationId: 1,
						predecessorRoot: authorizedPlainDir,
						requestId: Effect.runSync(mintUuidv7),
					});
					expect(unavailableHandoff).toEqual({ reason: "unavailable" });
				} finally {
					plainRp.close();
				}
			} finally {
				rp.close();
			}
		},
		{ timeout: 90_000 },
	);

	test(
		"Group C: Thread lifecycle, device.call, host.resolveDependent, sandbox RP and mcpSecrets",
		async () => {
			const digestRef = `ghcr.io/hudson/host@sha256:${"a".repeat(64)}`;
			const threadA = Effect.runSync(mintPrefixedId("thr_"));
			const threadB = Effect.runSync(mintPrefixedId("thr_"));
			const movedThread = Effect.runSync(mintPrefixedId("thr_"));
			await ssp.call("thread.create", {
				threadId: threadA,
				title: "Lifecycle A",
				placement: {
					sandbox: { mode: "tools", provider: "docker", image: { kind: "oci", ref: digestRef } },
				},
			});
			await ssp.call("thread.create", { threadId: threadB, title: "Target B" });

			const peerHome = join(root, "peer-home");
			mkdirSync(peerHome, { mode: 0o700 });
			const peerScope = Effect.runSync(Scope.make());
			const peerRuntime = await Effect.runPromise(
				startDaemonRuntime({
					homePath: peerHome,
					version: "1.0.0",
					autoSpawnRunners: false,
				}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(peerScope)),
			);
			const peerDiscovery = JSON.parse(readFileSync(peerRuntime.layout.daemonJson, "utf8")) as {
				readonly ownerSock: string;
				readonly ownerToken: string;
			};
			const peerSsp = await connectRawSsp(peerDiscovery.ownerSock, peerDiscovery.ownerToken);
			try {
				const moveProjectId = "proj_01J9MANT0000000000000000C1";
				const moveProfileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
				const peerSpecs = [
					{
						hostId: runtime.identity.hostId,
						publicKey: runtime.identity.signingPublicJwk,
						socketPath: join(runtime.layout.home, "mission.sock"),
					},
					{
						hostId: peerRuntime.identity.hostId,
						publicKey: peerRuntime.identity.signingPublicJwk,
						socketPath: join(peerRuntime.layout.home, "mission.sock"),
					},
				];
				for (const [client, selfId] of [
					[ssp, runtime.identity.hostId],
					[peerSsp, peerRuntime.identity.hostId],
				] as const) {
					const netRes = await client.call("mission.network.configure", {
						projectId: moveProjectId,
						profileId: moveProfileId,
						homeHostId: runtime.identity.hostId,
						peers: peerSpecs.filter((p) => p.hostId !== selfId),
					});
					expect(netRes.ok).toBe(true);
				}
				const initRes = await ssp.call("project.op", {
					projectId: moveProjectId,
					op: "project_init",
					args: { name: "Lifecycle move", goal: "Verify moved thread notification" },
				});
				expect(initRes.ok).toBe(true);
				await ssp.call("thread.create", {
					threadId: movedThread,
					projectId: moveProjectId,
					title: "Moved C",
				});
				const moveRes = await ssp.call("thread.move", {
					threadId: movedThread,
					toHostId: peerRuntime.identity.hostId,
				});
				expect(moveRes.ok).toBe(true);
				const moveDeadline = performance.now() + 30_000;
				while (performance.now() < moveDeadline) {
					const got = await ssp.call("thread.get", { threadId: movedThread });
					if (
						got.ok &&
						(
							(got.result as Record<string, unknown> | undefined)?.thread as
								| {
										placement_state?: string;
								  }
								| undefined
						)?.placement_state === "moved"
					) {
						break;
					}
					await Bun.sleep(40);
				}
				const movedRow = await ssp.call("thread.get", { threadId: movedThread });
				expect(movedRow.ok).toBe(true);
				if (movedRow.ok) {
					expect((movedRow.result as Record<string, unknown>).thread).toMatchObject({
						placement_state: "moved",
						moved_to_host_id: peerRuntime.identity.hostId,
					});
				}

				const prepRes = await sspCallOk("thread.prepare", { threadId: threadA });
				expect(prepRes).toEqual({});

				let runnerUnloaded = false;
				const { rp, runnerInstanceId } = await connectBoundRunner(threadA, 1, (method) => {
					if (method === "runner.unload") runnerUnloaded = true;
					return { ok: true };
				});

				try {
					const runnerInfo = await sspCallOk("thread.runner", { threadId: threadA });
					expect(runnerInfo.threadId).toBe(threadA);
					expect(runnerInfo.hostId).toBe(runtime.identity.hostId);
					expect(runnerInfo.instanceId).toBe(runnerInstanceId);
					expect(runnerInfo.pid).toBe(process.pid);

					const deviceStatus = await sspCallOk("device.call", {
						method: "computer.status",
						params: { threadId: threadA },
						threadId: threadA,
						callId: "dev_call_1",
						deadlineMs: 5_000,
					});
					expect(deviceStatus.hosts).toEqual([
						{ host: runtime.identity.hostId, state: "ready", surfaces: ["browser"] },
					]);

					const badDeviceCall = await ssp.call("device.call", {
						method: "computer.status",
						params: { threadId: threadB },
						threadId: threadA,
						callId: "dev_call_bad",
						deadlineMs: 5_000,
					});
					expect(badDeviceCall).toMatchObject({ ok: false, error: { code: "invalid" } });

					const depHome = join(root, "dep-parent-home");
					mkdirSync(depHome, { mode: 0o700 });
					const cliMain = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
					const depProc = Bun.spawn(
						[process.execPath, cliMain, "daemon", "run", "--home", depHome],
						{
							env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "en_US.UTF-8" },
							detached: true,
							stdin: "ignore",
							stdout: "ignore",
							stderr: "ignore",
						},
					);
					trackProcessGroup(depProc.pid);
					let depSsp: RawSspClient | undefined;
					let containerHostId = "";
					try {
						const daemonDeadline = performance.now() + 30_000;
						let depDiscovery:
							| { readonly ownerSock: string; readonly ownerToken: string }
							| undefined;
						while (performance.now() < daemonDeadline) {
							if (existsSync(join(depHome, "daemon.json"))) {
								try {
									const parsed = JSON.parse(readFileSync(join(depHome, "daemon.json"), "utf8")) as {
										readonly ownerSock?: unknown;
										readonly ownerToken?: unknown;
									};
									if (
										typeof parsed.ownerSock === "string" &&
										typeof parsed.ownerToken === "string"
									) {
										depDiscovery = { ownerSock: parsed.ownerSock, ownerToken: parsed.ownerToken };
										break;
									}
								} catch {}
							}
							await Bun.sleep(50);
						}
						if (!depDiscovery) throw new Error("Dependent parent daemon did not become ready");
						depSsp = await connectRawSsp(depDiscovery.ownerSock, depDiscovery.ownerToken);
						const containerCreated = await depSsp.call("container.create", {
							name: "dep-box",
							engine: "docker",
							image: digestRef,
						});
						expect(containerCreated.ok).toBe(true);
						if (!containerCreated.ok) throw new Error("Expected container.create ok");
						containerHostId = String(
							(containerCreated.result as Record<string, unknown>).containerHostId,
						);
						let guestHostId = "";
						const guestDeadline = performance.now() + 30_000;
						while (performance.now() < guestDeadline) {
							const envList = await depSsp.call("environment.list", {});
							const boxes = (
								envList.ok ? ((envList.result as Record<string, unknown>).containers ?? []) : []
							) as {
								readonly containerHostId?: string;
								readonly hostId?: string | null;
								readonly state?: string;
							}[];
							const found = boxes.find((b) => b.containerHostId === containerHostId);
							if (
								found?.state === "running" &&
								typeof found.hostId === "string" &&
								found.hostId.startsWith("host_")
							) {
								guestHostId = found.hostId;
								break;
							}
							await Bun.sleep(150);
						}
						expect(guestHostId).toMatch(/^host_/u);

						const depFound = await sspCallOkWith(depSsp, "host.resolveDependent", {
							hostId: guestHostId,
						});
						expect(depFound.dependent).toMatchObject({
							kind: "container",
							engine: "docker",
						});
						expect(typeof (depFound.dependent as { readonly handle?: unknown }).handle).toBe(
							"string",
						);
						expect(
							String((depFound.dependent as { readonly endpoint?: unknown }).endpoint),
						).toContain("docker exec -i");
						const depMissing = await sspCallOk("host.resolveDependent", {
							hostId: "host_bbbbbbbbbbbbbbbbbbbbbbbbbb",
						});
						expect(depMissing.dependent).toBeNull();
					} finally {
						if (depSsp && containerHostId) {
							await depSsp.call("container.destroy", { containerHostId }).catch(() => {});
						}
						depSsp?.close();
						await terminateProcessGroup(depProc);
					}

					const budgetReqId = Effect.runSync(mintUuidv7);
					const budgetRes = await rpCallOk(rp, "sandbox.budgetDecision", {
						threadId: threadA,
						requestId: budgetReqId,
						scope: { kind: "thread", id: threadA },
						period: "day",
						activeSeconds: 3_600,
						estimatedMicro: 150_000,
						currency: "USD",
					});
					expect(String(budgetRes.interactionId)).toMatch(/^int_/u);
					const budgetReplay = await rpCallOk(rp, "sandbox.budgetDecision", {
						threadId: threadA,
						requestId: budgetReqId,
						scope: { kind: "thread", id: threadA },
						period: "day",
						activeSeconds: 3_600,
						estimatedMicro: 150_000,
						currency: "USD",
					});
					expect(budgetReplay.interactionId).toBe(budgetRes.interactionId);

					const boundaryRes = await rpCallOk(rp, "sandbox.toolsBoundary", {
						requestId: Effect.runSync(mintUuidv7),
						placementEpoch: 1,
						head: 42,
					});
					expect(boundaryRes).toEqual({});
					const staleBoundary = await rp.call("sandbox.toolsBoundary", {
						requestId: Effect.runSync(mintUuidv7),
						placementEpoch: 9,
						head: 43,
					});
					expect(staleBoundary).toMatchObject({ ok: false, error: { code: "stale_owner" } });

					const secretIntId = Effect.runSync(mintPrefixedId("int_"));
					const handleId = Effect.runSync(mintPrefixedId("sh_"));
					await ssp.call("interaction.secrets.put", {
						threadId: threadA,
						interactionId: secretIntId,
						remember: true,
						handles: { apiKey: handleId },
					});
					const mcpSecretsRes = await rpCallOk(rp, "thread.mcpSecrets", {
						threadId: threadA,
						interactionId: secretIntId,
						remember: true,
						requestId: Effect.runSync(mintUuidv7),
					});
					expect(mcpSecretsRes.handles).toEqual({ apiKey: handleId });

					const suspendRes = await sspCallOk("thread.suspend", { threadId: threadA });
					expect(suspendRes).toEqual({});
					expect(runnerUnloaded).toBe(true);
					const prepWhileSuspended = await ssp.call("thread.prepare", { threadId: threadA });
					expect(prepWhileSuspended).toMatchObject({ ok: false, error: { code: "fenced" } });
				} finally {
					rp.close();
				}
			} finally {
				peerSsp.close();
				await Effect.runPromise(Scope.close(peerScope, Exit.void));
			}
		},
		{ timeout: 90_000 },
	);

	test(
		"wire corpus completeness: every one of the 27 methods was verified against its protocol schema",
		() => {
			expect([...verifiedSsp].sort()).toEqual([...OWNED_SSP_METHODS].sort());
			expect([...verifiedRp].sort()).toEqual([...OWNED_RP_METHODS].sort());
		},
		{ timeout: 90_000 },
	);

	test(
		"SH-2 IdentityFactoryLive & makeTestIdentityFactory produce monotonic UUIDv7 and ULIDs",
		async () => {
			const liveIds = await Effect.runPromise(
				Effect.gen(function* () {
					const factory = yield* IdentityFactory;
					const u1 = yield* factory.uuidv7();
					const u2 = yield* factory.uuidv7();
					const l1 = yield* factory.ulid();
					const l2 = yield* factory.ulid();
					const p1 = yield* factory.prefixedId("thr_");
					return { u1, u2, l1, l2, p1 };
				}).pipe(Effect.provide(IdentityFactoryLive)),
			);
			expect(isUuidv7(liveIds.u1)).toBe(true);
			expect(isUuidv7(liveIds.u2)).toBe(true);
			expect(liveIds.u2 > liveIds.u1).toBe(true);
			expect(liveIds.l1).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u);
			expect(liveIds.l2 > liveIds.l1).toBe(true);
			expect(liveIds.p1).toMatch(/^thr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u);

			const deterministicA = await Effect.runPromise(
				Effect.gen(function* () {
					const factory = yield* IdentityFactory;
					return [
						yield* factory.uuidv7(),
						yield* factory.ulid(),
						yield* factory.prefixedId("int_"),
					];
				}).pipe(
					Effect.provide(makeTestIdentityFactory({ nowMs: () => 1_700_000_000_000, seed: 42 })),
				),
			);
			const deterministicB = await Effect.runPromise(
				Effect.gen(function* () {
					const factory = yield* IdentityFactory;
					return [
						yield* factory.uuidv7(),
						yield* factory.ulid(),
						yield* factory.prefixedId("int_"),
					];
				}).pipe(
					Effect.provide(makeTestIdentityFactory({ nowMs: () => 1_700_000_000_000, seed: 42 })),
				),
			);
			expect(deterministicA).toEqual(deterministicB);
		},
		{ timeout: 90_000 },
	);
});

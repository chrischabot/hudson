import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connectBrokerDuplex,
	deterministicUlid,
	issueBrokerSessionTicket,
	makeBrokerRuntime,
	makeInMemoryDuplexPair,
	makeInMemorySidecarDriver,
	makeInMemoryStripeLinkWallet,
	makePurchaseEnvelopeId,
} from "@hudson/broker";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime, toolsSocketPath } from "@hudson/host";
import { encodeToolsHeader, type ToolsHeader } from "@hudson/host/tools-socket";
import {
	type ProjectGrantClaims,
	signProjectGrantToken,
	verifyProjectGrantToken,
} from "@hudson/project/home";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { base64UrlDecode, p256Verify } from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import { RP_PROTOCOL_VERSION } from "@hudson/protocol/rp";
import { SSP_PROTOCOL_MAJOR, SSP_PROTOCOL_MINOR, sspSessionDefaults } from "@hudson/protocol/ssp";
import { ToolsProxyFrameReader } from "@hudson/protocol/tools-proxy";
import { connectUnixSocketPort, createRunnerLink, type RpFaultError } from "@hudson/runner/rp";
import { connectSandboxProxy, createStreamTransport } from "@hudson/runner/sandbox-proxy";
import {
	IdentityFactoryLive,
	mintPrefixedId,
	mintUuidv7,
	mintUuidv7Sync,
} from "@hudson/shared/identity";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { installDoubles } from "../environments/doubles.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { killProcessGroup } from "../process-group.ts";

const CLI_MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

type RpcResponse =
	| { readonly ok: true; readonly result: unknown }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

interface RawClient {
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
		body?: Uint8Array<ArrayBuffer>,
	) => Promise<RpcResponse>;
	readonly close: () => void;
}

const toOwnedBytes = (text: string): Uint8Array<ArrayBuffer> => {
	const encoded = new TextEncoder().encode(text);
	const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
	out.set(encoded);
	return out;
};

function connectRawSsp(socketPath: string, authToken: string): Promise<RawClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder();
		const socket = connect(socketPath);
		let nextId = 1;
		const pending = new Map<number, (res: RpcResponse) => void>();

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

function connectRawRp(
	socketPath: string,
	helloParams: Record<string, unknown>,
): Promise<RawClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder();
		const socket: Socket = connect(socketPath);
		let nextId = 1;
		const pending = new Map<number, (res: RpcResponse) => void>();

		socket.on("error", rejectClient);
		socket.on("connect", () => {
			const helloId = nextId++;
			pending.set(helloId, (res) => {
				if (!res.ok) {
					rejectClient(new Error(`RP hello failed: ${res.error.code}: ${res.error.message}`));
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
					socket.write(encodeFramedEnvelope({ jsonrpc: "2.0", id: hdr.id, result: { ok: true } }));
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

test(
	"GAP-003: concurrent outbound broker checkout, RFC 9421 commerce signing, and ProjectGrant verification preserve strict key isolation",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "hh-gap003-"));
		chmodSync(root, 0o700);
		const home = join(root, "home");
		const brokerDir = join(root, "broker");
		mkdirSync(home, { mode: 0o700 });
		mkdirSync(brokerDir, { mode: 0o700 });

		const scope = Effect.runSync(Scope.make());
		let ownerSsp: RawClient | undefined;
		let rp: RawClient | undefined;
		try {
			const runtime = await Effect.runPromise(
				startDaemonRuntime({
					homePath: home,
					version: "1.0.0",
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
					autoSpawnRunners: false,
				}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(scope)),
			);

			const discovery = JSON.parse(readFileSync(runtime.layout.daemonJson, "utf8")) as {
				readonly ownerSock: string;
				readonly ownerToken: string;
			};
			ownerSsp = await connectRawSsp(discovery.ownerSock, discovery.ownerToken);

			const threadId = Effect.runSync(mintPrefixedId("thr_"));
			const created = await ownerSsp.call("thread.create", {
				threadId,
				title: "GAP-003 concurrent isolation",
			});
			expect(created.ok).toBe(true);

			const spawned = await Effect.runPromise(
				runtime.runners.spawnRunner({
					threadId,
					mode: "work",
					placementEpoch: 1,
					directoryPath: join(runtime.layout.threadsDir, threadId),
				}),
			);
			rp = await connectRawRp(runtime.layout.runnerSock, {
				runnerInstanceId: spawned.record.runner_instance_id,
				threadId,
				secret: spawned.secret,
				mode: "work",
				pid: spawned.record.pid,
				identity: {
					bootId: spawned.record.boot_id,
					processStart: spawned.record.process_start,
				},
				version: "1.0.0",
				rp: [RP_PROTOCOL_VERSION],
				writerEpoch: spawned.record.writer_epoch,
				placementEpoch: spawned.record.placement_epoch,
				wake: { active: false },
			});

			const persistedIdentity = JSON.parse(readFileSync(runtime.layout.identityJson, "utf8")) as {
				readonly signingPrivateKeyB64: string;
				readonly signingPublicJwk: JsonWebKey;
				readonly commerceSigningPrivateKeyB64: string;
				readonly commerceSigningPublicJwk: JsonWebKey;
			};

			const primaryPrivKey = await crypto.subtle.importKey(
				"jwk",
				{
					...persistedIdentity.signingPublicJwk,
					d: persistedIdentity.signingPrivateKeyB64,
				},
				{ name: "ECDSA", namedCurve: "P-256" },
				true,
				["sign"],
			);
			const primaryPubKey = await crypto.subtle.importKey(
				"jwk",
				persistedIdentity.signingPublicJwk,
				{ name: "ECDSA", namedCurve: "P-256" },
				true,
				["verify"],
			);
			const commercePrivKey = await crypto.subtle.importKey(
				"jwk",
				{
					...persistedIdentity.commerceSigningPublicJwk,
					d: persistedIdentity.commerceSigningPrivateKeyB64,
				},
				{ name: "ECDSA", namedCurve: "P-256" },
				true,
				["sign"],
			);
			const commercePubKey = await crypto.subtle.importKey(
				"jwk",
				persistedIdentity.commerceSigningPublicJwk,
				{ name: "ECDSA", namedCurve: "P-256" },
				true,
				["verify"],
			);

			const sidecar = makeInMemorySidecarDriver({
				onToolCall: (tool, _tabId, args) => {
					if (tool === "eval") {
						const value = {
							origin: "https://shop.example",
							href: "https://shop.example/checkout",
							lang: "en-US",
							merchant: "Northwind",
							total: "$49.99",
							currency: "USD",
							subtotal: "$49.99",
							shipping: null,
							tax: null,
							items: [{ id: "jacket", title: "Trail jacket", quantity: 1, price: "$49.99" }],
							cardForm: true,
							processor: "native",
							paymentFrames: 0,
							captcha: false,
							threeDs: false,
							savedCard: null,
							orderId: null,
							confirmation: null,
							declined: null,
							control: "#place-order",
						};
						return {
							output: {
								content: [{ type: "text", text: JSON.stringify(value) }],
								structuredContent: { value },
								isError: false,
							},
						};
					}
					if (tool === "screenshot") {
						return {
							output: {
								content: [
									{
										type: "image",
										data: Buffer.from([
											0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
										]).toString("base64"),
										mimeType: "image/jpeg",
									},
								],
								isError: false,
							},
						};
					}
					if (tool === "click" && args.resumeToken === "tok_gap003") {
						return { output: { structuredContent: { ok: true }, isError: false } };
					}
					return {
						output: {
							structuredContent: {
								state: "guard",
								fact: {
									kind: "checkout",
									merchant: "Northwind",
									total: { minor: 4999, currency: "USD" },
								},
								resumeToken: "tok_gap003",
							},
							isError: false,
						},
					};
				},
			});

			const brokerRuntime = await Effect.runPromise(
				makeBrokerRuntime({
					dataDir: brokerDir,
					brokerEpoch: 1,
					browser: { sidecar },
					commerce: {
						stripeLink: makeInMemoryStripeLinkWallet(),
						ownerRailOrderOverride: ["web_stripe_link_vcard"],
					},
				}).pipe(Scope.provide(scope)),
			);
			const pair = makeInMemoryDuplexPair();
			await Effect.runPromise(
				brokerRuntime.server.attachDuplex(pair.server).pipe(Scope.provide(scope)),
			);
			const brokerClient = await Effect.runPromise(
				connectBrokerDuplex(pair.client).pipe(Scope.provide(scope)),
			);
			const runnerInstanceId = `rnr_${deterministicUlid("gap003-runner", threadId)}`;
			await Effect.runPromise(
				brokerClient.hello({
					ticket: issueBrokerSessionTicket(brokerRuntime.ticketKey, 1, threadId, runnerInstanceId),
					threadId,
					runnerInstanceId,
				}),
			);
			const openedTab = await Effect.runPromise(
				brokerClient.call("browser.tabs", {
					threadId,
					callId: "open_gap003",
					action: "new",
					target: "isolated",
					url: "https://shop.example/checkout",
				}),
			);
			const tabId = (openedTab.result as { readonly structured: { readonly tab: string } })
				.structured.tab;

			const grantClaims: ProjectGrantClaims = {
				issuer: runtime.identity.hostId,
				projectId: "proj_01J9GAP0030000000000000001",
				hostId: runtime.identity.hostId,
				actorId: runtime.identity.principalId,
				threadId,
				homeEpoch: 1,
				seat: "owner",
				allowedOps: ["project_read", "memory_write"],
				audience: ["owner", runtime.identity.principalId],
			};

			const commerceKeyId = runtime.identity.commerceSigningKeyThumbprint;
			const activeOwnerSsp = ownerSsp;
			const activeRp = rp;

			const concurrentResults = await Promise.all(
				Array.from({ length: 6 }, async (_, idx) => {
					const base = toOwnedBytes(
						`"@method": POST\n"@authority": merchant-${idx}.example\n"@path": /checkout/${idx}\n"@signature-params": ("@method" "@authority" "@path");created=170000000${idx};nonce="gap-${idx}";alg="ecdsa-p256-sha256";keyid="${commerceKeyId}";tag="web-bot-auth"`,
					);
					const [sspRes, rpRes, validGrant, rogueGrant, quoteRes] = await Promise.all([
						activeOwnerSsp.call("commerce.identity.sign", {}, base),
						activeRp.call("commerce.identity.sign", {}, base),
						signProjectGrantToken(grantClaims, primaryPrivKey, {
							jwtAudience: `hudson:project:${grantClaims.projectId}`,
						}),
						signProjectGrantToken(grantClaims, commercePrivKey, {
							jwtAudience: `hudson:project:${grantClaims.projectId}`,
						}),
						Effect.runPromise(
							brokerClient.call("browser.pay", {
								threadId,
								tab: tabId,
								callId: `quote_gap003_${idx}`,
								phase: "quote",
							}),
						),
					]);
					return { idx, base, sspRes, rpRes, validGrant, rogueGrant, quoteRes };
				}),
			);

			for (const entry of concurrentResults) {
				expect(entry.sspRes.ok).toBe(true);
				expect(entry.rpRes.ok).toBe(true);
				if (!entry.sspRes.ok || !entry.rpRes.ok) continue;

				const sspSig = base64UrlDecode(
					String((entry.sspRes.result as { readonly signature: string }).signature),
				);
				const rpSig = base64UrlDecode(
					String((entry.rpRes.result as { readonly signature: string }).signature),
				);

				expect(runtime.identity.verifyCommerceEs256(entry.base, sspSig)).toBe(true);
				expect(runtime.identity.verifyCommerceEs256(entry.base, rpSig)).toBe(true);
				expect(
					p256Verify(runtime.identity.commerceSigningPublicJwk, entry.base, sspSig, "raw"),
				).toBe(true);
				expect(runtime.identity.verifyEs256(entry.base, sspSig)).toBe(false);
				expect(runtime.identity.verifyEs256(entry.base, rpSig)).toBe(false);
				expect(p256Verify(runtime.identity.signingPublicJwk, entry.base, sspSig, "raw")).toBe(
					false,
				);

				const verifiedGrant = await verifyProjectGrantToken(entry.validGrant, primaryPubKey, {
					expectedIssuer: runtime.identity.hostId,
					expectedAudience: `hudson:project:${grantClaims.projectId}`,
				});
				expect(verifiedGrant.projectId).toBe(grantClaims.projectId);

				await expect(
					verifyProjectGrantToken(entry.validGrant, commercePubKey, {
						expectedIssuer: runtime.identity.hostId,
						expectedAudience: `hudson:project:${grantClaims.projectId}`,
					}),
				).rejects.toThrow();

				await expect(
					verifyProjectGrantToken(entry.rogueGrant, primaryPubKey, {
						expectedIssuer: runtime.identity.hostId,
						expectedAudience: `hudson:project:${grantClaims.projectId}`,
					}),
				).rejects.toThrow();

				const jwtHeaderPayload = entry.validGrant.split(".").slice(0, 2).join(".");
				const oracleAttempt = await activeRp.call(
					"commerce.identity.sign",
					{},
					toOwnedBytes(jwtHeaderPayload),
				);
				expect(oracleAttempt).toMatchObject({ ok: false, error: { code: "invalid" } });

				expect((entry.quoteRes.result as { readonly state: string }).state).toBe("completed");
			}
		} finally {
			rp?.close();
			ownerSsp?.close();
			await Effect.runPromise(Scope.close(scope, Exit.void));
			rmSync(root, { recursive: true, force: true });
		}
	},
	{ timeout: 120_000 },
);

test(
	"GAP-006: tools.sock revokes thread tools tokens immediately when thread.move begins/completes",
	async () => {
		await using clean = new AsyncDisposableStack();
		await installDoubles(clean);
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

		const project = await startMissionProject(clean, endpoint.url.origin, 2);
		const [source, destination] = project.hosts;
		if (!source || !destination) throw new Error("Expected two hosts");

		const threadId = "thr_01J9GAP0060000000000000001";
		const image = `registry.example/hudson-tools@sha256:${"a".repeat(64)}`;
		await source.call("thread.create", {
			threadId,
			projectId,
			title: "Tools move revocation",
			inferenceProfileId: profileId,
			placement: {
				sandbox: { mode: "tools", provider: "docker", image: { kind: "oci", ref: image } },
			},
		});

		const { sandboxes } = (await source.call("environment.list")) as {
			readonly sandboxes: readonly { readonly sandboxId: string; readonly threadId: string }[];
		};
		const sandboxId = sandboxes.find((s) => s.threadId === threadId)?.sandboxId ?? "";
		expect(sandboxId.startsWith("sbx_")).toBe(true);

		await source.call("thread.submit", { threadId, text: "Initialize sandbox token" });
		const tokenPath = join(source.home, "threads", threadId, "tools.token");
		const token = await until(async () => {
			try {
				const raw = (await readFile(tokenPath, "utf8")).trim();
				return /^[a-f0-9]{64}$/u.test(raw) ? raw : undefined;
			} catch {
				return undefined;
			}
		}, 30_000);

		const tokenScratch = await mkdtemp(join(tmpdir(), "hh-gap006-tok-"));
		clean.defer(() => rm(tokenScratch, { recursive: true, force: true }));
		const tokenFile = join(tokenScratch, "valid.token");
		await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
		chmodSync(tokenFile, 0o600);

		const preMoveProc = Bun.spawn(
			[
				process.execPath,
				CLI_MAIN,
				"sandbox",
				"tools-proxy",
				threadId,
				"--sandbox",
				sandboxId,
				"serve",
				"--token-file",
				tokenFile,
			],
			{
				env: { PATH: process.env.PATH, HUDSON_HOME: source.home, LANG: "en_US.UTF-8" },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		try {
			const statBefore = await Effect.runPromise(
				Effect.scoped(
					connectSandboxProxy({
						transport: createStreamTransport({
							readable: preMoveProc.stdout,
							write: (bytes) => {
								preMoveProc.stdin.write(bytes);
								preMoveProc.stdin.flush();
							},
							close: () => {
								preMoveProc.stdin.end();
							},
						}),
						authToken: token,
						handshakeTimeout: "30 seconds",
					}).pipe(Effect.flatMap((client) => client.stat({ path: "." }))),
				),
			);
			expect(statBefore.kind).toBe("directory");
		} finally {
			preMoveProc.kill("SIGKILL");
			await preMoveProc.exited;
		}

		releaseTurn();
		await until(async () => {
			const { entries } = (await source.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as {
				readonly entries: readonly {
					readonly kind: string;
					readonly payload: Record<string, unknown>;
				}[];
			};
			return entries.some((e) => e.kind === "assistant" && e.payload.text) ? true : undefined;
		}, 30_000);

		const migrationId = Bun.randomUUIDv7();
		await source.call("thread.move", {
			threadId,
			toHostId: destination.hostId,
			migrationId,
		});
		const afterMoveImmediate = await connectRawToolsHeader(toolsSocketPath(source.home), {
			threadId,
			token,
			pin: sandboxId,
		});
		expect(["not_found", "unauthorized"]).toContain(afterMoveImmediate.code ?? "");

		await until(async () => {
			const status = await source.call("move.status", { migrationId }).catch(() => undefined);
			const row = (
				status?.migrations as { phase?: string; last_error?: string | null }[] | undefined
			)?.[0];
			if (row?.last_error) {
				throw new Error(`thread.move failed: ${JSON.stringify(row)}`);
			}
			return row?.phase === "complete" ? row : undefined;
		}, 60_000);

		const afterMoveRaw = await connectRawToolsHeader(toolsSocketPath(source.home), {
			threadId,
			token,
			pin: sandboxId,
		});
		expect(["not_found", "unauthorized"]).toContain(afterMoveRaw.code ?? "");

		const postMoveProc = Bun.spawn(
			[
				process.execPath,
				CLI_MAIN,
				"sandbox",
				"tools-proxy",
				threadId,
				"--sandbox",
				sandboxId,
				"serve",
				"--token-file",
				tokenFile,
			],
			{
				env: { PATH: process.env.PATH, HUDSON_HOME: source.home, LANG: "en_US.UTF-8" },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		try {
			const postMoveErr = await Effect.runPromise(
				Effect.scoped(
					connectSandboxProxy({
						transport: createStreamTransport({
							readable: postMoveProc.stdout,
							write: (bytes) => {
								postMoveProc.stdin.write(bytes);
								postMoveProc.stdin.flush();
							},
							close: () => {
								postMoveProc.stdin.end();
							},
						}),
						authToken: token,
						handshakeTimeout: "15 seconds",
					}).pipe(Effect.flatMap((client) => client.stat({ path: "." }))),
				),
			).catch((err: unknown) => err);
			expect(postMoveErr).toBeInstanceOf(Error);
		} finally {
			postMoveProc.kill("SIGKILL");
			await postMoveProc.exited;
		}
	},
	{ timeout: 120_000 },
);

test(
	"GAP-008: separate OS runner process calling secrets.resolveForCommand over broker.sock is denied with host_call_only",
	async () => {
		const secretValue = "GAP008_TOP_SECRET_COMMAND_CREDENTIAL";
		const { endpoint } = startResponses(() => "Ready.");
		const host = await startHost(endpoint.url.origin);
		try {
			const stored = (await host.call("capability.secret.set", {
				name: "gap008_api_secret",
				value: secretValue,
			})) as { readonly handle: string };
			expect(typeof stored.handle).toBe("string");

			const threadId = "thr_01J9GAP0080000000000000001";
			await host.call("thread.create", {
				threadId,
				title: "GAP-008 Multi-process Runner Denial",
				inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
			});
			await host.call("thread.submit", { threadId, text: "Start runner" });

			const ticket = await until(async () => {
				const issued = await host.brokerTicket(threadId);
				return issued.allowed ? issued : undefined;
			}, 30_000);
			if (!ticket.ticket || !ticket.runnerInstanceId) {
				throw new Error("Expected runner broker ticket");
			}

			const probeScript = `
import { connectBrokerUnix } from "${new URL("../../packages/broker/src/index.ts", import.meta.url).pathname}";
import * as Effect from "effect/Effect";

const sock = process.env.BROKER_SOCK ?? "";
const ticket = process.env.RUNNER_TICKET ?? "";
const threadId = process.env.THREAD_ID ?? "";
const runnerInstanceId = process.env.RUNNER_ID ?? "";
const secretName = process.env.SECRET_NAME ?? "";

const out = await Effect.runPromise(
	Effect.scoped(
		Effect.gen(function* () {
			const client = yield* connectBrokerUnix(sock);
			yield* client.hello({
				ticket,
				threadId,
				runnerInstanceId,
				placementEpoch: 1,
			});
			const handleReply = yield* client.call("secrets.handleForName", { name: secretName });
			const handle = (handleReply.result as { readonly handle: string }).handle;
			const resolveOutcome = yield* Effect.result(
				client.call("secrets.resolveForCommand", { handle }),
			);
			return {
				handle,
				resolveOutcome:
					resolveOutcome._tag === "Failure"
						? {
								failed: true,
								code: resolveOutcome.failure.code,
								detail: resolveOutcome.failure.detail ?? null,
							}
						: { failed: false },
			};
		}),
	),
);
process.stdout.write(JSON.stringify(out));
`;

			const child = Bun.spawn([process.execPath, "-e", probeScript], {
				cwd: process.cwd(),
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					BROKER_SOCK: join(host.home, "broker.sock"),
					RUNNER_TICKET: ticket.ticket,
					THREAD_ID: threadId,
					RUNNER_ID: ticket.runnerInstanceId,
					SECRET_NAME: "gap008_api_secret",
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exitCode, stderr).toBe(0);
			expect(stdout).not.toContain(secretValue);
			expect(stderr).not.toContain(secretValue);

			const parsed = JSON.parse(stdout) as {
				readonly handle: string;
				readonly resolveOutcome: {
					readonly failed: boolean;
					readonly code?: string;
					readonly detail?: { readonly reason?: string } | null;
				};
			};
			expect(parsed.handle).toBe(stored.handle);
			expect(parsed.resolveOutcome).toMatchObject({
				failed: true,
				code: "denied",
				detail: { reason: "host_call_only" },
			});
		} finally {
			await host.stop();
			endpoint.stop(true);
		}
	},
	{ timeout: 120_000 },
);

test(
	"GAP-010: browser_pay rejects non-safe-int fact.total (12.5 / NaN) and checkQuoteDrift rejects omitted or mismatched merchant",
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "hh-gap010-"));
		try {
			const clickCalls: Readonly<Record<string, unknown>>[] = [];
			let currentMerchant: string | null = "Northwind";
			let currentGuardFact: Record<string, unknown> = {
				kind: "checkout",
				merchant: "Northwind",
				total: 12.5,
				currency: "USD",
			};
			let currentResumeToken = "tok_gap010_1";
			let evalCount = 0;
			let flipMerchantOnSecondEval = false;

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const sidecar = makeInMemorySidecarDriver({
							onToolCall: (tool, _tabId, args) => {
								if (tool === "eval") {
									evalCount += 1;
									const merchant =
										flipMerchantOnSecondEval && evalCount % 2 === 0 ? null : currentMerchant;
									const page = {
										origin: "https://shop.example",
										href: "https://shop.example/checkout",
										lang: "en-US",
										merchant,
										total: "$49.99",
										currency: "USD",
										subtotal: "$49.99",
										shipping: null,
										tax: null,
										items: [{ id: "jacket", title: "Trail jacket", quantity: 1, price: "$49.99" }],
										cardForm: true,
										processor: "native",
										paymentFrames: 0,
										captcha: false,
										threeDs: false,
										savedCard: null,
										orderId: null,
										confirmation: null,
										declined: null,
										control: "#place-order",
									};
									return {
										output: {
											content: [{ type: "text", text: JSON.stringify(page) }],
											structuredContent: { value: page },
											isError: false,
										},
									};
								}
								if (tool === "click") {
									clickCalls.push(args);
									return {
										output: {
											structuredContent: {
												state: "guard",
												fact: currentGuardFact,
												resumeToken: currentResumeToken,
											},
											isError: false,
										},
									};
								}
								return undefined;
							},
						});

						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							brokerEpoch: 1,
							browser: { sidecar },
							commerce: {
								stripeLink: makeInMemoryStripeLinkWallet(),
								ownerRailOrderOverride: ["web_stripe_link_vcard"],
							},
						});
						const pair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pair.server);
						const client = yield* connectBrokerDuplex(pair.client);
						const threadId = `thr_${deterministicUlid("gap010-thread", "a")}`;
						const runnerInstanceId = `rnr_${deterministicUlid("gap010-runner", "a")}`;
						yield* client.hello({
							ticket: issueBrokerSessionTicket(runtime.ticketKey, 1, threadId, runnerInstanceId),
							threadId,
							runnerInstanceId,
						});
						const opened = yield* client.call("browser.tabs", {
							threadId,
							callId: "open_gap010",
							action: "new",
							target: "isolated",
							url: "https://shop.example/checkout",
						});
						const tabId = (opened.result as { readonly structured: { readonly tab: string } })
							.structured.tab;

						const floatTotalRes = yield* client.call("browser.pay", {
							threadId,
							tab: tabId,
							callId: "pay_float_total",
							phase: "submit",
							envelopeId: makePurchaseEnvelopeId(threadId, "float-total"),
							expectedCurrency: "USD",
							expectedMerchant: "Northwind",
						});
						expect(floatTotalRes.result).toMatchObject({
							state: "completed",
							structured: { status: "not_placed" },
						});

						currentGuardFact = {
							kind: "checkout",
							merchant: "Northwind",
							total: { minor: 12.5, currency: "USD" },
						};
						currentResumeToken = "tok_gap010_2";
						const floatNestedRes = yield* client.call("browser.pay", {
							threadId,
							tab: tabId,
							callId: "pay_float_nested",
							phase: "submit",
							envelopeId: makePurchaseEnvelopeId(threadId, "float-nested"),
							expectedTotalMinor: 4999,
							expectedCurrency: "USD",
							expectedMerchant: "Northwind",
						});
						expect(floatNestedRes.result).toMatchObject({
							state: "completed",
							structured: { status: "not_placed" },
						});

						currentGuardFact = {
							kind: "checkout",
							merchant: "Northwind",
							total: Number.NaN,
							currency: "USD",
						};
						currentResumeToken = "tok_gap010_3";
						const nanTotalRes = yield* client.call("browser.pay", {
							threadId,
							tab: tabId,
							callId: "pay_nan_total",
							phase: "submit",
							envelopeId: makePurchaseEnvelopeId(threadId, "nan-total"),
							expectedCurrency: "USD",
							expectedMerchant: "Northwind",
						});
						expect(nanTotalRes.result).toMatchObject({
							state: "completed",
							structured: { status: "not_placed" },
						});

						expect(clickCalls).toHaveLength(3);
						for (const args of clickCalls) {
							expect(args.resumeToken).toBeUndefined();
						}

						currentMerchant = null;
						const omittedMerchantRes = yield* client.call("browser.pay", {
							threadId,
							tab: tabId,
							callId: "pay_omitted_merchant",
							phase: "submit",
							envelopeId: makePurchaseEnvelopeId(threadId, "omitted-merchant"),
							expectedTotalMinor: 4999,
							expectedCurrency: "USD",
							expectedMerchant: "Northwind",
						});
						expect(omittedMerchantRes.result).toMatchObject({
							state: "completed",
							structured: {
								status: "quote_changed",
								previous: { merchant: "Northwind", totalMinor: 4999, currency: "USD" },
							},
						});
						expect(clickCalls).toHaveLength(3);

						currentMerchant = "Northwind";
						evalCount = 0;
						flipMerchantOnSecondEval = true;
						const midFillOmittedMerchantRes = yield* client.call("browser.pay", {
							threadId,
							tab: tabId,
							callId: "pay_midfill_omitted_merchant",
							phase: "submit",
							envelopeId: makePurchaseEnvelopeId(threadId, "midfill-omitted-merchant"),
							expectedTotalMinor: 4999,
							expectedCurrency: "USD",
							expectedMerchant: "Northwind",
						});
						expect(midFillOmittedMerchantRes.result).toMatchObject({
							state: "completed",
							structured: {
								status: "quote_changed",
								previous: { merchant: "Northwind", totalMinor: 4999, currency: "USD" },
							},
						});
						expect(clickCalls).toHaveLength(3);
					}),
				),
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

test(
	"GAP-013: workspace.restore surfaces locked git update-ref as unavailable, and sandbox-tools + host-lifecycle enforce O_NOFOLLOW/O_APPEND symlink refusals",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "hh-gap013-"));
		const scope = await Effect.runPromise(Scope.make());
		let runtime:
			| Awaited<ReturnType<Effect.Success<typeof startDaemonRuntime>["shutdown"]>>
			| undefined;
		let closeLink: (() => Promise<void>) | undefined;
		try {
			const daemonHome = join(root, "daemon-home");
			const identity = { bootId: "", processStart: "" };
			const started = await Effect.runPromise(
				startDaemonRuntime({
					homePath: daemonHome,
					version: "1.0.0",
					reconcileIntervalMs: 60_000,
					diskPressureIntervalMs: 60_000,
					deliveryPollIntervalMs: 60_000,
					schedulerIntervalMs: 60_000,
					autoSpawnRunners: false,
					spawner: () =>
						Effect.succeed({
							pid: process.pid,
							bootId: identity.bootId,
							processStart: identity.processStart,
							exited: new Promise<number>(() => {}),
							stderrTail: () => "",
							kill: () => {},
							isAlive: () => true,
						}),
				}).pipe(Scope.provide(scope)),
			);
			identity.bootId = started.identity.bootId;
			identity.processStart = started.identity.processStart;
			const owner = openOwnerSocket({
				ownerSock: started.discovery.ownerSock,
				ownerToken: started.discovery.ownerToken ?? "",
			});

			const threadId = Effect.runSync(mintPrefixedId("thr_"));
			const created = await owner("thread.create", {
				threadId,
				title: "GAP-013 Restore Ref Lock",
			});
			const threadDir = (created.thread as { readonly directory_path: string }).directory_path;
			const spawned = await Effect.runPromise(
				started.runners
					.spawnRunner({
						threadId,
						mode: "work",
						placementEpoch: 1,
						directoryPath: threadDir,
					})
					.pipe(Scope.provide(scope)),
			);
			const link = await Effect.runPromise(
				Effect.gen(function* () {
					const port = yield* connectUnixSocketPort(started.layout.runnerSock);
					return yield* createRunnerLink({
						port,
						onRequest: () => Effect.succeed({ result: { ok: true } }),
					});
				}).pipe(Scope.provide(scope)),
			);
			closeLink = () => Effect.runPromise(link.close.pipe(Scope.provide(scope)));
			await Effect.runPromise(
				link.call("runner.hello", {
					rp: [RP_PROTOCOL_VERSION],
					runnerInstanceId: spawned.record.runner_instance_id,
					threadId,
					secret: spawned.secret,
					pid: spawned.record.pid,
					bootId: spawned.record.boot_id,
					processStart: spawned.record.process_start,
					writerEpoch: spawned.record.writer_epoch,
					placementEpoch: spawned.record.placement_epoch,
					mode: "work",
				}),
			);

			const targetFile = join(threadDir, "tracked.txt");
			writeFileSync(targetFile, "v1\n");
			const cp1 = (
				(await Effect.runPromise(
					link
						.call("workspace.checkpoint", {
							requestId: mintUuidv7Sync(),
							bindingId: "bind_lock",
							conversationId: 1,
							kind: "pre_run",
						})
						.pipe(Effect.map((r) => r.header)),
				)) as { readonly result: { readonly commit: string } }
			).result;

			writeFileSync(targetFile, "v2\n");
			const shadowRefDir = join(
				started.layout.home,
				"workspaces",
				threadId,
				"shadow.git",
				"refs",
				"hudson",
				"checkpoints",
			);
			mkdirSync(shadowRefDir, { recursive: true });
			const refLockPath = join(shadowRefDir, "latest.lock");
			writeFileSync(refLockPath, "locked");

			const lockedRestoreExit = await Effect.runPromise(
				Effect.exit(
					link.call("workspace.restore", {
						requestId: mintUuidv7Sync(),
						bindingId: "bind_lock",
						conversationId: 1,
						target: cp1.commit,
						overrideUserEdits: ["tracked.txt"],
					}),
				),
			);
			expect(Exit.isFailure(lockedRestoreExit)).toBe(true);
			if (Exit.isFailure(lockedRestoreExit)) {
				const fault = Cause.squash(lockedRestoreExit.cause) as RpFaultError;
				expect(fault.data).toMatchObject({ code: "unavailable" });
				expect(String(fault.data?.message ?? fault.message)).toContain(
					"Failed to update checkpoint ref",
				);
			}

			unlinkSync(refLockPath);
			const unlockedRestore = (
				(await Effect.runPromise(
					link
						.call("workspace.restore", {
							requestId: mintUuidv7Sync(),
							bindingId: "bind_lock",
							conversationId: 1,
							target: cp1.commit,
							overrideUserEdits: ["tracked.txt"],
						})
						.pipe(Effect.map((r) => r.header)),
				)) as { readonly result: { readonly restored: readonly string[] } }
			).result;
			expect(unlockedRestore.restored).toEqual(["tracked.txt"]);
			expect(readFileSync(targetFile, "utf8")).toBe("v1\n");

			await closeLink();
			closeLink = undefined;
			await Effect.runPromise(started.shutdown("stop"));

			const sbxWorkspace = join(root, "sbx-workspace");
			const sbxOutside = join(root, "sbx-outside");
			const sbxHome = join(root, "sbx-home");
			mkdirSync(sbxWorkspace, { recursive: true });
			mkdirSync(sbxOutside, { recursive: true });
			mkdirSync(sbxHome, { recursive: true });

			const appendFile = join(sbxWorkspace, "append.txt");
			writeFileSync(appendFile, "hello ");
			const outsideTarget = join(sbxOutside, "outside.txt");
			writeFileSync(outsideTarget, "INTACT");
			symlinkSync(appendFile, join(sbxWorkspace, "sym-in.txt"));
			symlinkSync(outsideTarget, join(sbxWorkspace, "sym-out.txt"));

			const token = "c".repeat(64);
			const proxyProc = Bun.spawn(
				[process.execPath, CLI_MAIN, "sandbox", "tools-proxy", "serve", "--token-stdin"],
				{
					cwd: sbxWorkspace,
					env: { PATH: process.env.PATH, HUDSON_HOME: sbxHome, LANG: "en_US.UTF-8" },
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			proxyProc.stdin.write(`${JSON.stringify({ token })}\n`);
			proxyProc.stdin.flush();
			try {
				await Effect.runPromise(
					Effect.scoped(
						connectSandboxProxy({
							transport: createStreamTransport({
								readable: proxyProc.stdout,
								write: (bytes) => {
									proxyProc.stdin.write(bytes);
									proxyProc.stdin.flush();
								},
								close: () => {
									proxyProc.stdin.end();
								},
							}),
							authToken: token,
							handshakeTimeout: "30 seconds",
						}).pipe(
							Effect.flatMap((client) =>
								Effect.gen(function* () {
									const appended = yield* client.writeFile(
										{ path: "append.txt", truncate: false, offset: 6 },
										new TextEncoder().encode("world"),
									);
									expect(appended.size).toBe(11);
									expect(readFileSync(appendFile, "utf8")).toBe("hello world");

									const symInWrite = yield* Effect.exit(
										client.writeFile(
											{ path: "sym-in.txt", truncate: false, offset: 0 },
											new TextEncoder().encode("pwned"),
										),
									);
									expect(Exit.isFailure(symInWrite)).toBe(true);
									expect(readFileSync(appendFile, "utf8")).toBe("hello world");

									const symOutWrite = yield* Effect.exit(
										client.writeFile(
											{ path: "sym-out.txt", truncate: false, create: false },
											new TextEncoder().encode("pwned"),
										),
									);
									expect(Exit.isFailure(symOutWrite)).toBe(true);
									expect(readFileSync(outsideTarget, "utf8")).toBe("INTACT");
								}),
							),
						),
					),
				);
			} finally {
				proxyProc.kill();
				await proxyProc.exited;
			}

			const svcUserHome = join(root, "svc-user-home");
			const svcHudsonHome = join(root, "svc-hudson-home");
			const svcLogsDir = join(svcHudsonHome, "logs");
			mkdirSync(svcUserHome, { recursive: true, mode: 0o700 });
			mkdirSync(svcLogsDir, { recursive: true, mode: 0o700 });
			const victimLog = join(root, "victim-daemon.out.log");
			writeFileSync(victimLog, "UNTOUCHED\n");
			await symlink(victimLog, join(svcLogsDir, "daemon.out.log"));

			const svcStart = spawnSync(process.execPath, [CLI_MAIN, "service", "start", "--json"], {
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: svcUserHome,
					HUDSON_HOME: svcHudsonHome,
					LANG: "en_US.UTF-8",
				},
				encoding: "utf8",
			});
			try {
				expect(svcStart.status).not.toBe(0);
				expect(readFileSync(victimLog, "utf8")).toBe("UNTOUCHED\n");
			} finally {
				const daemonJson = join(svcHudsonHome, "daemon.json");
				if (existsSync(daemonJson)) {
					try {
						const parsed = JSON.parse(readFileSync(daemonJson, "utf8")) as {
							readonly pid?: unknown;
						};
						if (typeof parsed.pid === "number" && parsed.pid > 0) {
							killProcessGroup(parsed.pid, "SIGKILL");
						}
					} catch {}
				}
			}
		} finally {
			if (closeLink) await closeLink().catch(() => undefined);
			if (runtime) await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
			else await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
			rmSync(root, { recursive: true, force: true });
		}
	},
	{ timeout: 120_000 },
);

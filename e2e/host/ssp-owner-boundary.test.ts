import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dialLanSsp, makeSspSession } from "@hudson/client";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host";
import { decodeEnvelope } from "@hudson/protocol/codec";
import { base64UrlEncode, p256Keygen, x25519Keygen } from "@hudson/protocol/crypto";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import {
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	sspMethodTable,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import { IdentityFactoryLive, mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { createAccount, principalId } from "../edge/admin.ts";
import { hudson, startDaemon } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

type SspCallResult =
	| { readonly ok: true; readonly result: unknown }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

interface RawSspClient {
	readonly call: (method: string, params?: Record<string, unknown>) => Promise<SspCallResult>;
	readonly close: () => void;
}

const AUDITED_MEMBER_ALLOWLIST = new Set<string>([
	"host.identity",
	"host.status",
	"harness.list",
	"commerce.identity.get",
	"thread.list",
	"directory.page",
	"thread.get",
	"thread.search",
	"thread.timers.list",
	"workspace.read",
	"workspace.search",
	"blob.get",
	"interaction.list",
	"log.entries",
	"push.vapid",
	"rtc.offer",
	"rtc.candidate",
	"rtc.cancel",
	"thread.submit",
	"thread.create",
]);

const EXTRA_REGISTERED_METHODS: readonly string[] = [
	"host.halt",
	"host.identity",
	"host.status",
	"host.storage",
	"host.power",
	"host.env.refresh",
	"host.removal.inspect",
	"host.removal.prepare",
	"host.resolveDependent",
	"thread.followUp",
	"thread.setInference",
	"thread.send",
	"thread.resume",
	"thread.unarchive",
	"thread.queue.withdraw",
];

function connectRawSsp(
	clean: AsyncDisposableStack,
	socketPath: string,
	authToken: string,
): Promise<RawSspClient> {
	return new Promise((resolveClient, rejectClient) => {
		const decoder = new FrameDecoder(sspSessionDefaults.limits.message);
		const socket: Socket = connect(socketPath);
		let nextCallId = 1;
		let closed = false;
		const pendingCalls = new Map<number, (res: SspCallResult) => void>();

		const closeSocket = () => {
			if (closed) return;
			closed = true;
			for (const cb of pendingCalls.values()) {
				cb({ ok: false, error: { code: "unavailable", message: "Socket closed" } });
			}
			pendingCalls.clear();
			socket.destroy();
		};
		clean.defer(closeSocket);

		socket.on("error", (error) => {
			if (!closed) rejectClient(error);
		});
		socket.on("close", () => {
			closed = true;
			for (const cb of pendingCalls.values()) {
				cb({ ok: false, error: { code: "unavailable", message: "Socket closed" } });
			}
			pendingCalls.clear();
		});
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
						call: (method, params = {}) =>
							new Promise((resolveCall) => {
								const id = nextCallId++;
								pendingCalls.set(id, resolveCall);
								socket.write(
									encodeFramedEnvelope({
										t: "call",
										id,
										method,
										params,
										requestId: Effect.runSync(mintUuidv7),
									}),
								);
							}),
						close: closeSocket,
					});
					return;
				}
				if (hdr.t === "res" && typeof hdr.id === "number") {
					const cb = pendingCalls.get(hdr.id);
					if (cb) {
						pendingCalls.delete(hdr.id);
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

async function startIsolatedRuntime(clean: AsyncDisposableStack) {
	const home = mkdtempSync(join(tmpdir(), "hh-ssp-boundary-"));
	chmodSync(home, 0o700);
	clean.defer(() => {
		rmSync(home, { recursive: true, force: true });
	});
	const scope = Effect.runSync(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const runtime = await Effect.runPromise(
		startDaemonRuntime({
			homePath: home,
			version: "1.0.0",
			autoSpawnRunners: false,
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
		}).pipe(Effect.provide(IdentityFactoryLive), Scope.provide(scope)),
	);
	const discovery = JSON.parse(readFileSync(runtime.layout.daemonJson, "utf8")) as {
		readonly daemonSock: string;
		readonly ownerSock: string;
		readonly token: string;
		readonly ownerToken: string;
	};
	const daemon = await connectRawSsp(clean, discovery.daemonSock, discovery.token);
	const owner = await connectRawSsp(clean, discovery.ownerSock, discovery.ownerToken);
	return { home, runtime, daemon, owner };
}

describe("Plan 012: SSP default-deny ownerOnly boundary", () => {
	test("daemon.sock denies privileged RPCs with forbidden while allowlisted reads and owner.sock mutations succeed", async () => {
		await using clean = new AsyncDisposableStack();
		const { runtime, daemon, owner } = await startIsolatedRuntime(clean);

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const created = await owner.call("thread.create", {
			threadId,
			title: "Boundary Thread",
		});
		expect(created.ok).toBe(true);
		const threadDir = String(
			(created as { ok: true; result: { thread: { directory_path: string } } }).result.thread
				.directory_path,
		);
		mkdirSync(join(threadDir, "workspace"), { recursive: true, mode: 0o700 });
		writeFileSync(join(threadDir, "workspace", "notes.txt"), "member-readable-note\n");

		const privilegedCases: readonly (readonly [string, Record<string, unknown>])[] = [
			[
				"interaction.answer",
				{
					threadId,
					interactionId: "int_01",
					revision: 1,
					resolution: { kind: "approval", decision: "allow_always" },
				},
			],
			["interaction.secrets.put", { interactionId: "int_01", handles: ["sec_01"] }],
			["host.settings.set", { settings: { sandboxRequired: false } }],
			["payments.preferences.set", { railOrder: ["card"] }],
			["events.source.create", { target: { kind: "account", id: "acct_1" }, provider: "github" }],
			[
				"events.source.update",
				{ target: { kind: "account", id: "acct_1" }, sourceId: "src_1", state: "paused" },
			],
			["events.source.remove", { target: { kind: "account", id: "acct_1" }, sourceId: "src_1" }],
			["events.source.rotate", { target: { kind: "account", id: "acct_1" }, sourceId: "src_1" }],
			["events.rule.put", { target: { kind: "account", id: "acct_1" }, rule: {} }],
			["events.rule.remove", { target: { kind: "account", id: "acct_1" }, ruleId: "rl_1" }],
			["events.policy.set", { target: { kind: "account", id: "acct_1" }, set: {} }],
			["channel.binding.create", { platform: "slack" }],
			["channel.binding.update", { bindingId: "bnd_1" }],
			["channel.binding.remove", { bindingId: "bnd_1" }],
			["channel.identity.approve", { bindingId: "bnd_1", identityId: "id_1" }],
			["channel.identity.remove", { bindingId: "bnd_1", identityId: "id_1" }],
			["channel.route.put", { bindingId: "bnd_1", route: {} }],
			["channel.route.remove", { bindingId: "bnd_1", routeId: "rt_1" }],
			["host.halt", {}],
			["host.pause", {}],
			["host.drain", {}],
			["host.resume", {}],
			["host.removal.prepare", {}],
			["host.remove", { dryRun: true }],
			["thread.delete", { threadId }],
			["thread.import", { archivePath: "/tmp/nonexistent" }],
			["secrets.list", {}],
			["browser.pair.list", {}],
			[
				"device.call",
				{
					method: "computer.status",
					params: {},
					threadId,
					callId: "call_1",
					deadlineMs: Date.now() + 5_000,
				},
			],
			["terminal.open", { threadId, cols: 80, rows: 24 }],
			["commerce.identity.sign", { signatureInput: "x" }],
			["container.create", {}],
			["sandbox.resume", {}],
			["audit.query", {}],
			["policy.settings.put", {}],
			["preauth.set", {}],
			["fs.list", { path: "/" }],
			["schedule.create", { scheduleId: "sch_1", threadId, spec: { in: 1 }, payload: {} }],
		];

		for (const [method, params] of privilegedCases) {
			const denied = await daemon.call(method, params);
			expect(denied, `expected ${method} to be denied on daemon.sock`).toMatchObject({
				ok: false,
				error: { code: "forbidden", message: "The local owner is required." },
			});
		}

		for (const [method, params] of [
			["host.identity", {}],
			["host.status", {}],
			["harness.list", {}],
			["commerce.identity.get", {}],
			["thread.list", {}],
			["directory.page", { hostId: runtime.identity.hostId }],
			["interaction.list", { threadId }],
		] as const) {
			const res = await daemon.call(method, params);
			expect(res.ok, `expected ${method} to succeed on daemon.sock`).toBe(true);
		}

		const wsRead = await daemon.call("workspace.read", { threadId, path: "notes.txt" });
		expect(wsRead.ok).toBe(true);
		const wsSearch = await daemon.call("workspace.search", { threadId, query: "notes" });
		expect(wsSearch.ok).toBe(true);
		if (wsRead.ok) {
			const hash = (wsRead.result as { readonly blob: { readonly hash: string } }).blob.hash;
			const blobRes = await daemon.call("blob.get", { hash });
			expect(blobRes.ok).toBe(true);
		}

		expect(
			(await owner.call("host.settings.set", { settings: { name: "Boundary Host" } })).ok,
		).toBe(true);
		expect((await owner.call("payments.preferences.set", { railOrder: null })).ok).toBe(true);
		expect(
			(await owner.call("interaction.secrets.put", { interactionId: "int_01", handles: ["h_1"] }))
				.ok,
		).toBe(true);
		expect((await owner.call("host.pause", {})).ok).toBe(true);
		expect((await owner.call("host.resume", {})).ok).toBe(true);
		expect((await owner.call("thread.delete", { threadId })).ok).toBe(true);
	}, 30_000);

	test("exhaustive sspMethodTable and extra handlers enforce default-deny on daemon.sock before param validation", async () => {
		await using clean = new AsyncDisposableStack();
		const { daemon } = await startIsolatedRuntime(clean);

		const forbiddenPrefixes = [
			"terminal.",
			"container.",
			"sandbox.",
			"audit.",
			"policy.",
			"preauth.",
			"schedule.",
			"events.source.",
			"events.rule.",
			"channel.binding.",
			"channel.identity.",
			"channel.route.",
		];
		const forbiddenExact = new Set([
			"interaction.answer",
			"interaction.secrets.put",
			"host.settings.set",
			"payments.preferences.set",
			"events.policy.set",
			"host.halt",
			"host.pause",
			"host.drain",
			"host.resume",
			"host.removal.prepare",
			"host.remove",
			"thread.delete",
			"thread.import",
			"secrets.list",
			"browser.pair.list",
			"device.call",
			"commerce.identity.sign",
			"fs.list",
			"workspace.list",
			"host.addresses",
		]);
		for (const method of AUDITED_MEMBER_ALLOWLIST) {
			expect(forbiddenExact.has(method)).toBe(false);
			expect(forbiddenPrefixes.some((prefix) => method.startsWith(prefix))).toBe(false);
		}

		const allMethods = new Set([...Object.keys(sspMethodTable), ...EXTRA_REGISTERED_METHODS]);
		for (const method of allMethods) {
			if (AUDITED_MEMBER_ALLOWLIST.has(method)) continue;
			const res = await daemon.call(method, {});
			expect(res, `expected ${method} to be default-denied on daemon.sock`).toMatchObject({
				ok: false,
				error: { code: "forbidden", message: "The local owner is required." },
			});
		}
	}, 60_000);

	test("paired role=member device over LAN Noise bridge reads allowlisted views and is denied privileged mutations", async () => {
		await using stack = new AsyncDisposableStack();
		const cp = await startControlPlane(stack);
		const owner = await createAccount(cp.origin);
		const home = await mkdtemp(join(tmpdir(), "hh-ssp-boundary-lan-"));
		stack.defer(() => rmSync(home, { recursive: true, force: true }));

		const invite = await owner.inviteHost();
		const [joined] = await Promise.all([
			hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
			invite.welcome(),
		]);
		expect(joined.code, joined.stderr).toBe(0);
		const config = JSON.parse(joined.stdout) as { hostId: string; hostPrincipalId: string };
		const logEntries = await owner.refreshLog();
		const hostBody = logEntries
			.map((entry) => (entry as unknown as { body: Record<string, unknown> }).body)
			.find((body) => body.principalId === config.hostPrincipalId) as { nx: string };
		const hostNx = new Uint8Array(Buffer.from(hostBody.nx, "base64url"));

		const memberDevice = {
			account: owner.account,
			principalId: principalId(),
			sig: p256Keygen(),
			kx: p256Keygen(),
			noise: x25519Keygen(),
		};
		const memberEntry = await owner.admit({
			principalId: memberDevice.principalId,
			kind: "device",
			role: "member",
			name: "Member Phone",
			sig: memberDevice.sig.jwk,
			kx: memberDevice.kx.jwk,
			nx: base64UrlEncode(memberDevice.noise.publicKey),
			capabilities: [],
			notAfter: null,
			via: "pairing",
		});
		const admitted = await owner.call("POST", `/v1/accounts/${owner.account}/log`, {
			entries: [memberEntry],
		});
		expect(admitted.ok).toBe(true);

		const daemon = await startDaemon(stack, home, {
			HUDSON_LAN_LISTEN: "127.0.0.1:0",
			HUDSON_RTC_ICE_SERVERS: "",
		});
		const lanUrl = daemon.discovery.lanAddresses?.[0];
		expect(lanUrl).toBeDefined();

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		await openOwnerSocket(daemon.discovery)("thread.create", {
			threadId,
			title: "Member LAN Visibility",
		});

		const scope = Effect.runSync(Scope.make());
		stack.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
		const memberSession = await Effect.runPromise(
			makeSspSession({
				hostId: config.hostId,
				candidates: Effect.succeed([
					{ carrier: "lan", address: lanUrl as string, hostId: config.hostId },
				]),
				dial: dialLanSsp({
					device: {
						account: owner.account,
						principalId: memberDevice.principalId,
						noise: memberDevice.noise,
					},
					hostNoiseKey: () => Effect.succeed(hostNx),
				}),
			}).pipe(Scope.provide(scope)),
		);

		const identity = (await Effect.runPromise(memberSession.read("host.identity", {}))) as {
			readonly hostId: string;
		};
		expect(identity.hostId).toBe(config.hostId);
		const threads = (await Effect.runPromise(memberSession.read("thread.list", {}))) as {
			readonly threads: readonly { readonly threadId: string }[];
		};
		expect(threads.threads.some((t) => t.threadId === threadId)).toBe(true);

		for (const [method, params] of [
			["host.settings.set", { settings: { sandboxRequired: false } }],
			[
				"interaction.answer",
				{
					threadId,
					interactionId: "int_lan_01",
					revision: 1,
					resolution: { kind: "approval", decision: "allow_always" },
				},
			],
			["host.halt", {}],
			["secrets.list", {}],
			["terminal.open", { threadId, cols: 80, rows: 24 }],
			[
				"thread.create",
				{
					title: "LAN Fly Escalation",
					placement: {
						sandbox: {
							provider: "fly",
							image: { kind: "oci", ref: `ghcr.io/example/probe@sha256:${"a".repeat(64)}` },
						},
					},
				},
			],
		] as const) {
			const isMutation =
				method === "host.halt" ||
				sspMethodTable[method as keyof typeof sspMethodTable]?.mutation === true;
			const exit = await Effect.runPromiseExit(
				isMutation
					? memberSession.mutate(method, params, Effect.runSync(mintUuidv7))
					: memberSession.read(method, params),
			);
			expect(Exit.isFailure(exit), `expected member LAN call ${method} to fail`).toBe(true);
			const err = Exit.findErrorOption(exit);
			expect(err._tag).toBe("Some");
			if (err._tag === "Some") {
				expect(String((err.value as { message?: unknown }).message)).toContain(
					"The local owner is required.",
				);
			}
		}
	}, 120_000);

	test("interaction.answer and events.source.create propagate principalId fallback", async () => {
		await using clean = new AsyncDisposableStack();
		const { runtime, daemon, owner } = await startIsolatedRuntime(clean);

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		expect((await owner.call("thread.create", { threadId, title: "Principal fallback" })).ok).toBe(
			true,
		);

		const deniedAnswer = await daemon.call("interaction.answer", {
			threadId,
			interactionId: "int_denied_01",
			revision: 1,
			resolution: { kind: "approval", decision: "allow_always" },
		});
		expect(deniedAnswer).toMatchObject({ ok: false, error: { code: "forbidden" } });
		const preauthsAfterDenied = await owner.call("preauth.list", {});
		expect(preauthsAfterDenied).toMatchObject({ ok: true, result: { preauths: [] } });

		const ownerInteractionId = Effect.runSync(mintPrefixedId("int_"));
		const ownerAnswer = await owner.call("interaction.answer", {
			threadId,
			interactionId: ownerInteractionId,
			revision: 1,
			resolution: { kind: "approval", decision: "allow_once" },
		});
		expect(ownerAnswer).toMatchObject({
			ok: true,
			result: {
				interaction: {
					id: ownerInteractionId,
					resolvedBy: runtime.identity.principalId,
				},
			},
		});

		const cp = await startControlPlane(clean);
		const accountOwner = await createAccount(cp.origin);
		const enrolledHome = await mkdtemp(join(tmpdir(), "hh-ssp-enrolled-"));
		clean.defer(() => rmSync(enrolledHome, { recursive: true, force: true }));
		const invite = await accountOwner.inviteHost();
		const [joined] = await Promise.all([
			hudson(enrolledHome, ["join", invite.link, "--assume-yes", "--json"]),
			invite.welcome(),
		]);
		expect(joined.code, joined.stderr).toBe(0);
		const joinedInfo = JSON.parse(joined.stdout) as { hostId: string; hostPrincipalId: string };

		const enrolledDaemon = await startDaemon(clean, enrolledHome);
		const enrolledOwnerCall = openOwnerSocket(enrolledDaemon.discovery);

		const createdSource = (await enrolledOwnerCall("events.source.create", {
			target: { kind: "account", id: accountOwner.account },
			provider: "github",
			config: {},
			consent: true,
		})) as { readonly sourceId: string };
		expect(createdSource.sourceId).toMatch(/^src_/u);
		const sourcesList = (await enrolledOwnerCall("events.sources.list", {
			target: { kind: "account", id: accountOwner.account },
		})) as {
			readonly sources: readonly { readonly sourceId: string; readonly createdBy: string }[];
		};
		const storedSource = sourcesList.sources.find((s) => s.sourceId === createdSource.sourceId);
		expect(storedSource?.createdBy).toBe(joinedInfo.hostPrincipalId);
		expect(storedSource?.createdBy).not.toBe("owner");
		await enrolledOwnerCall("events.source.remove", {
			target: { kind: "account", id: accountOwner.account },
			sourceId: createdSource.sourceId,
		});
	}, 120_000);

	test("thread.create on daemon.sock denies placement.{sandbox,host} and external harness escalation while allowing local default placement", async () => {
		await using clean = new AsyncDisposableStack();
		const { runtime, daemon, owner } = await startIsolatedRuntime(clean);

		expect(
			(await owner.call("sandbox.provider.set", { provider: "fly", key: "fo1_probe_owner_secret" }))
				.ok,
		).toBe(true);

		const deniedCases: readonly (readonly [string, Record<string, unknown>])[] = [
			[
				"thread.create",
				{
					title: "Member Fly Escalation",
					placement: {
						sandbox: {
							provider: "fly",
							image: { kind: "oci", ref: `ghcr.io/example/probe@sha256:${"a".repeat(64)}` },
						},
					},
				},
			],
			[
				"thread.create",
				{
					title: "Member Docker Escalation",
					placement: {
						sandbox: {
							provider: "docker",
							image: { kind: "oci", ref: `alpine@sha256:${"b".repeat(64)}` },
						},
					},
				},
			],
			["thread.create", { title: "Member Empty Sandbox", placement: { sandbox: {} } }],
			[
				"thread.create",
				{
					title: "Member Remote Host",
					placement: { host: "host_remote_111111111111111111111111" },
				},
			],
			["thread.create", { title: "Member Local Alias Host", placement: { host: "local" } }],
			["thread.create", { title: "Member Empty Host", placement: { host: "" } }],
			[
				"thread.create",
				{
					title: "Member Null Placement",
					placement: null as unknown as Record<string, unknown>,
				},
			],
			[
				"thread.create",
				{
					title: "Member Extra Placement Key",
					placement: { extra: true } as unknown as Record<string, unknown>,
				},
			],
			["thread.create", { title: "Member Codex", harness: "codex" }],
			["thread.create", { title: "Member Claude", harness: "claude" }],
			["thread.create", { title: "Member Harness Profile", harnessProfileId: "ext_prof_1" }],
			["harness.thread.create", { title: "Member Harness Endpoint", harness: "native" }],
		];

		for (const [method, params] of deniedCases) {
			const res = await daemon.call(method, params);
			expect(res, `expected ${method} (${String(params.title)}) to be denied`).toMatchObject({
				ok: false,
				error: { code: "forbidden", message: "The local owner is required." },
			});
		}

		const envsAfterDenial = await owner.call("environment.list", {});
		expect(envsAfterDenial).toMatchObject({ ok: true, result: { sandboxes: [] } });
		const threadsAfterDenial = await owner.call("thread.list", {});
		expect(threadsAfterDenial.ok).toBe(true);
		if (threadsAfterDenial.ok) {
			const list = (
				threadsAfterDenial.result as { readonly threads: readonly { title?: string }[] }
			).threads;
			expect(list.some((t) => t.title === "Member Fly Escalation")).toBe(false);
		}

		for (const params of [
			{ title: "Member Default" },
			{ title: "Member Empty Placement", placement: {} },
			{ title: "Member Local Host Placement", placement: { host: runtime.identity.hostId } },
			{ title: "Member Native Harness", harness: "native" },
		]) {
			const res = await daemon.call("thread.create", params);
			expect(res.ok, `expected ${params.title} to succeed on daemon.sock`).toBe(true);
		}

		const envsAfterAllowed = await owner.call("environment.list", {});
		expect(envsAfterAllowed).toMatchObject({ ok: true, result: { sandboxes: [] } });
	}, 30_000);

	test("blob.get on daemon.sock denies threadId/cmdId/conversationId runner bypass while allowing content-addressed hash reads", async () => {
		await using clean = new AsyncDisposableStack();
		const { daemon, owner } = await startIsolatedRuntime(clean);

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const created = await owner.call("thread.create", { threadId, title: "Blob Boundary" });
		expect(created.ok).toBe(true);
		const threadDir = String(
			(created as { ok: true; result: { thread: { directory_path: string } } }).result.thread
				.directory_path,
		);
		mkdirSync(join(threadDir, "workspace"), { recursive: true, mode: 0o700 });
		writeFileSync(join(threadDir, "workspace", "sample.txt"), "blob-boundary-check\n");

		const wsRead = await daemon.call("workspace.read", { threadId, path: "sample.txt" });
		expect(wsRead.ok).toBe(true);
		const hash = (wsRead as { ok: true; result: { readonly blob: { readonly hash: string } } })
			.result.blob.hash;
		expect((await daemon.call("blob.get", { hash })).ok).toBe(true);

		for (const params of [
			{ threadId },
			{ threadId, cmdId: "cmd_1" },
			{ cmdId: "cmd_1", conversationId: "conv_1" },
		]) {
			const denied = await daemon.call("blob.get", params);
			expect(denied).toMatchObject({
				ok: false,
				error: { code: "forbidden", message: "The local owner is required." },
			});
		}
	}, 30_000);

	test("thread.get on daemon.sock redacts directory_path and activeRunner secrets/process fields while owner.sock preserves them", async () => {
		await using clean = new AsyncDisposableStack();
		let marker = "";
		const { endpoint } = startResponses((request) => {
			const output = (request.input as { call_id?: string; output?: string }[]).findLast(
				(item) => item.call_id === "cmd-redact-1" && typeof item.output === "string",
			)?.output;
			if (output === undefined) {
				return [
					{
						name: "exec_command",
						id: "cmd-redact-1",
						args: {
							cmd: `touch ${marker}; sleep 2; echo redacted-done`,
							yield_time_ms: 30_000,
						},
					},
				];
			}
			return `Finished: ${output}`;
		});
		clean.defer(() => endpoint.stop(true));

		const host = await startHost(endpoint.url.origin);
		clean.defer(() => host.stop());
		marker = join(host.home, "runner-live.marker");

		const discovery = JSON.parse(readFileSync(join(host.home, "daemon.json"), "utf8")) as {
			readonly daemonSock: string;
			readonly token: string;
		};
		const daemon = await connectRawSsp(clean, discovery.daemonSock, discovery.token);

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		await host.call("thread.create", {
			threadId,
			title: "Thread Get Redaction",
			inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
		});

		const ownerIdleGet = (await host.call("thread.get", { threadId })) as {
			readonly thread: Record<string, unknown>;
			readonly activeRunner: Record<string, unknown> | null;
		};
		expect(typeof ownerIdleGet.thread.directory_path).toBe("string");

		const daemonIdleGet = await daemon.call("thread.get", { threadId });
		expect(daemonIdleGet.ok).toBe(true);
		if (daemonIdleGet.ok) {
			const result = daemonIdleGet.result as {
				readonly thread: Record<string, unknown>;
				readonly activeRunner: Record<string, unknown> | null;
			};
			expect(result.thread.directory_path).toBeUndefined();
			expect("directory_path" in result.thread).toBe(false);
			expect(result.thread.thread_id).toBe(threadId);
		}

		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", { threadId, text: "Run the live command." });

		const ownerLiveGet = await until(async () => {
			const state = (await host.call("thread.get", { threadId })) as {
				readonly thread: Record<string, unknown>;
				readonly activeRunner: Record<string, unknown> | null;
			};
			return state.activeRunner && typeof state.activeRunner.pid === "number" ? state : undefined;
		}, 30_000);
		expect(typeof ownerLiveGet.activeRunner?.secret_hash).toBe("string");
		expect(typeof ownerLiveGet.activeRunner?.pid).toBe("number");
		expect(typeof ownerLiveGet.activeRunner?.boot_id).toBe("string");
		expect(typeof ownerLiveGet.activeRunner?.process_start).toBe("string");

		const daemonLiveGet = await daemon.call("thread.get", { threadId });
		expect(daemonLiveGet.ok).toBe(true);
		if (daemonLiveGet.ok) {
			const result = daemonLiveGet.result as {
				readonly thread: Record<string, unknown>;
				readonly activeRunner: Record<string, unknown> | null;
			};
			expect("directory_path" in result.thread).toBe(false);
			expect(result.activeRunner).not.toBeNull();
			if (result.activeRunner) {
				expect(typeof result.activeRunner.state).toBe("string");
				expect("secret_hash" in result.activeRunner).toBe(false);
				expect("pid" in result.activeRunner).toBe(false);
				expect("boot_id" in result.activeRunner).toBe(false);
				expect("process_start" in result.activeRunner).toBe(false);
			}
		}

		const deniedRunnerBlob = await daemon.call("blob.get", {
			threadId,
			cmdId: "cmd-redact-1",
			conversationId: "active",
		});
		expect(deniedRunnerBlob).toMatchObject({
			ok: false,
			error: { code: "forbidden", message: "The local owner is required." },
		});
	}, 60_000);
});

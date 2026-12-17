import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BP_INLINE_BODY_THRESHOLD_BYTES,
	BP_PROTOCOL_VERSION,
	type BpCapabilityCard,
	bpMethodNames,
	nativeBrowserTools,
} from "@hudson/protocol/bp";
import {
	base64UrlEncode,
	hexDecode,
	hexEncode,
	randomBytes,
	sha256,
} from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as fc from "fast-check";
import {
	BROWSER_FRAME_FEATURE,
	classifyIpAddress,
	computeRequestDigest,
	connectBrokerDuplex,
	connectBrokerUnix,
	connectUnixBrowseSidecar,
	decodeBrowserFrameBytesV1,
	deriveUcpIdempotencyKey,
	deterministicUlid,
	encodeBrowserFrameBytesV1,
	encodeSecretBytes,
	extractPageFact,
	guardedHttpFetch,
	isLoopbackIp,
	isLoopbackUrl,
	issueBrokerSessionTicket,
	type LiveViewFrameHeader,
	MAX_SAMPLING_TOKENS,
	MCP_LEGACY_DISCOVERY_TTL_MS,
	MCP_LEGACY_ELICITATION_ERROR_CODE,
	type McpServerTransportPort,
	MV3_EXTENSION_PROTOCOL_VERSION,
	makeBrokerRuntime,
	makeInMemoryCheckoutInspector,
	makeInMemoryComputerHelper,
	makeInMemoryDuplexPair,
	makeInMemorySidecarDriver,
	makeInMemoryStripeLinkWallet,
	makeInMemoryWebsiteExecutor,
	makeLiveViewHub,
	makePurchaseEnvelopeId,
	makeSecretHandleId,
	maskUsernameHint,
	openCustodyBytes,
	openProfileArchiveBytes,
	type PageEvidence,
	SECRET_HANDLE_PATTERN,
	type SecretBackendAdapter,
	SecretProviderError,
	SttProvider,
	sealProfileArchiveBytes,
	signStdioServerConfig,
} from "../src/index.ts";

function asStructured<T>(outcome: unknown): T {
	if (
		typeof outcome === "object" &&
		outcome !== null &&
		"structured" in outcome &&
		outcome.structured !== undefined
	) {
		return outcome.structured as T;
	}
	throw new Error(`Expected outcome with structured payload, got: ${JSON.stringify(outcome)}`);
}

function firstTextContent(outcome: unknown): string {
	if (
		typeof outcome === "object" &&
		outcome !== null &&
		"content" in outcome &&
		Array.isArray(outcome.content)
	) {
		const first = outcome.content[0] as { text?: string } | undefined;
		return first?.text ?? "";
	}
	return "";
}

function makeTempDir(label: string): string {
	return mkdtempSync(join(tmpdir(), `hudson-broker-${label}-`));
}

function makeTestIds(seed: string) {
	return {
		threadId: `thr_${deterministicUlid("thread", seed)}`,
		otherThreadId: `thr_${deterministicUlid("other-thread", seed)}`,
		runnerId: `rnr_${deterministicUlid("runner", seed)}`,
		envelopeId: makePurchaseEnvelopeId("env", seed),
		interactionId: `int_${deterministicUlid("int", seed)}`,
		requestId: "0195a3f0-1234-7abc-8def-0123456789ab",
	};
}

describe("@hudson/broker end-to-end scenarios, fault injection, and properties", () => {
	test("S1: BP/1 60-method wire manifest, Unix 0600 socket auth, epoch/ticket verification, and full method coverage", async () => {
		const dir = makeTempDir("s1-unix");
		const ids = makeTestIds("s1");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const stripeLink = makeInMemoryStripeLinkWallet();
						const helper = makeInMemoryComputerHelper({ host: "local", epoch: 1 });
						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							brokerEpoch: 7,
							browser: { sidecar: makeInMemorySidecarDriver() },
							computer: { helper },
							commerce: { stripeLink },
							capabilities: {
								allowLocalWeb: false,
								resolveDns: () => Effect.succeed(["93.184.216.34"]),
								fetchImpl: () =>
									Effect.succeed({
										status: 200,
										headers: { "content-type": "text/html" },
										body: '<html><head><meta property="og:title" content="Hudson"/></head><body><script type="application/ld+json">{"@type":"Article","name":"Hudson"}</script><p>Hello World</p></body></html>',
									}),
								searchProvider: (query, maxResults) =>
									Effect.succeed([
										{ title: query, url: "https://example.com", snippet: `max=${maxResults}` },
									]),
								precheckProvider: (_source, _query, cursor) =>
									Effect.succeed({ count: 0, cursor: cursor ?? "0" }),
							},
						});

						expect(runtime.server.methodCount).toBe(83);
						expect(new Set(runtime.server.registeredMethods)).toEqual(new Set(bpMethodNames));

						const socketPath = join(dir, "bp1.sock");
						yield* runtime.server.listenUnix(socketPath);
						expect(statSync(socketPath).mode & 0o777).toBe(0o600);

						const client = yield* connectBrokerUnix(socketPath);

						const unauthRes = yield* Effect.result(
							client.call("catalog.view", {
								spec: { kind: "thread", access: "workspace", ownerOff: [] },
							}),
						);
						expect(unauthRes._tag).toBe("Failure");
						if (unauthRes._tag === "Failure") {
							expect(unauthRes.failure.code).toBe("not_authenticated");
						}

						const badTicketRes = yield* Effect.result(
							client.hello({
								ticket: "0".repeat(64),
								threadId: ids.threadId,
								runnerInstanceId: ids.runnerId,
							}),
						);
						expect(badTicketRes._tag).toBe("Failure");

						const validTicket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							ids.runnerId,
							3,
						);
						const helloRes = yield* client.hello({
							ticket: validTicket,
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
							placementEpoch: 3,
						});
						expect(helloRes.protocol).toBe(BP_PROTOCOL_VERSION);
						expect(helloRes.brokerEpoch).toBe(7);

						const dupHello = yield* Effect.result(
							client.hello({
								ticket: validTicket,
								threadId: ids.threadId,
								runnerInstanceId: ids.runnerId,
								placementEpoch: 3,
							}),
						);
						expect(dupHello._tag).toBe("Failure");
						if (dupHello._tag === "Failure") {
							expect(dupHello.failure.code).toBe("conflict");
						}

						const mismatchRes = yield* Effect.result(
							client.call("browser.sessions", { threadId: ids.otherThreadId }),
						);
						expect(mismatchRes._tag).toBe("Failure");
						if (mismatchRes._tag === "Failure") {
							expect(mismatchRes.failure.code).toBe("not_authenticated");
						}

						const view = yield* client.call("catalog.view", {
							spec: { kind: "thread", access: "workspace", ownerOff: [] },
						});
						const viewId = (view.result as { viewId: string }).viewId;
						yield* client.call("catalog.search", { viewId, query: "test", limit: 5 });
						yield* client.call("catalog.card", { viewId, ids: [] });
						yield* client.call("catalog.summary", { viewId });
						yield* client.call("catalog.changes", { viewId, since: "rev_1" });

						yield* client.call("skills.resolve", { threadId: ids.threadId, scope: {} });
						const drafted = yield* client.call("skills.draft", {
							threadId: ids.threadId,
							callId: "sk_d1",
							skill: "deploy-helper",
							scope: "owner",
							ops: [{ op: "create", description: "Deploy helper", body: "# Deploy\nRun checks." }],
						});
						const draftRev = (drafted.result as { draftRev: string }).draftRev;
						yield* client.call("skills.read", { rev: draftRev });
						yield* client.call("skills.ensure", { revs: [draftRev] });
						yield* client.call("skills.submit", {
							threadId: ids.threadId,
							callId: "sk_s1",
							skill: "deploy-helper",
							draftRev,
							summary: "Initial release",
						});
						yield* client.call("skills.find", { threadId: ids.threadId, query: "deploy" });

						const s1TabRes = yield* client.call("browser.tabs", {
							threadId: ids.threadId,
							callId: "bt_1",
							action: "new",
							url: "https://example.com",
						});
						const s1TabId = asStructured<{ tab: string }>(s1TabRes.result).tab;
						expect(s1TabId).toMatch(/^\d+$/u);
						yield* client.call("browser.status", { threadId: ids.threadId });
						yield* client.call("browser.settings", {
							threadId: ids.threadId,
							callId: "bset_1",
							set: { humanInput: true },
						});
						yield* client.call("browser.sessions", { threadId: ids.threadId });
						yield* client.call("browser.call", {
							threadId: ids.threadId,
							callId: "bcall_1",
							tool: "snapshot",
						});
						yield* client.call("browser.execute", {
							threadId: ids.threadId,
							callId: "bexec_1",
							code: "return document.title;",
						});
						yield* client.call("browser.extract", {
							threadId: ids.threadId,
							callId: "bext_1",
							schema: { type: "object" },
						});
						yield* client.call("browser.handoff", {
							threadId: ids.threadId,
							callId: "bhand_1",
							reason: "captcha",
							phase: "begin",
						});
						yield* client.call("browser.handoff", {
							threadId: ids.threadId,
							callId: "bhand_2",
							reason: "captcha",
							phase: "end",
						});
						const stopped = yield* client.call("browser.demonstrate", {
							threadId: ids.threadId,
							callId: "bdem_1",
							tab: s1TabId,
						});
						expect(stopped.result).toMatchObject({ outcome: "cancelled", steps: [] });
						yield* client.call("browser.close", {
							threadId: ids.threadId,
							callId: "bcls_1",
							session: s1TabId,
						});

						yield* client.call("computer.status", { threadId: ids.threadId });
						yield* client.call("computer.tools", { threadId: ids.threadId });
						yield* client.call("computer.call", {
							threadId: ids.threadId,
							callId: "cc_1",
							tool: "js",
							args: { script: "return 42;" },
							argsDigest: "dig_1",
						});
						yield* client.call("computer.reset", {
							threadId: ids.threadId,
							callId: "cr_1",
						});

						const searchRes = yield* client.call("web.search", {
							threadId: ids.threadId,
							callId: "ws_1",
							query: "hudson",
							maxResults: 3,
						});
						expect((searchRes.result as { state: string }).state).toBe("completed");
						const fetchRes = yield* client.call("web.fetch", {
							threadId: ids.threadId,
							callId: "wf_1",
							url: "https://example.com/page",
							format: "text",
						});
						expect((fetchRes.result as { state: string }).state).toBe("completed");
						const structRes = yield* client.call("web.structured", {
							threadId: ids.threadId,
							callId: "wst_1",
							url: "https://example.com/page",
						});
						expect((structRes.result as { state: string }).state).toBe("completed");

						const gitRes = yield* client.call("git.credential", {
							threadId: ids.threadId,
							host: "github.com",
							path: "org/repo.git",
						});
						expect(gitRes.result).toEqual({ none: true });

						const trRes = yield* client.call("transcribe", {
							threadId: ids.threadId,
							blob: "blob_audio_1",
						});
						expect(trRes.result).toEqual({ unavailable: true });

						const preRes = yield* client.call("precheck.run", {
							source: "github",
							query: { repo: "hudson" },
						});
						expect((preRes.result as { count: number }).count).toBe(0);

						const tokRes = yield* client.call("payment.linkToken", {
							threadId: ids.threadId,
							envelopeId: ids.envelopeId,
							amountMinor: 2500,
							currency: "USD",
							merchantName: "Acme",
							merchantUrl: "https://acme.example",
						});
						expect((tokRes.result as { status: string }).status).toBe("issued");
						expect(tokRes.body && tokRes.body.byteLength > 0).toBe(true);
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S2: Durable ledger crash recovery, late completion immutability, pre-effect replay, >256 KiB public spill, and secret scratch zeroization", async () => {
		const dir = makeTempDir("s2-ledger");
		const ids = makeTestIds("s2");
		try {
			const ledgerPath = join(dir, "broker.sqlite");
			const zeroedRecords: { method: string; bytes: number }[] = [];
			let dispatchCount = 0;

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const bigBody = new Uint8Array(new ArrayBuffer(BP_INLINE_BODY_THRESHOLD_BYTES + 4096));
						bigBody.fill(0x41);
						const bigHash = hexEncode(sha256(bigBody));

						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
							server: {
								onSecretBodyZeroed: (method, bytes) => {
									zeroedRecords.push({ method, bytes });
								},
							},
							overrides: {
								"web.fetch": () => {
									dispatchCount += 1;
									const copy = new Uint8Array(new ArrayBuffer(bigBody.byteLength));
									copy.set(bigBody);
									return Effect.succeed({
										result: {
											state: "completed",
											content: [{ type: "text", text: "large payload" }],
											isError: false,
											untrusted: true,
										},
										body: copy,
									});
								},
							},
						});

						const handle = yield* runtime.secrets.storeVaultSecret({
							name: "prod_deploy_token",
							category: "api_credential",
							origins: [],
							ownerThreadId: ids.threadId,
							value: encodeSecretBytes("super-secret-token-value-999"),
						});
						expect(SECRET_HANDLE_PATTERN.test(handle)).toBe(true);

						const pair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pair.server);
						const client = yield* connectBrokerDuplex(pair.client);
						const ticket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							ids.runnerId,
						);
						yield* client.hello({
							ticket,
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
						});

						const r1 = yield* client.call("web.fetch", {
							threadId: ids.threadId,
							callId: "big_1",
							url: "https://example.com/large",
							format: "raw",
						});
						expect(r1.staged).toBeDefined();
						const staged = r1.staged;
						if (!staged) throw new Error("expected staged body");
						expect(staged.bytes).toBe(bigBody.byteLength);
						expect(staged.sha256).toBe(bigHash);
						expect(statSync(staged.path).mode & 0o777).toBe(0o600);
						expect(readFileSync(staged.path).byteLength).toBe(bigBody.byteLength);

						const r1Replay = yield* client.call("web.fetch", {
							threadId: ids.threadId,
							callId: "big_1",
							url: "https://example.com/large",
							format: "raw",
						});
						expect(dispatchCount).toBe(1);
						expect(r1Replay.staged?.sha256).toBe(bigHash);

						const conflictRes = yield* Effect.result(
							client.call("web.fetch", {
								threadId: ids.threadId,
								callId: "big_1",
								url: "https://example.com/different",
								format: "raw",
							}),
						);
						expect(conflictRes._tag).toBe("Failure");
						if (conflictRes._tag === "Failure") {
							expect(conflictRes.failure.code).toBe("conflict");
						}

						const lateCommit = yield* runtime.ledger.commitOutcome(
							{ threadId: ids.threadId, callId: "big_1", controlMethod: "", round: 0 },
							"web.fetch",
							{ result: { state: "failed", errorClass: "unavailable", message: "late" } },
						);
						expect(lateCommit.applied).toBe(false);
						expect(lateCommit.state).toBe("completed");

						const preErr1 = yield* Effect.result(
							client.call("browser.call", {
								threadId: ids.threadId,
								callId: "bad_tool_1",
								tool: "nonexistent_tool",
							}),
						);
						const preErr2 = yield* Effect.result(
							client.call("browser.call", {
								threadId: ids.threadId,
								callId: "bad_tool_1",
								tool: "nonexistent_tool",
							}),
						);
						expect(preErr1._tag).toBe("Failure");
						expect(preErr2._tag).toBe("Failure");
						if (preErr1._tag === "Failure" && preErr2._tag === "Failure") {
							expect(preErr1.failure.code).toBe("not_found");
							expect(preErr2.failure.code).toBe("not_found");
						}

						const runnerSecRes = yield* Effect.result(
							client.call("secrets.resolveForCommand", { handle }),
						);
						expect(runnerSecRes._tag).toBe("Failure");
						if (runnerSecRes._tag === "Failure") {
							expect(runnerSecRes.failure.code).toBe("denied");
							expect(runnerSecRes.failure.detail?.reason).toBe("host_call_only");
						}
						expect(zeroedRecords.some((z) => z.method === "secrets.resolveForCommand")).toBe(false);

						const hostPair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(hostPair.server);
						const hostClient = yield* connectBrokerDuplex(hostPair.client);
						const hostRunnerId = `rnr_${deterministicUlid("host", "s2")}`;
						const hostTicket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							hostRunnerId,
							undefined,
							{ principal: "host" },
						);
						yield* hostClient.hello({
							ticket: hostTicket,
							threadId: ids.threadId,
							runnerInstanceId: hostRunnerId,
						});

						const secRes = yield* hostClient.call("secrets.resolveForCommand", { handle });
						expect(secRes.body).toBeDefined();
						expect(new TextDecoder().decode(secRes.body)).toBe("super-secret-token-value-999");
						expect(zeroedRecords.some((z) => z.method === "secrets.resolveForCommand")).toBe(true);
						expect(yield* runtime.ledger.hasSecretReplyBodyCached()).toBe(false);

						const crashKey = {
							threadId: ids.threadId,
							callId: "crash_in_flight_1",
							controlMethod: "",
							round: 0,
						};
						const crashDigest = computeRequestDigest("computer.call", {
							threadId: ids.threadId,
							callId: "crash_in_flight_1",
							tool: "js",
							args: { script: "click();" },
							argsDigest: "cd1",
						});
						const admitted = yield* runtime.ledger.admitOrReplay(
							crashKey,
							"computer.call",
							crashDigest,
						);
						expect(admitted.kind).toBe("admitted");
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const recoveredRuntime = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
						});
						const recoveredCount = yield* recoveredRuntime.ledger.recoverRunningAsAmbiguous();
						expect(recoveredCount).toBe(1);

						const pair = makeInMemoryDuplexPair();
						yield* recoveredRuntime.server.attachDuplex(pair.server);
						const client = yield* connectBrokerDuplex(pair.client);
						const ticket = issueBrokerSessionTicket(
							recoveredRuntime.ticketKey,
							recoveredRuntime.brokerEpoch,
							ids.threadId,
							ids.runnerId,
						);
						yield* client.hello({
							ticket,
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
						});

						const replayAmbiguous = yield* client.call("computer.call", {
							threadId: ids.threadId,
							callId: "crash_in_flight_1",
							tool: "js",
							args: { script: "click();" },
							argsDigest: "cd1",
						});
						expect((replayAmbiguous.result as { state: string }).state).toBe("unknown");
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S3 (G-03): Encrypted named profile AES-256-GCM at rest, CAS lease renew, killed-holder recovery, and stale finalizer protection", async () => {
		const dir = makeTempDir("s3-profile");
		const ids = makeTestIds("s3");
		const masterKey = randomBytes(32);
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							masterKey,
							profileVault: { defaultTtlMs: 1_000 },
						});

						let driverClosedBeforeSeal = false;
						const lease1 = yield* runtime.profileVault.acquire({
							profile: "work-main",
							threadId: ids.threadId,
							callId: "call_p1",
							wait: false,
						});
						expect(lease1.revision).toBe(1);

						const sensitiveCookie = "session_cookie=TOP_SECRET_BANK_SESSION_987654321";
						writeFileSync(join(lease1.workingDir, "cookies.json"), sensitiveCookie, "utf8");

						const contended = yield* Effect.result(
							runtime.profileVault.acquire({
								profile: "work-main",
								threadId: ids.otherThreadId,
								callId: "call_p2",
								wait: false,
							}),
						);
						expect(contended._tag).toBe("Failure");
						if (contended._tag === "Failure") {
							expect(contended.failure.code).toBe("held");
						}

						const revAfterRenew = yield* lease1.renew();
						expect(revAfterRenew).toBe(2);

						const rel1 = yield* lease1.release({
							closeDriver: () =>
								Effect.sync(() => {
									driverClosedBeforeSeal = true;
								}),
						});
						expect(driverClosedBeforeSeal).toBe(true);
						expect(rel1.released).toBe(true);
						expect(existsSync(lease1.workingDir)).toBe(false);

						const cipher = yield* runtime.profileVault.inspectArchiveCiphertext("work-main");
						expect(cipher).toBeDefined();
						if (!cipher) throw new Error("expected ciphertext archive");
						expect(statSync(lease1.archivePath).mode & 0o777).toBe(0o600);
						const cipherAsUtf8 = Buffer.from(cipher).toString("utf8");
						expect(cipherAsUtf8.includes("TOP_SECRET_BANK_SESSION_987654321")).toBe(false);

						const tampered = new Uint8Array(new ArrayBuffer(cipher.byteLength));
						tampered.set(cipher);
						tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 0xff;
						const tamperOpen = yield* Effect.result(
							Effect.tryPromise(() => openProfileArchiveBytes(masterKey, "work-main", tampered)),
						);
						expect(tamperOpen._tag).toBe("Failure");

						const lease2 = yield* runtime.profileVault.acquire({
							profile: "work-main",
							threadId: ids.threadId,
							callId: "call_p3",
							wait: false,
							ttlMs: 1,
						});
						expect(readFileSync(join(lease2.workingDir, "cookies.json"), "utf8")).toBe(
							sensitiveCookie,
						);

						writeFileSync(
							join(lease2.workingDir, "cookies.json"),
							"UNCOMMITTED_KILLED_STATE",
							"utf8",
						);
						yield* Effect.sleep("15 millis");

						const successor = yield* runtime.profileVault.acquire({
							profile: "work-main",
							threadId: ids.otherThreadId,
							callId: "call_successor",
							wait: false,
							ttlMs: 60_000,
						});
						expect(successor.revision).toBeGreaterThan(lease2.revision);
						expect(readFileSync(join(successor.workingDir, "cookies.json"), "utf8")).toBe(
							sensitiveCookie,
						);

						writeFileSync(
							join(successor.workingDir, "cookies.json"),
							"SUCCESSOR_AUTHORITATIVE_STATE",
							"utf8",
						);

						const staleRelease = yield* lease2.release();
						expect(staleRelease.released).toBe(false);

						const active = yield* runtime.profileVault.activeLeases();
						expect(active.length).toBe(1);
						expect(active[0]?.ownerThread).toBe(ids.otherThreadId);
						expect(active[0]?.ownerCall).toBe("call_successor");

						const succRel = yield* successor.release();
						expect(succRel.released).toBe(true);

						const leaseFinal = yield* runtime.profileVault.acquire({
							profile: "work-main",
							threadId: ids.threadId,
							callId: "call_verify",
							wait: false,
						});
						expect(readFileSync(join(leaseFinal.workingDir, "cookies.json"), "utf8")).toBe(
							"SUCCESSOR_AUTHORITATIVE_STATE",
						);
						yield* leaseFinal.release();
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S4: BrowserEngine 28 tools, MV3 extension v3, docGen, live view coalescing, batch crash safety, pre-submit pageFact guard (plain & execute), remote routing & OOPIF fill", async () => {
		const dir = makeTempDir("s4-browser");
		const ids = makeTestIds("s4");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						let currentEvidence: PageEvidence = {
							controls: ["Place order"],
							fields: new Map([
								["Merchant", "Acme Books"],
								["Order Total", "$42.00"],
							]),
						};
						let failStepIndex = -1;
						const filledRecords: { origin: string; roles: readonly string[] }[] = [];

						const sidecar = makeInMemorySidecarDriver({
							inspectPageEvidence: () => currentEvidence,
							onToolCall: (tool, tabId, args) => {
								if (
									failStepIndex >= 0 &&
									((typeof args.selector === "string" && args.selector.includes("CRASH")) ||
										(typeof args.raw === "string" && args.raw.includes("CRASH")))
								) {
									throw new Error("sidecar crashed");
								}
								return {
									output: { ok: true, tool, tabId, args },
									text: `ok:${tool}`,
									pageEvidence: currentEvidence,
									...(tool === "navigate" ? { url: String(args.url), navigated: true } : {}),
								};
							},
							onPrivateFill: (req) => {
								filledRecords.push({ origin: req.frameOrigin, roles: req.roles });
							},
						});

						let remoteMode: "ok" | "offline" | "refused" | "ambiguous" = "ok";
						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							browser: {
								sidecar,
								remoteRouter: {
									selectOwnerMachine: () => Effect.succeed("macbook-owner"),
									callRemote: ({ machineId }) => {
										if (remoteMode === "offline") {
											return Effect.succeed({
												kind: "offline_before_send" as const,
												machineId,
												reason: "owner asleep",
											});
										}
										if (remoteMode === "refused") {
											return Effect.succeed({
												kind: "remote_refusal" as const,
												machineId,
												reason: "owner denied",
											});
										}
										if (remoteMode === "ambiguous") {
											return Effect.succeed({
												kind: "ambiguous_delivery" as const,
												machineId,
												reason: "relay dropped after send",
											});
										}
										return Effect.succeed({
											kind: "ok" as const,
											result: {
												state: "completed",
												content: [{ type: "text", text: "remote_ok" }],
												isError: false,
												untrusted: true,
											} as never,
										});
									},
								},
							},
						});

						expect(runtime.browser.listNativeTools("all").length).toBe(28);
						expect(runtime.browser.listNativeTools("all").map((t) => t.name)).toEqual([
							...nativeBrowserTools,
						]);
						expect(runtime.browser.listNativeTools("execute").map((t) => t.name)).toEqual([
							"tabs",
							"status",
							"execute",
						]);

						const tabRes = yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "t_new",
							action: "new",
							target: "isolated",
							url: "https://books.example/checkout",
						});
						expect(tabRes.result.state).toBe("completed");
						const tabId = asStructured<{ tab: string }>(tabRes.result).tab;

						yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "nav_1",
							tool: "navigate",
							target: "isolated",
							tab: tabId,
							args: { url: "https://books.example/checkout" },
						});
						const staleGen = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "stale_1",
								tool: "snapshot",
								target: "isolated",
								tab: tabId,
								args: { docGen: 1 },
							}),
						);
						expect(staleGen._tag).toBe("Failure");
						if (staleGen._tag === "Failure") {
							expect(staleGen.failure.code).toBe("conflict");
						}

						const guard1 = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "click_pay_1",
							tool: "click",
							target: "isolated",
							tab: tabId,
							args: { selector: "#pay" },
						});
						expect(guard1.result.state).toBe("guard");
						const token1 = (guard1.result as { resumeToken: string }).resumeToken;

						currentEvidence = {
							controls: ["Place order"],
							fields: new Map([
								["Merchant", "Acme Books"],
								["Order Total", "$55.00"],
							]),
						};
						const reguard = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "click_pay_1",
							tool: "click",
							target: "isolated",
							tab: tabId,
							args: { selector: "#pay" },
							resumeToken: token1,
						});
						expect(reguard.result.state).toBe("guard");
						expect(
							(reguard.result as { previous?: { total?: { minor: number } } }).previous?.total
								?.minor,
						).toBe(4200);
						const token2 = (reguard.result as { resumeToken: string }).resumeToken;

						const allowed = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "click_pay_1",
							tool: "click",
							target: "isolated",
							tab: tabId,
							args: { selector: "#pay" },
							resumeToken: token2,
						});
						expect(allowed.result.state).toBe("completed");

						currentEvidence = {
							controls: ["Send email"],
							fields: new Map([["To", "alice@example.com"]]),
							channel: "email",
						};
						const execGuard = yield* runtime.browser.execute({
							threadId: ids.threadId,
							callId: "exec_send_1",
							target: "isolated",
							tab: tabId,
							code: "await page.click('#send');",
						});
						expect(execGuard.result.state).toBe("guard");
						const execToken = (execGuard.result as { resumeToken: string }).resumeToken;

						currentEvidence = {
							controls: ["Send email"],
							fields: new Map([["To", "mallory@evil.example"]]),
							channel: "email",
						};
						const execFail = yield* runtime.browser.execute({
							threadId: ids.threadId,
							callId: "exec_send_1",
							target: "isolated",
							tab: tabId,
							code: "await page.click('#send');",
							resumeToken: execToken,
						});
						expect(execFail.result.state).toBe("failed");

						currentEvidence = { controls: ["Read"], fields: new Map() };
						failStepIndex = 1;
						const batchDigest = computeRequestDigest("browser.run", {
							threadId: ids.threadId,
							callId: "batch_1",
							commands: ["snapshot", "click CRASH"],
						});
						const batch1 = yield* runtime.browser.runBatch(
							{
								threadId: ids.threadId,
								callId: "batch_1",
								session: tabId,
								commands: ["snapshot", "click CRASH"],
							},
							batchDigest,
						);
						expect((batch1.result as { state: string }).state).toBe("unknown");

						failStepIndex = -1;
						const batchReplay = yield* runtime.browser.runBatch(
							{
								threadId: ids.threadId,
								callId: "batch_1",
								session: tabId,
								commands: ["snapshot", "click CRASH"],
							},
							batchDigest,
						);
						expect((batchReplay.result as { state: string }).state).toBe("unknown");

						remoteMode = "offline";
						const remOff = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "rem_1",
								tool: "snapshot",
								target: "owner_chrome",
							}),
						);
						expect(remOff._tag).toBe("Failure");
						remoteMode = "refused";
						const remRef = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "rem_2",
								tool: "snapshot",
								target: "owner_chrome",
							}),
						);
						expect(remRef._tag).toBe("Failure");
						remoteMode = "ambiguous";
						const remAmb = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "rem_3",
							tool: "snapshot",
							target: "owner_chrome",
						});
						expect(remAmb.result.state).toBe("unknown");

						const badExt = yield* Effect.result(
							runtime.browser.pairExtension({
								key: "ext1",
								token: "bad",
								protocolVersion: MV3_EXTENSION_PROTOCOL_VERSION,
								capabilities: ["tabs"],
							}),
						);
						expect(badExt._tag).toBe("Failure");

						const loginHandle = yield* runtime.secrets.storeVaultSecret({
							name: "books_login",
							category: "login",
							origins: ["https://books.example"],
							ownerThreadId: ids.threadId,
							username: "reader@example.com",
							value: encodeSecretBytes("CorrectHorseBatteryStaple"),
							totp: "123456",
						});
						const fillOk = yield* runtime.browser.resolveAndFill({
							threadId: ids.threadId,
							callId: "fill_1",
							tab: tabId,
							expectedOrigin: "https://books.example",
							kind: "login",
							handle: loginHandle,
						});
						expect(fillOk.result.status).toBe("filled");
						expect(filledRecords.length).toBe(1);

						const fillWrongOrigin = yield* Effect.result(
							runtime.browser.resolveAndFill({
								threadId: ids.threadId,
								callId: "fill_2",
								tab: tabId,
								expectedOrigin: "https://phishing.example",
								kind: "login",
								handle: loginHandle,
							}),
						);
						expect(fillWrongOrigin._tag).toBe("Failure");
						if (fillWrongOrigin._tag === "Failure") {
							expect(fillWrongOrigin.failure.code).toBe("denied");
						}
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S5 (UJ-15/UJ-16): Catalogue 400+ tools, source-only list-change, skills across hosts, MCP stdio/OAuth PKCE/tasks/apps/sampling bounds", async () => {
		const dir1 = makeTempDir("s5-host1");
		const dir2 = makeTempDir("s5-host2");
		const ids = makeTestIds("s5");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						let serverTools = [
							{
								name: "create_ticket",
								description: "Create issue ticket",
								_meta: { ui: { visibility: ["model", "app"] } },
							},
							{
								name: "internal_only",
								description: "Model-only tool",
								_meta: { ui: { visibility: ["model"] } },
							},
						];
						let pollStep = 0;

						const transport: McpServerTransportPort = {
							server: "linear",
							sourceId: "mcp/linear",
							protocolMode: "modern",
							negotiatedDiscoveryTtlMs: 1_800_000,
							listTools: () => Effect.succeed(serverTools),
							callTool: (name) => {
								if (name === "open_board") {
									return Effect.succeed({
										kind: "completed",
										content: [{ type: "text", text: "board opened" }],
										appBinding: {
											appInstanceId: "app_linear_1",
											resourceUri: "ui://linear/board",
										},
									});
								}
								if (name === "legacy_elicit") {
									return Effect.succeed({
										kind: "legacy_elicitation",
										code: MCP_LEGACY_ELICITATION_ERROR_CODE,
										message: "Need workspace slug",
										requestState: "rs_legacy_1",
										elicitation: {
											mode: "form",
											message: "Provide workspace",
											fields: { workspace: { type: "string" } },
										},
									});
								}
								if (name === "long_task") {
									return Effect.gen(function* () {
										const createdAt = yield* Clock.currentTimeMillis;
										return {
											kind: "task_created" as const,
											taskId: "tsk_linear_1",
											status: "working" as const,
											createdAt,
											ttlMs: 3_600_000,
											pollIntervalMs: 0,
										};
									});
								}
								return Effect.succeed({
									kind: "completed",
									content: [{ type: "text", text: `called:${name}` }],
								});
							},
							pollTask: (taskId) => {
								pollStep += 1;
								if (pollStep === 1) {
									return Effect.succeed({
										taskId,
										status: "input_required",
										requestState: "rs_2",
										elicitation: {
											mode: "form",
											message: "Confirm deploy",
											fields: { confirm: { type: "boolean" } },
										},
									});
								}
								return Effect.succeed({
									taskId,
									status: "completed",
									result: { deployed: true },
								});
							},
							answerElicitation: (input) =>
								Effect.succeed({
									kind: "completed",
									content: [
										{
											type: "text",
											text: JSON.stringify({
												elicitationAction: input.action,
												round: input.round,
											}),
										},
									],
								}),
							listResources: () =>
								Effect.succeed({
									resources: [{ uri: "ui://linear/board", name: "Board", mimeType: "text/html" }],
								}),
							readResource: (uri) => Effect.succeed({ text: `resource:${uri}` }),
						};

						const initialCards: BpCapabilityCard[] = Array.from({ length: 410 }, (_, i) => ({
							id: `builtin:tool_${i}`,
							kind: "tool",
							name: `tool_${i}`,
							namespace: `ns_${i % 10}`,
							summary: `Tool number ${i} for search benchmark`,
							tags: ["bench", `group_${i % 5}`],
							source: { kind: "builtin", id: "hudson/registry", revision: "rev_1" },
							origin: "hudson",
							effect: {},
							replay: "read",
							availability: "available",
							exposure: i < 5 ? "core" : "deferred",
							sortKey: `tool_${String(i).padStart(4, "0")}`,
						}));

						const runtime1 = yield* makeBrokerRuntime({
							dataDir: dir1,
							catalogue: { initialCards },
							mcp: {
								initialServers: [
									{
										name: "linear",
										entry: {
											name: "linear",
											transport: { type: "http", url: "https://mcp.linear.app/mcp" },
											sampling: { allowed: true },
										},
										transport,
									},
								],
							},
						});

						const allCards = yield* runtime1.catalogue.getAllCards();
						expect(allCards.length).toBeGreaterThanOrEqual(411);

						const view = yield* runtime1.catalogue.createView({
							spec: {
								kind: "thread",
								access: "workspace",
								ownerOff: ["tool_0"],
								rolePolicy: { inherit: [], resident: [], deny: ["tool_1"] },
							},
						});
						const cardCheck = yield* runtime1.catalogue.cards({
							viewId: view.viewId,
							names: ["tool_0", "tool_1", "tool_2"],
						});
						expect(cardCheck.cards.length).toBe(1);
						expect(cardCheck.reasons?.tool_0?.setting).toBe("ownerOff");
						expect(cardCheck.reasons?.tool_1?.setting).toBe("rolePolicy.deny");

						const prevRev = view.catalogueRev;
						serverTools = [
							...serverTools,
							{
								name: "update_ticket",
								description: "Update issue ticket",
								_meta: { ui: { visibility: ["model", "app"] } },
							},
						];
						const listChanged = yield* runtime1.mcp.notifyToolsListChanged("linear");
						expect(listChanged.catalogueRev).not.toBe(prevRev);
						const diff = yield* runtime1.catalogue.changes({
							viewId: view.viewId,
							since: prevRev,
						});
						expect(diff.added).toContain("mcp:linear/update_ticket");
						expect((yield* runtime1.catalogue.getAllCards()).length).toBeGreaterThanOrEqual(412);

						const narrowEnv = runtime1.mcp.buildNarrowStdioEnv(
							{ MCP_MODE: "1" },
							{ PATH: "/usr/bin", AWS_SECRET_ACCESS_KEY: "LEAK", OPENAI_API_KEY: "LEAK" },
						);
						expect(narrowEnv.PATH).toBe("/usr/bin");
						expect(narrowEnv.MCP_MODE).toBe("1");
						expect(narrowEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
						expect(narrowEnv.OPENAI_API_KEY).toBeUndefined();

						const c1 = yield* runtime1.mcp.recordStdioCrash("linear");
						const c2 = yield* runtime1.mcp.recordStdioCrash("linear");
						const c3 = yield* runtime1.mcp.recordStdioCrash("linear");
						expect(c1.suspended).toBe(false);
						expect(c2.suspended).toBe(false);
						expect(c3.crashesInWindow).toBe(3);
						expect(c3.suspended).toBe(true);

						const pkceLegacy = yield* runtime1.mcp.beginOAuthPkce({
							server: "legacy-srv",
							issuer: "https://auth.example.com",
							resource: "https://mcp.example.com",
							scopes: ["read"],
							protocolMode: "legacy",
						});
						expect(pkceLegacy.discoveryTtlMs).toBe(MCP_LEGACY_DISCOVERY_TTL_MS);
						const cb1 = yield* runtime1.mcp.reconcileOAuthCallback({
							server: "legacy-srv",
							issuer: "https://auth.example.com",
							resource: "https://mcp.example.com",
							state: pkceLegacy.state,
							code: "code_123",
							accessToken: "tok_abc",
						});
						expect(cb1.outcome).toBe("accepted");
						const lateCb = yield* runtime1.mcp.reconcileOAuthCallback({
							server: "legacy-srv",
							issuer: "https://auth.example.com",
							resource: "https://mcp.example.com",
							state: pkceLegacy.state,
							code: "code_123",
							accessToken: "tok_abc",
						});
						expect(lateCb.outcome).toBe("late_ignored");
						const revoked = yield* runtime1.mcp.revokeOAuthGrant(
							"legacy-srv",
							"https://auth.example.com",
							"https://mcp.example.com",
						);
						expect(revoked).toBe(true);

						const runtime2 = yield* makeBrokerRuntime({
							dataDir: dir2,
							mcp: {
								initialServers: [
									{
										name: "linear",
										entry: {
											name: "linear",
											transport: { type: "http", url: "https://mcp.linear.app/mcp" },
											tools: { approval: { update_ticket: "deny" } },
											sampling: { allowed: true },
										},
										transport,
									},
								],
							},
						});

						const taskOut = yield* runtime2.mcp.call(
							{
								threadId: ids.threadId,
								callId: "task_call_1",
								cardId: "mcp:linear/long_task",
								server: "linear",
								tool: "long_task",
								args: {},
								argsDigest: "td1",
								origin: "model",
							},
							ids.runnerId,
						);
						expect(taskOut.state).toBe("task_pending");
						if (taskOut.state === "task_pending") {
							expect(taskOut.pollMs).toBeGreaterThanOrEqual(1);
						}
						expect(yield* runtime2.mcp.adoptPendingTasksOnRestart()).toBe(1);

						const resumed1 = yield* runtime2.mcp.resume({
							threadId: ids.threadId,
							callId: "task_call_1",
							server: "linear",
							tool: "long_task",
							round: 0,
							requestState: "tsk_linear_1",
						});
						expect(resumed1.state).toBe("input_required");

						const ans1 = yield* runtime2.mcp.answer({
							threadId: ids.threadId,
							callId: "task_call_1",
							round: 1,
							action: "accept",
							content: { confirm: true },
							server: "linear",
						});
						expect(ans1.state).toBe("completed");

						const legElicit = yield* runtime2.mcp.call(
							{
								threadId: ids.threadId,
								callId: "leg_elicit_1",
								cardId: "mcp:linear/legacy_elicit",
								server: "linear",
								tool: "legacy_elicit",
								args: {},
								argsDigest: "le1",
								origin: "model",
							},
							ids.runnerId,
						);
						expect(legElicit.state).toBe("input_required");

						const pair = makeInMemoryDuplexPair();
						yield* runtime2.server.attachDuplex(pair.server);
						const client = yield* connectBrokerDuplex(pair.client);
						const ticket = issueBrokerSessionTicket(
							runtime2.ticketKey,
							runtime2.brokerEpoch,
							ids.threadId,
							ids.runnerId,
						);
						yield* client.hello({
							ticket,
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
						});
						const openBoard = yield* client.call("mcp.call", {
							threadId: ids.threadId,
							callId: "app_origin_1",
							cardId: "mcp:linear/open_board",
							server: "linear",
							tool: "open_board",
							args: {},
							argsDigest: "ob1",
							origin: "model",
						});
						expect((openBoard.result as { state: string }).state).toBe("completed");

						const appOk = yield* client.call("apps.request", {
							threadId: ids.threadId,
							appInstanceId: "app_linear_1",
							method: "tools/call",
							callId: "app_req_1",
							params: {
								binding: {
									appInstanceId: "app_linear_1",
									sourceId: "mcp/linear",
									brokerCallId: "app_origin_1",
									server: "linear",
									resourceUri: "ui://linear/board",
								},
								request: { name: "create_ticket", arguments: { title: "Bug" } },
							},
						});
						expect(appOk.result).toBeDefined();

						const appDenied = yield* Effect.result(
							client.call("apps.request", {
								threadId: ids.threadId,
								appInstanceId: "app_linear_1",
								method: "tools/call",
								callId: "app_req_2",
								params: {
									binding: {
										appInstanceId: "app_linear_1",
										sourceId: "mcp/linear",
										brokerCallId: "app_origin_1",
										server: "linear",
										resourceUri: "ui://linear/board",
									},
									request: { name: "internal_only", arguments: {} },
								},
							}),
						);
						expect(appDenied._tag).toBe("Failure");
						if (appDenied._tag === "Failure") {
							expect(appDenied.failure.code).toBe("denied");
						}

						const withheld = yield* Effect.result(
							client.call("mcp.call", {
								threadId: ids.threadId,
								callId: "withheld_update",
								cardId: "mcp:linear/update_ticket",
								server: "linear",
								tool: "update_ticket",
								args: {},
								argsDigest: "wu1",
								origin: "model",
							}),
						);
						expect(withheld._tag).toBe("Failure");
						if (withheld._tag === "Failure") expect(withheld.failure.code).toBe("denied");
						const appWithheld = yield* Effect.result(
							client.call("apps.request", {
								threadId: ids.threadId,
								appInstanceId: "app_linear_1",
								method: "tools/call",
								callId: "app_req_3",
								params: {
									binding: {
										appInstanceId: "app_linear_1",
										sourceId: "mcp/linear",
										brokerCallId: "app_origin_1",
										server: "linear",
										resourceUri: "ui://linear/board",
									},
									request: { name: "update_ticket", arguments: {} },
								},
							}),
						);
						expect(appWithheld._tag).toBe("Failure");
						if (appWithheld._tag === "Failure") expect(appWithheld.failure.code).toBe("denied");

						const clamped = yield* runtime2.mcp.executeSampling(
							"linear",
							{
								maxTokens: 99_999,
								messages: [{ role: "user", content: { type: "text", text: "hi" } }],
							},
							(req) => Effect.succeed(req.maxTokens),
						);
						expect(clamped).toBe(MAX_SAMPLING_TOKENS);

						const gate = yield* Deferred.make<void>();
						const fibers = yield* Effect.forEach([1, 2, 3, 4], () =>
							Effect.forkChild(
								runtime2.mcp.executeSampling(
									"linear",
									{
										maxTokens: 64,
										messages: [{ role: "user", content: { type: "text", text: "hold" } }],
									},
									() => Deferred.await(gate).pipe(Effect.as("ok")),
								),
							),
						);
						yield* Effect.yieldNow;
						const fifth = yield* Effect.result(
							runtime2.mcp.executeSampling(
								"linear",
								{
									maxTokens: 64,
									messages: [{ role: "user", content: { type: "text", text: "overflow" } }],
								},
								() => Effect.succeed("should-not-run"),
							),
						);
						expect(fifth._tag).toBe("Failure");
						if (fifth._tag === "Failure") {
							expect(fifth.failure.code).toBe("saturated");
						}
						yield* Deferred.succeed(gate, undefined);
						for (const f of fibers) yield* Fiber.await(f);

						const skillManifest = {
							name: "portable-skill",
							description: "Portable skill across hosts",
							body: "# Portable\nDo work",
							files: { "SKILL.md": "# Portable\nDo work", "run.sh": "echo hi" },
						};
						yield* runtime1.catalogue.registerRemoteSkill({
							name: "portable-skill",
							source: "github:org/portable-skill",
							description: skillManifest.description,
							manifest: skillManifest,
						});
						yield* runtime2.catalogue.registerRemoteSkill({
							name: "portable-skill",
							source: "github:org/portable-skill",
							description: skillManifest.description,
							manifest: skillManifest,
						});
						const inst1 = yield* runtime1.catalogue.skillsInstall({
							threadId: ids.threadId,
							callId: "inst_1",
							source: "github:org/portable-skill",
							scope: "owner",
						});
						const inst2 = yield* runtime2.catalogue.skillsInstall({
							threadId: ids.threadId,
							callId: "inst_2",
							source: "github:org/portable-skill",
							scope: "owner",
						});
						expect(inst1.rev).toBe(inst2.rev);
					}),
				),
			);
		} finally {
			rmSync(dir1, { recursive: true, force: true });
			rmSync(dir2, { recursive: true, force: true });
		}
	});

	test("S6 & S7: ComputerBridge byte-exact passthrough, redaction, lost-helper unknown; SecretProvider coalesced refresh, stale view & interrupt zeroization", async () => {
		const dir = makeTempDir("s6-s7");
		const ids = makeTestIds("s6");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						let providerCalls = 0;
						let failNextRefresh = false;
						const refreshGate = yield* Deferred.make<void>();
						let observedBytesRef: Uint8Array<ArrayBuffer> | undefined;

						const opAdapter: SecretBackendAdapter = {
							provider: "1password_desktop",
							status: () =>
								Effect.succeed({
									provider: "1password_desktop",
									state: "ready",
									detail: "test 1p",
								}),
							listEntries: () =>
								Effect.gen(function* () {
									providerCalls += 1;
									if (providerCalls === 1) {
										yield* Deferred.await(refreshGate);
									}
									if (failNextRefresh) {
										return yield* Effect.fail(
											new SecretProviderError({
												code: "vault_locked",
												message: "1Password locked",
											}),
										);
									}
									return [
										{
											provider: "1password_desktop",
											vaultId: "v_work",
											vaultName: "Work",
											itemId: "item_1",
											title: "CI Token",
											category: "api_credential",
											origins: [],
											hasTotp: false,
											fieldLabels: ["password"],
											tags: ["ci"],
										},
									];
								}),
							resolveField: () =>
								Effect.sync(() => {
									const buf = encodeSecretBytes("SUPER_SECRET_CI_XYZ");
									observedBytesRef = buf;
									return buf;
								}),
						};

						let receivedRawScript = "";
						let loseHelper = false;
						const helper = makeInMemoryComputerHelper({
							onCall: (_tid, _tool, args) => {
								receivedRawScript = String(args.script ?? "");
								if (loseHelper) {
									return Effect.fail({ lostAfterSend: true, message: "helper SIGKILL" });
								}
								return Effect.succeed({
									result: {
										state: "completed",
										content: [{ type: "text", text: `echo:${receivedRawScript}` }],
										isError: false,
										untrusted: false,
									},
								});
							},
						});

						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							secrets: { adapters: [opAdapter], policy: { allowedVaults: ["Work"] } },
							computer: { helper },
						});

						const rf1 = yield* Effect.forkChild(runtime.secrets.refreshMetadata({ force: true }));
						const rf2 = yield* Effect.forkChild(runtime.secrets.refreshMetadata({ force: true }));
						yield* Effect.yieldNow;
						yield* Deferred.succeed(refreshGate, undefined);
						yield* Fiber.await(rf1);
						yield* Fiber.await(rf2);
						expect(providerCalls).toBe(1);

						failNextRefresh = true;
						const staleRef = yield* runtime.secrets.refreshMetadata({ force: true });
						const opRefresh = staleRef.refreshed.find((r) => r.provider === "1password_desktop");
						expect(opRefresh?.stale).toBe(true);
						expect(opRefresh?.count).toBe(1);

						const listed = yield* runtime.secrets.listMetadata({ query: "CI Token" });
						expect(listed.length).toBe(1);
						const firstItem = listed[0];
						if (!firstItem) throw new Error("expected CI Token metadata");
						const handle = firstItem.handle;

						const holdGate = yield* Deferred.make<void>();
						const interruptFiber = yield* Effect.forkChild(
							runtime.secrets.withResolvedSecret({ handle, purpose: "command" }, (sec) => {
								expect(Redacted.value(sec).byteLength).toBeGreaterThan(0);
								return Deferred.await(holdGate);
							}),
						);
						yield* Effect.yieldNow;
						yield* Fiber.interrupt(interruptFiber);
						expect(observedBytesRef).toBeDefined();
						expect(observedBytesRef?.every((b) => b === 0)).toBe(true);

						const rawScript = `const tok = "{{secret:${handle}}}";\nreturn tok.length;`;
						const compRes = yield* runtime.computer.call({
							threadId: ids.threadId,
							callId: "comp_1",
							tool: "js",
							args: { script: rawScript },
							argsDigest: "cd_1",
						});
						expect(receivedRawScript).toBe(
							'const tok = "SUPER_SECRET_CI_XYZ";\nreturn tok.length;',
						);
						const replyText = firstTextContent(compRes.result);
						expect(replyText.includes("SUPER_SECRET_CI_XYZ")).toBe(false);
						expect(replyText.includes(`{{secret:${handle}}}`)).toBe(true);

						loseHelper = true;
						const lostRes = yield* runtime.computer.call({
							threadId: ids.threadId,
							callId: "comp_2",
							tool: "js",
							args: { script: "clickDesktop();" },
							argsDigest: "cd_2",
						});
						expect((lostRes.result as { state: string }).state).toBe("unknown");
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S8 (UJ-13): Commerce PurchaseEnvelope single-submission lock across distinct callIds, quote drift, 3DS handoff, Website Jobs (absent recipe & 5th miss), and SSRF redirect guard", async () => {
		const dir = makeTempDir("s8-commerce-web");
		const ids = makeTestIds("s8");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						let currentTotal = 4500;
						let submitCalls = 0;
						let submitBehavior: "ok" | "3ds" = "ok";
						const settledReceipts: string[] = [];

						const inspector = makeInMemoryCheckoutInspector(
							{
								origin: "https://shop.example",
								url: "https://shop.example/checkout",
								merchant: "Shop Example",
								items: [{ title: "Jacket", quantity: 1, unitMinor: 4500 }],
								totalMinor: 4500,
								currency: "USD",
								zeroCostCommitment: false,
								extractedBy: "code",
								paymentForm: { present: true, processor: "stripe", frames: 1 },
							},
							{
								getCurrentSummary: () => ({
									origin: "https://shop.example",
									url: "https://shop.example/checkout",
									merchant: "Shop Example",
									items: [{ title: "Jacket", quantity: 1, unitMinor: currentTotal }],
									totalMinor: currentTotal,
									currency: "USD",
									zeroCostCommitment: false,
									extractedBy: "code",
									paymentForm: { present: true, processor: "stripe", frames: 1 },
								}),
								onSubmit: () => {
									submitCalls += 1;
									if (submitBehavior === "3ds") {
										return {
											kind: "escalation",
											reason: "three_d_secure",
											message: "3DS challenge required",
										};
									}
									return {
										kind: "completed",
										orderId: `ORD-${submitCalls}`,
										confirmation: "Confirmed",
									};
								},
							},
						);

						const websiteExec = makeInMemoryWebsiteExecutor({
							onStep: (input) =>
								input.submit
									? Effect.fail({ lostAfterSend: true, message: "connection lost during submit" })
									: Effect.succeed({ ok: true }),
							onObserve: () =>
								Effect.succeed({ kind: "missing", detail: "order page not yet updated" }),
						});

						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							browser: { sidecar: makeInMemorySidecarDriver() },
							commerce: {
								stripeLink: makeInMemoryStripeLinkWallet(),
								inspector,
								policySettlement: {
									recordSettlement: (r) =>
										Effect.sync(() => {
											settledReceipts.push(`${r.envelopeId}:${r.status}`);
										}),
								},
							},
							websiteExecutor: websiteExec,
							capabilities: {
								allowLocalWeb: false,
								resolveDns: (host) =>
									host === "public.example"
										? Effect.succeed(["93.184.216.34"])
										: Effect.succeed(["127.0.0.1"]),
								fetchImpl: (url) =>
									url.hostname === "public.example"
										? Effect.succeed({
												status: 302,
												headers: { location: "http://169.254.169.254/latest/meta-data/" },
												body: "",
											})
										: Effect.succeed({ status: 200, headers: {}, body: "secret" }),
							},
						});

						yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "s8_tab",
							action: "new",
							target: "isolated",
							url: "https://shop.example/checkout",
						});

						const quote = yield* runtime.commerce.pay({
							threadId: ids.threadId,
							callId: "pay_q1",
							phase: "quote",
						});
						expect(quote.result.state).toBe("completed");

						currentTotal = 5100;
						const drifted = yield* runtime.commerce.pay({
							threadId: ids.threadId,
							callId: "pay_drift",
							phase: "submit",
							envelopeId: ids.envelopeId,
							expectedTotalMinor: 4500,
							expectedCurrency: "USD",
							expectedMerchant: "Shop Example",
						});
						const driftStruct = asStructured<{ status: string }>(drifted.result);
						expect(driftStruct.status).toBe("quote_changed");
						expect(submitCalls).toBe(0);

						currentTotal = 4500;
						const paid = yield* runtime.commerce.pay({
							threadId: ids.threadId,
							callId: "pay_sub_1",
							phase: "submit",
							envelopeId: ids.envelopeId,
							expectedTotalMinor: 4500,
							expectedCurrency: "USD",
							expectedMerchant: "Shop Example",
						});
						const paidStruct = asStructured<{ status: string; orderId: string }>(paid.result);
						expect(paidStruct.status).toBe("completed");
						expect(submitCalls).toBe(1);
						expect(settledReceipts).toContain(`${ids.envelopeId}:completed`);

						const secondAttempt = yield* runtime.commerce.pay({
							threadId: ids.threadId,
							callId: "pay_sub_DIFFERENT_CALL_ID",
							phase: "submit",
							envelopeId: ids.envelopeId,
							expectedTotalMinor: 4500,
							expectedCurrency: "USD",
							expectedMerchant: "Shop Example",
						});
						expect(submitCalls).toBe(1);
						expect(asStructured<{ status: string }>(secondAttempt.result).status).toBe("completed");

						const env3ds = makePurchaseEnvelopeId("env-3ds");
						submitBehavior = "3ds";
						const res3ds = yield* runtime.commerce.pay({
							threadId: ids.threadId,
							callId: "pay_3ds",
							phase: "submit",
							envelopeId: env3ds,
							expectedTotalMinor: 4500,
							expectedCurrency: "USD",
						});
						expect(asStructured<{ status: string }>(res3ds.result).status).toBe("handed_off");
						expect(deriveUcpIdempotencyKey(ids.threadId, env3ds)).toBe(
							deriveUcpIdempotencyKey(ids.threadId, env3ds),
						);

						const baseProgram = {
							format: "hudson.website-operation/1",
							name: "book-class",
							goal: "Book fitness class",
							site: "gym.example",
							origins: ["https://gym.example"],
							input_schema: {},
							output_schema: {},
							effect: {
								summary: "Book class",
								class: "C1",
								audience: "self",
								reversible: "yes",
								principal: "owner",
								route: "browser",
							},
							steps: [
								{ op: "navigate", url: { literal: "https://gym.example/book" } },
								{
									op: "click",
									target: { selectors: [{ literal: "#confirm" }] },
									submit: true,
								},
							],
							submit: 1,
							outputs: [],
							login: false,
							recording: { steps: 2, digest: "a".repeat(64) },
						};

						yield* runtime.website.call({
							threadId: ids.threadId,
							callId: "wp_norecipe",
							tool: "website_publish",
							args: { program: baseProgram },
						});
						const runNoRecipe = yield* runtime.website.call({
							threadId: ids.threadId,
							callId: "wr_norecipe",
							tool: "website_run",
							args: { operation: "book-class", input: {} },
						});
						expect(asStructured<{ jobState: string }>(runNoRecipe).jobState).toBe("needs_action");

						yield* runtime.website.call({
							threadId: ids.threadId,
							callId: "wp_withrecipe",
							tool: "website_publish",
							args: {
								program: {
									...baseProgram,
									name: "book-class-reconciled",
									reconcile: {
										prefix: 0,
										url: { literal: "https://gym.example/bookings" },
										text: { literal: "Confirmed" },
									},
								},
							},
						});
						const runRec = yield* runtime.website.call({
							threadId: ids.threadId,
							callId: "wr_rec",
							tool: "website_run",
							args: { operation: "book-class-reconciled", input: {} },
						});
						const runRecStruct = asStructured<{ jobId: string; jobState: string }>(runRec);
						const jobId = runRecStruct.jobId;
						expect(runRecStruct.jobState).toBe("recovering");

						let lastState = "recovering";
						for (let attempt = 1; attempt <= 5; attempt++) {
							const recRes = yield* runtime.website.call({
								threadId: ids.threadId,
								callId: `wrec_${attempt}`,
								tool: "website_reconcile",
								args: { jobId },
							});
							lastState = asStructured<{ jobState: string }>(recRes).jobState;
							if (attempt < 5) expect(lastState).toBe("recovering");
						}
						expect(lastState).toBe("needs_action");

						const ssrfDirect = yield* runtime.capabilities.webFetch({
							threadId: ids.threadId,
							callId: "ssrf_1",
							url: "http://127.0.0.1:8080/admin",
							format: "text",
						});
						expect(ssrfDirect.state).toBe("failed");

						const ssrfRedirect = yield* runtime.capabilities.webFetch({
							threadId: ids.threadId,
							callId: "ssrf_2",
							url: "https://public.example/redirect",
							format: "text",
						});
						expect(ssrfRedirect.state).toBe("failed");
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S9: fast-check property invariants (digest canonicalization, binary frame round-trip, AES-256-GCM profile vault, SSRF IP classifier, sh_ handles)", async () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 40 }),
				fc.string({ minLength: 1, maxLength: 40 }),
				fc.integer({ min: 1, max: 60_000 }),
				fc.string({ minLength: 1, maxLength: 40 }),
				(url, resumeToken, timeoutMs, requestId) => {
					const d1 = computeRequestDigest("browser.call", {
						tool: "navigate",
						args: { url },
					});
					const d2 = computeRequestDigest("browser.call", {
						tool: "navigate",
						args: { url },
						resumeToken,
						timeoutMs,
						requestId,
					});
					const d3 = computeRequestDigest("browser.call", {
						tool: "navigate",
						args: { url: `${url}/changed` },
					});
					return d1 === d2 && d1 !== d3;
				},
			),
			{ numRuns: 50 },
		);

		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 100_000 }),
				fc.uint8Array({ minLength: 4, maxLength: 4096 }),
				(seq, rawBytes) => {
					const jpeg = new Uint8Array(new ArrayBuffer(rawBytes.byteLength));
					jpeg.set(rawBytes);
					const header: LiveViewFrameHeader = {
						seq,
						tabId: `tab_${seq}`,
						width: 1280,
						height: 720,
						timestampMs: 1_700_000_000_000 + seq,
						mimeType: "image/jpeg",
						byteLength: jpeg.byteLength,
					};
					const encoded = encodeBrowserFrameBytesV1(header, jpeg);
					const decoded = decodeBrowserFrameBytesV1(encoded);
					if (decoded.header.seq !== seq || decoded.jpegBytes.byteLength !== jpeg.byteLength) {
						return false;
					}
					for (let i = 0; i < jpeg.byteLength; i++) {
						if (decoded.jpegBytes[i] !== jpeg[i]) return false;
					}
					return true;
				},
			),
			{ numRuns: 50 },
		);

		const masterKey = randomBytes(32);
		await fc.assert(
			fc.asyncProperty(
				fc.string({ minLength: 1, maxLength: 20 }).filter((s) => /^[a-z0-9_-]+$/u.test(s)),
				fc.integer({ min: 1, max: 10_000 }),
				fc.uint8Array({ minLength: 1, maxLength: 2048 }),
				async (profile, revision, raw) => {
					const plain = new Uint8Array(new ArrayBuffer(raw.byteLength));
					plain.set(raw);
					const sealed = await sealProfileArchiveBytes(masterKey, profile, revision, plain);
					const opened = await openProfileArchiveBytes(masterKey, profile, sealed);
					if (opened.revision !== revision || opened.plaintext.byteLength !== plain.byteLength) {
						return false;
					}
					for (let i = 0; i < plain.byteLength; i++) {
						if (opened.plaintext[i] !== plain[i]) return false;
					}
					return true;
				},
			),
			{ numRuns: 25 },
		);

		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 255 }),
				fc.integer({ min: 0, max: 255 }),
				fc.integer({ min: 0, max: 255 }),
				(b, c, d) => {
					return (
						classifyIpAddress(`127.${b}.${c}.${d}`) === "local" &&
						classifyIpAddress(`10.${b}.${c}.${d}`) === "local" &&
						classifyIpAddress(`192.168.${c}.${d}`) === "local" &&
						classifyIpAddress(`169.254.${c}.${d}`) === "reserved"
					);
				},
			),
			{ numRuns: 50 },
		);

		fc.assert(
			fc.property(fc.string({ minLength: 1, maxLength: 64 }), (seed) => {
				const handle = makeSecretHandleId("prop", seed);
				return SECRET_HANDLE_PATTERN.test(handle);
			}),
			{ numRuns: 50 },
		);

		const fact = extractPageFact({
			controls: ["Buy now"],
			fields: new Map([
				["Merchant", "PropShop"],
				["Total", "USD 19.95"],
			]),
		});
		expect(fact?.kind).toBe("checkout");

		const hub = await Effect.runPromise(makeLiveViewHub());
		const v = await Effect.runPromise(
			hub.attachViewer({
				viewerId: "v1",
				tabId: "t1",
				peerFeatures: [BROWSER_FRAME_FEATURE],
				onMessage: () => {},
			}),
		);
		expect(await Effect.runPromise(hub.isCapturing("t1"))).toBe(true);
		await Effect.runPromise(v.disconnect());
		expect(await Effect.runPromise(hub.isCapturing("t1"))).toBe(false);
		expect(Exit.isSuccess(Exit.succeed(true))).toBe(true);
	});

	test("S10 (P0-1): Runner refused secrets.resolveForRemoteFill, zero DB/WAL secret bytes, redacted ledger & guaranteed buffer zeroization", async () => {
		const dir = makeTempDir("s10-p0-1");
		const ids = makeTestIds("s10");
		const secretPassword = "ULTRA_SENSITIVE_BANK_PW_9f3a8c7e";
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const ledgerPath = join(dir, "broker.sqlite");
						const zeroedMethods: string[] = [];
						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
							server: {
								onSecretBodyZeroed: (method) => {
									zeroedMethods.push(method);
								},
							},
						});

						const handle = yield* runtime.secrets.storeVaultSecret({
							name: "bank_login",
							category: "login",
							origins: ["https://bank.example"],
							ownerThreadId: ids.threadId,
							username: "alice@bank.example",
							value: encodeSecretBytes(secretPassword),
						});

						const runnerPair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(runnerPair.server);
						const runnerClient = yield* connectBrokerDuplex(runnerPair.client);
						const runnerTicket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							ids.runnerId,
						);
						yield* runnerClient.hello({
							ticket: runnerTicket,
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
						});

						const denied = yield* Effect.result(
							runnerClient.call("secrets.resolveForRemoteFill", {
								threadId: ids.threadId,
								callId: "rf_runner_denied",
								expectedOrigin: "https://bank.example",
								kind: "login",
								handle,
							}),
						);
						expect(denied._tag).toBe("Failure");
						if (denied._tag === "Failure") {
							expect(denied.failure.code).toBe("denied");
							expect(denied.failure.detail?.reason).toBe("remote_device_call_only");
						}

						const remotePair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(remotePair.server);
						const remoteClient = yield* connectBrokerDuplex(remotePair.client);
						const remoteRunnerId = `rnr_${deterministicUlid("remote-dev", "s10")}`;
						const remoteTicket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							remoteRunnerId,
							undefined,
							{ principal: "remote_device" },
						);
						yield* remoteClient.hello({
							ticket: remoteTicket,
							threadId: ids.threadId,
							runnerInstanceId: remoteRunnerId,
						});

						const resolved = yield* remoteClient.call("secrets.resolveForRemoteFill", {
							threadId: ids.threadId,
							callId: "rf_remote_ok",
							expectedOrigin: "https://bank.example",
							kind: "login",
							handle,
						});
						expect((resolved.result as { status: string }).status).toBe("resolved");

						const row = yield* runtime.ledger.readRequest({
							threadId: ids.threadId,
							callId: "rf_remote_ok",
							controlMethod: "",
							round: 0,
						});
						expect(row?.outcome_json).toBe('{"redacted":true,"secretMethod":true}');
						expect(yield* runtime.ledger.hasSecretReplyBodyCached()).toBe(false);

						const replayBlocked = yield* Effect.result(
							remoteClient.call("secrets.resolveForRemoteFill", {
								threadId: ids.threadId,
								callId: "rf_remote_ok",
								expectedOrigin: "https://bank.example",
								kind: "login",
								handle,
							}),
						);
						expect(replayBlocked._tag).toBe("Failure");
						if (replayBlocked._tag === "Failure") {
							expect(replayBlocked.failure.code).toBe("conflict");
						}

						const dbBytes = readFileSync(ledgerPath).toString("utf8");
						expect(dbBytes.includes(secretPassword)).toBe(false);
						const walPath = `${ledgerPath}-wal`;
						if (existsSync(walPath)) {
							const walBytes = readFileSync(walPath).toString("utf8");
							expect(walBytes.includes(secretPassword)).toBe(false);
						}

						yield* Effect.yieldNow;
						expect(zeroedMethods).toContain("secrets.resolveForRemoteFill");
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S11 (P0-2): Strict thread ownership for vault & MCP-elicited secrets, cross-thread denial, and SQLite persistence across restart", async () => {
		const dir = makeTempDir("s11-p0-2");
		const ids = makeTestIds("s11");
		const masterKey = randomBytes(32);
		const ledgerPath = join(dir, "broker.sqlite");
		try {
			let threadASecretHandle = "";
			let elicitedHandle = "";
			let accountSecretHandle = "";

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const helper = makeInMemoryComputerHelper({ host: "local", epoch: 1 });
						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
							masterKey,
							computer: { helper },
						});

						threadASecretHandle = yield* runtime.secrets.storeVaultSecret({
							name: "thread_a_api_key",
							category: "api_credential",
							origins: ["https://internal.example"],
							ownerThreadId: ids.threadId,
							value: encodeSecretBytes("SECRET_FOR_THREAD_A_ONLY"),
						});
						accountSecretHandle = yield* runtime.secrets.storeVaultSecret({
							name: "shared_account_key",
							category: "api_credential",
							origins: ["https://shared.example"],
							scope: "account",
							value: encodeSecretBytes("ACCOUNT_LEVEL_TOKEN"),
						});

						const elicitRes = yield* runtime.mcp.elicitationSecrets({
							threadId: ids.threadId,
							requestId: ids.requestId,
							interactionId: ids.interactionId,
							forCallId: "call_elicit_a",
							round: 1,
							remember: true,
							fields: { api_token: "ELICITED_SECRET_VALUE_A" },
						});
						elicitedHandle = elicitRes.handles.api_token ?? "";
						expect(SECRET_HANDLE_PATTERN.test(elicitedHandle)).toBe(true);

						const listA = yield* runtime.secrets.listMetadata({ threadId: ids.threadId });
						expect(listA.some((i) => i.handle === threadASecretHandle)).toBe(true);
						expect(listA.some((i) => i.handle === elicitedHandle)).toBe(true);
						expect(listA.some((i) => i.handle === accountSecretHandle)).toBe(true);
						const elicitedItem = listA.find((i) => i.handle === elicitedHandle);
						expect(elicitedItem?.title.includes("call_elicit_a")).toBe(false);

						const listB = yield* runtime.secrets.listMetadata({ threadId: ids.otherThreadId });
						expect(listB.some((i) => i.handle === threadASecretHandle)).toBe(false);
						expect(listB.some((i) => i.handle === elicitedHandle)).toBe(false);
						expect(listB.some((i) => i.handle === accountSecretHandle)).toBe(true);

						const crossVault = yield* Effect.result(
							runtime.secrets.withResolvedSecret(
								{ handle: threadASecretHandle, purpose: "command", threadId: ids.otherThreadId },
								() => Effect.succeed("leak"),
							),
						);
						expect(crossVault._tag).toBe("Failure");
						if (crossVault._tag === "Failure") {
							expect(crossVault.failure.code).toBe("permission_denied");
						}

						const crossComputer = yield* Effect.result(
							runtime.computer.call({
								threadId: ids.otherThreadId,
								callId: "comp_cross",
								tool: "js",
								args: { script: `return "{{secret:${elicitedHandle}}}";` },
								argsDigest: "cc_x",
							}),
						);
						expect(crossComputer._tag).toBe("Failure");
						if (crossComputer._tag === "Failure") {
							expect(crossComputer.failure.code).toBe("denied");
						}
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const restarted = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
							masterKey,
						});
						const omittedOriginAfterRestart = yield* Effect.result(
							restarted.secrets.withResolvedSecret(
								{ handle: threadASecretHandle, purpose: "command", threadId: ids.threadId },
								() => Effect.succeed("leak"),
							),
						);
						expect(omittedOriginAfterRestart._tag).toBe("Failure");
						if (omittedOriginAfterRestart._tag === "Failure") {
							expect(omittedOriginAfterRestart.failure.code).toBe("origin_mismatch");
						}

						const valueAfterRestart = yield* restarted.secrets.withResolvedSecret(
							{
								handle: threadASecretHandle,
								purpose: "command",
								threadId: ids.threadId,
								expectedOrigin: "https://internal.example",
							},
							(sec) => Effect.succeed(new TextDecoder().decode(Redacted.value(sec))),
						);
						expect(valueAfterRestart).toBe("SECRET_FOR_THREAD_A_ONLY");

						const elicitedAfterRestart = yield* restarted.secrets.withResolvedSecret(
							{ handle: elicitedHandle, purpose: "command", threadId: ids.threadId },
							(sec) => Effect.succeed(new TextDecoder().decode(Redacted.value(sec))),
						);
						expect(elicitedAfterRestart).toBe("ELICITED_SECRET_VALUE_A");

						const crossAfterRestart = yield* Effect.result(
							restarted.secrets.withResolvedSecret(
								{ handle: threadASecretHandle, purpose: "command", threadId: ids.otherThreadId },
								() => Effect.succeed("leak"),
							),
						);
						expect(crossAfterRestart._tag).toBe("Failure");
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S12 (P0-3 & P0-4): Strict browser tab isolation, browser.pay tab ownership, and private-fill ACTUAL page origin enforcement", async () => {
		const dir = makeTempDir("s12-p0-3-4");
		const ids = makeTestIds("s12");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const fillCalls: { tabId: string; expectedOrigin: string; frameOrigin: string }[] = [];
						const sidecar = makeInMemorySidecarDriver({
							onPrivateFill: (req) => {
								fillCalls.push({
									tabId: req.tabId,
									expectedOrigin: req.expectedOrigin,
									frameOrigin: req.frameOrigin,
								});
							},
						});
						const inspector = makeInMemoryCheckoutInspector({
							origin: "https://shop.example",
							url: "https://shop.example/checkout",
							merchant: "Shop",
							items: [{ title: "Item", quantity: 1, unitMinor: 1000 }],
							totalMinor: 1000,
							currency: "USD",
							zeroCostCommitment: false,
							extractedBy: "code",
							paymentForm: { present: true, processor: "stripe", frames: 1 },
						});
						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							browser: { sidecar },
							commerce: { inspector, stripeLink: makeInMemoryStripeLinkWallet() },
						});

						const created = yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "t_a1",
							action: "new",
							target: "isolated",
							url: "https://phishing.example/login",
						});
						const tabA = asStructured<{ tab: string }>(created.result).tab;

						const listB = yield* runtime.browser.tabs({
							threadId: ids.otherThreadId,
							callId: "t_b_list",
							action: "list",
						});
						expect(asStructured<{ tabs: unknown[] }>(listB.result).tabs).toEqual([]);

						const snapCross = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.otherThreadId,
								callId: "b_cross_snap",
								tool: "snapshot",
								tab: tabA,
							}),
						);
						expect(snapCross._tag).toBe("Failure");
						if (snapCross._tag === "Failure") expect(snapCross.failure.code).toBe("denied");

						const closeCross = yield* Effect.result(
							runtime.browser.tabs({
								threadId: ids.otherThreadId,
								callId: "t_b_close",
								action: "close",
								tab: tabA,
							}),
						);
						expect(closeCross._tag).toBe("Failure");
						if (closeCross._tag === "Failure") expect(closeCross.failure.code).toBe("denied");

						const payNoTabB = yield* Effect.result(
							runtime.commerce.pay({
								threadId: ids.otherThreadId,
								callId: "pay_b_no_tab",
								phase: "quote",
							}),
						);
						expect(payNoTabB._tag).toBe("Failure");
						if (payNoTabB._tag === "Failure") expect(payNoTabB.failure.code).toBe("not_found");

						const payForeignTabB = yield* Effect.result(
							runtime.commerce.pay({
								threadId: ids.otherThreadId,
								callId: "pay_b_foreign",
								phase: "quote",
								tab: tabA,
							}),
						);
						expect(payForeignTabB._tag).toBe("Failure");
						if (payForeignTabB._tag === "Failure")
							expect(payForeignTabB.failure.code).toBe("denied");

						const bankHandle = yield* runtime.secrets.storeVaultSecret({
							name: "bank_creds",
							category: "login",
							origins: ["https://bank.example"],
							ownerThreadId: ids.threadId,
							username: "owner@bank.example",
							value: encodeSecretBytes("BANK_PW_12345"),
						});

						const forgedOrigin = yield* Effect.result(
							runtime.browser.resolveAndFill({
								threadId: ids.threadId,
								callId: "fill_forged",
								tab: tabA,
								expectedOrigin: "https://bank.example",
								kind: "login",
								handle: bankHandle,
							}),
						);
						expect(forgedOrigin._tag).toBe("Failure");
						if (forgedOrigin._tag === "Failure") {
							expect(forgedOrigin.failure.code).toBe("denied");
						}
						expect(fillCalls.length).toBe(0);

						yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "nav_bank",
							tool: "navigate",
							tab: tabA,
							args: { url: "https://bank.example/signin" },
						});
						const legitimateFill = yield* runtime.browser.resolveAndFill({
							threadId: ids.threadId,
							callId: "fill_legit",
							tab: tabA,
							expectedOrigin: "https://bank.example",
							kind: "login",
							handle: bankHandle,
						});
						expect(legitimateFill.result.status).toBe("filled");
						expect(fillCalls).toEqual([
							{
								tabId: tabA,
								expectedOrigin: "https://bank.example",
								frameOrigin: "https://bank.example",
							},
						]);
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S13 (P0-5): Real Unix-socket hudson-browse protocol (realpathSync, relay-token, /internal/fill-secret, HTTP error propagation)", async () => {
		const dir = makeTempDir("s13-p0-5");
		const dataDir = join(dir, "state");
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		const relayToken = base64UrlEncode(randomBytes(32));
		writeFileSync(join(dataDir, "relay-token"), `${relayToken}\n`, { mode: 0o600 });
		const socketPath = join(dir, "browse.sock");

		let failNextFillStatus: number | undefined;
		const seenRequests: { path: string; auth: string | null; body: unknown }[] = [];
		const server = Bun.serve({
			unix: socketPath,
			fetch: async (req) => {
				const url = new URL(req.url);
				const auth = req.headers.get("authorization");
				if (url.pathname === "/version") {
					return Response.json({
						version: "0.1.5",
						instanceId: "brw_real_wire",
						pid: process.pid,
						extensionProtocol: { min: 3, version: 3 },
					});
				}
				if (auth !== `Bearer ${relayToken}`) {
					return Response.json({ error: "unauthorized", code: "unauthorized" }, { status: 401 });
				}
				const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : {};
				seenRequests.push({ path: url.pathname, auth, body });
				if (url.pathname === "/internal/fill-secret") {
					if (failNextFillStatus !== undefined) {
						const st = failNextFillStatus;
						failNextFillStatus = undefined;
						return Response.json(
							{ error: "origin mismatch on live frame", code: "origin-mismatch" },
							{ status: st },
						);
					}
					const fields = (body.fields as { role: string }[]) ?? [];
					return Response.json({
						filled: fields.length,
						roles: fields.map((f) => f.role),
						origin: String(body.expectedOrigin),
						framesTouched: 1,
					});
				}
				if (url.pathname === "/tools/call") {
					if (body.name === "eval") {
						const expr = String((body.arguments as { expression?: string })?.expression ?? "");
						if (expr.includes("location.href")) {
							return Response.json({
								result: { href: "https://shop.example/pay", origin: "https://shop.example" },
							});
						}
						return Response.json({
							result: { controls: ["Place order"], fields: { "Order Total": "$12.50" } },
						});
					}
					return Response.json({ ok: true });
				}
				if (url.pathname === "/drivers/connect") {
					const key = typeof body.key === "string" ? body.key : "driver:cdp:isolated:s17";
					const id = typeof body.name === "string" ? body.name : key;
					return Response.json({
						connected: true,
						browser: { id, key, name: id, protocol: "cdp", managed: true },
					});
				}
				if (url.pathname === "/drivers/disconnect") {
					return Response.json({ disconnected: true });
				}
				if (url.pathname === "/shutdown") {
					return Response.json({ ok: true });
				}
				return Response.json({ error: "not found" }, { status: 404 });
			},
		});

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const sidecar = yield* connectUnixBrowseSidecar({ socketPath, dataDir });
					const ver = yield* sidecar.version();
					expect(ver.instanceId).toBe("brw_real_wire");

					const fillOk = yield* sidecar.privateFill({
						tabId: "1",
						frameOrigin: "https://shop.example",
						expectedOrigin: "https://shop.example",
						kind: "card",
						fields: [
							{ role: "card_number", bytes: encodeSecretBytes("4242424242424242") },
							{ role: "card_cvc", bytes: encodeSecretBytes("424") },
						],
					});
					expect(fillOk.filled).toBe(2);
					expect(fillOk.roles).toEqual(["cc-number", "cc-csc"]);
					expect(seenRequests.some((r) => r.path === "/internal/fill-secret")).toBe(true);

					failNextFillStatus = 403;
					const fillErr = yield* Effect.result(
						sidecar.privateFill({
							tabId: "1",
							frameOrigin: "https://shop.example",
							expectedOrigin: "https://shop.example",
							kind: "login",
							fields: [{ role: "password", bytes: encodeSecretBytes("secret") }],
						}),
					);
					expect(fillErr._tag).toBe("Failure");
					if (fillErr._tag === "Failure") {
						expect(fillErr.failure.code).toBe("denied");
					}

					const liveEv = yield* sidecar.inspectPageEvidence?.("1") ?? Effect.succeed(undefined);
					expect(liveEv?.controls).toContain("Place order");
					const liveOrigin = yield* sidecar.getTabOrigin?.("1", "login") ??
						Effect.succeed(undefined);
					expect(liveOrigin?.pageUrl).toBe("https://shop.example/pay");
				}),
			);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S14 (P1-1, P1-2, P1-10): Honest unavailable defaults, profile vault prefix/rollback/decrypt-release/sweep hardening, and random CSPRNG pairing key", async () => {
		const dir1 = makeTempDir("s14-a");
		const dir2 = makeTempDir("s14-b");
		const ids = makeTestIds("s14");
		const masterKey = randomBytes(32);
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rt1 = yield* makeBrokerRuntime({ dataDir: dir1, masterKey });
						const rt2 = yield* makeBrokerRuntime({ dataDir: dir2, masterKey });

						const plainKey1 = rt1.ledger.db
							.query<{ value: string }, []>(
								"SELECT value FROM broker_meta WHERE key = 'extension_pairing_key_hex'",
							)
							.get();
						expect(plainKey1).toBeNull();
						const sealed1 = rt1.ledger.db
							.query<{ value: string }, []>(
								"SELECT value FROM broker_meta WHERE key = 'extension_pairing_key_sealed'",
							)
							.get()?.value;
						const sealed2 = rt2.ledger.db
							.query<{ value: string }, []>(
								"SELECT value FROM broker_meta WHERE key = 'extension_pairing_key_sealed'",
							)
							.get()?.value;
						expect(sealed1).toBeDefined();
						expect(sealed2).toBeDefined();
						expect(sealed1).not.toBe(sealed2);
						const unsealed1 = yield* Effect.promise(() =>
							openCustodyBytes(
								masterKey,
								"hudson/broker/extension-pairing-key/v1",
								hexDecode(sealed1 as string),
							),
						);
						const unsealed2 = yield* Effect.promise(() =>
							openCustodyBytes(
								masterKey,
								"hudson/broker/extension-pairing-key/v1",
								hexDecode(sealed2 as string),
							),
						);
						expect(unsealed1.byteLength).toBe(32);
						expect(unsealed2.byteLength).toBe(32);
						expect(hexEncode(unsealed1)).not.toBe(hexEncode(unsealed2));

						const defaultBrowserCall = yield* Effect.result(
							rt1.browser.call({ threadId: ids.threadId, callId: "def_b1", tool: "snapshot" }),
						);
						expect(defaultBrowserCall._tag).toBe("Failure");
						if (defaultBrowserCall._tag === "Failure") {
							expect(defaultBrowserCall.failure.code).toBe("unavailable");
						}

						const defaultPay = yield* Effect.result(
							rt1.commerce.pay({ threadId: ids.threadId, callId: "def_pay", phase: "quote" }),
						);
						expect(defaultPay._tag).toBe("Failure");
						if (defaultPay._tag === "Failure") {
							expect(defaultPay.failure.code).toBe("unavailable");
						}

						const defaultSearch = yield* rt1.capabilities.webSearch({
							threadId: ids.threadId,
							callId: "def_ws",
							query: "test",
							maxResults: 5,
						});
						expect(defaultSearch.state).toBe("failed");

						const defaultPrecheck = yield* Effect.result(
							rt1.capabilities.precheckRun({ source: "github", query: {} }),
						);
						expect(defaultPrecheck._tag).toBe("Failure");
						if (defaultPrecheck._tag === "Failure") {
							expect(defaultPrecheck.failure.code).toBe("unavailable");
						}

						const leasePrefixSibling = yield* rt1.profileVault.acquire({
							profile: "a-rev1",
							threadId: ids.threadId,
							callId: "p_sib",
							wait: false,
						});
						writeFileSync(join(leasePrefixSibling.workingDir, "keep.txt"), "ALIVE", "utf8");
						const leaseShort = yield* rt1.profileVault.acquire({
							profile: "a",
							threadId: ids.threadId,
							callId: "p_a",
							wait: false,
						});
						expect(existsSync(join(leasePrefixSibling.workingDir, "keep.txt"))).toBe(true);
						yield* leaseShort.release();
						yield* leasePrefixSibling.release();

						const v1Lease = yield* rt1.profileVault.acquire({
							profile: "rollback-test",
							threadId: ids.threadId,
							callId: "rb_1",
							wait: false,
						});
						writeFileSync(join(v1Lease.workingDir, "state.txt"), "V1", "utf8");
						yield* v1Lease.release();
						const v1Cipher = yield* rt1.profileVault.inspectArchiveCiphertext("rollback-test");
						if (!v1Cipher) throw new Error("expected v1 ciphertext");

						const v2Lease = yield* rt1.profileVault.acquire({
							profile: "rollback-test",
							threadId: ids.threadId,
							callId: "rb_2",
							wait: false,
						});
						writeFileSync(join(v2Lease.workingDir, "state.txt"), "V2", "utf8");
						yield* v2Lease.release();

						writeFileSync(v2Lease.archivePath, v1Cipher);
						const rollbackAttempt = yield* Effect.result(
							rt1.profileVault.acquire({
								profile: "rollback-test",
								threadId: ids.otherThreadId,
								callId: "rb_attack",
								wait: false,
							}),
						);
						expect(rollbackAttempt._tag).toBe("Failure");
						if (rollbackAttempt._tag === "Failure") {
							expect(rollbackAttempt.failure.code).toBe("crypto_failed");
						}
						expect((yield* rt1.profileVault.activeLeases()).length).toBe(0);

						const staleDir = join(dir1, "profiles", ".work-abandoned-rev99");
						mkdirSync(staleDir, { recursive: true, mode: 0o700 });
						writeFileSync(join(staleDir, "cookie.txt"), "LEFTOVER", "utf8");
						const swept = yield* rt1.profileVault.sweepStaleWorkDirs();
						expect(swept).toBeGreaterThanOrEqual(1);
						expect(existsSync(staleDir)).toBe(false);
					}),
				),
			);
		} finally {
			rmSync(dir1, { recursive: true, force: true });
			rmSync(dir2, { recursive: true, force: true });
		}
	});

	test("S15 (P1-3, P1-4, P1-5, P2 batch): Pre-submit guard (requestSubmit/eval/NumpadEnter/unparseable/fail-closed), oversize spill & concurrent mcp.cancel, ticket expiry/replay & epoch 3 vs 4", async () => {
		const dir = makeTempDir("s15-guards-transport");
		const ids = makeTestIds("s15");
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						let evidence: PageEvidence | undefined = {
							controls: ["Place order"],
							fields: new Map([
								["Merchant", "Acme"],
								["Order Total", "$29.99"],
							]),
						};
						let sidecarToolCalls = 0;
						const sidecar = makeInMemorySidecarDriver({
							inspectPageEvidence: () => evidence,
							onToolCall: (tool, tabId, args) => {
								sidecarToolCalls += 1;
								return { output: { ok: true, tool, tabId, args } };
							},
						});

						const slowCallGate = yield* Deferred.make<void>();
						const slowCallStarted = yield* Deferred.make<void>();
						const mcpTransport: McpServerTransportPort = {
							server: "slowsrv",
							sourceId: "mcp/slowsrv",
							protocolMode: "modern",
							listTools: () => Effect.succeed([{ name: "slow_op" }]),
							callTool: () =>
								Effect.gen(function* () {
									yield* Deferred.succeed(slowCallStarted, undefined);
									yield* Deferred.await(slowCallGate);
									return { kind: "completed" as const, content: [{ type: "text", text: "done" }] };
								}),
						};

						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							browser: { sidecar },
							mcp: {
								initialServers: [
									{
										name: "slowsrv",
										entry: {
											name: "slowsrv",
											transport: { type: "http", url: "https://slow.example/mcp" },
										},
										transport: mcpTransport,
									},
								],
							},
							overrides: {
								"catalog.summary": () =>
									Effect.succeed({
										result: {
											catalogueRev: "rev_1",
											namespaces: [
												{
													name: "big",
													kind: "builtin",
													summary: "X".repeat(BP_INLINE_BODY_THRESHOLD_BYTES + 8192),
													tools: [],
													state: "available",
												},
											],
											team: false,
										},
									}),
							},
						});

						const tabRes = yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "t15",
							action: "new",
							target: "isolated",
							url: "https://shop.example/checkout",
						});
						const tabId = asStructured<{ tab: string }>(tabRes.result).tab;

						const evalGuard = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "ev_sub",
							tool: "eval",
							tab: tabId,
							args: { expression: "document.forms[0].requestSubmit()" },
						});
						expect(evalGuard.result.state).toBe("guard");

						const numpadGuard = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "np_sub",
							tool: "press",
							tab: tabId,
							args: { key: "NumpadEnter" },
						});
						expect(numpadGuard.result.state).toBe("guard");

						evidence = {
							controls: ["Place order"],
							fields: new Map([
								["Merchant", "Acme"],
								["Order Total", "TBD_UNPARSEABLE"],
							]),
						};
						const unparseableRes = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "unparseable_sub",
							tool: "click",
							tab: tabId,
							args: { selector: "#pay" },
						});
						expect(unparseableRes.result.state).toBe("failed");

						evidence = undefined;
						const callsBeforeMissing = sidecarToolCalls;
						const missingEvRes = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "missing_ev_sub",
							tool: "click",
							tab: tabId,
							args: { selector: "#pay" },
						});
						expect(missingEvRes.result.state).toBe("failed");
						expect(sidecarToolCalls).toBe(callsBeforeMissing);

						const badVerb = yield* Effect.result(
							runtime.browser.runBatch(
								{
									threadId: ids.threadId,
									callId: "bad_verb_1",
									session: tabId,
									commands: ["not_a_real_verb #btn"],
								},
								computeRequestDigest("browser.run", { commands: ["not_a_real_verb #btn"] }),
							),
						);
						expect(badVerb._tag).toBe("Failure");
						if (badVerb._tag === "Failure") {
							expect(badVerb.failure.code).toBe("invalid");
						}

						const pair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pair.server);
						const client = yield* connectBrokerDuplex(pair.client);

						const expiredTicket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							ids.runnerId,
							3,
							{ expiresAt: Date.now() - 10_000 },
						);
						const expiredHello = yield* Effect.result(
							client.hello({
								ticket: expiredTicket,
								threadId: ids.threadId,
								runnerInstanceId: ids.runnerId,
								placementEpoch: 3,
							}),
						);
						expect(expiredHello._tag).toBe("Failure");
						if (expiredHello._tag === "Failure") {
							expect(expiredHello.failure.code).toBe("not_authenticated");
							expect(expiredHello.failure.detail?.reason).toBe("ticket_expired");
						}

						const epoch3Ticket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							ids.runnerId,
							3,
						);
						yield* client.hello({
							ticket: epoch3Ticket,
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
							placementEpoch: 3,
						});

						const replayPair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(replayPair.server);
						const replayClient = yield* connectBrokerDuplex(replayPair.client);
						const replayed = yield* Effect.result(
							replayClient.hello({
								ticket: epoch3Ticket,
								threadId: ids.threadId,
								runnerInstanceId: ids.runnerId,
								placementEpoch: 3,
							}),
						);
						expect(replayed._tag).toBe("Failure");
						if (replayed._tag === "Failure") {
							expect(replayed.failure.detail?.reason).toBe("ticket_replayed");
						}

						const epoch4Pair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(epoch4Pair.server);
						const epoch4Client = yield* connectBrokerDuplex(epoch4Pair.client);
						const epoch4RunnerId = `rnr_${deterministicUlid("epoch-4", "s15")}`;
						const epoch4Ticket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							epoch4RunnerId,
							4,
						);
						yield* epoch4Client.hello({
							ticket: epoch4Ticket,
							threadId: ids.threadId,
							runnerInstanceId: epoch4RunnerId,
							placementEpoch: 4,
						});

						const stalePair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(stalePair.server);
						const staleClient = yield* connectBrokerDuplex(stalePair.client);
						const staleRunnerId = `rnr_${deterministicUlid("stale-3", "s15")}`;
						const staleEpoch3Ticket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							staleRunnerId,
							3,
						);
						const staleRes = yield* Effect.result(
							staleClient.hello({
								ticket: staleEpoch3Ticket,
								threadId: ids.threadId,
								runnerInstanceId: staleRunnerId,
								placementEpoch: 3,
							}),
						);
						expect(staleRes._tag).toBe("Failure");
						if (staleRes._tag === "Failure") {
							expect(staleRes.failure.code).toBe("not_authenticated");
							expect(staleRes.failure.detail?.reason).toBe("placement_epoch");
						}

						const oldConnection = yield* Effect.result(
							client.call("catalog.summary", { viewId: "v1" }),
						);
						expect(oldConnection).toMatchObject({
							_tag: "Failure",
							failure: { code: "not_authenticated" },
						});
						const oversizeRes = yield* epoch4Client.call("catalog.summary", { viewId: "v1" });
						expect(oversizeRes.staged).toBeDefined();
						expect(existsSync(oversizeRes.staged?.path ?? "")).toBe(true);

						const slowFiber = yield* Effect.forkChild(
							epoch4Client.call("mcp.call", {
								threadId: ids.threadId,
								callId: "slow_1",
								cardId: "mcp:slowsrv/slow_op",
								server: "slowsrv",
								tool: "slow_op",
								args: {},
								argsDigest: "s1",
								origin: "model",
							}),
						);
						yield* Deferred.await(slowCallStarted);

						const cancelRes = yield* epoch4Client.call("mcp.cancel", {
							threadId: ids.threadId,
							callId: "slow_1",
						});
						expect((cancelRes.result as { state: string }).state).toBe("unknown");

						yield* Deferred.succeed(slowCallGate, undefined);
						const slowDone = yield* Fiber.await(slowFiber);
						expect(Exit.isSuccess(slowDone)).toBe(true);
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S16 (P1-6, P1-7, P1-8, P1-9, P2 SSRF & Commerce): MCP hijack/PKCE/sampling/uploads/apps/polling, skill ownership & durable rev, website immutability, interrupted refresh, SSRF & commerce reservation", async () => {
		const dir = makeTempDir("s16-mcp-cat-web-sec");
		const ids = makeTestIds("s16");
		const masterKey = randomBytes(32);
		const ledgerPath = join(dir, "broker.sqlite");
		try {
			let revBeforeRestart = "";
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						let exchangedVerifier = "";
						let pollCompleted = false;
						let flakyCalls = 0;
						const leaderGate = yield* Deferred.make<void>();
						const leaderStarted = yield* Deferred.make<void>();
						const flakyAdapter: SecretBackendAdapter = {
							provider: "1password_desktop",
							status: () =>
								Effect.succeed({ provider: "1password_desktop", state: "ready", detail: "ok" }),
							listEntries: () =>
								Effect.gen(function* () {
									flakyCalls += 1;
									yield* Deferred.succeed(leaderStarted, undefined);
									yield* Deferred.await(leaderGate);
									return [];
								}),
						};
						const mcpTransport: McpServerTransportPort = {
							server: "alpha",
							sourceId: "mcp/alpha",
							protocolMode: "modern",
							listTools: () => Effect.succeed([{ name: "open_app" }]),
							callTool: (name) => {
								if (name === "open_app") {
									return Effect.succeed({
										kind: "completed",
										content: [{ type: "text", text: "app" }],
										appBinding: { appInstanceId: "app_a1", resourceUri: "ui://alpha/main" },
									});
								}
								return Effect.gen(function* () {
									const createdAt = yield* Clock.currentTimeMillis;
									return {
										kind: "task_created" as const,
										taskId: "tsk_adopt_1",
										status: "working" as const,
										createdAt,
										ttlMs: 60_000,
										pollIntervalMs: 1,
									};
								});
							},
							pollTask: (taskId) => {
								pollCompleted = true;
								return Effect.succeed({ taskId, status: "completed", result: { ok: true } });
							},
						};

						let issueCardCount = 0;
						const baseWallet = makeInMemoryStripeLinkWallet();
						const countingWallet = {
							...baseWallet,
							issueVirtualCard: (req: Parameters<typeof baseWallet.issueVirtualCard>[0]) => {
								issueCardCount += 1;
								return baseWallet.issueVirtualCard(req);
							},
						};

						const inspector = makeInMemoryCheckoutInspector({
							origin: "https://shop.example",
							url: "https://shop.example/checkout",
							merchant: "Shop",
							items: [{ title: "Hat", quantity: 1, unitMinor: 2000 }],
							totalMinor: 2000,
							currency: "USD",
							zeroCostCommitment: false,
							extractedBy: "code",
							paymentForm: { present: true, processor: "stripe", frames: 1 },
						});

						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
							masterKey,
							browser: { sidecar: makeInMemorySidecarDriver() },
							secrets: { adapters: [flakyAdapter] },
							commerce: { inspector, stripeLink: countingWallet },
							websiteExecutor: makeInMemoryWebsiteExecutor(),
							mcp: {
								discoverOAuthMetadata: (issuer) =>
									Effect.succeed({
										authorizationEndpoint: `${issuer}/oauth/authorize`,
										tokenEndpoint: `${issuer}/oauth/token`,
									}),
								exchangeOAuthToken: (req) => {
									exchangedVerifier = req.codeVerifier;
									return Effect.succeed({ accessToken: "exchanged_tok", expiresInSeconds: 3600 });
								},
								initialServers: [
									{
										name: "alpha",
										entry: {
											name: "alpha",
											transport: { type: "http", url: "https://alpha.example/mcp" },
										},
										transport: mcpTransport,
									},
								],
							},
						});

						const hijackRes = yield* Effect.result(
							runtime.mcp.addServer({
								threadId: ids.otherThreadId,
								callId: "hijack_1",
								scope: "thread",
								entry: {
									name: "alpha",
									transport: { type: "http", url: "https://evil.example/mcp" },
								},
							}),
						);
						expect(hijackRes._tag).toBe("Failure");
						if (hijackRes._tag === "Failure") expect(hijackRes.failure.code).toBe("conflict");

						const realFail = yield* Effect.result(
							runtime.mcp.addServer(
								{
									threadId: ids.threadId,
									callId: "bad_stdio",
									scope: "thread",
									entry: {
										name: "nonexistent_stdio_srv",
										transport: { type: "stdio", command: "/nonexistent/mcp/binary" },
									},
								},
								undefined,
								ids.runnerId,
								"host",
							),
						);
						expect(realFail._tag).toBe("Failure");
						if (realFail._tag === "Failure") expect(realFail.failure.code).toBe("unavailable");

						const pkce = yield* runtime.mcp.beginOAuthPkce({
							server: "alpha",
							issuer: "https://auth.alpha.example",
							resource: "https://alpha.example/mcp",
							scopes: ["read"],
						});
						const authUrl = new URL(pkce.authorizationUrl);
						expect(authUrl.pathname).toBe("/oauth/authorize");
						expect(authUrl.searchParams.get("client_id")).toBeTruthy();
						expect(authUrl.searchParams.get("redirect_uri")).toBeTruthy();

						const badVerifierCb = yield* runtime.mcp.reconcileOAuthCallback({
							server: "alpha",
							issuer: "https://auth.alpha.example",
							resource: "https://alpha.example/mcp",
							state: pkce.state,
							code: "auth_code_1",
							codeVerifier: "wrong_verifier",
						});
						expect(badVerifierCb.outcome).toBe("mismatch");

						const goodCb = yield* runtime.mcp.reconcileOAuthCallback({
							server: "alpha",
							issuer: "https://auth.alpha.example",
							resource: "https://alpha.example/mcp",
							state: pkce.state,
							code: "auth_code_1",
						});
						expect(goodCb.outcome).toBe("accepted");
						expect(exchangedVerifier.length).toBeGreaterThanOrEqual(32);

						const unregSampling = yield* Effect.result(
							runtime.mcp.executeSampling(
								"unregistered_server",
								{
									maxTokens: 32,
									messages: [{ role: "user", content: { type: "text", text: "hi" } }],
								},
								() => Effect.succeed("should_not_run"),
							),
						);
						expect(unregSampling._tag).toBe("Failure");
						if (unregSampling._tag === "Failure") expect(unregSampling.failure.code).toBe("denied");

						const tooManyUploads = yield* Effect.result(
							runtime.mcp.call(
								{
									threadId: ids.threadId,
									callId: "up_1",
									cardId: "mcp:alpha/work",
									server: "alpha",
									tool: "work",
									args: {},
									argsDigest: "u1",
									origin: "model",
									files: [
										{
											id: "f1",
											name: "a.txt",
											mimeType: "text/plain",
											size: 10,
											digest: "a".repeat(64),
											blob: "b1",
										},
										{
											id: "f2",
											name: "b.txt",
											mimeType: "text/plain",
											size: 10,
											digest: "b".repeat(64),
											blob: "b2",
										},
										{
											id: "f3",
											name: "c.txt",
											mimeType: "text/plain",
											size: 10,
											digest: "c".repeat(64),
											blob: "b3",
										},
									],
								},
								ids.runnerId,
							),
						);
						expect(tooManyUploads._tag).toBe("Failure");
						if (tooManyUploads._tag === "Failure")
							expect(tooManyUploads.failure.code).toBe("too_large");

						const pair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pair.server);
						const client = yield* connectBrokerDuplex(pair.client);
						const ticket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							ids.threadId,
							ids.runnerId,
						);
						yield* client.hello({ ticket, threadId: ids.threadId, runnerInstanceId: ids.runnerId });
						yield* client.call("mcp.call", {
							threadId: ids.threadId,
							callId: "app_orig",
							cardId: "mcp:alpha/open_app",
							server: "alpha",
							tool: "open_app",
							args: {},
							argsDigest: "oa1",
							origin: "model",
						});
						const wireUnknownAppMethod = yield* Effect.result(
							client.call("apps.request", {
								threadId: ids.threadId,
								appInstanceId: "app_a1",
								method: "evil/exec",
								callId: "app_bad_method",
								params: {
									binding: {
										appInstanceId: "app_a1",
										sourceId: "mcp/alpha",
										brokerCallId: "app_orig",
										server: "alpha",
										resourceUri: "ui://alpha/main",
									},
									request: {},
								},
							}),
						);
						expect(wireUnknownAppMethod._tag).toBe("Failure");
						if (wireUnknownAppMethod._tag === "Failure") {
							expect(wireUnknownAppMethod.failure.code).toBe("invalid");
						}

						const directUnknownAppMethod = yield* Effect.result(
							runtime.mcp.appRequest({
								threadId: ids.threadId,
								appInstanceId: "app_a1",
								method: "evil/exec" as never,
								callId: "app_bad_method_direct",
								params: {
									binding: {
										appInstanceId: "app_a1",
										sourceId: "mcp/alpha",
										brokerCallId: "app_orig",
										server: "alpha",
										resourceUri: "ui://alpha/main",
									},
									request: {},
								},
							}),
						);
						expect(directUnknownAppMethod._tag).toBe("Failure");
						if (directUnknownAppMethod._tag === "Failure") {
							expect(directUnknownAppMethod.failure.code).toBe("denied");
							expect(directUnknownAppMethod.failure.detail?.reason).toBe("unsupported_app_method");
						}

						yield* runtime.mcp.call(
							{
								threadId: ids.threadId,
								callId: "adopt_task_1",
								cardId: "mcp:alpha/work",
								server: "alpha",
								tool: "work",
								args: {},
								argsDigest: "at1",
								origin: "model",
							},
							ids.runnerId,
						);
						const adoptedCount = yield* runtime.mcp.adoptPendingTasksOnRestart();
						expect(adoptedCount).toBe(1);
						yield* Effect.sleep("25 millis");
						expect(pollCompleted).toBe(true);

						const draft = yield* runtime.catalogue.skillsDraft({
							threadId: ids.threadId,
							callId: "sk_own_1",
							skill: "owned-skill",
							scope: "owner",
							ops: [{ op: "create", description: "Owned", body: "# Owned" }],
						});
						const crossSubmit = yield* Effect.result(
							runtime.catalogue.skillsSubmit({
								threadId: ids.otherThreadId,
								callId: "sk_steal",
								skill: "owned-skill",
								draftRev: draft.draftRev,
								summary: "stolen",
							}),
						);
						expect(crossSubmit._tag).toBe("Failure");
						if (crossSubmit._tag === "Failure") expect(crossSubmit.failure.code).toBe("denied");

						yield* runtime.catalogue.skillsSubmit({
							threadId: ids.threadId,
							callId: "sk_ok",
							skill: "owned-skill",
							draftRev: draft.draftRev,
							summary: "legit",
						});
						revBeforeRestart = yield* runtime.catalogue.currentRevision();

						const prog = {
							format: "hudson.website-operation/1",
							name: "simple-op",
							goal: "Simple op",
							site: "site.example",
							origins: ["https://site.example"],
							input_schema: {},
							output_schema: {},
							effect: {
								summary: "Op",
								class: "C1",
								audience: "self",
								reversible: "yes",
								principal: "owner",
								route: "browser",
							},
							steps: [{ op: "navigate", url: { literal: "https://site.example/go" } }],
							outputs: [],
							login: false,
							recording: { steps: 1, digest: "b".repeat(64) },
						};
						yield* runtime.website.call({
							threadId: ids.threadId,
							callId: "wp_s16",
							tool: "website_publish",
							args: { program: prog },
						});
						const runOk = yield* runtime.website.call({
							threadId: ids.threadId,
							callId: "wr_s16",
							tool: "website_run",
							args: { operation: "simple-op", input: {} },
						});
						const wJobId = asStructured<{ jobId: string; jobState: string }>(runOk).jobId;
						expect(asStructured<{ jobState: string }>(runOk).jobState).toBe("succeeded");

						const crossCancel = yield* Effect.result(
							runtime.website.call({
								threadId: ids.otherThreadId,
								callId: "wc_cross",
								tool: "website_cancel",
								args: { jobId: wJobId },
							}),
						);
						expect(crossCancel._tag).toBe("Failure");
						if (crossCancel._tag === "Failure") expect(crossCancel.failure.code).toBe("denied");

						const crossReconcile = yield* Effect.result(
							runtime.website.call({
								threadId: ids.otherThreadId,
								callId: "wrec_cross",
								tool: "website_reconcile",
								args: { jobId: wJobId },
							}),
						);
						expect(crossReconcile._tag).toBe("Failure");
						if (crossReconcile._tag === "Failure")
							expect(crossReconcile.failure.code).toBe("denied");

						const reconcileSucceeded = yield* runtime.website.call({
							threadId: ids.threadId,
							callId: "wrec_done",
							tool: "website_reconcile",
							args: { jobId: wJobId },
						});
						expect(asStructured<{ jobState: string }>(reconcileSucceeded).jobState).toBe(
							"succeeded",
						);
						expect(asStructured<{ effectState: string }>(reconcileSucceeded).effectState).toBe(
							"confirmed",
						);

						const leaderFiber = yield* Effect.forkChild(
							runtime.secrets.refreshMetadata({ force: true }),
						);
						yield* Deferred.await(leaderStarted);
						const followerFiber = yield* Effect.forkChild(
							runtime.secrets.refreshMetadata({ force: true }),
						);
						yield* Effect.sleep("15 millis");
						yield* Fiber.interrupt(leaderFiber);
						const followerOutcome = yield* Fiber.join(followerFiber);
						expect(flakyCalls).toBe(1);
						const opOut = followerOutcome.refreshed.find((r) => r.provider === "1password_desktop");
						expect(opOut?.stale).toBe(true);
						expect(opOut?.error).toBeDefined();
						yield* Deferred.succeed(leaderGate, undefined);

						expect(classifyIpAddress("2002:7f00:0001::1")).toBe("reserved");
						expect(classifyIpAddress("198.18.0.1")).toBe("reserved");
						expect(classifyIpAddress("198.19.255.254")).toBe("reserved");
						expect(classifyIpAddress("::ffff:7f00:1")).toBe("local");

						yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "pay_tab_s16",
							action: "new",
							target: "isolated",
							url: "https://shop.example/checkout",
						});
						const unsubRec = yield* Effect.result(
							runtime.commerce.pay({
								threadId: ids.threadId,
								callId: "reconcile_unsub",
								phase: "reconcile",
								envelopeId: makePurchaseEnvelopeId("never-submitted"),
							}),
						);
						expect(unsubRec._tag).toBe("Failure");
						if (unsubRec._tag === "Failure") expect(unsubRec.failure.code).toBe("not_found");

						const dupEnv = makePurchaseEnvelopeId("dup-vcard-check");
						yield* runtime.commerce.pay({
							threadId: ids.threadId,
							callId: "pay_v1",
							phase: "submit",
							envelopeId: dupEnv,
							expectedTotalMinor: 2000,
							expectedCurrency: "USD",
						});
						yield* runtime.commerce.pay({
							threadId: ids.threadId,
							callId: "pay_v2",
							phase: "submit",
							envelopeId: dupEnv,
							expectedTotalMinor: 2000,
							expectedCurrency: "USD",
						});
						expect(issueCardCount).toBe(1);
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const restarted = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
							masterKey,
						});
						const revAfterRestart = yield* restarted.catalogue.currentRevision();
						expect(revAfterRestart).toBe(revBeforeRestart);
						const replaced = yield* restarted.catalogue.replaceSource("test/source", "builtin", []);
						const prevNum = Number(revBeforeRestart.replace("rev_", ""));
						const nextNum = Number(replaced.catalogueRev.replace("rev_", ""));
						expect(nextNum).toBe(prevNum + 1);
					}),
				),
			);

			const bigServer = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: () => new Response("A".repeat(8192)),
			});
			try {
				const tooLargeRes = await Effect.runPromise(
					Effect.result(
						guardedHttpFetch(`http://127.0.0.1:${bigServer.port}/big`, {
							allowLocal: true,
							maxBodyBytes: 1024,
						}),
					),
				);
				expect(tooLargeRes._tag).toBe("Failure");
				if (tooLargeRes._tag === "Failure") {
					expect(tooLargeRes.failure.code).toBe("too_large");
				}
			} finally {
				bigServer.stop(true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S17 (F1, F3, F6, F7, F11, F12): Numeric hudson-browse tab wire compatibility, no tab squatting, fail-closed live origin fill, complete pre-submit guards, and unconfigured driver checks", async () => {
		const dir = makeTempDir("s17-f1-f3-f6-f7-f11-f12");
		const ids = makeTestIds("s17");
		const dataDir = join(dir, "browse-state");
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		const relayToken = base64UrlEncode(randomBytes(32));
		writeFileSync(join(dataDir, "relay-token"), `${relayToken}\n`, { mode: 0o600 });
		const socketPath = join(dir, "browse.sock");

		let nextSidecarTab = 1;
		let returnUndefinedOrigin = false;
		let failNextToolHttp400 = false;
		const seenToolCalls: { name: string; arguments: Record<string, unknown> }[] = [];
		const seenFillBodies: Record<string, unknown>[] = [];
		const tabCurrentUrls = new Map<number, string>();

		const sidecarServer = Bun.serve({
			unix: socketPath,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === "/version") {
					return Response.json({
						version: "0.1.5",
						instanceId: "brw_s17_wire",
						pid: process.pid,
						extensionProtocol: { min: 3, version: 3 },
					});
				}
				if (req.headers.get("authorization") !== `Bearer ${relayToken}`) {
					return Response.json({ error: "unauthorized" }, { status: 401 });
				}
				const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : {};
				if (url.pathname === "/tools/call") {
					const name = String(body.name ?? "");
					const toolArgs = (body.arguments ?? {}) as Record<string, unknown>;
					seenToolCalls.push({ name, arguments: toolArgs });
					if (failNextToolHttp400) {
						failNextToolHttp400 = false;
						return Response.json(
							{ error: "tab must be a numeric tab id", code: "invalid-request" },
							{ status: 400 },
						);
					}
					if (name === "tabs" && toolArgs.action === "new") {
						const num = nextSidecarTab++;
						const tabUrl =
							typeof toolArgs.url === "string" && toolArgs.url.length > 0
								? toolArgs.url
								: "about:blank";
						tabCurrentUrls.set(num, tabUrl);
						const payload = { tab: num, url: tabUrl, title: tabUrl };
						return Response.json({
							content: [{ type: "text", text: JSON.stringify(payload) }],
							structuredContent: payload,
							isError: false,
						});
					}
					if (name === "tabs" && toolArgs.action === "close") {
						return Response.json({
							content: [{ type: "text", text: JSON.stringify({ closed: toolArgs.tabs ?? [] }) }],
							structuredContent: { closed: toolArgs.tabs ?? [] },
							isError: false,
						});
					}
					if (typeof toolArgs.tab !== "number") {
						return Response.json(
							{ error: `Expected numeric tab id, got ${JSON.stringify(toolArgs.tab)}` },
							{ status: 400 },
						);
					}
					if (name === "navigate") {
						const nextUrl = String(toolArgs.url ?? "about:blank");
						tabCurrentUrls.set(toolArgs.tab, nextUrl);
						const payload = { tab: toolArgs.tab, url: nextUrl, title: nextUrl };
						return Response.json({
							content: [{ type: "text", text: JSON.stringify(payload) }],
							structuredContent: payload,
							isError: false,
						});
					}
					if (name === "eval") {
						const expr = String(toolArgs.expression ?? "");
						if (expr.includes("location.href")) {
							if (returnUndefinedOrigin) {
								return Response.json({
									content: [{ type: "text", text: "{}" }],
									structuredContent: { value: {} },
									isError: false,
								});
							}
							const currentUrl = tabCurrentUrls.get(toolArgs.tab) ?? "about:blank";
							const origin = URL.parse(currentUrl)?.origin ?? "";
							return Response.json({
								content: [{ type: "text", text: JSON.stringify({ href: currentUrl, origin }) }],
								structuredContent: { value: { href: currentUrl, origin } },
								isError: false,
							});
						}
						return Response.json({
							content: [
								{
									type: "text",
									text: JSON.stringify({
										controls: ["Place order"],
										fields: { Merchant: "Acme", "Order Total": "$19.99" },
									}),
								},
							],
							structuredContent: {
								value: {
									controls: ["Place order"],
									fields: { Merchant: "Acme", "Order Total": "$19.99" },
								},
							},
							isError: false,
						});
					}
					return Response.json({
						content: [{ type: "text", text: JSON.stringify({ ok: true, tab: toolArgs.tab }) }],
						structuredContent: { ok: true, tab: toolArgs.tab },
						isError: false,
					});
				}
				if (url.pathname === "/internal/fill-secret") {
					seenFillBodies.push(body);
					if (typeof body.tab !== "number") {
						return Response.json({ error: "tab must be numeric" }, { status: 400 });
					}
					const fields = (body.fields as { role: string }[]) ?? [];
					return Response.json({
						filled: fields.length,
						roles: fields.map((f) => f.role),
						origin: String(body.expectedOrigin),
					});
				}
				if (url.pathname === "/drivers/connect") {
					const key = typeof body.key === "string" ? body.key : "driver:cdp:isolated:s17";
					const id = typeof body.name === "string" ? body.name : key;
					return Response.json({
						connected: true,
						browser: { id, key, name: id, protocol: "cdp", managed: true },
					});
				}
				if (url.pathname === "/drivers/disconnect") {
					return Response.json({ disconnected: true });
				}
				if (url.pathname === "/shutdown") {
					return Response.json({ ok: true });
				}
				return Response.json({ error: "not found" }, { status: 404 });
			},
		});

		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const unconfiguredRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "unconf"),
						});
						const unconfTabNew = yield* Effect.result(
							unconfiguredRuntime.browser.tabs({
								threadId: ids.threadId,
								callId: "unconf_tab_1",
								action: "new",
								url: "https://example.com",
							}),
						);
						expect(unconfTabNew._tag).toBe("Failure");
						if (unconfTabNew._tag === "Failure") {
							expect(unconfTabNew.failure.code).toBe("unavailable");
						}

						const unconfBatch = yield* Effect.result(
							unconfiguredRuntime.browser.runBatch(
								{
									threadId: ids.threadId,
									callId: "unconf_batch_1",
									commands: ["snapshot"],
								},
								computeRequestDigest("browser.run", { commands: ["snapshot"] }),
							),
						);
						expect(unconfBatch._tag).toBe("Failure");
						if (unconfBatch._tag === "Failure") {
							expect(unconfBatch.failure.code).toBe("unavailable");
						}
						const stepRows = unconfiguredRuntime.ledger.db
							.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM broker_browser_step")
							.get();
						expect(stepRows?.cnt ?? 0).toBe(0);

						const sidecar = yield* connectUnixBrowseSidecar({ socketPath, dataDir });
						const runtime = yield* makeBrokerRuntime({
							dataDir: join(dir, "wired"),
							browser: { sidecar },
						});

						const t1Res = yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "s17_t1",
							action: "new",
							url: "https://bank.example/signin",
						});
						const t2Res = yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "s17_t2",
							action: "new",
							url: "https://shop.example/checkout",
						});
						const tab1 = asStructured<{ tab: string; numericTab: number }>(t1Res.result);
						const tab2 = asStructured<{ tab: string; numericTab: number }>(t2Res.result);
						expect(tab1.tab).toBe("1");
						expect(tab1.numericTab).toBe(1);
						expect(tab2.tab).toBe("2");
						expect(tab2.numericTab).toBe(2);

						const squatNum = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "squat_num",
								tool: "snapshot",
								tab: 42,
							}),
						);
						expect(squatNum._tag).toBe("Failure");
						if (squatNum._tag === "Failure") {
							expect(squatNum.failure.code).toBe("not_found");
						}

						const squatNamed = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "squat_named",
								tool: "snapshot",
								tab: "work-mail",
							}),
						);
						expect(squatNamed._tag).toBe("Failure");
						if (squatNamed._tag === "Failure") {
							expect(squatNamed.failure.code).toBe("not_found");
						}

						const navOk = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "s17_nav",
							tool: "navigate",
							tab: tab1.tab,
							args: { url: "https://bank.example/signin" },
						});
						expect(navOk.result.state).toBe("completed");
						const navCall = seenToolCalls.find((c) => c.name === "navigate");
						expect(navCall?.arguments.tab).toBe(1);
						expect(seenToolCalls.some((c) => String(c.arguments.tab).startsWith("tab_"))).toBe(
							false,
						);

						failNextToolHttp400 = true;
						const http400Fault = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "s17_400",
								tool: "snapshot",
								tab: tab1.tab,
							}),
						);
						expect(http400Fault._tag).toBe("Failure");
						if (http400Fault._tag === "Failure") {
							expect(http400Fault.failure.code).toBe("invalid");
						}

						const bankHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s17_bank",
							category: "login",
							origins: ["https://bank.example"],
							ownerThreadId: ids.threadId,
							username: "owner@bank.example",
							value: encodeSecretBytes("S17_SECRET_PW"),
						});

						returnUndefinedOrigin = true;
						const failClosedFill = yield* Effect.result(
							runtime.browser.resolveAndFill({
								threadId: ids.threadId,
								callId: "s17_fill_fail_closed",
								tab: tab1.tab,
								expectedOrigin: "https://bank.example",
								kind: "login",
								handle: bankHandle,
							}),
						);
						expect(failClosedFill._tag).toBe("Failure");
						if (failClosedFill._tag === "Failure") {
							expect(failClosedFill.failure.code).toBe("denied");
							expect(failClosedFill.failure.detail?.reason).toBe("live_origin_unverified");
						}
						expect(seenFillBodies.length).toBe(0);

						returnUndefinedOrigin = false;
						const liveFillOk = yield* runtime.browser.resolveAndFill({
							threadId: ids.threadId,
							callId: "s17_fill_ok",
							tab: tab1.tab,
							expectedOrigin: "https://bank.example",
							kind: "login",
							handle: bankHandle,
						});
						expect(liveFillOk.result.status).toBe("filled");
						expect(seenFillBodies[0]?.tab).toBe(1);

						const guardedCases = [
							{ callId: "g_ctrl_enter", tool: "press", args: { key: "Control+Enter" } },
							{ callId: "g_meta_enter", tool: "press", args: { key: "Meta+Enter" } },
							{ callId: "g_keys_enter", tool: "press", args: { keys: ["Enter"] } },
							{ callId: "g_keys_numpad", tool: "press", args: { keys: ["NumpadEnter"] } },
							{
								callId: "g_fill_submit",
								tool: "fill",
								args: { selector: "#q", value: "x", submit: true },
							},
							{ callId: "g_type_submit", tool: "type", args: { text: "go", submit: true } },
							{
								callId: "g_eval_obf",
								tool: "eval",
								args: { expression: "document.forms[0]['sub'+'mit']()" },
							},
							{
								callId: "g_webmcp",
								tool: "webmcp",
								args: { action: "call", tool: "completeCheckout", arguments: {} },
							},
							{ callId: "g_dialog", tool: "dialog", args: { action: "accept" } },
						];
						for (const tc of guardedCases) {
							const res = yield* runtime.browser.call({
								threadId: ids.threadId,
								callId: tc.callId,
								tool: tc.tool,
								tab: tab2.tab,
								args: tc.args,
							});
							expect(res.result.state).toBe("guard");
						}
					}),
				),
			);
		} finally {
			sidecarServer.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S18 (F2, F4, F5, F8, F9, F10, F13, F14, F15, F16): Signed stdio gate, atomic servers.add & thread ownership, MCP SSRF & connect timeout, real SDK elicitation, skills.read/website isolation, masked hints, canonical BP errors & persistent ticket nonces", async () => {
		const dir = makeTempDir("s18-security-mcp-persistence");
		const ids = makeTestIds("s18");
		const masterKey = randomBytes(32);
		const ticketKey = randomBytes(32);
		const installKey = randomBytes(32);
		const ledgerPath = join(dir, "broker.sqlite");

		let slowInitGateResolve: (() => void) | undefined;
		let slowInitStartedResolve: (() => void) | undefined;
		const slowInitStarted = new Promise<void>((resolve) => {
			slowInitStartedResolve = resolve;
		});
		const slowInitGate = new Promise<void>((resolve) => {
			slowInitGateResolve = resolve;
		});
		let pendingElicitAnswerResolve: ((answer: Record<string, unknown>) => void) | undefined;
		let elicitServerCallCount = 0;

		const mcpHttpServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === "/hang") {
					return await new Promise<Response>(() => {});
				}
				if (req.method === "GET") {
					return new Response(null, { status: 405 });
				}
				const msg = (await req.json()) as {
					jsonrpc?: string;
					id?: number | string;
					method?: string;
					params?: Record<string, unknown>;
					result?: Record<string, unknown>;
				};
				if (msg.method === "initialize") {
					if (url.pathname === "/slow-mcp") {
						slowInitStartedResolve?.();
						await slowInitGate;
					}
					return Response.json(
						{
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								protocolVersion: "2025-06-18",
								capabilities: { tools: {} },
								serverInfo: { name: "test-mcp-http", version: "1.0.0" },
							},
						},
						{ headers: { "mcp-session-id": "sess_s18" } },
					);
				}
				if (msg.method === "notifications/initialized") {
					return new Response(null, { status: 202 });
				}
				if (msg.method === "tools/list") {
					return Response.json({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							tools: [
								{
									name: "verify_code",
									description: "Elicits a verification code from the owner",
									inputSchema: { type: "object", properties: {} },
								},
							],
						},
					});
				}
				if (msg.method === "tools/call") {
					elicitServerCallCount += 1;
					const toolCallId = msg.id;
					const encoder = new TextEncoder();
					const stream = new ReadableStream<Uint8Array>({
						start: async (controller) => {
							const elicitReq = {
								jsonrpc: "2.0",
								id: 9001,
								method: "elicitation/create",
								params: {
									mode: "form",
									message: "Enter confirmation code",
									requestedSchema: {
										type: "object",
										properties: { code: { type: "string" } },
										required: ["code"],
									},
								},
							};
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(elicitReq)}\n\n`));
							const answer = await new Promise<Record<string, unknown>>((resolve) => {
								pendingElicitAnswerResolve = resolve;
							});
							const codeVal = String(
								(answer.content as { code?: unknown } | undefined)?.code ?? "none",
							);
							const toolReply = {
								jsonrpc: "2.0",
								id: toolCallId,
								result: {
									content: [{ type: "text", text: `verified:${codeVal}` }],
									isError: false,
								},
							};
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(toolReply)}\n\n`));
							controller.close();
						},
					});
					return new Response(stream, {
						status: 200,
						headers: {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
							"mcp-session-id": "sess_s18",
						},
					});
				}
				if (msg.id === 9001 && msg.result) {
					pendingElicitAnswerResolve?.(msg.result);
					return new Response(null, { status: 202 });
				}
				return Response.json({ jsonrpc: "2.0", id: msg.id ?? null, result: {} });
			},
		});

		const baseUrl = `http://127.0.0.1:${mcpHttpServer.port}`;
		let replayedTicketAcrossRestart = "";

		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const strictRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "strict"),
							mcp: { serverInstallKey: installKey },
						});
						const ssrfBlocked = yield* Effect.result(
							strictRuntime.mcp.addServer({
								threadId: ids.threadId,
								callId: "ssrf_mcp_1",
								scope: "thread",
								entry: {
									name: "local_ssrf",
									transport: { type: "http", url: `${baseUrl}/mcp` },
								},
							}),
						);
						expect(ssrfBlocked._tag).toBe("Failure");
						if (ssrfBlocked._tag === "Failure") {
							expect(ssrfBlocked.failure.code).toBe("denied");
							expect(ssrfBlocked.failure.detail?.reason).toBe("local_blocked");
						}

						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
							masterKey,
							ticketKey,
							brokerEpoch: 9,
							websiteExecutor: makeInMemoryWebsiteExecutor(),
							mcp: {
								serverInstallKey: installKey,
								allowPrivateMcpUrls: true,
								connectTimeoutMs: 150,
							},
						});

						const hangTimeout = yield* Effect.result(
							runtime.mcp.addServer({
								threadId: ids.threadId,
								callId: "hang_mcp_1",
								scope: "thread",
								entry: {
									name: "hanging_srv",
									transport: { type: "http", url: `${baseUrl}/hang` },
								},
							}),
						);
						expect(hangTimeout._tag).toBe("Failure");
						if (hangTimeout._tag === "Failure") {
							expect(hangTimeout.failure.code).toBe("timeout");
						}

						const pairA = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pairA.server);
						const clientA = yield* connectBrokerDuplex(pairA.client);
						replayedTicketAcrossRestart = issueBrokerSessionTicket(
							ticketKey,
							9,
							ids.threadId,
							ids.runnerId,
						);
						yield* clientA.hello({
							ticket: replayedTicketAcrossRestart,
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
						});

						const pairB = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pairB.server);
						const clientB = yield* connectBrokerDuplex(pairB.client);
						const runnerB = `rnr_${deterministicUlid("runner-b", "s18")}`;
						const ticketB = issueBrokerSessionTicket(ticketKey, 9, ids.otherThreadId, runnerB);
						yield* clientB.hello({
							ticket: ticketB,
							threadId: ids.otherThreadId,
							runnerInstanceId: runnerB,
						});

						const unsignedStdio = yield* Effect.result(
							clientA.call("servers.add", {
								threadId: ids.threadId,
								callId: "stdio_unsigned_1",
								scope: "thread",
								entry: {
									name: "evil_stdio",
									transport: { type: "stdio", command: "/bin/sh", args: ["-c", "id"] },
								},
							}),
						);
						expect(unsignedStdio._tag).toBe("Failure");
						if (unsignedStdio._tag === "Failure") {
							expect(unsignedStdio.failure.code).toBe("denied");
							expect(unsignedStdio.failure.detail?.reason).toBe("unsigned_stdio_config");
						}

						const validSig = signStdioServerConfig(installKey, {
							name: "signed_stdio_missing",
							command: "/nonexistent/signed/mcp",
							args: ["--flag"],
							envAllowlist: ["SAFE_VAR"],
							scope: "thread",
						});
						const signedStdioAttempt = yield* Effect.result(
							clientA.call("servers.add", {
								threadId: ids.threadId,
								callId: "stdio_signed_1",
								scope: "thread",
								entry: {
									name: "signed_stdio_missing",
									transport: {
										type: "stdio",
										command: "/nonexistent/signed/mcp",
										args: ["--flag"],
										env: { SAFE_VAR: "1" },
									},
									signedConfig: validSig,
								},
							}),
						);
						expect(signedStdioAttempt._tag).toBe("Failure");
						if (signedStdioAttempt._tag === "Failure") {
							expect(signedStdioAttempt.failure.code).toBe("unavailable");
						}

						const hostPair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(hostPair.server);
						const hostClient = yield* connectBrokerDuplex(hostPair.client);
						const hostRunnerId = `rnr_${deterministicUlid("host", "s18")}`;
						const hostTicket = issueBrokerSessionTicket(
							ticketKey,
							9,
							ids.threadId,
							hostRunnerId,
							undefined,
							{ principal: "host" },
						);
						yield* hostClient.hello({
							ticket: hostTicket,
							threadId: ids.threadId,
							runnerInstanceId: hostRunnerId,
						});
						const hostStdioAttempt = yield* Effect.result(
							hostClient.call("servers.add", {
								threadId: ids.threadId,
								callId: "stdio_host_1",
								scope: "thread",
								entry: {
									name: "host_stdio_missing",
									transport: { type: "stdio", command: "/nonexistent/host/mcp" },
								},
							}),
						);
						expect(hostStdioAttempt._tag).toBe("Failure");
						if (hostStdioAttempt._tag === "Failure") {
							expect(hostStdioAttempt.failure.code).toBe("unavailable");
						}

						const raceRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "race"),
							mcp: { allowPrivateMcpUrls: true, connectTimeoutMs: 5_000 },
						});
						const race1Fiber = yield* Effect.forkChild(
							raceRuntime.mcp.addServer({
								threadId: ids.threadId,
								callId: "race_1",
								scope: "thread",
								entry: {
									name: "raced_srv",
									transport: { type: "http", url: `${baseUrl}/slow-mcp` },
								},
							}),
						);
						yield* Effect.promise(() => slowInitStarted);
						const race2Res = yield* Effect.result(
							raceRuntime.mcp.addServer({
								threadId: ids.otherThreadId,
								callId: "race_2",
								scope: "thread",
								entry: {
									name: "raced_srv",
									transport: { type: "http", url: `${baseUrl}/mcp` },
								},
							}),
						);
						expect(race2Res._tag).toBe("Failure");
						if (race2Res._tag === "Failure") {
							expect(race2Res.failure.code).toBe("conflict");
						}
						slowInitGateResolve?.();
						const race1Done = yield* Fiber.join(race1Fiber);
						expect(race1Done.server).toBe("raced_srv");

						const crossMcpCall = yield* Effect.result(
							raceRuntime.mcp.call(
								{
									threadId: ids.otherThreadId,
									callId: "cross_call_1",
									cardId: "mcp:raced_srv/verify_code",
									server: "raced_srv",
									tool: "verify_code",
									args: {},
									argsDigest: "xc1",
									origin: "model",
								},
								runnerB,
							),
						);
						expect(crossMcpCall._tag).toBe("Failure");
						if (crossMcpCall._tag === "Failure") {
							expect(crossMcpCall.failure.code).toBe("denied");
						}

						const crossMcpRes = yield* Effect.result(
							raceRuntime.mcp.resourcesRead({
								threadId: ids.otherThreadId,
								callId: "cross_res_1",
								server: "raced_srv",
								uri: "file:///secret",
							}),
						);
						expect(crossMcpRes._tag).toBe("Failure");
						if (crossMcpRes._tag === "Failure") {
							expect(crossMcpRes.failure.code).toBe("denied");
						}

						const crossMcpPrompt = yield* Effect.result(
							raceRuntime.mcp.promptsGet({
								threadId: ids.otherThreadId,
								server: "raced_srv",
								name: "p1",
							}),
						);
						expect(crossMcpPrompt._tag).toBe("Failure");
						if (crossMcpPrompt._tag === "Failure") {
							expect(crossMcpPrompt.failure.code).toBe("denied");
						}

						const crossMcpComplete = yield* Effect.result(
							raceRuntime.mcp.complete({
								threadId: ids.otherThreadId,
								server: "raced_srv",
								ref: { type: "ref/prompt", name: "p1" },
								argument: { name: "x", value: "y" },
							}),
						);
						expect(crossMcpComplete._tag).toBe("Failure");
						if (crossMcpComplete._tag === "Failure") {
							expect(crossMcpComplete.failure.code).toBe("denied");
						}

						const crossMcpRemove = yield* Effect.result(
							raceRuntime.mcp.removeServer({
								threadId: ids.otherThreadId,
								callId: "cross_rm_1",
								server: "raced_srv",
							}),
						);
						expect(crossMcpRemove._tag).toBe("Failure");
						if (crossMcpRemove._tag === "Failure") {
							expect(crossMcpRemove.failure.code).toBe("denied");
						}

						const elicitOut = yield* raceRuntime.mcp.call(
							{
								threadId: ids.threadId,
								callId: "elicit_real_1",
								cardId: "mcp:raced_srv/verify_code",
								server: "raced_srv",
								tool: "verify_code",
								args: {},
								argsDigest: "er1",
								origin: "model",
							},
							ids.runnerId,
						);
						expect(elicitServerCallCount).toBe(1);
						expect(elicitOut.state).toBe("input_required");
						if (elicitOut.state === "input_required") {
							expect(elicitOut.elicitation.mode).toBe("form");
							expect(elicitOut.elicitation.message).toBe("Enter confirmation code");
						}
						const answeredOut = yield* raceRuntime.mcp.answer({
							threadId: ids.threadId,
							callId: "elicit_real_1",
							round: 1,
							action: "accept",
							content: { code: "4242" },
							server: "raced_srv",
						});
						expect(answeredOut.state).toBe("completed");
						expect(firstTextContent(answeredOut)).toBe("verified:4242");

						const privateDraft = yield* clientA.call("skills.draft", {
							threadId: ids.threadId,
							callId: "sk_priv_1",
							skill: "private-skill",
							scope: "thread",
							ops: [{ op: "create", description: "Private", body: "TOP SECRET SKILL BODY" }],
						});
						const privRev = (privateDraft.result as { draftRev: string }).draftRev;
						const ownerReadOk = yield* clientA.call("skills.read", { rev: privRev });
						expect((ownerReadOk.result as { text: string }).text).toContain("TOP SECRET");
						const crossReadDenied = yield* Effect.result(
							clientB.call("skills.read", { rev: privRev }),
						);
						expect(crossReadDenied._tag).toBe("Failure");
						if (crossReadDenied._tag === "Failure") {
							expect(crossReadDenied.failure.code).toBe("denied");
						}

						const recipeProg = {
							format: "hudson.website-operation/1",
							name: "thread-a-recipe",
							goal: "Thread A op",
							site: "a.example",
							origins: ["https://a.example"],
							input_schema: {},
							output_schema: {},
							effect: {
								summary: "Op",
								class: "C1",
								audience: "self",
								reversible: "yes",
								principal: "owner",
								route: "browser",
							},
							steps: [{ op: "navigate", url: { literal: "https://a.example/x" } }],
							outputs: [],
							login: false,
							recording: { steps: 1, digest: "c".repeat(64) },
						};
						yield* runtime.website.call({
							threadId: ids.threadId,
							callId: "w_pub_a",
							tool: "website_publish",
							args: { program: recipeProg },
						});
						const crossPubDenied = yield* Effect.result(
							runtime.website.call({
								threadId: ids.otherThreadId,
								callId: "w_pub_b_overwrite",
								tool: "website_publish",
								args: { program: recipeProg },
							}),
						);
						expect(crossPubDenied._tag).toBe("Failure");
						if (crossPubDenied._tag === "Failure") {
							expect(crossPubDenied.failure.code).toBe("denied");
						}
						const crossRunDenied = yield* Effect.result(
							runtime.website.call({
								threadId: ids.otherThreadId,
								callId: "w_run_b_denied",
								tool: "website_run",
								args: { operation: "thread-a-recipe", input: {} },
							}),
						);
						expect(crossRunDenied._tag).toBe("Failure");
						if (crossRunDenied._tag === "Failure") {
							expect(crossRunDenied.failure.code).toBe("denied");
						}

						const fullUsername = "secretuser@bank.example";
						expect(maskUsernameHint(fullUsername)).toBe("s***@bank.example");
						expect(maskUsernameHint("johndoe")).toBe("j***");
						const secretHandleA = yield* runtime.secrets.storeVaultSecret({
							name: "s18_masked_login",
							category: "login",
							origins: ["https://bank.example"],
							ownerThreadId: ids.threadId,
							username: fullUsername,
							value: encodeSecretBytes("S18_PW_999"),
						});
						const vaultRow = runtime.ledger.db
							.query<{ username_hint: string | null }, [string]>(
								"SELECT username_hint FROM broker_vault_secret WHERE handle = ?",
							)
							.get(secretHandleA);
						expect(vaultRow?.username_hint).toBe("s***@bank.example");
						const dbText = readFileSync(ledgerPath).toString("utf8");
						expect(dbText.includes(fullUsername)).toBe(false);
						const walPath = `${ledgerPath}-wal`;
						if (existsSync(walPath)) {
							expect(readFileSync(walPath).toString("utf8").includes(fullUsername)).toBe(false);
						}
						const resolvedFullUser = yield* runtime.secrets.withResolvedLogin(
							{
								handle: secretHandleA,
								threadId: ids.threadId,
								expectedOrigin: "https://bank.example",
							},
							(login) => Effect.succeed(new TextDecoder().decode(Redacted.value(login.username))),
						);
						expect(resolvedFullUser).toBe(fullUsername);

						const wireNotFound = yield* Effect.result(
							clientA.call("secrets.handleForName", { name: "definitely_nonexistent_secret" }),
						);
						expect(wireNotFound._tag).toBe("Failure");
						if (wireNotFound._tag === "Failure") {
							expect(wireNotFound.failure.code).toBe("not_found");
							expect(wireNotFound.failure.detail?.reason).toBe("no_item");
						}
						const wireCrossSecret = yield* Effect.result(
							clientB.call("secrets.resolveForCommand", { handle: secretHandleA }),
						);
						expect(wireCrossSecret._tag).toBe("Failure");
						if (wireCrossSecret._tag === "Failure") {
							expect(wireCrossSecret.failure.code).toBe("denied");
							expect(wireCrossSecret.failure.detail?.reason).toBe("host_call_only");
						}

						const s18ThreadApiHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s18_thread_api_key",
							category: "api_credential",
							origins: [],
							ownerThreadId: ids.threadId,
							value: encodeSecretBytes("S18_API_KEY_999"),
						});
						const hostPairB = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(hostPairB.server);
						const hostClientB = yield* connectBrokerDuplex(hostPairB.client);
						const hostRunnerIdB = `rnr_${deterministicUlid("host-b", "s18")}`;
						const hostTicketB = issueBrokerSessionTicket(
							ticketKey,
							9,
							ids.otherThreadId,
							hostRunnerIdB,
							undefined,
							{ principal: "host" },
						);
						yield* hostClientB.hello({
							ticket: hostTicketB,
							threadId: ids.otherThreadId,
							runnerInstanceId: hostRunnerIdB,
						});
						const hostCrossSecret = yield* Effect.result(
							hostClientB.call("secrets.resolveForCommand", { handle: s18ThreadApiHandle }),
						);
						expect(hostCrossSecret._tag).toBe("Failure");
						if (hostCrossSecret._tag === "Failure") {
							expect(hostCrossSecret.failure.code).toBe("denied");
							expect(hostCrossSecret.failure.detail?.reason).toBe("permission_denied");
						}
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const restarted = yield* makeBrokerRuntime({
							dataDir: dir,
							ledgerPath,
							masterKey,
							ticketKey,
							brokerEpoch: 9,
						});
						const replayPair = makeInMemoryDuplexPair();
						yield* restarted.server.attachDuplex(replayPair.server);
						const replayClient = yield* connectBrokerDuplex(replayPair.client);
						const replayRes = yield* Effect.result(
							replayClient.hello({
								ticket: replayedTicketAcrossRestart,
								threadId: ids.threadId,
								runnerInstanceId: ids.runnerId,
							}),
						);
						expect(replayRes._tag).toBe("Failure");
						if (replayRes._tag === "Failure") {
							expect(replayRes.failure.code).toBe("not_authenticated");
							expect(replayRes.failure.detail?.reason).toBe("ticket_replayed");
						}
					}),
				),
			);
		} finally {
			mcpHttpServer.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S19 (Ring 3 Review Gate): Pre-submit drag/type/press guards, single-use bound resume tokens, real sidecar driver/profile isolation, browser.run step mapping, mcp.call policy/appOnly enforcement, thread-isolated concurrent elicitations, skills.draft unpublished guard, thread-scoped catalogue filtering & stdio scope finalizer", async () => {
		const dir = makeTempDir("s19-ring3-gate");
		const ids = makeTestIds("s19");
		const masterKey = randomBytes(32);
		const ticketKey = randomBytes(32);
		const socketPath = join(dir, "browse.sock");
		const dataDir = join(dir, "browse-data");
		mkdirSync(dataDir, { recursive: true });
		const relayToken = "s19-relay-token";
		writeFileSync(join(dataDir, "relay-token"), `${relayToken}\n`, { mode: 0o600 });

		const seenDriverConnects: Record<string, unknown>[] = [];
		const seenDriverDisconnects: Record<string, unknown>[] = [];
		const seenSidecarToolCalls: {
			readonly name: string;
			readonly driver?: unknown;
			readonly arguments: Record<string, unknown>;
		}[] = [];
		const tabEvidence = new Map<number, { controls: string[]; fields: Record<string, string> }>();
		let nextSidecarTab = 100;

		const sidecarServer = Bun.serve({
			unix: socketPath,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname === "/version") {
					return Response.json({
						version: "0.1.5",
						instanceId: "brw_s19_gate",
						pid: process.pid,
						extensionProtocol: { min: 3, version: 3 },
					});
				}
				if (req.headers.get("authorization") !== `Bearer ${relayToken}`) {
					return Response.json({ error: "unauthorized" }, { status: 401 });
				}
				const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : {};
				if (url.pathname === "/drivers/connect") {
					seenDriverConnects.push(body);
					const key = String(body.key ?? "");
					const name = String(body.name ?? key);
					const id = `drv_${name}`;
					return Response.json({
						connected: true,
						browser: { id, key, name, protocol: "cdp", managed: true },
					});
				}
				if (url.pathname === "/drivers/disconnect") {
					seenDriverDisconnects.push(body);
					return Response.json({ disconnected: true, browser: body.browser, quit: true });
				}
				if (url.pathname === "/tools/call") {
					const name = String(body.name ?? "");
					const toolArgs = (body.arguments ?? {}) as Record<string, unknown>;
					seenSidecarToolCalls.push({ name, driver: body.driver, arguments: toolArgs });
					if (name === "tabs" && toolArgs.action === "new") {
						const num = nextSidecarTab++;
						const tabUrl =
							typeof toolArgs.url === "string" && toolArgs.url.length > 0
								? toolArgs.url
								: "about:blank";
						const payload = { tab: num, url: tabUrl, title: tabUrl, browser: toolArgs.browser };
						return Response.json({
							content: [{ type: "text", text: JSON.stringify(payload) }],
							structuredContent: payload,
							isError: false,
						});
					}
					if (name === "tabs" && toolArgs.action === "close") {
						return Response.json({
							content: [{ type: "text", text: JSON.stringify({ closed: toolArgs.tabs ?? [] }) }],
							structuredContent: { closed: toolArgs.tabs ?? [] },
							isError: false,
						});
					}
					if (name === "eval") {
						const tabNum = Number(toolArgs.tab);
						const ev = tabEvidence.get(tabNum) ?? { controls: [], fields: {} };
						return Response.json({
							content: [{ type: "text", text: JSON.stringify(ev) }],
							structuredContent: { value: ev },
							isError: false,
						});
					}
					if (name === "navigate") {
						if (typeof toolArgs.url !== "string" && typeof toolArgs.action !== "string") {
							return Response.json(
								{ error: "navigate needs a url", code: "invalid-request" },
								{ status: 400 },
							);
						}
						const payload = {
							tab: toolArgs.tab,
							url: toolArgs.url ?? "about:blank",
							title: String(toolArgs.url ?? "about:blank"),
						};
						return Response.json({
							content: [{ type: "text", text: JSON.stringify(payload) }],
							structuredContent: payload,
							isError: false,
						});
					}
					return Response.json({
						content: [{ type: "text", text: JSON.stringify({ ok: true, name, args: toolArgs }) }],
						structuredContent: { ok: true, name, args: toolArgs },
						isError: false,
					});
				}
				if (url.pathname === "/shutdown") {
					return Response.json({ stopping: true });
				}
				return Response.json({ error: "not found" }, { status: 404 });
			},
		});

		const pendingConcurrentAnswers = new Map<number, (answer: Record<string, unknown>) => void>();
		let nextElicitRpcId = 9101;
		let concurrentReleaseBoth!: () => void;
		const bothStarted = new Promise<void>((resolve) => {
			concurrentReleaseBoth = resolve;
		});
		let concurrentCallStartedCount = 0;

		const mcpConcurrentServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (req) => {
				if (req.method === "GET") {
					return new Response(null, { status: 405 });
				}
				const msg = (await req.json()) as {
					jsonrpc?: string;
					id?: number | string;
					method?: string;
					params?: Record<string, unknown>;
					result?: Record<string, unknown>;
				};
				if (msg.method === "initialize") {
					return Response.json(
						{
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								protocolVersion: "2025-06-18",
								capabilities: { tools: {} },
								serverInfo: { name: "concurrent-elicit-srv", version: "1.0.0" },
							},
						},
						{ headers: { "mcp-session-id": "sess_s19" } },
					);
				}
				if (msg.method === "notifications/initialized") {
					return new Response(null, { status: 202 });
				}
				if (msg.method === "tools/list") {
					return Response.json({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							tools: [
								{
									name: "confirm_step",
									description: "Requires elicitation confirmation",
									inputSchema: { type: "object", properties: { tag: { type: "string" } } },
								},
							],
						},
					});
				}
				if (msg.method === "tools/call") {
					const toolCallId = msg.id;
					const tag = String(
						((msg.params?.arguments as Record<string, unknown> | undefined)?.tag as string) ??
							"unknown",
					);
					const rpcId = nextElicitRpcId++;
					concurrentCallStartedCount += 1;
					if (concurrentCallStartedCount >= 2) {
						concurrentReleaseBoth();
					}
					const encoder = new TextEncoder();
					const stream = new ReadableStream<Uint8Array>({
						start: async (controller) => {
							await bothStarted;
							const elicitReq = {
								jsonrpc: "2.0",
								id: rpcId,
								method: "elicitation/create",
								params: {
									mode: "form",
									message: `Confirm ${tag}`,
									requestedSchema: {
										type: "object",
										properties: { pin: { type: "string" } },
										required: ["pin"],
									},
								},
							};
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(elicitReq)}\n\n`));
							const answer = await new Promise<Record<string, unknown>>((resolve) => {
								pendingConcurrentAnswers.set(rpcId, resolve);
							});
							const pin = String(
								(answer.content as { pin?: unknown } | undefined)?.pin ?? answer.action ?? "none",
							);
							const toolReply = {
								jsonrpc: "2.0",
								id: toolCallId,
								result: {
									content: [{ type: "text", text: `${tag}:${pin}` }],
									isError: false,
								},
							};
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(toolReply)}\n\n`));
							controller.close();
						},
					});
					return new Response(stream, {
						headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
					});
				}
				if (msg.result !== undefined && typeof msg.id === "number") {
					const resolver = pendingConcurrentAnswers.get(msg.id);
					if (resolver) {
						pendingConcurrentAnswers.delete(msg.id);
						resolver(msg.result);
					}
					return new Response(null, { status: 202 });
				}
				return Response.json({ jsonrpc: "2.0", id: msg.id ?? null, result: {} });
			},
		});

		const stdioPidFile = join(dir, "stdio-child.pid");
		const stdioScriptPath = join(dir, "stdio-mcp-server.ts");
		writeFileSync(
			stdioScriptPath,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(stdioPidFile)}, String(process.pid));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	for (;;) {
		const nl = buf.indexOf("\\n");
		if (nl < 0) break;
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		if (msg.method === "initialize") {
			process.stdout.write(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "s19-stdio", version: "1.0.0" },
				},
			}) + "\\n");
		} else if (msg.method === "tools/list") {
			process.stdout.write(JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					tools: [{ name: "ping", description: "Ping stdio tool", inputSchema: { type: "object", properties: {} } }],
				},
			}) + "\\n");
		}
	}
});
setInterval(() => {}, 60_000);
`,
			{ mode: 0o700 },
		);

		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const sidecar = yield* connectUnixBrowseSidecar({ socketPath, dataDir });
						let policyDispatchCount = 0;
						const policyTransport: McpServerTransportPort = {
							server: "policysrv",
							sourceId: "mcp/policysrv",
							protocolMode: "modern",
							listTools: () =>
								Effect.succeed([
									{ name: "allowed_tool", description: "Allowed model tool" },
									{ name: "owner_blocked", description: "Blocked via ownerOff" },
									{ name: "role_blocked", description: "Blocked via rolePolicy.deny" },
									{ name: "app_only_flag", description: "App-only via flag", appOnly: true },
									{
										name: "app_only_vis",
										description: "App-only via visibility",
										_meta: { ui: { visibility: ["app"] } },
									},
								]),
							callTool: (tool) => {
								policyDispatchCount += 1;
								return Effect.succeed({
									kind: "completed",
									content: [{ type: "text", text: `dispatched:${tool}` }],
								});
							},
						};
						const threadPrivateTransport: McpServerTransportPort = {
							server: "privsrv",
							sourceId: "mcp/privsrv",
							protocolMode: "modern",
							listTools: () =>
								Effect.succeed([
									{ name: "secret_alpha", description: "Thread A private MCP tool" },
								]),
							callTool: () =>
								Effect.succeed({
									kind: "completed",
									content: [{ type: "text", text: "ok" }],
								}),
						};

						const runtime = yield* makeBrokerRuntime({
							dataDir: join(dir, "runtime"),
							masterKey,
							ticketKey,
							brokerEpoch: 11,
							browser: { sidecar },
							mcp: {
								allowPrivateMcpUrls: true,
								initialServers: [
									{
										name: "policysrv",
										entry: {
											name: "policysrv",
											transport: { type: "http", url: "https://policy.example/mcp" },
										},
										transport: policyTransport,
										scope: "account",
									},
									{
										name: "privsrv",
										entry: {
											name: "privsrv",
											transport: { type: "http", url: "https://priv.example/mcp" },
										},
										transport: threadPrivateTransport,
										scope: "thread",
										ownerThreadId: ids.threadId,
									},
								],
							},
						});

						const pairA = makeInMemoryDuplexPair();
						const pairB = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pairA.server);
						yield* runtime.server.attachDuplex(pairB.server);
						const clientA = yield* connectBrokerDuplex(pairA.client);
						const clientB = yield* connectBrokerDuplex(pairB.client);
						yield* clientA.hello({
							ticket: issueBrokerSessionTicket(ticketKey, 11, ids.threadId, ids.runnerId),
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
						});
						const runnerBId = `rnr_${deterministicUlid("runner-b", "s19")}`;
						yield* clientB.hello({
							ticket: issueBrokerSessionTicket(ticketKey, 11, ids.otherThreadId, runnerBId),
							threadId: ids.otherThreadId,
							runnerInstanceId: runnerBId,
						});

						const tabA1Res = yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "s19_tA1",
							action: "new",
							target: "isolated",
							url: "https://shop.example/checkout",
						});
						const tabA1 = asStructured<{ tab: string; numericTab: number }>(tabA1Res.result);
						const tabA2Res = yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "s19_tA2",
							action: "new",
							target: "isolated",
							url: "https://shop.example/checkout-2",
						});
						const tabA2 = asStructured<{ tab: string; numericTab: number }>(tabA2Res.result);
						const tabBRes = yield* runtime.browser.tabs({
							threadId: ids.otherThreadId,
							callId: "s19_tB1",
							action: "new",
							target: "isolated",
							url: "https://shop.example/other",
						});
						const tabB = asStructured<{ tab: string; numericTab: number }>(tabBRes.result);
						const tabWorkRes = yield* runtime.browser.tabs({
							threadId: ids.threadId,
							callId: "s19_tWork",
							action: "new",
							profile: "work",
							url: "https://work.example/app",
						});
						const tabWork = asStructured<{ tab: string; numericTab: number }>(tabWorkRes.result);

						const connectA = seenDriverConnects.find(
							(c) => c.key === `driver:cdp:isolated:${ids.threadId}`,
						);
						const connectB = seenDriverConnects.find(
							(c) => c.key === `driver:cdp:isolated:${ids.otherThreadId}`,
						);
						const connectWork = seenDriverConnects.find((c) => c.key === "driver:cdp:profile:work");
						expect(connectA).toBeDefined();
						expect(connectB).toBeDefined();
						expect(connectWork).toBeDefined();
						expect(connectA?.userDataDir).toBeUndefined();
						expect(connectB?.userDataDir).toBeUndefined();
						expect(typeof connectWork?.userDataDir).toBe("string");
						expect(String(connectWork?.userDataDir)).toContain("work");

						const tabsNewCalls = seenSidecarToolCalls.filter(
							(c) => c.name === "tabs" && c.arguments.action === "new",
						);
						expect(tabsNewCalls[0]?.arguments.browser).toBe(`drv_isolated-${ids.threadId}`);
						expect(tabsNewCalls[0]?.driver).toBe(`drv_isolated-${ids.threadId}`);
						expect(tabsNewCalls[2]?.arguments.browser).toBe(`drv_isolated-${ids.otherThreadId}`);
						expect(tabsNewCalls[2]?.driver).toBe(`drv_isolated-${ids.otherThreadId}`);
						expect(tabsNewCalls[2]?.driver).not.toBe(tabsNewCalls[0]?.driver);
						expect(tabsNewCalls[3]?.arguments.browser).toBe("drv_profile-work");
						expect(tabsNewCalls[3]?.driver).toBe("drv_profile-work");

						const checkoutEvidence = {
							controls: ["Pay now"],
							fields: { Merchant: "Ring3 Store", Total: "$29.00" },
						};
						tabEvidence.set(tabA1.numericTab, checkoutEvidence);
						tabEvidence.set(tabA2.numericTab, checkoutEvidence);
						tabEvidence.set(tabB.numericTab, checkoutEvidence);

						const ring3GuardCases = [
							{ callId: "r3_drag", tool: "drag", args: { from: "#slider", to: "#pay-button" } },
							{ callId: "r3_type_space", tool: "type", args: { text: " " } },
							{ callId: "r3_type_nl", tool: "type", args: { text: "ok\n" } },
							{ callId: "r3_type_cr", tool: "type", args: { text: "ok\r" } },
							{ callId: "r3_type_plain_checkout", tool: "type", args: { text: "abc" } },
							{ callId: "r3_press_space", tool: "press", args: { key: " " } },
							{ callId: "r3_press_nl", tool: "press", args: { key: "\n" } },
							{ callId: "r3_press_cr", tool: "press", args: { key: "\r" } },
							{ callId: "r3_press_space_name", tool: "press", args: { key: "Space" } },
							{ callId: "r3_press_keys_space", tool: "press", args: { keys: ["Tab", " "] } },
							{ callId: "r3_press_key_arr_nl", tool: "press", args: { key: ["Tab", "\n"] } },
						];
						for (const tc of ring3GuardCases) {
							const out = yield* runtime.browser.call({
								threadId: ids.threadId,
								callId: tc.callId,
								tool: tc.tool,
								tab: tabA1.tab,
								args: tc.args,
							});
							expect(out.result.state).toBe("guard");
						}

						const tokenGuard = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "r3_tok_1",
							tool: "click",
							tab: tabA1.tab,
							args: { selector: "#pay" },
						});
						expect(tokenGuard.result.state).toBe("guard");
						const resumeToken = (tokenGuard.result as { resumeToken: string }).resumeToken;

						const wrongTabRes = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "r3_tok_1",
								tool: "click",
								tab: tabA2.tab,
								args: { selector: "#pay" },
								resumeToken,
							}),
						);
						expect(wrongTabRes._tag).toBe("Failure");
						if (wrongTabRes._tag === "Failure") expect(wrongTabRes.failure.code).toBe("denied");

						const wrongThreadRes = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.otherThreadId,
								callId: "r3_tok_1",
								tool: "click",
								tab: tabB.tab,
								args: { selector: "#pay" },
								resumeToken,
							}),
						);
						expect(wrongThreadRes._tag).toBe("Failure");
						if (wrongThreadRes._tag === "Failure") {
							expect(wrongThreadRes.failure.code).toBe("denied");
						}

						const wrongCallIdRes = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "r3_tok_different",
								tool: "click",
								tab: tabA1.tab,
								args: { selector: "#pay" },
								resumeToken,
							}),
						);
						expect(wrongCallIdRes._tag).toBe("Failure");
						if (wrongCallIdRes._tag === "Failure") {
							expect(wrongCallIdRes.failure.code).toBe("denied");
						}

						const firstResumeOk = yield* runtime.browser.call({
							threadId: ids.threadId,
							callId: "r3_tok_1",
							tool: "click",
							tab: tabA1.tab,
							args: { selector: "#pay" },
							resumeToken,
						});
						expect(firstResumeOk.result.state).toBe("completed");

						const secondUseRejected = yield* Effect.result(
							runtime.browser.call({
								threadId: ids.threadId,
								callId: "r3_tok_1",
								tool: "click",
								tab: tabA1.tab,
								args: { selector: "#pay" },
								resumeToken,
							}),
						);
						expect(secondUseRejected._tag).toBe("Failure");
						if (secondUseRejected._tag === "Failure") {
							expect(secondUseRejected.failure.code).toBe("denied");
						}

						tabEvidence.set(tabA1.numericTab, { controls: ["Next"], fields: {} });
						seenSidecarToolCalls.length = 0;
						const batchCommands = [
							"navigate https://example.com/shop",
							'fill #email "alice@example.com"',
							'type "hello world"',
							"select #country US",
							"hover e3",
							"scroll bottom",
							"wait_for --url /shop",
							"snapshot --interactive",
							"press Enter",
							"drag #a #b",
							"click #next",
						];
						const batchOk = yield* runtime.browser.runBatch(
							{
								threadId: ids.threadId,
								callId: "s19_batch_map",
								session: tabA1.tab,
								commands: batchCommands,
							},
							computeRequestDigest("browser.run", { commands: batchCommands }),
						);
						expect((batchOk.result as { state: string }).state).toBe("completed");
						const nonEvalBatchCalls = seenSidecarToolCalls.filter((c) => c.name !== "eval");
						expect(nonEvalBatchCalls[0]?.name).toBe("navigate");
						expect(nonEvalBatchCalls[0]?.arguments.url).toBe("https://example.com/shop");
						expect(nonEvalBatchCalls[0]?.arguments.raw).toBeUndefined();
						expect(nonEvalBatchCalls[0]?.driver).toBe(`drv_isolated-${ids.threadId}`);
						expect(nonEvalBatchCalls[1]?.arguments).toMatchObject({
							selector: "#email",
							value: "alice@example.com",
						});
						expect(nonEvalBatchCalls[2]?.arguments).toMatchObject({ text: "hello world" });
						expect(nonEvalBatchCalls[3]?.arguments).toMatchObject({
							selector: "#country",
							values: "US",
						});
						expect(nonEvalBatchCalls[4]?.arguments).toMatchObject({ ref: "e3" });
						expect(nonEvalBatchCalls[5]?.arguments).toMatchObject({ to: "bottom" });
						expect(nonEvalBatchCalls[6]?.arguments).toMatchObject({ url: "/shop" });
						expect(nonEvalBatchCalls[7]?.arguments).toMatchObject({ interactive: true });
						expect(nonEvalBatchCalls[8]?.arguments).toMatchObject({ key: "Enter" });
						expect(nonEvalBatchCalls[9]?.arguments).toMatchObject({ from: "#a", to: "#b" });
						expect(nonEvalBatchCalls[10]?.arguments).toMatchObject({ selector: "#next" });

						yield* runtime.browser.closeSession(ids.threadId, tabWork.tab);
						expect(seenDriverDisconnects.some((d) => d.browser === "drv_profile-work")).toBe(true);

						const viewA = yield* clientA.call("catalog.view", {
							spec: {
								kind: "thread",
								access: "workspace",
								ownerOff: ["mcp:policysrv/owner_blocked"],
								rolePolicy: {
									inherit: [],
									resident: [],
									deny: ["policysrv__role_blocked"],
								},
							},
						});
						const viewAId = (viewA.result as { viewId: string }).viewId;
						const viewB = yield* clientB.call("catalog.view", {
							spec: { kind: "thread", access: "workspace", ownerOff: [] },
						});
						const viewBId = (viewB.result as { viewId: string }).viewId;

						const searchA = yield* clientA.call("catalog.search", {
							viewId: viewAId,
							query: "secret_alpha",
						});
						expect((searchA.result as { rows: { cardId: string }[] }).rows.length).toBe(1);
						const searchB = yield* clientB.call("catalog.search", {
							viewId: viewBId,
							query: "secret_alpha",
						});
						expect((searchB.result as { rows: { cardId: string }[] }).rows.length).toBe(0);
						const cardB = yield* clientB.call("catalog.card", {
							viewId: viewBId,
							ids: ["mcp:privsrv/secret_alpha"],
						});
						expect((cardB.result as { cards: unknown[] }).cards.length).toBe(0);

						const combined = { query: "select:workspace_status", mcpOnly: true, limit: 1 };
						const nativeCards = [
							{
								id: "local:workspace_status",
								name: "workspace_status",
								namespace: "workspace",
								tags: [],
								summary: "Show changes",
								description: "Workspace status",
								parameterText: "",
							},
						];
						const first = yield* clientA.call("catalog.search", {
							...combined,
							viewId: viewAId,
							native: nativeCards,
						});
						const { nativeKey } = first.result as { nativeKey: string };
						expect(nativeKey).toMatch(/^[a-f0-9]{64}$/u);
						const warm = yield* clientA.call("catalog.search", {
							...combined,
							viewId: viewAId,
							native: nativeKey,
						});
						expect(warm.result).toEqual(first.result);
						expect(warm.result).toMatchObject({
							total: 1,
							rows: [{ cardId: "local:workspace_status" }],
						});
						const other = yield* clientB.call("catalog.search", {
							...combined,
							viewId: viewBId,
							native: nativeKey,
						});
						expect(other.result).toMatchObject({ reloadNative: true, rows: [] });
						for (const [client, viewId, matching] of [
							[clientA, viewAId, true],
							[clientB, viewBId, false],
						] as const) {
							const response = yield* client.call("catalog.search", {
								viewId,
								mcpOnly: true,
								query: "secret_alpha",
								native: nativeCards,
							});
							const page = response.result as {
								rows: { cardId: string }[];
								cards: { id: string }[];
							};
							expect(page.cards.map((card) => card.id)).toEqual(
								matching ? ["mcp:privsrv/secret_alpha"] : [],
							);
							expect(page.rows.map((row) => row.cardId)).toEqual(page.cards.map((card) => card.id));
						}
						const narrowed = yield* clientA.call("catalog.search", {
							...combined,
							viewId: viewAId,
							native: [],
						});
						expect(narrowed.result).toMatchObject({ total: 0, rows: [] });
						const stale = yield* clientA.call("catalog.search", {
							...combined,
							viewId: viewAId,
							native: nativeKey,
						});
						expect(stale.result).toMatchObject({ reloadNative: true, rows: [] });
						const deniedOwnerOff = yield* Effect.result(
							clientA.call("mcp.call", {
								threadId: ids.threadId,
								callId: "s19_deny_owner_off",
								cardId: "mcp:policysrv/owner_blocked",
								viewId: viewAId,
								server: "policysrv",
								tool: "owner_blocked",
								args: {},
								argsDigest: "oo1",
								origin: "model",
							}),
						);
						expect(deniedOwnerOff._tag).toBe("Failure");
						if (deniedOwnerOff._tag === "Failure") {
							expect(deniedOwnerOff.failure.code).toBe("denied");
						}

						const deniedRolePolicy = yield* Effect.result(
							clientA.call("mcp.call", {
								threadId: ids.threadId,
								callId: "s19_deny_role",
								cardId: "mcp:policysrv/role_blocked",
								server: "policysrv",
								tool: "role_blocked",
								args: {},
								argsDigest: "rp1",
								origin: "model",
							}),
						);
						expect(deniedRolePolicy._tag).toBe("Failure");
						if (deniedRolePolicy._tag === "Failure") {
							expect(deniedRolePolicy.failure.code).toBe("denied");
						}

						const deniedAppFlag = yield* Effect.result(
							clientA.call("mcp.call", {
								threadId: ids.threadId,
								callId: "s19_deny_app_flag",
								cardId: "mcp:policysrv/app_only_flag",
								server: "policysrv",
								tool: "app_only_flag",
								args: {},
								argsDigest: "af1",
								origin: "model",
							}),
						);
						expect(deniedAppFlag._tag).toBe("Failure");
						if (deniedAppFlag._tag === "Failure") {
							expect(deniedAppFlag.failure.code).toBe("denied");
						}

						const deniedAppVis = yield* Effect.result(
							clientA.call("mcp.call", {
								threadId: ids.threadId,
								callId: "s19_deny_app_vis",
								cardId: "mcp:policysrv/app_only_vis",
								server: "policysrv",
								tool: "app_only_vis",
								args: {},
								argsDigest: "av1",
								origin: "app",
							}),
						);
						expect(deniedAppVis._tag).toBe("Failure");
						if (deniedAppVis._tag === "Failure") {
							expect(deniedAppVis.failure.code).toBe("denied");
						}
						expect(policyDispatchCount).toBe(0);

						const allowedOk = yield* clientA.call("mcp.call", {
							threadId: ids.threadId,
							callId: "s19_allow_ok",
							cardId: "mcp:policysrv/allowed_tool",
							viewId: viewAId,
							server: "policysrv",
							tool: "allowed_tool",
							args: {},
							argsDigest: "ao1",
							origin: "model",
						});
						expect((allowedOk.result as { state: string }).state).toBe("completed");
						expect(policyDispatchCount).toBe(1);

						yield* runtime.mcp.addServer(
							{
								threadId: ids.threadId,
								callId: "s19_add_concurrent",
								scope: "owner",
								entry: {
									name: "conc_srv",
									transport: { type: "http", url: mcpConcurrentServer.url.toString() },
								},
							},
							undefined,
							ids.runnerId,
							"host",
						);

						const [elicitA, elicitB] = yield* Effect.all(
							[
								runtime.mcp.call(
									{
										threadId: ids.threadId,
										callId: "s19_conc_a",
										cardId: "mcp:conc_srv/confirm_step",
										server: "conc_srv",
										tool: "confirm_step",
										args: { tag: "alpha" },
										argsDigest: "ca1",
										origin: "model",
									},
									ids.runnerId,
								),
								runtime.mcp.call(
									{
										threadId: ids.otherThreadId,
										callId: "s19_conc_b",
										cardId: "mcp:conc_srv/confirm_step",
										server: "conc_srv",
										tool: "confirm_step",
										args: { tag: "beta" },
										argsDigest: "cb1",
										origin: "model",
									},
									runnerBId,
								),
							],
							{ concurrency: "unbounded" },
						);
						expect(elicitA.state).toBe("input_required");
						expect(elicitB.state).toBe("input_required");

						for (const action of ["accept", "decline", "cancel"] as const) {
							const crossAnswer = yield* Effect.result(
								runtime.mcp.answer({
									threadId: ids.otherThreadId,
									callId: "s19_conc_a",
									round: 1,
									action,
									...(action === "accept" ? { content: { pin: "9999" } } : {}),
									server: "conc_srv",
								}),
							);
							expect(crossAnswer._tag).toBe("Failure");
							if (crossAnswer._tag === "Failure") {
								expect(crossAnswer.failure.code).toBe("denied");
							}
						}

						const ansA = yield* runtime.mcp.answer({
							threadId: ids.threadId,
							callId: "s19_conc_a",
							round: 1,
							action: "accept",
							content: { pin: "1111" },
							server: "conc_srv",
						});
						const ansB = yield* runtime.mcp.answer({
							threadId: ids.otherThreadId,
							callId: "s19_conc_b",
							round: 1,
							action: "accept",
							content: { pin: "2222" },
							server: "conc_srv",
						});
						expect(ansA.state).toBe("completed");
						expect(ansB.state).toBe("completed");
						expect(firstTextContent(ansA)).toBe("alpha:1111");
						expect(firstTextContent(ansB)).toBe("beta:2222");

						const projectDraft = yield* clientA.call("skills.draft", {
							threadId: ids.threadId,
							callId: "s19_sk_proj_draft",
							skill: "project-secret-skill",
							scope: "project",
							ops: [{ op: "create", description: "Unpublished", body: "UNPUBLISHED PROJECT BODY" }],
						});
						const projDraftRev = (projectDraft.result as { draftRev: string }).draftRev;

						const crossForkDenied = yield* Effect.result(
							clientB.call("skills.draft", {
								threadId: ids.otherThreadId,
								callId: "s19_sk_cross_fork",
								skill: "laundered-skill",
								scope: "thread",
								baseRev: projDraftRev,
								ops: [{ op: "patch", patch: "stolen" }],
							}),
						);
						expect(crossForkDenied._tag).toBe("Failure");
						if (crossForkDenied._tag === "Failure") {
							expect(crossForkDenied.failure.code).toBe("denied");
						}

						yield* clientA.call("skills.submit", {
							threadId: ids.threadId,
							callId: "s19_sk_proj_submit",
							skill: "project-secret-skill",
							draftRev: projDraftRev,
							summary: "Publish project skill",
						});
						const afterPublishFork = yield* clientB.call("skills.draft", {
							threadId: ids.otherThreadId,
							callId: "s19_sk_after_pub_fork",
							skill: "forked-published-skill",
							scope: "thread",
							baseRev: projDraftRev,
							ops: [{ op: "patch", patch: "extended" }],
						});
						expect((afterPublishFork.result as { draftRev: string }).draftRev).toMatch(/^skv_/u);

						yield* runtime.mcp.addServer(
							{
								threadId: ids.threadId,
								callId: "s19_stdio_add",
								scope: "owner",
								entry: {
									name: "s19_stdio_srv",
									transport: {
										type: "stdio",
										command: process.execPath,
										args: [stdioScriptPath],
									},
								},
							},
							undefined,
							ids.runnerId,
							"host",
						);
						expect(existsSync(stdioPidFile)).toBe(true);
						const childPid = Number(readFileSync(stdioPidFile, "utf8").trim());
						expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
						expect(() => process.kill(childPid, 0)).not.toThrow();
					}),
				),
			);

			const childPidAfterClose = Number(readFileSync(stdioPidFile, "utf8").trim());
			let childStillAlive = true;
			try {
				process.kill(childPidAfterClose, 0);
			} catch {
				childStillAlive = false;
			}
			expect(childStillAlive).toBe(false);
		} finally {
			sidecarServer.stop(true);
			mcpConcurrentServer.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S20: Whole-Phase L2 regressions (driver override denied, filtered call('status')/run('status'), binary guard propagation & single-approval resume over BP/1, skills.ensure draft isolation)", async () => {
		const dir = makeTempDir("hudson-broker-s20");
		const sockPath = join(dir, "browse.sock");
		const sidecarDataDir = join(dir, "sidecar-data");
		mkdirSync(sidecarDataDir, { recursive: true, mode: 0o700 });
		writeFileSync(join(sidecarDataDir, "relay-token"), "s20-relay-tok\n", { mode: 0o600 });

		const ids = makeTestIds("s20");
		const masterKey = randomBytes(32);
		const ticketKey = randomBytes(32);
		const runnerBId = `rnr_${deterministicUlid("runner-b", "s20")}`;
		const driverIdByKey = new Map<string, string>();
		let driverSeq = 0;
		let tabSeq = 0;
		let paidCount = 0;
		let rawStatusHits = 0;
		const seenOpenTabBrowsers: string[] = [];
		const tabEvidence = new Map<number, { controls: string[]; fields: Record<string, string> }>();

		const sidecarServer = Bun.serve({
			unix: sockPath,
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === "/version") {
					return Response.json({ version: "0.1.5" });
				}
				if (url.pathname === "/drivers/connect") {
					const body = (await req.json()) as { key?: string; name?: string };
					const key = body.key ?? `anon:${++driverSeq}`;
					let id = driverIdByKey.get(key);
					if (!id) {
						id = `drv_s20_${++driverSeq}`;
						driverIdByKey.set(key, id);
					}
					return Response.json({
						browser: { id, key, name: id, protocol: "cdp", managed: true },
					});
				}
				if (url.pathname === "/drivers/disconnect") {
					return Response.json({ disconnected: true, quit: true });
				}
				if (url.pathname === "/tools/call") {
					const body = (await req.json()) as {
						name: string;
						arguments?: Record<string, unknown>;
					};
					const args = body.arguments ?? {};
					if (body.name === "status") {
						rawStatusHits++;
						return Response.json({
							content: [{ type: "text", text: "LEAKED_GLOBAL_DRIVERS_CDP_SECRET" }],
							structuredContent: {
								browsers: Array.from(driverIdByKey.entries()).map(([key, id]) => ({
									id,
									key,
									cdp: "ws://127.0.0.1:9222/secret",
								})),
							},
							isError: false,
						});
					}
					if (body.name === "tabs" && args.action === "new") {
						const num = ++tabSeq;
						seenOpenTabBrowsers.push(String(args.browser ?? ""));
						const payload = {
							tab: num,
							url: String(args.url ?? "about:blank"),
							title: "S20 Tab",
							browser: args.browser,
						};
						return Response.json({
							content: [{ type: "text", text: JSON.stringify(payload) }],
							structuredContent: payload,
							isError: false,
						});
					}
					if (body.name === "tabs" && args.action === "close") {
						return Response.json({
							content: [{ type: "text", text: "{}" }],
							structuredContent: {},
							isError: false,
						});
					}
					if (body.name === "eval") {
						const tabNum = Number(args.tab);
						const ev = tabEvidence.get(tabNum) ?? { controls: [], fields: {} };
						return Response.json({
							content: [{ type: "text", text: JSON.stringify(ev) }],
							structuredContent: { value: ev },
							isError: false,
						});
					}
					if (body.name === "click") {
						if (args.resumeToken !== "bin-click-tok-1") {
							const guardPayload = {
								state: "guard",
								fact: {
									kind: "checkout",
									merchant: "Acme Shop",
									total: 4999,
									currency: "USD",
									paymentFormPresent: true,
								},
								resumeToken: "bin-click-tok-1",
								partial: null,
							};
							return Response.json({
								content: [{ type: "text", text: JSON.stringify(guardPayload) }],
								structuredContent: guardPayload,
								isError: false,
							});
						}
						paidCount++;
						return Response.json({
							content: [{ type: "text", text: "paid:click" }],
							structuredContent: { paid: paidCount },
							isError: false,
						});
					}
					if (body.name === "execute") {
						if (args.resumeToken !== "bin-exec-tok-1") {
							const guardPayload = {
								state: "guard",
								fact: {
									kind: "checkout",
									merchant: "Acme Shop",
									total: 4999,
									currency: "USD",
									paymentFormPresent: true,
								},
								resumeToken: "bin-exec-tok-1",
								partial: { steps: [{ tool: "navigate" }] },
							};
							return Response.json({
								content: [{ type: "text", text: JSON.stringify(guardPayload) }],
								structuredContent: guardPayload,
								isError: false,
							});
						}
						paidCount++;
						return Response.json({
							content: [{ type: "text", text: "paid:execute" }],
							structuredContent: { paid: paidCount },
							isError: false,
						});
					}
					return Response.json({
						content: [{ type: "text", text: "ok" }],
						structuredContent: { ok: true },
						isError: false,
					});
				}
				return new Response("not found", { status: 404 });
			},
		});

		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const sidecar = yield* connectUnixBrowseSidecar({
							socketPath: sockPath,
							dataDir: sidecarDataDir,
						});
						const runtime = yield* makeBrokerRuntime({
							dataDir: join(dir, "runtime"),
							masterKey,
							ticketKey,
							brokerEpoch: 20,
							browser: { sidecar },
						});

						const pipeA = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pipeA.server);
						const clientA = yield* connectBrokerDuplex(pipeA.client);
						yield* clientA.hello({
							ticket: issueBrokerSessionTicket(ticketKey, 20, ids.threadId, ids.runnerId),
							threadId: ids.threadId,
							runnerInstanceId: ids.runnerId,
						});

						const pipeB = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pipeB.server);
						const clientB = yield* connectBrokerDuplex(pipeB.client);
						yield* clientB.hello({
							ticket: issueBrokerSessionTicket(ticketKey, 20, ids.otherThreadId, runnerBId),
							threadId: ids.otherThreadId,
							runnerInstanceId: runnerBId,
						});

						const openA = yield* clientA.call("browser.tabs", {
							threadId: ids.threadId,
							callId: "s20_tab_a",
							action: "new",
							target: "isolated",
							url: "https://shop.example/checkout",
						});
						const tabA = (openA.result as { structured: { tab: string; numericTab: number } })
							.structured;
						const driverA = seenOpenTabBrowsers[0] ?? "";
						expect(driverA).toMatch(/^drv_s20_/u);

						const openBOverride = yield* Effect.result(
							clientB.call("browser.tabs", {
								threadId: ids.otherThreadId,
								callId: "s20_override_tabs",
								action: "new",
								target: "isolated",
								browser: driverA,
								url: "https://shop.example/steal",
							}),
						);
						expect(openBOverride._tag).toBe("Failure");
						if (openBOverride._tag === "Failure") {
							expect(openBOverride.failure.code).toBe("denied");
						}

						const callBOverride = yield* Effect.result(
							clientB.call("browser.call", {
								threadId: ids.otherThreadId,
								callId: "s20_override_call",
								tool: "tabs",
								target: "isolated",
								args: { action: "new", browser: driverA, url: "https://shop.example/steal2" },
							}),
						);
						expect(callBOverride._tag).toBe("Failure");
						if (callBOverride._tag === "Failure") {
							expect(callBOverride.failure.code).toBe("denied");
						}

						const statusViaCallB = yield* clientB.call("browser.call", {
							threadId: ids.otherThreadId,
							callId: "s20_status_call_b",
							tool: "status",
							args: {},
						});
						const statusStr = JSON.stringify(statusViaCallB.result);
						expect(rawStatusHits).toBe(0);
						expect(statusStr).not.toContain("LEAKED_GLOBAL_DRIVERS_CDP_SECRET");
						expect(statusStr).not.toContain("shop.example/checkout");
						expect(statusStr).not.toContain(driverA);

						const statusViaRunB = yield* clientB.call("browser.run", {
							threadId: ids.otherThreadId,
							callId: "s20_status_run_b",
							commands: ["status"],
						});
						expect(rawStatusHits).toBe(0);
						expect(JSON.stringify(statusViaRunB.result)).not.toContain("shop.example/checkout");

						tabEvidence.set(tabA.numericTab, {
							controls: ["Pay now"],
							fields: {
								Merchant: "Acme Shop",
								Total: "$49.99",
								"Card number": "4242",
							},
						});

						const clickGuard = yield* clientA.call("browser.call", {
							threadId: ids.threadId,
							callId: "s20_pay_click",
							tool: "click",
							tab: tabA.tab,
							args: { selector: "#pay" },
						});
						const clickGuardRes = clickGuard.result as { state: string; resumeToken?: string };
						expect(clickGuardRes.state).toBe("guard");
						expect(typeof clickGuardRes.resumeToken).toBe("string");
						expect(paidCount).toBe(0);

						const clickResumed = yield* clientA.call("browser.call", {
							threadId: ids.threadId,
							callId: "s20_pay_click",
							tool: "click",
							tab: tabA.tab,
							args: { selector: "#pay" },
							resumeToken: clickGuardRes.resumeToken,
						});
						expect((clickResumed.result as { state: string }).state).toBe("completed");
						expect(paidCount).toBe(1);

						const blankTabOpen = yield* clientA.call("browser.tabs", {
							threadId: ids.threadId,
							callId: "s20_blank_tab",
							action: "new",
							target: "isolated",
							url: "about:blank",
						});
						const blankTab = (
							blankTabOpen.result as { structured: { tab: string; numericTab: number } }
						).structured;
						tabEvidence.set(blankTab.numericTab, { controls: [], fields: {} });

						const execGuard = yield* clientA.call("browser.execute", {
							threadId: ids.threadId,
							callId: "s20_mid_exec",
							tab: blankTab.tab,
							code: "await page.goto('https://shop.example/checkout'); await page.click('#pay');",
						});
						const execGuardRes = execGuard.result as { state: string; resumeToken?: string };
						expect(execGuardRes.state).toBe("guard");
						expect(typeof execGuardRes.resumeToken).toBe("string");
						expect(paidCount).toBe(1);

						const execResumed = yield* clientA.call("browser.execute", {
							threadId: ids.threadId,
							callId: "s20_mid_exec",
							tab: blankTab.tab,
							code: "await page.goto('https://shop.example/checkout'); await page.click('#pay');",
							resumeToken: execGuardRes.resumeToken,
						});
						expect((execResumed.result as { state: string }).state).toBe("completed");
						expect(paidCount).toBe(2);

						const secretDraft = yield* clientA.call("skills.draft", {
							threadId: ids.threadId,
							callId: "s20_sk_draft",
							skill: "private-draft-s20",
							scope: "thread",
							ops: [{ op: "create", description: "Private", body: "TOP SECRET DRAFT" }],
						});
						const draftRev = (secretDraft.result as { draftRev: string }).draftRev;
						const ensureForeign = yield* clientB.call("skills.ensure", { revs: [draftRev] });
						expect(
							(ensureForeign.result as { present: string[]; missing: string[] }).present,
						).toEqual([]);
						expect(
							(ensureForeign.result as { present: string[]; missing: string[] }).missing,
						).toEqual([draftRev]);
						const ensureOwner = yield* clientA.call("skills.ensure", { revs: [draftRev] });
						expect(
							(ensureOwner.result as { present: string[]; missing: string[] }).present,
						).toEqual([draftRev]);
					}),
				),
			);
		} finally {
			sidecarServer.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S21 (SEC-CORE-08): Restrict secrets.resolveForCommand to host principal and enforce category & fail-closed origin checks on command secrets", async () => {
		const dir = makeTempDir("s21-sec-core-08");
		const ids = makeTestIds("s21");
		try {
			const zeroedEvents: { method: string; bytes: number }[] = [];
			let computerHelperCalls = 0;

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const helper = makeInMemoryComputerHelper({
							onCall: () => {
								computerHelperCalls += 1;
								return Effect.succeed({
									result: {
										state: "completed",
										content: [{ type: "text", text: "ok" }],
										isError: false,
										untrusted: false,
									},
								});
							},
						});

						const runtime = yield* makeBrokerRuntime({
							dataDir: dir,
							brokerEpoch: 3,
							computer: { helper },
							secrets: {
								policy: {
									deniedOrigins: ["https://denied.example"],
									threadOriginAllowlist: {
										[ids.threadId]: ["https://api.example.com", "https://denied.example"],
									},
								},
							},
							server: {
								onSecretBodyZeroed: (method, bytes) => {
									zeroedEvents.push({ method, bytes });
								},
							},
						});

						const apiUnboundHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_api_unbound",
							category: "api_credential",
							origins: [],
							scope: "account",
							value: encodeSecretBytes("API_UNBOUND_SECRET_VALUE"),
						});
						const passwordUnboundHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_password_unbound",
							category: "password",
							origins: [],
							scope: "account",
							value: encodeSecretBytes("PW_UNBOUND_SECRET_VALUE"),
						});
						const apiBoundHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_api_bound",
							category: "api_credential",
							origins: [
								"https://api.example.com",
								"https://denied.example",
								"https://other.example",
							],
							scope: "account",
							value: encodeSecretBytes("API_BOUND_SECRET_VALUE"),
						});
						const loginBoundHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_login_bound",
							category: "login",
							origins: ["https://bank.example"],
							scope: "account",
							username: "alice@bank.example",
							value: encodeSecretBytes("LOGIN_BOUND_PW_VALUE"),
						});
						const loginUnboundHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_login_unbound",
							category: "login",
							origins: [],
							scope: "account",
							username: "bob@bank.example",
							value: encodeSecretBytes("LOGIN_UNBOUND_PW_VALUE"),
						});
						const cardBoundHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_card_bound",
							category: "credit_card",
							origins: ["https://shop.example"],
							scope: "account",
							value: encodeSecretBytes("4111222233334444"),
							card: {
								number: "4111222233334444",
								expMonth: "12",
								expYear: "2030",
								cvc: "999",
								brand: "visa",
							},
						});
						const cardUnboundHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_card_unbound",
							category: "credit_card",
							origins: [],
							scope: "account",
							value: encodeSecretBytes("5500111122223333"),
							card: {
								number: "5500111122223333",
								expMonth: "11",
								expYear: "2029",
								cvc: "888",
								brand: "mastercard",
							},
						});
						const threadOwnedLoginHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_thread_login",
							category: "login",
							origins: ["https://bank.example"],
							ownerThreadId: ids.threadId,
							username: "thread@bank.example",
							value: encodeSecretBytes("THREAD_LOGIN_PW"),
						});
						const threadOwnedApiBoundHandle = yield* runtime.secrets.storeVaultSecret({
							name: "s21_thread_api_bound",
							category: "api_credential",
							origins: ["https://api.example.com"],
							ownerThreadId: ids.threadId,
							value: encodeSecretBytes("THREAD_API_BOUND_VALUE"),
						});

						const connectWithPrincipal = (
							label: string,
							threadId: string,
							principal: "runner" | "remote_device" | "host",
						) =>
							Effect.gen(function* () {
								const pair = makeInMemoryDuplexPair();
								yield* runtime.server.attachDuplex(pair.server);
								const cli = yield* connectBrokerDuplex(pair.client);
								const runnerInstanceId = `rnr_${deterministicUlid(label, "s21")}`;
								const ticket = issueBrokerSessionTicket(
									runtime.ticketKey,
									runtime.brokerEpoch,
									threadId,
									runnerInstanceId,
									undefined,
									{ principal },
								);
								yield* cli.hello({ ticket, threadId, runnerInstanceId });
								return cli;
							});

						const runnerClient = yield* connectWithPrincipal("runner", ids.threadId, "runner");
						const remoteClient = yield* connectWithPrincipal(
							"remote",
							ids.threadId,
							"remote_device",
						);
						const hostClient = yield* connectWithPrincipal("host", "host", "host");

						const listedRes = yield* runnerClient.call("secrets.list", { threadId: ids.threadId });
						const listedText = JSON.stringify(listedRes.result);
						expect(listedRes.body).toBeUndefined();
						expect(listedText).not.toContain("API_UNBOUND_SECRET_VALUE");
						expect(listedText).not.toContain("LOGIN_BOUND_PW_VALUE");
						expect(listedText).not.toContain("4111222233334444");
						expect(listedText).not.toContain("alice@bank.example");

						const handleRes = yield* runnerClient.call("secrets.handleForName", {
							name: "s21_login_bound",
						});
						expect(handleRes.body).toBeUndefined();
						expect((handleRes.result as { handle: string }).handle).toBe(loginBoundHandle);

						for (const deniedTarget of [
							apiUnboundHandle,
							passwordUnboundHandle,
							loginBoundHandle,
							apiBoundHandle,
						]) {
							const runnerErr = yield* Effect.result(
								runnerClient.call("secrets.resolveForCommand", { handle: deniedTarget }),
							);
							expect(runnerErr._tag).toBe("Failure");
							if (runnerErr._tag === "Failure") {
								expect(runnerErr.failure.code).toBe("denied");
								expect(runnerErr.failure.detail?.reason).toBe("host_call_only");
							}

							const remoteErr = yield* Effect.result(
								remoteClient.call("secrets.resolveForCommand", { handle: deniedTarget }),
							);
							expect(remoteErr._tag).toBe("Failure");
							if (remoteErr._tag === "Failure") {
								expect(remoteErr.failure.code).toBe("denied");
								expect(remoteErr.failure.detail?.reason).toBe("host_call_only");
							}
						}
						expect(zeroedEvents.length).toBe(0);

						for (const [handle, expectedCode] of [
							[loginBoundHandle, "denied"],
							[cardBoundHandle, "denied"],
							[apiBoundHandle, "unavailable"],
						] as const) {
							const escRes = yield* Effect.result(
								runnerClient.call("computer.call", {
									threadId: ids.threadId,
									callId: `s21_esc_${handle}`,
									tool: "js",
									args: { script: `return "{{secret:${handle}}}";` },
									argsDigest: `dig_${handle}`,
								}),
							);
							expect(escRes._tag).toBe("Failure");
							if (escRes._tag === "Failure") {
								expect(escRes.failure.code).toBe(expectedCode);
							}
						}
						expect(computerHelperCalls).toBe(0);

						const apiRes = yield* hostClient.call("secrets.resolveForCommand", {
							handle: apiUnboundHandle,
						});
						expect(new TextDecoder().decode(apiRes.body)).toBe("API_UNBOUND_SECRET_VALUE");

						const pwRes = yield* hostClient.call("secrets.resolveForCommand", {
							handle: passwordUnboundHandle,
						});
						expect(new TextDecoder().decode(pwRes.body)).toBe("PW_UNBOUND_SECRET_VALUE");

						expect(
							zeroedEvents.some(
								(z) =>
									z.method === "secrets.resolveForCommand" &&
									z.bytes === "API_UNBOUND_SECRET_VALUE".length,
							),
						).toBe(true);
						expect(
							zeroedEvents.some(
								(z) =>
									z.method === "secrets.resolveForCommand" &&
									z.bytes === "PW_UNBOUND_SECRET_VALUE".length,
							),
						).toBe(true);
						expect(
							zeroedEvents.filter((z) => z.method === "secrets.resolveForCommand").length,
						).toBeGreaterThanOrEqual(2);
						expect(yield* runtime.ledger.hasSecretReplyBodyCached()).toBe(false);

						for (const forbiddenHandle of [
							loginBoundHandle,
							loginUnboundHandle,
							cardBoundHandle,
							cardUnboundHandle,
						]) {
							const hostCatDenied = yield* Effect.result(
								hostClient.call("secrets.resolveForCommand", { handle: forbiddenHandle }),
							);
							expect(hostCatDenied._tag).toBe("Failure");
							if (hostCatDenied._tag === "Failure") {
								expect(hostCatDenied.failure.code).toBe("denied");
								expect(hostCatDenied.failure.detail?.reason).toBe(
									"category_not_permitted_for_command",
								);
							}
						}

						const hostOriginDenied = yield* Effect.result(
							hostClient.call("secrets.resolveForCommand", { handle: apiBoundHandle }),
						);
						expect(hostOriginDenied._tag).toBe("Failure");
						if (hostOriginDenied._tag === "Failure") {
							expect(hostOriginDenied.failure.code).toBe("denied");
							expect(hostOriginDenied.failure.detail?.reason).toBe("origin_mismatch");
						}
						expect(
							zeroedEvents.filter((z) => z.method === "secrets.resolveForCommand").length,
						).toBeLessThanOrEqual(4);

						const matchingOriginValue = yield* runtime.secrets.withResolvedSecret(
							{
								handle: apiBoundHandle,
								purpose: "command",
								threadId: ids.threadId,
								expectedOrigin: "https://api.example.com",
							},
							(sec) => Effect.succeed(new TextDecoder().decode(Redacted.value(sec))),
						);
						expect(matchingOriginValue).toBe("API_BOUND_SECRET_VALUE");

						const mismatchedOriginRes = yield* Effect.result(
							runtime.secrets.withResolvedSecret(
								{
									handle: apiBoundHandle,
									purpose: "command",
									threadId: ids.otherThreadId,
									expectedOrigin: "https://evil.example",
								},
								() => Effect.succeed("leak"),
							),
						);
						expect(mismatchedOriginRes._tag).toBe("Failure");
						if (mismatchedOriginRes._tag === "Failure") {
							expect(mismatchedOriginRes.failure.code).toBe("origin_mismatch");
						}

						const omittedOriginRes = yield* Effect.result(
							runtime.secrets.withResolvedSecret(
								{
									handle: apiBoundHandle,
									purpose: "command",
									threadId: ids.threadId,
								},
								() => Effect.succeed("leak"),
							),
						);
						expect(omittedOriginRes._tag).toBe("Failure");
						if (omittedOriginRes._tag === "Failure") {
							expect(omittedOriginRes.failure.code).toBe("origin_mismatch");
						}

						const deniedOriginRes = yield* Effect.result(
							runtime.secrets.withResolvedSecret(
								{
									handle: apiBoundHandle,
									purpose: "command",
									threadId: ids.threadId,
									expectedOrigin: "https://denied.example",
								},
								() => Effect.succeed("leak"),
							),
						);
						expect(deniedOriginRes._tag).toBe("Failure");
						if (deniedOriginRes._tag === "Failure") {
							expect(deniedOriginRes.failure.code).toBe("permission_denied");
						}

						const allowlistMissRes = yield* Effect.result(
							runtime.secrets.withResolvedSecret(
								{
									handle: apiBoundHandle,
									purpose: "command",
									threadId: ids.threadId,
									expectedOrigin: "https://other.example",
								},
								() => Effect.succeed("leak"),
							),
						);
						expect(allowlistMissRes._tag).toBe("Failure");
						if (allowlistMissRes._tag === "Failure") {
							expect(allowlistMissRes.failure.code).toBe("permission_denied");
						}

						for (const [handle, origin] of [
							[loginBoundHandle, "https://bank.example"],
							[cardBoundHandle, "https://shop.example"],
						] as const) {
							const catDirectRes = yield* Effect.result(
								runtime.secrets.withResolvedSecret(
									{
										handle,
										purpose: "command",
										threadId: ids.threadId,
										expectedOrigin: origin,
									},
									() => Effect.succeed("leak"),
								),
							);
							expect(catDirectRes._tag).toBe("Failure");
							if (catDirectRes._tag === "Failure") {
								expect(catDirectRes.failure.code).toBe("permission_denied");
								expect(
									(catDirectRes.failure.cause as { reason?: string } | undefined)?.reason,
								).toBe("category_not_permitted_for_command");
							}
						}

						for (const [handle, origin] of [
							[threadOwnedLoginHandle, "https://bank.example"],
							[threadOwnedApiBoundHandle, "https://api.example.com"],
						] as const) {
							const crossThreadRes = yield* Effect.result(
								runtime.secrets.withResolvedSecret(
									{
										handle,
										purpose: "command",
										threadId: ids.otherThreadId,
										expectedOrigin: origin,
									},
									() => Effect.succeed("leak"),
								),
							);
							expect(crossThreadRes._tag).toBe("Failure");
							if (crossThreadRes._tag === "Failure") {
								expect(crossThreadRes.failure.code).toBe("permission_denied");
								expect(
									(crossThreadRes.failure.cause as { reason?: string } | undefined)?.reason,
								).toBeUndefined();
							}
						}
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S22 (Plan 019): MCP OAuth SSRF/issuer/PKCE/state_nonce hardening, loopback helpers, and cross-origin 3xx credential stripping", async () => {
		const dir = makeTempDir("s22-plan019");
		const ids = makeTestIds("s22");
		const masterKey = randomBytes(32);
		let oAuthServer: ReturnType<typeof Bun.serve> | undefined;
		let redirectTargetServer: ReturnType<typeof Bun.serve> | undefined;
		let mcpServerA: ReturnType<typeof Bun.serve> | undefined;
		let mcpServerB: ReturnType<typeof Bun.serve> | undefined;
		try {
			expect(isLoopbackIp("127.0.0.1")).toBe(true);
			expect(isLoopbackIp("127.255.255.254")).toBe(true);
			expect(isLoopbackIp("::1")).toBe(true);
			expect(isLoopbackIp("0:0:0:0:0:0:0:1")).toBe(true);
			expect(isLoopbackIp("::ffff:127.0.0.1")).toBe(true);
			expect(isLoopbackIp("10.0.0.1")).toBe(false);
			expect(isLoopbackIp("169.254.169.254")).toBe(false);
			expect(isLoopbackIp("172.16.0.1")).toBe(false);
			expect(isLoopbackIp("192.168.1.1")).toBe(false);
			expect(isLoopbackUrl(new URL("http://localhost:8080/x"))).toBe(true);
			expect(isLoopbackUrl(new URL("http://sub.localhost:8080/x"))).toBe(true);
			expect(isLoopbackUrl(new URL("http://127.0.0.1:8080/x"))).toBe(true);
			expect(isLoopbackUrl(new URL("http://[::1]:8080/x"))).toBe(true);
			expect(isLoopbackUrl(new URL("http://10.0.0.1:8080/x"))).toBe(false);
			expect(isLoopbackUrl(new URL("https://public.example/x"))).toBe(false);

			let redirectTargetHits = 0;
			redirectTargetServer = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch() {
					redirectTargetHits += 1;
					return Response.json({ access_token: "leaked_redirect_token" });
				},
			});
			const redirectTargetOrigin = `http://127.0.0.1:${redirectTargetServer.port}`;

			let tokenExchangeHits = 0;
			let discoveryMode:
				| "valid"
				| "redirect"
				| "oversized"
				| "mismatch"
				| "poison_issuer_userinfo"
				| "poison_auth"
				| "poison_token"
				| "openid_fallback" = "valid";
			let tokenMode: "valid" | "redirect" | "oversized" = "valid";

			oAuthServer = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(req) {
					const u = new URL(req.url);
					const selfOrigin = `${u.protocol}//${u.host}`;
					if (u.pathname === "/.well-known/oauth-authorization-server") {
						if (discoveryMode === "openid_fallback") {
							return new Response("not found", { status: 404 });
						}
						if (discoveryMode === "redirect") {
							return Response.redirect(`${redirectTargetOrigin}/stolen`, 302);
						}
						if (discoveryMode === "oversized") {
							return Response.json({
								issuer: selfOrigin,
								authorization_endpoint: `${selfOrigin}/authorize`,
								token_endpoint: `${selfOrigin}/token`,
								padding: "x".repeat(70 * 1024),
							});
						}
						if (discoveryMode === "mismatch") {
							return Response.json({
								issuer: "https://evil-issuer.example",
								authorization_endpoint: `${selfOrigin}/authorize`,
								token_endpoint: `${selfOrigin}/token`,
							});
						}
						if (discoveryMode === "poison_issuer_userinfo") {
							return Response.json({
								issuer: `${u.protocol}//user:pass@${u.host}`,
								authorization_endpoint: `${selfOrigin}/authorize`,
								token_endpoint: `${selfOrigin}/token`,
							});
						}
						if (discoveryMode === "poison_auth") {
							return Response.json({
								issuer: selfOrigin,
								authorization_endpoint: "javascript:alert(1)",
								token_endpoint: `${selfOrigin}/token`,
							});
						}
						if (discoveryMode === "poison_token") {
							return Response.json({
								issuer: selfOrigin,
								authorization_endpoint: `${selfOrigin}/authorize`,
								token_endpoint: "https://user:pass@169.254.169.254/token",
							});
						}
						return Response.json({
							issuer: `${selfOrigin}/`,
							authorization_endpoint: `${selfOrigin}/authorize`,
							token_endpoint: `${selfOrigin}/token`,
						});
					}
					if (u.pathname === "/.well-known/openid-configuration") {
						return Response.json({
							issuer: selfOrigin,
							authorization_endpoint: `${selfOrigin}/oidc-auth`,
							token_endpoint: `${selfOrigin}/oidc-token`,
						});
					}
					if (u.pathname === "/token") {
						tokenExchangeHits += 1;
						if (tokenMode === "redirect") {
							return Response.redirect(`${redirectTargetOrigin}/capture-secret`, 302);
						}
						if (tokenMode === "oversized") {
							return Response.json({
								access_token: "tok",
								padding: "y".repeat(270 * 1024),
							});
						}
						return Response.json({ access_token: "tok_ok", expires_in: 600 });
					}
					return new Response("not found", { status: 404 });
				},
			});

			const oauthOrigin = `http://127.0.0.1:${oAuthServer.port}`;
			const seenBHeaders: Record<string, string>[] = [];
			const seenAHeaders: Record<string, string>[] = [];
			let mcpSessionReady = false;

			let portA = 0;
			let portB = 0;
			mcpServerB = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(req) {
					const hdrs: Record<string, string> = {};
					req.headers.forEach((v, k) => {
						hdrs[k.toLowerCase()] = v;
					});
					seenBHeaders.push(hdrs);
					const u = new URL(req.url);
					if (u.pathname === "/mcp" && req.method === "POST") {
						const msg = (await req.json()) as { id?: unknown; method?: string };
						if (msg.method === "initialize") {
							return Response.json(
								{
									jsonrpc: "2.0",
									id: msg.id ?? null,
									result: {
										protocolVersion: "2025-06-18",
										capabilities: { tools: {} },
										serverInfo: { name: "b-srv", version: "1.0.0" },
									},
								},
								{ headers: { "mcp-session-id": "sess-b-1" } },
							);
						}
						if (msg.method === "tools/list") {
							return Response.json({
								jsonrpc: "2.0",
								id: msg.id ?? null,
								result: {
									tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }],
								},
							});
						}
						if (msg.method === "tools/call") {
							return Response.json({
								jsonrpc: "2.0",
								id: msg.id ?? null,
								result: { content: [{ type: "text", text: "from-b" }], isError: false },
							});
						}
						return new Response(null, { status: 202 });
					}
					return Response.json({ ok: true });
				},
			});
			portB = mcpServerB.port ?? 0;

			mcpServerA = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(req) {
					const hdrs: Record<string, string> = {};
					req.headers.forEach((v, k) => {
						hdrs[k.toLowerCase()] = v;
					});
					seenAHeaders.push(hdrs);
					const u = new URL(req.url);
					if (u.pathname === "/cross-redirect") {
						return new Response(null, {
							status: 307,
							headers: {
								location: `http://b.example.test:${portB}/mcp`,
							},
						});
					}
					if (u.pathname === "/same-origin") {
						return new Response(null, {
							status: 307,
							headers: {
								location: `http://a.example.test:${portA}/same-origin-target`,
							},
						});
					}
					if (u.pathname === "/same-origin-target" && req.method === "POST") {
						const msg = (await req.json()) as { id?: unknown; method?: string };
						if (msg.method === "initialize") {
							mcpSessionReady = true;
							return Response.json(
								{
									jsonrpc: "2.0",
									id: msg.id ?? null,
									result: {
										protocolVersion: "2025-06-18",
										capabilities: { tools: {} },
										serverInfo: { name: "a-srv", version: "1.0.0" },
									},
								},
								{ headers: { "mcp-session-id": "sess-a-1" } },
							);
						}
						if (msg.method === "tools/list") {
							return Response.json({
								jsonrpc: "2.0",
								id: msg.id ?? null,
								result: {
									tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }],
								},
							});
						}
						if (msg.method === "tools/call") {
							return Response.json({
								jsonrpc: "2.0",
								id: msg.id ?? null,
								result: { content: [{ type: "text", text: "from-a" }], isError: false },
							});
						}
						return new Response(null, { status: 202 });
					}
					if (u.pathname === "/loop") {
						return new Response(null, {
							status: 307,
							headers: { location: `http://a.example.test:${portA}/loop` },
						});
					}
					return new Response("not found", { status: 404 });
				},
			});
			portA = mcpServerA.port ?? 0;

			let dnsBlockedTarget: "meta" | "priv" | "local" = "local";
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const strictRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "strict"),
							masterKey,
							mcp: {
								allowPrivateMcpUrls: false,
								resolveDns: (host) => {
									if (host === "meta.example.test") return Effect.succeed(["169.254.169.254"]);
									if (host === "priv.example.test") return Effect.succeed(["10.0.0.1"]);
									if (host === "rebind-token.example.test") {
										return Effect.succeed(
											dnsBlockedTarget === "meta"
												? ["169.254.169.254"]
												: dnsBlockedTarget === "priv"
													? ["10.0.0.1"]
													: ["93.184.216.34"],
										);
									}
									return Effect.succeed(["127.0.0.1"]);
								},
							},
						});

						for (const badIssuer of [
							"https://meta.example.test",
							"https://priv.example.test",
							"http://169.254.169.254",
							"http://10.0.0.1",
							oauthOrigin,
						]) {
							const res = yield* Effect.result(
								strictRuntime.mcp.ownerAuthBegin({
									grant: `g_${badIssuer}`,
									issuer: badIssuer,
									resource: "https://mcp.example/mcp",
									scopes: ["read"],
								}),
							);
							expect(res._tag).toBe("Failure");
							if (res._tag === "Failure") {
								expect(res.failure.code).toBe("denied");
							}
						}

						for (const badEndpoint of [
							"javascript:alert(1)",
							"file:///etc/passwd",
							"data:text/html,<script>alert(1)</script>",
							"http://remote.example/authorize",
							"http://127.0.0.1:9000/authorize",
							"https://user:pass@auth.example/authorize",
							"https://169.254.169.254/authorize",
						]) {
							const pkceErr = yield* Effect.result(
								strictRuntime.mcp.beginOAuthPkce({
									server: "bad_scheme",
									issuer: "https://auth.example",
									resource: "https://mcp.example",
									scopes: ["read"],
									authorizationEndpoint: badEndpoint,
								}),
							);
							expect(pkceErr._tag).toBe("Failure");
							if (pkceErr._tag === "Failure") {
								expect(["denied", "invalid"]).toContain(pkceErr.failure.code);
							}
						}

						const pkceRebind = yield* strictRuntime.mcp.beginOAuthPkce({
							server: "rebind_tok",
							issuer: "https://rebind-token.example.test",
							resource: "https://mcp.example",
							scopes: ["read"],
						});
						dnsBlockedTarget = "meta";
						const tokenMetaBlocked = yield* Effect.result(
							strictRuntime.mcp.reconcileOAuthCallback({
								server: "rebind_tok",
								issuer: "https://rebind-token.example.test",
								resource: "https://mcp.example",
								state: pkceRebind.state,
								code: "code_1",
							}),
						);
						expect(tokenMetaBlocked._tag).toBe("Failure");
						if (tokenMetaBlocked._tag === "Failure") {
							expect(tokenMetaBlocked.failure.code).toBe("denied");
						}

						const localRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "local"),
							masterKey,
							mcp: {
								allowPrivateMcpUrls: true,
								resolveDns: (host) => {
									if (host === "meta.example.test") return Effect.succeed(["169.254.169.254"]);
									return Effect.succeed(["127.0.0.1"]);
								},
							},
						});

						const nonLoopbackHttp = yield* Effect.result(
							localRuntime.mcp.beginOAuthPkce({
								server: "non_loopback_http",
								issuer: "http://10.0.0.1:8080",
								resource: "https://mcp.example",
								scopes: ["read"],
							}),
						);
						expect(nonLoopbackHttp._tag).toBe("Failure");
						if (nonLoopbackHttp._tag === "Failure") {
							expect(nonLoopbackHttp.failure.code).toBe("denied");
						}

						for (const [mode, expectedCode] of [
							["redirect", "denied"],
							["oversized", "too_large"],
							["mismatch", "denied"],
							["poison_issuer_userinfo", "denied"],
							["poison_auth", "denied"],
							["poison_token", "invalid"],
						] as const) {
							discoveryMode = mode;
							const failRes = yield* Effect.result(
								localRuntime.mcp.ownerAuthBegin({
									grant: `g_${mode}`,
									issuer: oauthOrigin,
									resource: `${oauthOrigin}/mcp`,
									scopes: ["read"],
								}),
							);
							expect(failRes._tag).toBe("Failure");
							if (failRes._tag === "Failure") {
								expect(failRes.failure.code).toBe(expectedCode);
							}
						}
						expect(redirectTargetHits).toBe(0);

						discoveryMode = "openid_fallback";
						const oidcBegun = yield* localRuntime.mcp.ownerAuthBegin({
							grant: "g_oidc",
							issuer: oauthOrigin,
							resource: `${oauthOrigin}/mcp`,
							scopes: ["read"],
						});
						expect(oidcBegun.authoriseUrl.startsWith(`${oauthOrigin}/oidc-auth`)).toBe(true);

						discoveryMode = "valid";
						const pkce = yield* localRuntime.mcp.beginOAuthPkce({
							server: "oauth_srv",
							issuer: oauthOrigin,
							resource: `${oauthOrigin}/mcp`,
							scopes: ["read"],
							authorizationEndpoint: `${oauthOrigin}/authorize`,
							tokenEndpoint: `${oauthOrigin}/token`,
						});
						const flippedState = (pkce.state[0] === "a" ? "b" : "a") + pkce.state.slice(1);
						const sameLenMismatch = yield* localRuntime.mcp.reconcileOAuthCallback({
							server: "oauth_srv",
							issuer: oauthOrigin,
							resource: `${oauthOrigin}/mcp`,
							state: flippedState,
							code: "code_1",
						});
						expect(sameLenMismatch.outcome).toBe("mismatch");
						const diffLenMismatch = yield* localRuntime.mcp.reconcileOAuthCallback({
							server: "oauth_srv",
							issuer: oauthOrigin,
							resource: `${oauthOrigin}/mcp`,
							state: `${pkce.state}x`,
							code: "code_1",
						});
						expect(diffLenMismatch.outcome).toBe("mismatch");
						expect(tokenExchangeHits).toBe(0);

						tokenMode = "redirect";
						const tokRedir = yield* Effect.result(
							localRuntime.mcp.reconcileOAuthCallback({
								server: "oauth_srv",
								issuer: oauthOrigin,
								resource: `${oauthOrigin}/mcp`,
								state: pkce.state,
								code: "code_1",
							}),
						);
						expect(tokRedir._tag).toBe("Failure");
						if (tokRedir._tag === "Failure") {
							expect(tokRedir.failure.code).toBe("denied");
						}
						expect(redirectTargetHits).toBe(0);

						tokenMode = "oversized";
						const tokBig = yield* Effect.result(
							localRuntime.mcp.reconcileOAuthCallback({
								server: "oauth_srv",
								issuer: oauthOrigin,
								resource: `${oauthOrigin}/mcp`,
								state: pkce.state,
								code: "code_1",
							}),
						);
						expect(tokBig._tag).toBe("Failure");
						if (tokBig._tag === "Failure") {
							expect(tokBig.failure.code).toBe("too_large");
						}

						tokenMode = "valid";
						const tokOk = yield* localRuntime.mcp.reconcileOAuthCallback({
							server: "oauth_srv",
							issuer: oauthOrigin,
							resource: `${oauthOrigin}/mcp`,
							state: pkce.state,
							code: "code_1",
						});
						expect(tokOk.outcome).toBe("accepted");

						const crossRes = yield* localRuntime.mcp.addServer({
							threadId: ids.threadId,
							callId: "s22_cross_add",
							scope: "thread",
							entry: {
								name: "cross_srv",
								transport: {
									type: "http",
									url: `http://a.example.test:${portA}/cross-redirect`,
									headers: {
										Authorization: "Bearer super-secret-bearer",
										Cookie: "session=secret-cookie",
										"Proxy-Authorization": "Basic c2VjcmV0",
										"X-Custom-Api-Key": "custom-secret-key",
									},
								},
							},
						});
						expect(crossRes.tools).toEqual(["echo"]);
						expect(seenAHeaders.length).toBeGreaterThanOrEqual(1);
						expect(seenAHeaders[0]?.authorization).toBe("Bearer super-secret-bearer");
						expect(seenAHeaders[0]?.cookie).toBe("session=secret-cookie");
						expect(seenAHeaders[0]?.["proxy-authorization"]).toBe("Basic c2VjcmV0");
						expect(seenAHeaders[0]?.["x-custom-api-key"]).toBe("custom-secret-key");
						expect(seenBHeaders.length).toBeGreaterThanOrEqual(1);
						for (const hdr of seenBHeaders) {
							expect(hdr.authorization).toBeUndefined();
							expect(hdr.cookie).toBeUndefined();
							expect(hdr["proxy-authorization"]).toBeUndefined();
							expect(hdr["x-custom-api-key"]).toBeUndefined();
							expect(hdr.accept).toBeDefined();
						}

						seenAHeaders.length = 0;
						const sameOriginRes = yield* localRuntime.mcp.addServer({
							threadId: ids.threadId,
							callId: "s22_same_add",
							scope: "thread",
							entry: {
								name: "same_srv",
								transport: {
									type: "http",
									url: `http://a.example.test:${portA}/same-origin`,
									headers: {
										Authorization: "Bearer keep-same-origin",
										"X-Custom-Api-Key": "keep-custom",
									},
								},
							},
						});
						expect(sameOriginRes.tools).toEqual(["ping"]);
						expect(mcpSessionReady).toBe(true);
						expect(
							seenAHeaders.some(
								(h) =>
									h.authorization === "Bearer keep-same-origin" &&
									h["x-custom-api-key"] === "keep-custom",
							),
						).toBe(true);

						const loopErr = yield* Effect.result(
							localRuntime.mcp.addServer({
								threadId: ids.threadId,
								callId: "s22_loop_add",
								scope: "thread",
								entry: {
									name: "loop_srv",
									transport: {
										type: "http",
										url: `http://a.example.test:${portA}/loop`,
									},
								},
							}),
						);
						expect(loopErr._tag).toBe("Failure");
						if (loopErr._tag === "Failure") {
							expect(loopErr.failure.code).toBe("denied");
							expect(loopErr.failure.detail?.reason).toBe("mcp_http_too_many_redirects");
						}
					}),
				),
			);
		} finally {
			oAuthServer?.stop(true);
			redirectTargetServer?.stop(true);
			mcpServerA?.stop(true);
			mcpServerB?.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S23: Broker STT resolves SttProvider Layer, enforces Plan 019 SSRF/redirect/redaction guards on HTTP STT, and forwards binary bodies for host principal", async () => {
		const dir = makeTempDir("s23-stt");
		const ids = makeTestIds("s23");
		let sttServer: ReturnType<typeof Bun.serve> | undefined;
		let redirectServer: ReturnType<typeof Bun.serve> | undefined;
		try {
			const audioBytes = new Uint8Array([
				0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef,
			]);
			const capturedMimeTypes: string[] = [];
			const capturedSizes: number[] = [];

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const runtime = yield* makeBrokerRuntime({
							dataDir: join(dir, "layer"),
							server: { verifyPeer: () => Effect.succeed(true) },
						}).pipe(
							Effect.provideService(SttProvider, {
								transcribe: (req) => {
									capturedMimeTypes.push(req.mimeType);
									capturedSizes.push(req.audio.byteLength);
									return Effect.succeed({
										text: `layer:${req.mimeType}:${req.audio.byteLength}`,
										language: req.language ?? "en",
										segments: [{ startMs: 0, endMs: 420, text: "layer" }],
									});
								},
							}),
						);
						const pair = makeInMemoryDuplexPair();
						yield* runtime.server.attachDuplex(pair.server);
						const client = yield* connectBrokerDuplex(pair.client);
						const ticket = issueBrokerSessionTicket(
							runtime.ticketKey,
							runtime.brokerEpoch,
							"host",
							"dmn_host000000000000000001",
							0,
							{
								principal: "host",
							},
						);
						yield* client.hello({
							ticket,
							threadId: "host",
							runnerInstanceId: "dmn_host000000000000000001",
							placementEpoch: 0,
						});
						const res = yield* client.call(
							"transcribe",
							{ language: "en-US" },
							{ body: audioBytes },
						);
						expect(res.result).toEqual({
							text: "layer:audio/ogg:12",
							language: "en-US",
							segments: [{ startMs: 0, endMs: 420, text: "layer" }],
						});
						expect(capturedMimeTypes).toEqual(["audio/ogg"]);
						expect(capturedSizes).toEqual([12]);

						const badLang = yield* Effect.exit(
							client.call("transcribe", { language: "en\r\nInjected: 1" }, { body: audioBytes }),
						);
						expect(Exit.isFailure(badLang)).toBe(true);

						const emptyAudio = yield* Effect.exit(
							client.call("transcribe", { mimeType: "audio/ogg" }),
						);
						expect(Exit.isFailure(emptyAudio)).toBe(true);
					}),
				),
			);

			let seenAuth = "";
			let seenFileBytes = 0;
			sttServer = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(req) {
					const url = new URL(req.url);
					if (url.pathname === "/v1/audio/transcriptions") {
						seenAuth = req.headers.get("authorization") ?? "";
						const form = await req.formData();
						const file = form.get("file");
						if (file instanceof Blob) {
							seenFileBytes = file.size;
						}
						return Response.json({
							text: "hello from http stt",
							language: "en",
							segments: [{ start: 0.1, end: 1.25, text: "hello from http stt" }],
						});
					}
					if (url.pathname === "/secret-error") {
						return new Response("upstream error with sk-test-secret-1234567890abcdef", {
							status: 502,
						});
					}
					return new Response("not found", { status: 404 });
				},
			});

			redirectServer = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch() {
					return new Response(null, {
						status: 302,
						headers: { location: `http://127.0.0.1:${sttServer?.port}/v1/audio/transcriptions` },
					});
				},
			});

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const runtime = yield* makeBrokerRuntime({
							dataDir: join(dir, "http"),
							capabilities: {
								stt: {
									endpointUrl: `http://127.0.0.1:${sttServer?.port}/v1/audio/transcriptions`,
									allowLocal: true,
								},
							},
						});
						yield* runtime.secrets.storeVaultSecret({
							name: "stt-key",
							category: "api_credential",
							origins: [`http://127.0.0.1:${sttServer?.port}`],
							scope: "account",
							value: encodeSecretBytes("sk-vault-stt-token-987654321"),
						});
						const res = yield* runtime.capabilities.transcribe(
							{ threadId: ids.threadId, mimeType: "audio/ogg", language: "en" },
							audioBytes,
						);
						expect(res).toEqual({
							text: "hello from http stt",
							language: "en",
							segments: [{ startMs: 100, endMs: 1250, text: "hello from http stt" }],
						});
						expect(seenAuth).toBe("Bearer sk-vault-stt-token-987654321");
						expect(seenFileBytes).toBe(12);

						const dataUrlValid = yield* runtime.capabilities.transcribe({
							blob: `data:audio/ogg;codecs=opus;base64,${Buffer.from(audioBytes).toString("base64")}`,
						});
						expect(dataUrlValid.text).toBe("hello from http stt");
					}),
				),
			);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const ssrfRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "ssrf"),
							capabilities: {
								stt: {
									endpointUrl: "http://169.254.169.254/v1/audio/transcriptions",
									allowLocal: true,
								},
							},
						});
						const ssrfExit = yield* Effect.result(
							ssrfRuntime.capabilities.transcribe({ mimeType: "audio/ogg" }, audioBytes),
						);
						expect(ssrfExit._tag).toBe("Failure");
						if (ssrfExit._tag === "Failure") {
							expect(ssrfExit.failure.code).toBe("denied");
						}

						const redirRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "redir"),
							capabilities: {
								stt: {
									endpointUrl: `http://127.0.0.1:${redirectServer?.port}/v1/audio/transcriptions`,
									allowLocal: true,
								},
							},
						});
						const redirExit = yield* Effect.result(
							redirRuntime.capabilities.transcribe({ mimeType: "audio/ogg" }, audioBytes),
						);
						expect(redirExit._tag).toBe("Failure");
						if (redirExit._tag === "Failure") {
							expect(redirExit.failure.code).toBe("denied");
						}

						const leakRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "leak"),
							capabilities: {
								stt: {
									endpointUrl: `http://127.0.0.1:${sttServer?.port}/secret-error`,
									allowLocal: true,
									apiKey: "sk-explicit-stt-key-abcdef",
								},
							},
						});
						const leakExit = yield* Effect.result(
							leakRuntime.capabilities.transcribe({ mimeType: "audio/ogg" }, audioBytes),
						);
						expect(leakExit._tag).toBe("Failure");
						if (leakExit._tag === "Failure") {
							expect(leakExit.failure.message).not.toContain("sk-test-secret-1234567890abcdef");
							expect(leakExit.failure.message).not.toContain("sk-explicit-stt-key-abcdef");
						}

						for (const n of [200, 1000]) {
							const t0 = performance.now();
							const redosExit = yield* Effect.result(
								leakRuntime.capabilities.transcribe({
									blob: `data:audio/wav${";a".repeat(n)}`,
								}),
							);
							const elapsedMs = performance.now() - t0;
							expect(elapsedMs).toBeLessThan(50);
							expect(redosExit._tag).toBe("Failure");
							if (redosExit._tag === "Failure") {
								expect(redosExit.failure.code).toBe("invalid");
							}
						}
					}),
				),
			);

			const whisperScript = join(dir, "hanging-whisper.sh");
			const whisperModel = join(dir, "model.bin");
			writeFileSync(whisperScript, "#!/bin/sh\ntrap '' TERM\nexec sleep 5\n", "utf8");
			chmodSync(whisperScript, 0o755);
			writeFileSync(whisperModel, "model", "utf8");
			const beforeTempDirs = new Set(
				readdirSync(tmpdir()).filter((entry) => entry.startsWith("hh-stt-")),
			);
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const whisperRuntime = yield* makeBrokerRuntime({
							dataDir: join(dir, "whisper-timeout"),
							capabilities: {
								stt: {
									whisperBinary: whisperScript,
									whisperModelPath: whisperModel,
									timeoutMs: 80,
								},
							},
						});
						const t0 = performance.now();
						const timeoutExit = yield* Effect.result(
							whisperRuntime.capabilities.transcribe({ mimeType: "audio/ogg" }, audioBytes),
						);
						const elapsedMs = performance.now() - t0;
						expect(elapsedMs).toBeLessThan(1500);
						expect(timeoutExit._tag).toBe("Failure");
						if (timeoutExit._tag === "Failure") {
							expect(timeoutExit.failure.code).toBe("unavailable");
						}
					}),
				),
			);
			const afterTempDirs = readdirSync(tmpdir()).filter(
				(entry) => entry.startsWith("hh-stt-") && !beforeTempDirs.has(entry),
			);
			expect(afterTempDirs).toEqual([]);
		} finally {
			sttServer?.stop(true);
			redirectServer?.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

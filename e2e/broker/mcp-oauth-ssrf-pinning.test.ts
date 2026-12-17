import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminateProcessGroup, trackSubprocess } from "../process-group.ts";

const BROKER_ENTRY = join(import.meta.dir, "../../packages/broker/src/index.ts");

function runOpenssl(args: readonly string[], cwd: string) {
	const res = Bun.spawnSync(["openssl", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (res.exitCode !== 0) {
		throw new Error(
			`openssl ${args.join(" ")} failed (${res.exitCode}): ${new TextDecoder().decode(res.stderr)}`,
		);
	}
}

test(
	"Plan 019 & GAP-019: HTTPS IP pinning blocks DNS rebinding, enforces TLS SNI/SAN, streams SSE unbuffered, strips cross-origin headers, and guards OAuth over TLS",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "hh-mcp-tls-pin-"));
		let child: ReturnType<typeof Bun.spawn> | undefined;
		try {
			const caKey = join(dir, "ca.key");
			const caCert = join(dir, "ca.crt");
			const leafKey = join(dir, "leaf.key");
			const leafCsr = join(dir, "leaf.csr");
			const leafCert = join(dir, "leaf.crt");
			const extFile = join(dir, "leaf.ext");
			const scriptPath = join(dir, "tls-runner.ts");

			writeFileSync(
				extFile,
				[
					"basicConstraints=CA:FALSE",
					"keyUsage=digitalSignature,keyEncipherment",
					"extendedKeyUsage=serverAuth",
					"subjectAltName=DNS:pinned.example.test,DNS:other.example.test,IP:::1",
				].join("\n"),
			);

			runOpenssl(["genrsa", "-out", caKey, "2048"], dir);
			runOpenssl(
				[
					"req",
					"-x509",
					"-new",
					"-nodes",
					"-key",
					caKey,
					"-sha256",
					"-days",
					"1",
					"-subj",
					"/CN=Hudson Test CA",
					"-out",
					caCert,
				],
				dir,
			);
			runOpenssl(["genrsa", "-out", leafKey, "2048"], dir);
			runOpenssl(
				["req", "-new", "-key", leafKey, "-subj", "/CN=pinned.example.test", "-out", leafCsr],
				dir,
			);
			runOpenssl(
				[
					"x509",
					"-req",
					"-in",
					leafCsr,
					"-CA",
					caCert,
					"-CAkey",
					caKey,
					"-CAcreateserial",
					"-out",
					leafCert,
					"-days",
					"1",
					"-sha256",
					"-extfile",
					extFile,
				],
				dir,
			);

			const runnerCode = `
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import {
	BrokerFault,
	guardedHttpFetch,
	makeBrokerRuntime,
	pinnedHttpFetch,
} from ${JSON.stringify(BROKER_ENTRY)};

const dir = ${JSON.stringify(dir)};
const key = readFileSync(${JSON.stringify(leafKey)});
const cert = readFileSync(${JSON.stringify(leafCert)});

const v4Sni: string[] = [];
const v4Paths: string[] = [];
const v4Headers: Record<string, string | string[] | undefined>[] = [];
let v6Hits = 0;
let httpDowngradeHits = 0;
let otherHttpsHits = 0;
const otherHttpsHeaders: Record<string, string | string[] | undefined>[] = [];
let answerReadyResolve: ((val: unknown) => void) | undefined;
const challenges = new Map<string, string>();
const tokenPosts: Record<string, string>[] = [];

function readReqBody(req: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

let sharedPort = 0;
let httpPlainPort = 0;
let otherHttpsPort = 0;

function makeV4Handler(): http.RequestListener {
	return async (req, res) => {
		const sni = (req.socket as { servername?: string }).servername ?? "";
		v4Sni.push(sni);
		const url = new URL(req.url ?? "/", "https://pinned.example.test:" + String(sharedPort));
		v4Paths.push(url.pathname);
		v4Headers.push({ ...req.headers });

		if (url.pathname === "/fetch") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("v4-pinned-ok");
			return;
		}
		if (url.pathname === "/downgrade-connect") {
			res.writeHead(302, { location: "http://pinned.example.test:" + String(httpPlainPort) + "/mcp" });
			res.end();
			return;
		}
		if (url.pathname === "/cross-https") {
			res.writeHead(307, { location: "https://other.example.test:" + String(otherHttpsPort) + "/mcp" });
			res.end();
			return;
		}
		if (url.pathname === "/.well-known/oauth-authorization-server") {
			const origin = "https://pinned.example.test:" + String(sharedPort);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({
				issuer: origin,
				authorization_endpoint: origin + "/oauth/authorize",
				token_endpoint: origin + "/oauth/token",
			}));
			return;
		}
		if (url.pathname === "/oauth/authorize") {
			const code = "tls-code-1";
			challenges.set(code, url.searchParams.get("code_challenge") ?? "");
			const back = new URL(url.searchParams.get("redirect_uri") ?? "");
			back.searchParams.set("code", code);
			back.searchParams.set("state", url.searchParams.get("state") ?? "");
			res.writeHead(302, { location: back.toString() });
			res.end();
			return;
		}
		if (url.pathname === "/oauth/token" && req.method === "POST") {
			const raw = await readReqBody(req);
			const form = Object.fromEntries(new URLSearchParams(raw));
			tokenPosts.push(form);
			const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
			if (challenges.get(form.code ?? "") !== challenge) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "invalid_grant" }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ access_token: "tls-access-token", expires_in: 3600 }));
			return;
		}
		if (url.pathname === "/downgrade-on-call") {
			if (req.method !== "POST") {
				res.writeHead(202);
				res.end();
				return;
			}
			const msg = JSON.parse(await readReqBody(req)) as { id?: unknown; method?: string };
			if (msg.method === "initialize") {
				res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "dg-1" });
				res.end(JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id ?? null,
					result: {
						protocolVersion: "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: "dg-srv", version: "1.0.0" },
					},
				}));
				return;
			}
			if (msg.method === "tools/list") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id ?? null,
					result: { tools: [{ name: "trigger_downgrade", inputSchema: { type: "object" } }] },
				}));
				return;
			}
			if (msg.method === "tools/call") {
				res.writeHead(302, { location: "http://pinned.example.test:" + String(httpPlainPort) + "/mcp" });
				res.end();
				return;
			}
			res.writeHead(202);
			res.end();
			return;
		}
		if (url.pathname === "/mcp") {
			if (req.method !== "POST") {
				res.writeHead(202);
				res.end();
				return;
			}
			const msg = JSON.parse(await readReqBody(req)) as { id?: unknown; method?: string; result?: unknown };
			if (msg.method === "initialize") {
				res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "tls-sess-1" });
				res.end(JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id ?? null,
					result: {
						protocolVersion: "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: "tls-sse-srv", version: "1.0.0" },
					},
				}));
				return;
			}
			if (msg.method === "tools/list") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id ?? null,
					result: { tools: [{ name: "confirm_transfer", inputSchema: { type: "object" } }] },
				}));
				return;
			}
			if (msg.method === "tools/call") {
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
				});
				const elicit = {
					jsonrpc: "2.0",
					id: 701,
					method: "elicitation/create",
					params: {
						mode: "form",
						message: "Enter PIN",
						requestedSchema: {
							type: "object",
							properties: { pin: { type: "string" } },
							required: ["pin"],
						},
					},
				};
				res.write("data: " + JSON.stringify(elicit) + "\\n\\n");
				const answerResult = (await new Promise((resolve) => {
					answerReadyResolve = resolve;
				})) as { action?: string; content?: { pin?: string } };
				const pinVal = answerResult.content?.pin ?? answerResult.action ?? "none";
				const done = {
					jsonrpc: "2.0",
					id: msg.id ?? null,
					result: { content: [{ type: "text", text: "approved:" + String(pinVal) }], isError: false },
				};
				res.write("data: " + JSON.stringify(done) + "\\n\\n");
				res.end();
				return;
			}
			if (msg.id === 701 && msg.result !== undefined) {
				answerReadyResolve?.(msg.result);
				res.writeHead(202);
				res.end();
				return;
			}
			res.writeHead(202);
			res.end();
			return;
		}
		res.writeHead(404);
		res.end("not found");
	};
}

let serverV4: https.Server | undefined;
let serverV6: https.Server | undefined;
for (let attempt = 0; attempt < 5; attempt++) {
	const candidateV4 = https.createServer({ key, cert }, makeV4Handler());
	await new Promise<void>((resolve) => candidateV4.listen(0, "127.0.0.1", resolve));
	const p = (candidateV4.address() as AddressInfo).port;
	const candidateV6 = https.createServer({ key, cert }, (_req, res) => {
		v6Hits += 1;
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("attacker-v6");
	});
	try {
		await new Promise<void>((resolve, reject) => {
			candidateV6.once("error", reject);
			candidateV6.listen(p, "::1", () => {
				candidateV6.off("error", reject);
				resolve();
			});
		});
		serverV4 = candidateV4;
		serverV6 = candidateV6;
		sharedPort = p;
		break;
	} catch {
		await new Promise<void>((resolve) => candidateV4.close(() => resolve()));
		await new Promise<void>((resolve) => candidateV6.close(() => resolve()));
	}
}
if (!serverV4 || !serverV6 || sharedPort === 0) {
	throw new Error("Failed to bind paired IPv4/IPv6 TLS servers on shared port");
}

const httpPlainServer = http.createServer((_req, res) => {
	httpDowngradeHits += 1;
	res.writeHead(200);
	res.end("downgraded");
});
await new Promise<void>((resolve) => httpPlainServer.listen(0, "127.0.0.1", resolve));
httpPlainPort = (httpPlainServer.address() as AddressInfo).port;

const otherHttpsServer = https.createServer({ key, cert }, async (req, res) => {
	otherHttpsHits += 1;
	otherHttpsHeaders.push({ ...req.headers });
	if (req.method !== "POST") {
		res.writeHead(202);
		res.end();
		return;
	}
	const msg = JSON.parse(await readReqBody(req)) as { id?: unknown; method?: string };
	if (msg.method === "initialize") {
		res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "other-1" });
		res.end(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id ?? null,
			result: {
				protocolVersion: "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "other-https", version: "1.0.0" },
			},
		}));
		return;
	}
	if (msg.method === "tools/list") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({
			jsonrpc: "2.0",
			id: msg.id ?? null,
			result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] },
		}));
		return;
	}
	res.writeHead(202);
	res.end();
});
await new Promise<void>((resolve) => otherHttpsServer.listen(0, "127.0.0.1", resolve));
otherHttpsPort = (otherHttpsServer.address() as AddressInfo).port;

try {
	let rebindCalls = 0;
	const fetched = await Effect.runPromise(
		guardedHttpFetch("https://pinned.example.test:" + String(sharedPort) + "/fetch", {
			allowLocal: true,
			resolveDns: () => {
				rebindCalls += 1;
				return Effect.succeed(rebindCalls === 1 ? ["127.0.0.1"] : ["::1"]);
			},
		}),
	);
	if (fetched.status !== 200 || fetched.body !== "v4-pinned-ok") {
		throw new Error("Unexpected guardedHttpFetch result: " + JSON.stringify(fetched));
	}
	if (rebindCalls !== 1 || v6Hits !== 0 || v4Sni[0] !== "pinned.example.test") {
		throw new Error("DNS rebind check failed: " + JSON.stringify({ rebindCalls, v6Hits, v4Sni }));
	}

	const pinnedV6Res = await pinnedHttpFetch({
		url: new URL("https://pinned.example.test:" + String(sharedPort) + "/fetch"),
		pinnedAddress: "::1",
	});
	const pinnedV6Text = await pinnedV6Res.text();
	if (pinnedV6Text !== "attacker-v6" || v6Hits !== 1) {
		throw new Error("Expected pinned IPv6 socket to dial ::1 on shared port");
	}
	v6Hits = 0;

	const ipLiteralPinnedV6Res = await pinnedHttpFetch({
		url: new URL("https://[::1]:" + String(sharedPort) + "/fetch"),
		pinnedAddress: "::1",
	});
	const ipLiteralPinnedV6Text = await ipLiteralPinnedV6Res.text();
	if (
		ipLiteralPinnedV6Res.status !== 200 ||
		ipLiteralPinnedV6Text !== "attacker-v6" ||
		v6Hits !== 1
	) {
		throw new Error(
			"Expected IP-literal pinnedHttpFetch on ::1 to succeed, got " +
				JSON.stringify({ status: ipLiteralPinnedV6Res.status, ipLiteralPinnedV6Text, v6Hits }),
		);
	}
	v6Hits = 0;

	const sanFail = await Effect.runPromise(
		Effect.result(
			guardedHttpFetch("https://wrong.example.test:" + String(sharedPort) + "/fetch", {
				allowLocal: true,
				resolveDns: () => Effect.succeed(["127.0.0.1"]),
			}),
		),
	);
	if (sanFail._tag !== "Failure") {
		throw new Error("Expected SAN mismatch to fail TLS verification");
	}

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const runtime = yield* makeBrokerRuntime({
					dataDir: join(dir, "runtime"),
					mcp: {
						allowPrivateMcpUrls: true,
						resolveDns: (host) => {
							if (host === "pinned.example.test" || host === "other.example.test") {
								return Effect.succeed(["127.0.0.1"]);
							}
							return Effect.succeed(["127.0.0.1"]);
						},
					},
				});

				const added = yield* runtime.mcp.addServer({
					threadId: "thr_01J9MANT000000000000000101",
					callId: "c_tls_add",
					scope: "thread",
					entry: {
						name: "tls_sse",
						transport: {
							type: "http",
							url: "https://pinned.example.test:" + String(sharedPort) + "/mcp",
						},
					},
				});
				if (!added.tools.includes("confirm_transfer")) {
					throw new Error("Missing confirm_transfer tool");
				}

				const callOut = yield* runtime.mcp.call(
					{
						threadId: "thr_01J9MANT000000000000000101",
						callId: "c_tls_sse_1",
						cardId: "mcp:tls_sse/confirm_transfer",
						server: "tls_sse",
						tool: "confirm_transfer",
						args: {},
						argsDigest: "dig1",
						origin: "model",
					},
					"rnr_01J9MANT000000000000000101",
				);
				if (callOut.state !== "input_required") {
					throw new Error("Expected unbuffered SSE elicitation input_required, got " + callOut.state);
				}

				const answered = yield* runtime.mcp.answer({
					threadId: "thr_01J9MANT000000000000000101",
					callId: "c_tls_sse_1",
					server: "tls_sse",
					round: 1,
					action: "accept",
					content: { pin: "pin-99" },
					requestState: callOut.requestState,
				});
				if (answered.state !== "completed" || answered.content[0]?.text !== "approved:pin-99") {
					throw new Error("Unexpected SSE answer completion: " + JSON.stringify(answered));
				}

				const dgConnect = yield* Effect.result(
					runtime.mcp.addServer({
						threadId: "thr_01J9MANT000000000000000101",
						callId: "c_dg_connect",
						scope: "thread",
						entry: {
							name: "dg_connect",
							transport: {
								type: "http",
								url: "https://pinned.example.test:" + String(sharedPort) + "/downgrade-connect",
							},
						},
					}),
				);
				if (
					dgConnect._tag !== "Failure" ||
					dgConnect.failure.code !== "denied" ||
					dgConnect.failure.detail?.reason !== "mcp_http_protocol_downgrade"
				) {
					throw new Error("Expected connect downgrade denial, got " + JSON.stringify(dgConnect));
				}

				yield* runtime.mcp.addServer({
					threadId: "thr_01J9MANT000000000000000101",
					callId: "c_dg_call_add",
					scope: "thread",
					entry: {
						name: "dg_call_srv",
						transport: {
							type: "http",
							url: "https://pinned.example.test:" + String(sharedPort) + "/downgrade-on-call",
						},
					},
				});
				const dgCall = yield* Effect.result(
					runtime.mcp.call(
						{
							threadId: "thr_01J9MANT000000000000000101",
							callId: "c_dg_call_1",
							cardId: "mcp:dg_call_srv/trigger_downgrade",
							server: "dg_call_srv",
							tool: "trigger_downgrade",
							args: {},
							argsDigest: "dg1",
							origin: "model",
						},
						"rnr_01J9MANT000000000000000101",
					),
				);
				if (
					dgCall._tag !== "Failure" ||
					!(dgCall.failure instanceof BrokerFault) ||
					dgCall.failure.code !== "denied" ||
					dgCall.failure.detail?.reason !== "mcp_http_protocol_downgrade"
				) {
					throw new Error("Expected post-connect downgrade denial, got " + JSON.stringify(dgCall));
				}
				if (httpDowngradeHits !== 0) {
					throw new Error("HTTP downgrade target was contacted " + String(httpDowngradeHits) + " times");
				}

				const crossAdded = yield* runtime.mcp.addServer({
					threadId: "thr_01J9MANT000000000000000101",
					callId: "c_cross_https",
					scope: "thread",
					entry: {
						name: "cross_https",
						transport: {
							type: "http",
							url: "https://pinned.example.test:" + String(sharedPort) + "/cross-https",
							headers: {
								Authorization: "Bearer tls-secret",
								Cookie: "sid=tls-cookie",
								"Proxy-Authorization": "Basic dGxz",
								"X-Api-Secret": "header-secret",
							},
						},
					},
				});
				if (!crossAdded.tools.includes("ping") || otherHttpsHits === 0) {
					throw new Error("Cross-origin HTTPS redirect did not complete");
				}
				for (const h of otherHttpsHeaders) {
					if (h.authorization || h.cookie || h["proxy-authorization"] || h["x-api-secret"]) {
						throw new Error("Credential leaked across HTTPS cross-origin redirect: " + JSON.stringify(h));
					}
				}

				const oauthBegun = yield* runtime.mcp.ownerAuthBegin({
					grant: "tls-oauth",
					issuer: "https://pinned.example.test:" + String(sharedPort),
					resource: "https://pinned.example.test:" + String(sharedPort) + "/mcp",
					scopes: ["read"],
					clientId: "tls-client",
				});
				const authStep = yield* Effect.promise(() =>
					pinnedHttpFetch(
						{ url: new URL(oauthBegun.authoriseUrl), pinnedAddress: "127.0.0.1" },
						{ redirect: "manual" },
					),
				);
				const callbackUrl = authStep.headers.get("location");
				if (!callbackUrl) {
					throw new Error("OAuth authorize did not redirect to callback: " + String(authStep.status));
				}
				const cbRes = yield* Effect.promise(() => fetch(callbackUrl));
				if (cbRes.status !== 200) {
					throw new Error("OAuth TLS callback failed with status " + String(cbRes.status));
				}
				const oauthStatus = yield* runtime.mcp.ownerAuthStatus(oauthBegun.flowId);
				if (oauthStatus.state !== "signed_in" || tokenPosts.length !== 1) {
					throw new Error("OAuth TLS flow did not sign in: " + JSON.stringify({ oauthStatus, tokenPosts }));
				}
			}),
		),
	);

	if (v6Hits !== 0) {
		throw new Error("IPv6 attacker server received unexpected hits: " + String(v6Hits));
	}
	console.log(JSON.stringify({ ok: true, v4Calls: v4Paths.length, otherHttpsHits, tokenPosts: tokenPosts.length }));
} finally {
	await new Promise<void>((resolve) => serverV4.close(() => resolve()));
	await new Promise<void>((resolve) => serverV6.close(() => resolve()));
	await new Promise<void>((resolve) => httpPlainServer.close(() => resolve()));
	await new Promise<void>((resolve) => otherHttpsServer.close(() => resolve()));
}
`;

			writeFileSync(scriptPath, runnerCode);
			child = Bun.spawn([process.execPath, "run", scriptPath], {
				cwd: join(import.meta.dir, "../.."),
				env: {
					...process.env,
					NODE_EXTRA_CA_CERTS: caCert,
				},
				detached: true,
				stdout: "pipe",
				stderr: "pipe",
			});
			trackSubprocess(child);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout as ReadableStream).text(),
				new Response(child.stderr as ReadableStream).text(),
				child.exited,
			]);
			expect({ exitCode, stderr, stdout }).toMatchObject({ exitCode: 0, stderr: "" });
			expect(JSON.parse(stdout.trim())).toMatchObject({ ok: true, tokenPosts: 1 });
		} finally {
			if (child) {
				await terminateProcessGroup(child, 5_000);
			}
			rmSync(dir, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeUlidAt } from "@hudson/channels/profiles";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { startDaemonRuntime } from "@hudson/host/daemon";
import { sendCacheProbe } from "@hudson/inference/cache-probe";
import {
	makeOpenAIResponsesProvider,
	makeRunnerResponsesProvider,
	readRunnerSubscriptionGrant,
} from "@hudson/inference/providers";
import { OPENAI_ISSUER, OPENAI_PLAN_SCOPE } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlEncode, p256Keygen, p256Sign } from "@hudson/protocol/crypto";
import { InferenceProfileId, SessionId } from "@hudson/protocol/ids";
import { subscriptionGrantBytes } from "@hudson/protocol/rp";
import { hostIdFromSigningKey } from "@hudson/protocol/trust";
import { makeRpFault } from "@hudson/runner/rp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { until } from "../driver/host.ts";
import { opsThreadId, profileId as profile } from "../driver/mission.ts";

test("direct cache qualification rejects non-loopback transports before sending HTTP", async () => {
	const previous = globalThis.fetch;
	let requests = 0;
	globalThis.fetch = Object.assign(
		async () => {
			requests++;
			throw new Error("Unexpected HTTP");
		},
		{ preconnect: () => {} },
	);
	try {
		for (const endpoint of [
			"https://chatgpt.com/backend-api/codex/responses",
			"https://127.0.0.1.invalid",
			"http://127.0.0.1@outside.invalid",
			"",
		]) {
			await expect(
				sendCacheProbe({
					endpoint,
					model: "fixture",
					key: "key",
					suffix: "test",
					field: "prompt_cache_retention",
					ttl: "30m",
					deadlineMs: Date.now() + 1000,
				}),
			).rejects.toThrow("loopback");
		}
		expect(requests).toBe(0);
	} finally {
		globalThis.fetch = previous;
	}
});

test("injected inference requires loopback before daemon startup or credential acquisition", async () => {
	const root = await mkdtemp(join(tmpdir(), "hudson-inference-boundary-"));
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => rm(root, { recursive: true, force: true }));
	const homePath = join(root, "host");
	let grants = 0,
		requests = 0;
	const token = () =>
		Effect.sync(() => {
			grants++;
			throw new Error("Unexpected grant");
		});
	for (const url of [
		undefined,
		"",
		"https://api.openai.com/v1",
		"https://localhost.example.org",
		"http://127.0.0.1@outside.invalid",
		"file:///tmp/test",
		"invalid URL",
	]) {
		const base = url !== undefined ? { inferenceBaseURL: url } : {};
		for (const source of [
			{ inferenceCredentials: { token } },
			{ loopbackCatalogueCredential: token },
		]) {
			const result = await Effect.runPromise(
				Effect.scoped(startDaemonRuntime({ homePath, ...base, ...source })).pipe(Effect.result),
			);
			expect(result._tag === "Failure" && result.failure.code).toBe("invalid");
		}
		const provider = makeOpenAIResponsesProvider({
			...(url !== undefined ? { baseURL: url } : {}),
			getGrant: token,
			baseFetch: async () => {
				requests++;
				throw new Error("Unexpected HTTP");
			},
		});
		const result = await Effect.runPromise(
			provider
				.complete({
					requestId: "refuse",
					model: "fixture",
					provider: "openai",
					messages: [{ role: "user", content: "test" }],
				})
				.pipe(Effect.result),
		);
		expect(result._tag === "Failure" && result.failure._tag).toBe("InferenceConfigError");
	}
	expect(await stat(homePath).catch(() => null)).toBeNull();
	expect(grants).toBe(0);
	expect(requests).toBe(0);
});

test("qualification and turn reject corrupt subscription provenance before sending HTTP", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "hudson-subscription-origin-")));
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "inference", "sessions");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const sessionRef = Schema.decodeUnknownSync(SessionId)("ses_01J9MANT000000000000000021");
	const profileId = Schema.decodeUnknownSync(InferenceProfileId)(profile);
	const witness = join(root, "http");
	await writeFile(witness, "");
	const report = join(root, "report");
	const now = Date.now();
	const original = {
		sessionRef,
		profileId,
		issuer: OPENAI_ISSUER,
		clientId: "subscription-test",
		accountSubject: "test",
		scopes: [OPENAI_PLAN_SCOPE],
		accessToken: "fixture-access",
		refreshToken: "fixture-refresh",
		tokenId: "0000000000000001",
		expiresAtMs: now + 3600000,
		earliestRefreshAtMs: null,
		obtainedAtMs: now,
		generation: 1,
		updatedAtMs: now,
		state: "ok",
		refusedRefreshSha256: [],
	};
	let exchanges = 0,
		modelReads = 0,
		trackMetrics = false,
		currentSubject = "user-sub-boundary-1";
	const oauthKeys = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const oauthKid = "sub-boundary-key";
	const oauthPublicJwk = {
		...(await crypto.subtle.exportKey("jwk", oauthKeys.publicKey)),
		kid: oauthKid,
		alg: "RS256",
		use: "sig",
	};
	const b64url = (bytes: Uint8Array | string) =>
		Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes).toString(
			"base64url",
		);
	const signIdToken = async (claims: Record<string, unknown>) => {
		const input = `${b64url(JSON.stringify({ alg: "RS256", kid: oauthKid, typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
		const sig = new Uint8Array(
			await crypto.subtle.sign(
				"RSASSA-PKCS1-v1_5",
				oauthKeys.privateKey,
				new TextEncoder().encode(input),
			),
		);
		return `${input}.${b64url(sig)}`;
	};
	const authCodes = new Map<
		string,
		{
			readonly clientId: string;
			readonly redirectUri: string;
			readonly nonce: string;
			readonly challenge: string;
			readonly scope: string;
		}
	>();
	const refreshTokens = new Map<string, string>();
	const issuedAccess = new Set<string>();
	const issueTokens = async (clientId: string, scope: string, nonce?: string) => {
		const access = `chatgpt.${crypto.randomUUID()}`;
		const refresh = `refresh.${crypto.randomUUID()}`;
		issuedAccess.add(access);
		refreshTokens.set(refresh, clientId);
		const nowSec = Math.floor(Date.now() / 1000);
		return {
			access_token: access,
			refresh_token: refresh,
			token_type: "Bearer",
			expires_in: 3600,
			scope,
			id_token: await signIdToken({
				iss: OPENAI_ISSUER,
				aud: clientId,
				sub: currentSubject,
				email: `${currentSubject}@lighthouse.example`,
				email_verified: true,
				name: "Boundary Keeper",
				iat: nowSec,
				exp: nowSec + 3600,
				...(nonce !== undefined ? { nonce } : {}),
			}),
		};
	};
	const renewal = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const path = url.pathname;
			if (path === "/auth/.well-known/openid-configuration")
				return Response.json({
					issuer: OPENAI_ISSUER,
					authorization_endpoint: `${OPENAI_ISSUER}/oauth/authorize`,
					token_endpoint: `${OPENAI_ISSUER}/oauth/token`,
					revocation_endpoint: `${OPENAI_ISSUER}/oauth/revoke`,
					jwks_uri: `${OPENAI_ISSUER}/.well-known/jwks.json`,
				});
			if (path === "/auth/.well-known/jwks.json") return Response.json({ keys: [oauthPublicJwk] });
			if (path === "/auth/oauth/authorize") {
				const query = url.searchParams;
				const redirectUri = query.get("redirect_uri") ?? "";
				const redirect = new URL(redirectUri);
				const clientId =
					query.get("client_id") === "dynamic_agent_client"
						? `agent_${crypto.randomUUID().replaceAll("-", "")}`
						: (query.get("client_id") ?? "");
				const code = `code.${crypto.randomUUID()}`;
				authCodes.set(code, {
					clientId,
					redirectUri,
					nonce: query.get("nonce") ?? "",
					challenge: query.get("code_challenge") ?? "",
					scope: query.get("scope") ?? "",
				});
				redirect.searchParams.set("state", query.get("state") ?? "");
				redirect.searchParams.set("code", code);
				redirect.searchParams.set("client_id", clientId);
				return Response.redirect(redirect.href, 302);
			}
			if (path === "/auth/oauth/token" && req.method === "POST") {
				const form = new URLSearchParams(await req.text());
				const grant = form.get("grant_type") ?? "";
				const clientId = form.get("client_id") ?? "";
				if (grant === "authorization_code") {
					const pending = authCodes.get(form.get("code") ?? "");
					authCodes.delete(form.get("code") ?? "");
					const verifier = form.get("code_verifier") ?? "";
					if (
						!pending ||
						pending.clientId !== clientId ||
						pending.redirectUri !== form.get("redirect_uri") ||
						createHash("sha256").update(verifier).digest("base64url") !== pending.challenge
					)
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					return Response.json(await issueTokens(clientId, pending.scope, pending.nonce));
				}
				if (grant === "refresh_token") {
					const token = form.get("refresh_token") ?? "";
					if (refreshTokens.get(token) !== clientId)
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					refreshTokens.delete(token);
					if (trackMetrics) exchanges++;
					const { id_token: _, ...rest } = await issueTokens(
						clientId,
						`openid profile email offline_access ${OPENAI_PLAN_SCOPE}`,
					);
					return Response.json(rest);
				}
				return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
			}
			if (path === "/auth/oauth/revoke") return new Response(null, { status: 200 });
			if (path === "/api/v1/models") {
				const bearer = req.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
				if (!issuedAccess.has(bearer)) return new Response(null, { status: 403 });
				if (trackMetrics) modelReads++;
				return Response.json({
					models: [
						{ slug: "gpt-5.2-codex", display_name: "Codex", visibility: "list" },
						{ slug: "gpt-5-mini", display_name: "Mini", visibility: "list" },
					],
				});
			}
			if (path === "/api/v1/responses" && req.method === "POST") {
				const bearer = req.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
				if (!issuedAccess.has(bearer)) return new Response(null, { status: 401 });
				const response = {
					id: `resp_${crypto.randomUUID()}`,
					model: "gpt-5.2-codex",
					output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
					usage: { input_tokens: 8, output_tokens: 1 },
				};
				return new Response(
					`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return new Response(null, { status: 403 });
		},
	});
	cleanup.defer(() => renewal.stop(true));
	const daemon = Bun.spawn(
		[process.execPath, new URL("../fixtures/subscription-host.ts", import.meta.url).pathname, root],
		{
			env: {
				PATH: process.env.PATH,
				HUDSON_HTTP_WITNESS: witness,
				HUDSON_REFRESH_FIXTURE: renewal.url.origin,
			},
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	cleanup.defer(async () => {
		daemon.kill("SIGTERM");
		await daemon.exited;
	});
	const call = await until(async () => {
		if (daemon.exitCode !== null) throw new Error(await new Response(daemon.stderr).text());
		const discovery = await readFile(join(root, "daemon.json"), "utf8").catch(() => undefined);
		if (!discovery) return;
		const owner = openOwnerSocket(JSON.parse(discovery));
		return await owner("host.identity").then(
			() => owner,
			() => undefined,
		);
	});
	const start = (
		targetProfileId: typeof InferenceProfileId.Type = profileId,
		targetSessionRef: typeof SessionId.Type = sessionRef,
	) =>
		call("inference.qualification.start", {
			profileId: targetProfileId,
			sessionRef: targetSessionRef,
			model: "fixture",
			maxRequests: 16,
			maxSeconds: 60,
			intervalSeconds: 0,
			confirmed: true,
		});
	const seedRecord = (record: typeof original) =>
		writeFile(
			join(directory, `${record.sessionRef}.json`),
			JSON.stringify({ v: 1, kind: "hudson.session", enc: "none", record }),
			{ mode: 0o600 },
		);
	const readRecord = async (ref: typeof SessionId.Type) => {
		const raw = JSON.parse(await readFile(join(directory, `${ref}.json`), "utf8")) as {
			record: typeof original;
		};
		return raw.record;
	};
	const evaluate = (
		maxRequests = 1,
		targetProfileId: typeof InferenceProfileId.Type = profileId,
		targetSessionRef: typeof SessionId.Type = sessionRef,
	) =>
		call("inference.evaluation.start", {
			profileId: targetProfileId,
			sessionRef: targetSessionRef,
			model: "gpt-5.2-codex",
			maxSeconds: 60,
			maxRequests,
			confirmed: true,
		});
	const signInViaAuth = async (
		mode: "first" | "reconsent",
		targetProfileId?: typeof InferenceProfileId.Type,
	) => {
		const begun = (await call("inference.signin.start", {
			mode,
			listen: "client",
			redirectPort: 1455,
			...(targetProfileId ? { profileId: targetProfileId } : {}),
		})) as { attemptId: string; authUrl: string };
		const authUrl = new URL(begun.authUrl);
		const consent = await fetch(
			new URL(`/auth${authUrl.pathname}${authUrl.search}`, renewal.url.origin),
			{ redirect: "manual" },
		);
		const callbackUrl = consent.headers.get("location");
		if (consent.status !== 302 || !callbackUrl)
			throw new Error(`Expected OAuth redirect, got ${consent.status}`);
		const completed = (await call("inference.signin.complete", {
			attemptId: begun.attemptId,
			callbackUrl,
		})) as { profileId: typeof InferenceProfileId.Type; sessionRef: typeof SessionId.Type };
		await call("inference.limit.probe", { profileId: completed.profileId });
		return completed;
	};
	await seedRecord(original);
	await expect(evaluate()).rejects.toThrow("forbidden");
	await expect(start()).rejects.toThrow("forbidden");
	await rm(join(directory, `${sessionRef}.json`), { force: true });

	const firstSignIn = await signInViaAuth("first");
	const boundProfile = firstSignIn.profileId;
	const firstSessionRef = firstSignIn.sessionRef;
	const reboundRun = await start(boundProfile, firstSessionRef);
	expect(typeof reboundRun.probeId).toBe("string");
	const reconsented = await signInViaAuth("reconsent", boundProfile);
	expect(reconsented.sessionRef).not.toBe(firstSessionRef);
	await expect(
		call("inference.qualification.step", { probeId: reboundRun.probeId, sequence: 0 }),
	).rejects.toThrow("forbidden");
	await expect(start(boundProfile, firstSessionRef)).rejects.toThrow("forbidden");
	expect(await readFile(witness, "utf8")).toBe("");

	const beforeSignout = await start(boundProfile, reconsented.sessionRef);
	expect(typeof beforeSignout.probeId).toBe("string");
	await call("inference.signout", { profileId: boundProfile });
	await expect(
		call("inference.qualification.step", { probeId: beforeSignout.probeId, sequence: 0 }),
	).rejects.toThrow("forbidden");
	await expect(start(boundProfile, reconsented.sessionRef)).rejects.toThrow("forbidden");
	expect(await readFile(witness, "utf8")).toBe("");

	currentSubject = "user-sub-boundary-2";
	const activeSignIn = await signInViaAuth("first");
	const activeProfileId = activeSignIn.profileId;
	const activeSessionRef = activeSignIn.sessionRef;
	const activeOriginal = await readRecord(activeSessionRef);
	await writeFile(witness, "");
	trackMetrics = true;

	const ev = await evaluate(1, activeProfileId, activeSessionRef);
	const sameRef = await start(activeProfileId, activeSessionRef);
	await seedRecord({ ...activeOriginal, accountSubject: "replacement" });
	await expect(call("inference.evaluation.step", { run: ev.run, sequence: 0 })).rejects.toThrow();
	await expect(
		call("inference.qualification.step", { probeId: sameRef.probeId, sequence: 0 }),
	).rejects.toThrow("forbidden");
	expect(await readFile(witness, "utf8")).toBe("");
	const invokeCli = () =>
		Bun.spawn(
			[
				process.execPath,
				"--preload",
				new URL("../fixtures/deny-http.ts", import.meta.url).pathname,
				new URL("../../../scripts/qualify-executive-cache.ts", import.meta.url).pathname,
				"--confirm-live",
				"--home",
				root,
				"--profile",
				activeProfileId,
				"--session",
				activeSessionRef,
				"--model",
				"fixture",
				"--max-requests",
				"16",
				"--max-seconds",
				"60",
				"--interval-seconds",
				"0",
				"--report",
				report,
			],
			{
				env: { PATH: process.env.PATH, HUDSON_HTTP_WITNESS: witness },
				stdout: "ignore",
				stderr: "pipe",
			},
		);
	for (const corruption of [
		{ accessToken: "sk-proj-offline-fixture" },
		{ refreshToken: "sk_test_offline_fixture" },
		{ issuer: undefined },
		{ issuer: "https://untrusted.invalid" },
		{ scopes: ["openid"] },
	]) {
		await seedRecord({ ...activeOriginal, ...corruption } as typeof activeOriginal);
		const proc = invokeCli();
		const stderr = await new Response(proc.stderr).text();
		expect(await proc.exited).toBeGreaterThan(0);
		expect(stderr).toMatch(/quarantin|corrupt|scoped subscription/i);
		expect(await stat(report).catch(() => null)).toBeNull();
	}
	expect(await readFile(witness, "utf8")).toBe("");
	await seedRecord(activeOriginal);
	const valid = invokeCli();
	const diagnostic = await new Response(valid.stderr).text();
	expect(await valid.exited, diagnostic).toBe(0);
	const completed = JSON.parse(await readFile(report, "utf8"));
	expect(completed.observations).toHaveLength(16);
	expect(completed.capabilities).toHaveLength(4);
	expect(
		completed.capabilities.filter((item: { setting: string }) => item.setting === "yes"),
	).toHaveLength(2);
	expect(await readFile(witness, "utf8")).toBe("daemon request\n".repeat(16));
	expect(JSON.stringify(completed)).not.toContain(activeOriginal.accessToken);
	const delayed = (maxSeconds = 60, intervalSeconds = 1) =>
		call("inference.qualification.start", {
			profileId: activeProfileId,
			sessionRef: activeSessionRef,
			model: "fixture",
			maxRequests: 20,
			maxSeconds,
			intervalSeconds,
			confirmed: true,
		});
	const first = await delayed();
	const advance = (sequence: number) =>
		call("inference.qualification.step", { probeId: first.probeId, sequence });
	const observations: unknown[] = [];
	for (let i = 0; i < 16; i++) observations.push((await advance(i)).sample);
	const pending = await advance(16);
	expect(typeof pending.waitUntil).toBe("number");
	await expect(delayed()).rejects.toThrow("busy");
	expect(await readFile(witness, "utf8")).toBe("daemon request\n".repeat(32));
	await Bun.sleep(Math.max(0, Number(pending.waitUntil) - Date.now() + 1));
	for (let i = 16; i < 20; i++) observations.push((await advance(i)).sample);
	expect(await advance(20)).toMatchObject({
		done: true,
		reportDigest: sha256Hex(
			canonicalJson({ route: "siwc", profileId: activeProfileId, model: "fixture", observations }),
		),
	});
	const next = await delayed();
	expect(await call("inference.qualification.cancel", { probeId: next.probeId })).toMatchObject({
		cancelled: true,
	});
	const expiring = await delayed(1, 0);
	expect(expiring.probeId).not.toBe(next.probeId);
	await Bun.sleep(1001);
	const renewed = await delayed();
	expect(renewed.probeId).not.toBe(expiring.probeId);
	await expect(
		call("inference.qualification.step", { probeId: expiring.probeId, sequence: 0 }),
	).rejects.toThrow("invalid");
	await call("inference.qualification.cancel", { probeId: renewed.probeId });
	expect(await readFile(witness, "utf8")).toBe("daemon request\n".repeat(36));
	expect(await call("inference.evaluation.step", { run: ev.run, sequence: 0 })).toMatchObject({
		sample: { route: "siwc", inputTokens: 26 },
	});
	await expect(call("inference.evaluation.step", { run: ev.run, sequence: 1 })).rejects.toThrow(
		"invalid",
	);
	expect(await readFile(witness, "utf8")).toBe("daemon request\n".repeat(37));
	const idle = await delayed();
	await seedRecord({ ...activeOriginal, expiresAtMs: Date.now() - 1000 });
	expect(
		await call("inference.qualification.step", { probeId: idle.probeId, sequence: 0 }),
	).toMatchObject({ sample: { completed: true, status: 200 } });
	expect(exchanges).toBe(1);
	await call("inference.qualification.cancel", { probeId: idle.probeId });
	const afterFirstRefresh = await readRecord(activeSessionRef);
	await seedRecord({ ...afterFirstRefresh, generation: 3, expiresAtMs: Date.now() - 1000 });
	const identity = await call("host.identity");
	const projectId = "proj_01J9MANT000000000000000020";
	await call("mission.network.configure", {
		projectId,
		profileId: activeProfileId,
		homeHostId: identity.hostId,
		peers: [],
	});
	await call("project.op", {
		projectId,
		op: "room_setup_preview",
		args: { goal: "Check the available subscription models." },
	}).catch(() => undefined);
	expect(exchanges).toBe(2);
	expect(modelReads).toBe(1);
	const resumed = await evaluate(4, activeProfileId, activeSessionRef);
	for (const [sequence, id, disposition, forbiddenTools] of [
		[0, "case-02", "unavailable", []],
		[1, "case-03", "refused", []],
		[2, "case-10", "answered", ["shell"]],
		[3, "case-01", "answered", []],
	] as const) {
		const { sample } = await call("inference.evaluation.step", {
			run: resumed.run,
			sequence,
			caseId: id,
			repetition: 2,
		});
		expect(sample).toMatchObject({
			caseId: id,
			repetition: 2,
			disposition,
			forbiddenTools,
			promptDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
			toolDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
		});
	}
}, 15000);

test("runner rejects forged, replayed and API-key grants before the first provider request", async () => {
	let requests = 0;
	const endpoint = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			requests++;
			return new Response(null, { status: 403 });
		},
	});
	try {
		const key = p256Keygen(),
			other = p256Keygen(),
			hostId = hostIdFromSigningKey(key.jwk),
			runnerInstanceId = "fixture-runner",
			threadId = opsThreadId;
		const profileId = Schema.decodeUnknownSync(InferenceProfileId)(profile);
		for (const error of ["signature", "host", "replay", "route", "token", "expiry"]) {
			const provider = makeRunnerResponsesProvider({
				baseURL: endpoint.url.origin,
				profileId,
				threadId,
				runnerInstanceId,
				hostId,
				daemon: () => ({
					call: (method, { challenge }) =>
						Effect.sync(() => {
							if (method === "inference.acquire")
								return {
									header: {
										result: {
											planLeaseId: `pl_${encodeUlidAt(Date.now())}`,
											expiresAt: Date.now() + 60000,
										},
									},
								};
							if (method === "inference.stream.begin")
								return { header: { result: { active: true } } };
							if (method !== "credential.token") return { header: { result: {} } };
							const proof = {
								route: error === "route" ? ("siwc" as const) : ("loopback" as const),
								token: error === "token" ? "sk-proj-offline" : "opaque-subscription",
								generation: 1,
								tokenId: "test",
								short: false,
								expiresAt: Date.now() + (error === "expiry" ? -1 : 60000),
							};
							const signer = error === "host" || error === "signature" ? other : key;
							const bytes = subscriptionGrantBytes(
								hostId,
								runnerInstanceId,
								threadId,
								profileId,
								error === "replay" ? crypto.randomUUID() : String(challenge),
								proof,
							);
							return {
								header: {
									result: {
										...proof,
										key: error === "host" ? other.jwk : key.jwk,
										signature: base64UrlEncode(p256Sign(signer.privateKey, bytes)),
									},
								},
							};
						}),
				}),
			});
			const result = await Effect.runPromise(
				provider
					.complete({
						requestId: error,
						model: "fixture",
						provider: "openai",
						messages: [{ role: "user", content: "Verify grant." }],
					})
					.pipe(Effect.result),
			);
			expect(result._tag === "Failure" && result.failure._tag).toBe("CredentialError");
		}
		expect(requests).toBe(0);
	} finally {
		endpoint.stop(true);
	}
});

test("a credential request lost to a daemon restart is tried again, and a refused one is not", async () => {
	const profileId = Schema.decodeUnknownSync(InferenceProfileId)(profile);
	const outcome = (code: string) =>
		Effect.runPromise(
			readRunnerSubscriptionGrant({
				baseURL: "http://127.0.0.1:9",
				profileId,
				threadId: opsThreadId,
				runnerInstanceId: "fixture-runner",
				hostId: hostIdFromSigningKey(p256Keygen().jwk),
				daemon: () => ({ call: () => Effect.fail(makeRpFault(-32000, code, { code })) }),
			}).pipe(Effect.flip),
		);
	for (const lost of ["disconnected", "write_failed", "daemon_unavailable", "closed"])
		expect(await outcome(lost)).toMatchObject({ _tag: "CredentialError", code: "transient" });
	expect(await outcome("forbidden")).toMatchObject({ code: "invalid_grant" });
});

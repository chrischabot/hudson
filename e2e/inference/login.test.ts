import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { OPENAI_ISSUER, OPENAI_PLAN_SCOPE } from "@hudson/inference/types";
import { hudson, hudsonProcess, waitFor } from "../edge/cli.ts";
import {
	DOUBLE_ACCOUNT,
	type SignInDouble,
	startSignInDouble,
	throughDouble,
} from "./fixtures/openai-double.ts";

async function startDoubleHost(resources: AsyncDisposableStack, double: SignInDouble) {
	const home = await realpath(await mkdtemp(join(tmpdir(), "hudson-login-")));
	resources.defer(() => rm(home, { recursive: true, force: true }));
	const daemon = Bun.spawn(
		[process.execPath, new URL("./fixtures/double-host.ts", import.meta.url).pathname, home],
		{
			env: { PATH: process.env.PATH, HUDSON_OPENAI_DOUBLE: double.origin },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	resources.defer(async () => {
		daemon.kill("SIGTERM");
		await daemon.exited;
	});
	await waitFor(async () => {
		if (daemon.exitCode !== null) throw new Error(await new Response(daemon.stderr).text());
		return (await readFile(join(home, "daemon.json"), "utf8").catch(() => undefined)) !== undefined
			? (await hudson(home, ["inference", "status", "--json"])).code === 0 || undefined
			: undefined;
	});
	return home;
}

async function beginLogin(home: string) {
	const login = hudsonProcess(home, ["inference", "login", "--no-browser", "--json"]);
	const reader = login.stderr.getReader();
	const decoder = new TextDecoder();
	let printed = "";
	const stderr = (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return printed;
			printed += decoder.decode(value, { stream: true });
		}
	})();
	const authUrl = await waitFor(() => printed.match(/https:\/\/auth\.openai\.com\/\S+/u)?.[0]);
	return { login, authUrl, stderr };
}

async function visitInBrowser(double: SignInDouble, authUrl: string) {
	const consent = await fetch(throughDouble(double.origin, authUrl) ?? authUrl, {
		redirect: "manual",
	});
	const callback = consent.headers.get("location");
	if (consent.status !== 302 || !callback)
		throw new Error(`Authorization page did not redirect (${consent.status})`);
	expect(new URL(callback).hostname).toBe("127.0.0.1");
	return fetch(callback);
}

test("hudson inference login signs in through the browser, admits the subscription and reports it signed in", async () => {
	await using resources = new AsyncDisposableStack();
	const double = await startSignInDouble();
	resources.defer(double.stop);
	const home = await startDoubleHost(resources, double);

	const before = JSON.parse((await hudson(home, ["inference", "status", "--json"])).stdout);
	expect(before.signedIn).toBe(false);

	const { login, authUrl, stderr } = await beginLogin(home);
	const authorize = new URL(authUrl).searchParams;
	expect(authorize.get("client_id")).toBe("dynamic_agent_client");
	expect(authorize.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/i);
	expect(authorize.get("scope")?.split(" ")).toContain("chatgpt.tokens.use.direct");
	expect(authorize.get("code_challenge_method")).toBe("S256");
	expect(authorize.get("code_challenge")).toBeTruthy();
	expect(authorize.get("state")).toBeTruthy();

	const landing = await visitInBrowser(double, authUrl);
	expect(landing.status).toBe(200);
	expect(await landing.text()).toContain("Return to Hudson");

	const [code, stdout, printed] = await Promise.all([
		login.exited,
		new Response(login.stdout).text(),
		stderr,
	]);
	expect({ code, printed, stdout }).toMatchObject({ code: 0 });
	const result = JSON.parse(stdout) as { signedIn: boolean; profileId: string; admission: string };
	expect(result.signedIn).toBe(true);
	expect(result.admission).toBe("ok");
	expect(result.profileId).toMatch(/^prof_[a-z2-7]{26}$/u);

	expect(double.exchanges.map((exchange) => exchange.grant)).toContain("authorization_code");
	const dynamicClient = double.exchanges[0]?.clientId ?? "";
	expect(dynamicClient).toStartWith("agent_");
	expect(double.admissions.length).toBeGreaterThan(0);
	expect(double.admissions.every((admission) => admission.encoding === "zstd")).toBe(true);

	const status = JSON.parse((await hudson(home, ["inference", "status", "--json"])).stdout) as {
		signedIn: boolean;
		profiles: { profileId: string; email?: string; connection: string; admission: string }[];
	};
	expect(status.signedIn).toBe(true);
	const profile = status.profiles.find((entry) => entry.profileId === result.profileId);
	expect(profile?.connection).toBe("connected");
	expect(profile?.admission).toBe("ok");
	expect(profile?.email).toBe(DOUBLE_ACCOUNT.email);

	const sessionDir = join(home, "inference", "sessions");
	const sessions = await Array.fromAsync(new Bun.Glob("*.json").scan(sessionDir));
	expect(sessions.length).toBe(1);
	for (const file of sessions)
		expect((await stat(join(sessionDir, file))).mode & 0o777).toBe(0o600);
	const hostDatabase = new Database(join(home, "host.sqlite"), { readonly: true });
	const dump = JSON.stringify(hostDatabase.query("SELECT key, value_json FROM kv").all());
	hostDatabase.close();
	expect(dump).toContain(result.profileId);
	for (const token of double.issuedAccess) expect(dump).not.toContain(token);
}, 60000);

test("a declined consent ends hudson inference login without a profile", async () => {
	await using resources = new AsyncDisposableStack();
	const double = await startSignInDouble();
	resources.defer(double.stop);
	const home = await startDoubleHost(resources, double);
	double.deny("access_denied");

	const { login, authUrl, stderr } = await beginLogin(home);
	await visitInBrowser(double, authUrl);
	const [code, printed] = await Promise.all([login.exited, stderr]);
	expect(code).not.toBe(0);
	expect(printed).toContain("Sign-in did not complete (failed)");
	expect(double.exchanges).toHaveLength(0);
	const status = JSON.parse((await hudson(home, ["inference", "status", "--json"])).stdout);
	expect(status.signedIn).toBe(false);
}, 60000);

interface ConfigurableOAuthDoubleOptions {
	readonly earliestRefreshAtSeconds?: () => number;
	readonly refreshStatus?: () => number;
}

async function startConfigurableOAuthDouble(
	resources: AsyncDisposableStack,
	options: ConfigurableOAuthDoubleOptions = {},
): Promise<SignInDouble> {
	const keys = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const kid = "configurable-double-key";
	const publicJwk = {
		...(await crypto.subtle.exportKey("jwk", keys.publicKey)),
		kid,
		alg: "RS256",
		use: "sig",
	};
	const base64url = (bytes: Uint8Array | string) =>
		Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes).toString(
			"base64url",
		);
	const sign = async (claims: Record<string, unknown>) => {
		const input = `${base64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
		const signature = new Uint8Array(
			await crypto.subtle.sign(
				"RSASSA-PKCS1-v1_5",
				keys.privateKey,
				new TextEncoder().encode(input),
			),
		);
		return `${input}.${base64url(signature)}`;
	};
	const codes = new Map<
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
	const authorizations: string[] = [];
	const exchanges: { grant: string; clientId: string }[] = [];
	const admissions: { model: string; encoding: string | null }[] = [];
	const issuedAccess = new Set<string>();
	let denial: string | null = null;
	const issue = async (clientId: string, scope: string, nonce?: string) => {
		const access = `chatgpt.${crypto.randomUUID()}`;
		const refresh = `refresh.${crypto.randomUUID()}`;
		issuedAccess.add(access);
		refreshTokens.set(refresh, clientId);
		const nowSeconds = Math.floor(Date.now() / 1000);
		const earliest = options.earliestRefreshAtSeconds?.();
		return {
			access_token: access,
			refresh_token: refresh,
			token_type: "Bearer",
			expires_in: 3600,
			...(earliest !== undefined ? { earliest_refresh_at: earliest } : {}),
			scope,
			id_token: await sign({
				iss: OPENAI_ISSUER,
				aud: clientId,
				sub: DOUBLE_ACCOUNT.subject,
				email: DOUBLE_ACCOUNT.email,
				email_verified: true,
				name: DOUBLE_ACCOUNT.name,
				iat: nowSeconds,
				exp: nowSeconds + 3600,
				...(nonce !== undefined ? { nonce } : {}),
			}),
		};
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const path = url.pathname;
			if (path === "/auth/.well-known/openid-configuration") {
				return Response.json({
					issuer: OPENAI_ISSUER,
					authorization_endpoint: `${OPENAI_ISSUER}/oauth/authorize`,
					token_endpoint: `${OPENAI_ISSUER}/oauth/token`,
					revocation_endpoint: `${OPENAI_ISSUER}/oauth/revoke`,
					jwks_uri: `${OPENAI_ISSUER}/.well-known/jwks.json`,
				});
			}
			if (path === "/auth/.well-known/jwks.json") return Response.json({ keys: [publicJwk] });
			if (path === "/auth/oauth/authorize") {
				const query = url.searchParams;
				const redirectUri = query.get("redirect_uri") ?? "";
				const redirect = new URL(redirectUri);
				authorizations.push(url.search);
				redirect.searchParams.set("state", query.get("state") ?? "");
				if (denial !== null) {
					redirect.searchParams.set("error", denial);
					return Response.redirect(redirect.href, 302);
				}
				const clientId =
					query.get("client_id") === "dynamic_agent_client"
						? `agent_${crypto.randomUUID().replaceAll("-", "")}`
						: (query.get("client_id") ?? "");
				const code = `code.${crypto.randomUUID()}`;
				codes.set(code, {
					clientId,
					redirectUri,
					nonce: query.get("nonce") ?? "",
					challenge: query.get("code_challenge") ?? "",
					scope: query.get("scope") ?? "",
				});
				redirect.searchParams.set("code", code);
				redirect.searchParams.set("client_id", clientId);
				return Response.redirect(redirect.href, 302);
			}
			if (path === "/auth/oauth/token" && request.method === "POST") {
				const form = new URLSearchParams(await request.text());
				const grant = form.get("grant_type") ?? "";
				const clientId = form.get("client_id") ?? "";
				exchanges.push({ grant, clientId });
				if (grant === "authorization_code") {
					const pending = codes.get(form.get("code") ?? "");
					codes.delete(form.get("code") ?? "");
					const verifier = form.get("code_verifier") ?? "";
					if (
						!pending ||
						pending.clientId !== clientId ||
						pending.redirectUri !== form.get("redirect_uri") ||
						createHash("sha256").update(verifier).digest("base64url") !== pending.challenge
					) {
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					}
					return Response.json(await issue(clientId, pending.scope, pending.nonce));
				}
				if (grant === "refresh_token") {
					const status = options.refreshStatus?.() ?? 200;
					if (status === 429) {
						return Response.json(
							{ error: "rate_limited", error_description: "Too many refresh attempts" },
							{ status: 429 },
						);
					}
					const token = form.get("refresh_token") ?? "";
					if (refreshTokens.get(token) !== clientId) {
						return Response.json({ error: "invalid_grant" }, { status: 400 });
					}
					refreshTokens.delete(token);
					const { id_token: _, ...rest } = await issue(
						clientId,
						`openid profile email offline_access ${OPENAI_PLAN_SCOPE}`,
					);
					return Response.json(rest);
				}
				return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
			}
			if (path === "/auth/oauth/revoke") return new Response(null, { status: 200 });
			const bearer = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
			if (path.startsWith("/api/") && !issuedAccess.has(bearer)) {
				return Response.json({ error: { code: "invalid_api_key" } }, { status: 401 });
			}
			if (path === "/api/v1/models") {
				return Response.json({
					models: [
						{ slug: "gpt-5.2-codex", display_name: "Codex", visibility: "list" },
						{ slug: "gpt-5-mini", display_name: "Mini", visibility: "list" },
					],
				});
			}
			if (path === "/api/v1/responses" && request.method === "POST") {
				const encoding = request.headers.get("content-encoding");
				const raw = new Uint8Array(await request.arrayBuffer());
				const body = JSON.parse(
					new TextDecoder().decode(encoding === "zstd" ? Bun.zstdDecompressSync(raw) : raw),
				) as { model: string };
				admissions.push({ model: body.model, encoding });
				const response = {
					id: `resp_${crypto.randomUUID()}`,
					model: body.model,
					output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
					usage: { input_tokens: 8, output_tokens: 1 },
				};
				return new Response(
					`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return new Response(null, { status: 404 });
		},
	});
	resources.defer(() => server.stop(true));
	return {
		origin: server.url.origin,
		authorizations,
		exchanges,
		admissions,
		issuedAccess,
		deny: (reason) => {
			denial = reason;
		},
		stop: () => server.stop(true),
	};
}

async function openHostOwner(home: string) {
	const daemon = JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as {
		ownerSock: string;
		ownerToken: string;
	};
	return openOwnerSocket(daemon);
}

test("mismatched state on /auth/callback returns 400 with zero token exchanges and still allows valid callback completion", async () => {
	await using resources = new AsyncDisposableStack();
	const double = await startConfigurableOAuthDouble(resources);
	const home = await startDoubleHost(resources, double);

	const { login, authUrl, stderr } = await beginLogin(home);
	const authorize = new URL(authUrl).searchParams;
	expect(authorize.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/i);
	expect(authorize.get("code_challenge_method")).toBe("S256");
	expect(authorize.get("code_challenge")).toBeTruthy();
	expect(authorize.get("state")).toBeTruthy();

	const consent = await fetch(throughDouble(double.origin, authUrl) ?? authUrl, {
		redirect: "manual",
	});
	const validCallback = consent.headers.get("location");
	if (consent.status !== 302 || !validCallback) {
		throw new Error(`Authorization page did not redirect (${consent.status})`);
	}

	const tamperedCallback = new URL(validCallback);
	tamperedCallback.searchParams.set(
		"state",
		`${tamperedCallback.searchParams.get("state")}-tampered`,
	);
	const badCallbackRes = await fetch(tamperedCallback.href);
	expect(badCallbackRes.status).toBe(400);
	expect(double.exchanges).toHaveLength(0);

	const midStatus = JSON.parse((await hudson(home, ["inference", "status", "--json"])).stdout) as {
		signedIn: boolean;
	};
	expect(midStatus.signedIn).toBe(false);

	const goodCallbackRes = await fetch(validCallback);
	expect(goodCallbackRes.status).toBe(200);

	const [code, stdout, printed] = await Promise.all([
		login.exited,
		new Response(login.stdout).text(),
		stderr,
	]);
	expect({ code, printed, stdout }).toMatchObject({ code: 0 });
	const result = JSON.parse(stdout) as { signedIn: boolean; profileId: string; admission: string };
	expect(result.signedIn).toBe(true);
	expect(result.admission).toBe("ok");

	const call = await openHostOwner(home);
	const listed = (await call("inference.profiles.list", {})) as {
		profiles: { profileId: string; connection: string; planUsage: string; admission: string }[];
	};
	const profile = listed.profiles.find((entry) => entry.profileId === result.profileId);
	expect(profile).toMatchObject({
		profileId: result.profileId,
		connection: "connected",
		planUsage: "enabled",
		admission: "ok",
	});
}, 60000);

test("fresh-token reuse skips refresh when earliest_refresh_at is in the future", async () => {
	await using resources = new AsyncDisposableStack();
	const double = await startConfigurableOAuthDouble(resources, {
		earliestRefreshAtSeconds: () => Math.floor(Date.now() / 1000) + 600,
	});
	const home = await startDoubleHost(resources, double);

	const { login, authUrl, stderr } = await beginLogin(home);
	const landing = await visitInBrowser(double, authUrl);
	expect(landing.status).toBe(200);
	const [code, stdout, printed] = await Promise.all([
		login.exited,
		new Response(login.stdout).text(),
		stderr,
	]);
	expect({ code, printed, stdout }).toMatchObject({ code: 0 });
	const result = JSON.parse(stdout) as { signedIn: boolean; profileId: string; admission: string };
	expect(result.signedIn).toBe(true);
	expect(result.admission).toBe("ok");
	expect(double.exchanges.map((exchange) => exchange.grant)).toEqual(["authorization_code"]);
	expect(double.admissions).toHaveLength(1);

	const call = await openHostOwner(home);
	await call("inference.limit.probe", { profileId: result.profileId });
	const listed = (await call("inference.profiles.list", {})) as {
		profiles: { profileId: string; connection: string; planUsage: string; admission: string }[];
	};
	const profile = listed.profiles.find((entry) => entry.profileId === result.profileId);
	expect(profile).toMatchObject({
		profileId: result.profileId,
		connection: "connected",
		admission: "ok",
		planUsage: "enabled",
	});
	expect(double.exchanges.map((exchange) => exchange.grant)).toEqual(["authorization_code"]);
	expect(double.admissions).toHaveLength(2);
}, 60000);

test("HTTP 429 on proactive refresh falls back to cached unexpired access token and preserves session credentials", async () => {
	await using resources = new AsyncDisposableStack();
	const double = await startConfigurableOAuthDouble(resources, {
		refreshStatus: () => 429,
	});
	const home = await startDoubleHost(resources, double);

	const { login, authUrl, stderr } = await beginLogin(home);
	const landing = await visitInBrowser(double, authUrl);
	expect(landing.status).toBe(200);
	const [code, stdout, printed] = await Promise.all([
		login.exited,
		new Response(login.stdout).text(),
		stderr,
	]);
	expect({ code, printed, stdout }).toMatchObject({ code: 0 });
	const result = JSON.parse(stdout) as { signedIn: boolean; profileId: string; admission: string };
	expect(result.signedIn).toBe(true);
	expect(result.admission).toBe("ok");
	expect(double.exchanges.map((exchange) => exchange.grant)).toEqual([
		"authorization_code",
		"refresh_token",
	]);

	const call = await openHostOwner(home);
	await call("inference.limit.probe", { profileId: result.profileId });

	const status = JSON.parse((await hudson(home, ["inference", "status", "--json"])).stdout) as {
		signedIn: boolean;
		profiles: { profileId: string; connection: string; admission: string; planUsage: string }[];
	};
	expect(status.signedIn).toBe(true);
	const profile = status.profiles.find((entry) => entry.profileId === result.profileId);
	expect(profile).toMatchObject({
		profileId: result.profileId,
		connection: "connected",
		admission: "ok",
		planUsage: "enabled",
	});

	const sessionDir = join(home, "inference", "sessions");
	const sessions = await Array.fromAsync(new Bun.Glob("*.json").scan(sessionDir));
	expect(sessions).toHaveLength(1);
	for (const file of sessions) {
		expect((await stat(join(sessionDir, file))).mode & 0o777).toBe(0o600);
	}
}, 60000);

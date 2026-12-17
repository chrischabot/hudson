import { createHash } from "node:crypto";
import { OPENAI_ISSUER, OPENAI_PLAN_SCOPE } from "@hudson/inference/types";

export const DOUBLE_ACCOUNT = {
	subject: "user-lighthouse-keeper",
	email: "keeper@lighthouse.example",
	name: "Lighthouse Keeper",
} as const;

const base64url = (bytes: Uint8Array | string) =>
	Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes).toString(
		"base64url",
	);

interface PendingCode {
	readonly clientId: string;
	readonly redirectUri: string;
	readonly nonce: string;
	readonly challenge: string;
	readonly scope: string;
}

export interface SignInDouble {
	readonly origin: string;
	readonly authorizations: string[];
	readonly exchanges: { grant: string; clientId: string }[];
	readonly admissions: { model: string; encoding: string | null }[];
	readonly issuedAccess: Set<string>;
	readonly deny: (reason: string | null) => void;
	readonly stop: () => void;
}

export async function startSignInDouble(): Promise<
	SignInDouble & {
		readonly probes: readonly string[];
		readonly cacheProbes: readonly { readonly key: string; readonly returned: boolean }[];
		readonly socketFrames: readonly Record<string, unknown>[];
	}
> {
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
	const kid = "double-signing-key";
	const publicJwk = {
		...(await crypto.subtle.exportKey("jwk", keys.publicKey)),
		kid,
		alg: "RS256",
		use: "sig",
	};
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
	const codes = new Map<string, PendingCode>();
	const refreshTokens = new Map<string, string>();
	const authorizations: string[] = [];
	const exchanges: { grant: string; clientId: string }[] = [];
	const admissions: { model: string; encoding: string | null }[] = [];
	const probes: string[] = [];
	const cacheProbes: { key: string; returned: boolean }[] = [];
	const cacheKeys = new Set<string>();
	const socketFrames: Record<string, unknown>[] = [];
	const issuedAccess = new Set<string>();
	let denial: string | null = null;
	const issue = async (clientId: string, scope: string, nonce?: string) => {
		const access = `chatgpt.${crypto.randomUUID()}`;
		const refresh = `refresh.${crypto.randomUUID()}`;
		issuedAccess.add(access);
		refreshTokens.set(refresh, clientId);
		const nowSeconds = Math.floor(Date.now() / 1000);
		return {
			access_token: access,
			refresh_token: refresh,
			token_type: "Bearer",
			expires_in: 3600,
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
	const oauthError = (error: string, status = 400) => Response.json({ error }, { status });
	const server = Bun.serve<{ readonly bearer: string }>({
		hostname: "127.0.0.1",
		port: 0,
		websocket: {
			message(socket, message) {
				const frame = JSON.parse(String(message)) as Record<string, unknown>;
				socketFrames.push(frame);
				const response = { id: `resp_${crypto.randomUUID()}`, model: frame.model };
				const event = (type: string) => socket.send(JSON.stringify({ type, response }));
				event("response.created");
				event("response.completed");
			},
		},
		async fetch(request, server) {
			const url = new URL(request.url);
			const path = url.pathname;
			if (path === "/api/v1/responses" && request.headers.get("upgrade") === "websocket") {
				const bearer = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
				if (!issuedAccess.has(bearer)) return new Response(null, { status: 401 });
				return server.upgrade(request, { data: { bearer } })
					? undefined
					: new Response(null, { status: 400 });
			}
			if (path === "/auth/.well-known/openid-configuration")
				return Response.json({
					issuer: OPENAI_ISSUER,
					authorization_endpoint: `${OPENAI_ISSUER}/oauth/authorize`,
					token_endpoint: `${OPENAI_ISSUER}/oauth/token`,
					revocation_endpoint: `${OPENAI_ISSUER}/oauth/revoke`,
					jwks_uri: `${OPENAI_ISSUER}/.well-known/jwks.json`,
				});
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
				if (
					query.get("response_type") !== "code" ||
					query.get("code_challenge_method") !== "S256" ||
					!query.get("code_challenge") ||
					!query.get("nonce")
				)
					return new Response("Malformed authorization request", { status: 400 });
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
					)
						return oauthError("invalid_grant");
					return Response.json(await issue(clientId, pending.scope, pending.nonce));
				}
				if (grant === "refresh_token") {
					const token = form.get("refresh_token") ?? "";
					if (refreshTokens.get(token) !== clientId) return oauthError("invalid_grant");
					refreshTokens.delete(token);
					const { id_token: _, ...rest } = await issue(
						clientId,
						`openid profile email offline_access ${OPENAI_PLAN_SCOPE}`,
					);
					return Response.json(rest);
				}
				return oauthError("unsupported_grant_type");
			}
			if (path === "/auth/oauth/revoke") return new Response(null, { status: 200 });
			const bearer = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
			if (path.startsWith("/api/") && !issuedAccess.has(bearer))
				return Response.json({ error: { code: "invalid_api_key" } }, { status: 401 });
			if (path === "/api/v1/models")
				return Response.json({
					models: [
						{ slug: "gpt-5.2-codex", display_name: "Codex", visibility: "list" },
						{ slug: "gpt-5-mini", display_name: "Mini", visibility: "list" },
					],
				});
			if (path === "/api/v1/responses" && request.method === "POST") {
				const encoding = request.headers.get("content-encoding");
				const raw = new Uint8Array(await request.arrayBuffer());
				const body = JSON.parse(
					new TextDecoder().decode(encoding === "zstd" ? Bun.zstdDecompressSync(raw) : raw),
				) as {
					model: string;
					prompt_cache_key?: string;
					tools?: { name?: string }[];
					input?: { type?: string; output?: string; tools?: { type?: string }[] }[];
				};
				if (body.tools?.some((tool) => tool.name === "confirm_sample")) {
					const key = body.prompt_cache_key ?? "";
					const returned = body.input?.find((item) => item.type === "function_call_output");
					cacheProbes.push({ key, returned: returned !== undefined });
					const warm = cacheKeys.has(key);
					cacheKeys.add(key);
					const response = {
						id: `resp_${crypto.randomUUID()}`,
						model: body.model,
						output: returned
							? [
									{
										type: "message",
										content: [{ type: "output_text", text: `Confirmed ${returned.output}.` }],
									},
								]
							: [
									{
										type: "function_call",
										name: "confirm_sample",
										call_id: `call_${crypto.randomUUID()}`,
										arguments: "{}",
									},
								],
						usage: {
							input_tokens: 4096,
							output_tokens: 4,
							input_tokens_details: { cached_tokens: warm ? 3584 : 0 },
						},
					};
					return new Response(
						`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
						{ headers: { "content-type": "text/event-stream" } },
					);
				}
				const probe = /-([a-z]+[A-Z][A-Za-z]*)$/u.exec(
					request.headers.get("x-client-request-id") ?? "",
				)?.[1];
				if (probe) probes.push(probe);
				else admissions.push({ model: body.model, encoding });
				if (body.input?.some((item) => item.tools?.some((tool) => tool.type === "custom")))
					return Response.json(
						{ error: { code: "subscription_sharing_unsupported_capability", param: "tools" } },
						{ status: 400 },
					);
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
	return {
		origin: server.url.origin,
		authorizations,
		exchanges,
		admissions,
		probes,
		cacheProbes,
		socketFrames,
		issuedAccess,
		deny: (reason) => {
			denial = reason;
		},
		stop: () => server.stop(true),
	};
}

export function throughDouble(origin: string, target: string) {
	const url = new URL(target);
	const prefix =
		url.origin === OPENAI_ISSUER
			? "/auth"
			: url.origin === "https://api.openai.com"
				? "/api"
				: null;
	if (prefix === null) return null;
	return new URL(`${prefix}${url.pathname}${url.search}`, origin);
}

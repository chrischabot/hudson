import type { ResolvedPrincipalAuthority } from "@hudson/hub/auth";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlEncode,
	randomBytes,
	sha256,
	signES256Bytes,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import {
	DPOP_ACCESS_TOKEN_LIFETIME_SECONDS,
	type DpopAccessTokenClaims,
	DpopAccessTokenClaimsSchema,
	DpopError,
	extractDpopAuthorization,
	type VerifiedDpopProof,
	verifyDpopAccessToken,
	verifyDpopProof,
} from "@hudson/protocol/dpop";
import { AccountId, PrincipalId } from "@hudson/protocol/ids";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TokenSigningKeys } from "./deployment-keys.ts";

type AccountJurisdiction = "default" | "eu";

const TEXT_ENCODER = new TextEncoder();

export function shardBucketName(prefix: string, key: string): string {
	// invariant(AD-16): cap unauthenticated shard index DOs to 16 fixed buckets per prefix to prevent DO proliferation
	const digest = sha256(TEXT_ENCODER.encode(key));
	const bucket = (digest[0] ?? 0) & 0x0f;
	return `${prefix}:${bucket.toString(16)}`;
}

interface DurableObjectStubPort {
	readonly fetch: (request: Request) => Promise<Response>;
}

export interface DurableObjectNamespacePort {
	readonly getByName: (name: string) => DurableObjectStubPort;
	readonly jurisdiction?: (region: "eu") => DurableObjectNamespacePort;
}

interface RateLimiterPort {
	readonly limit: (input: { readonly key: string }) => Promise<{ readonly success: boolean }>;
}

export interface ControlAuthEnvironment {
	readonly TOKEN_SIGNING_KEY: string;
	readonly HUB: DurableObjectNamespacePort;
	readonly SHARD?: DurableObjectNamespacePort;
	readonly AUTH_LIMIT?: RateLimiterPort;
	readonly HOOK_LIMIT?: RateLimiterPort;
	readonly PAIR_LIMIT?: RateLimiterPort;
	readonly CMD_POLL_OFFSETS_MS?: readonly number[];
}

interface ResourceAuthSpec {
	readonly account?: string;
	readonly scope: string | ((claims: DpopAccessTokenClaims) => string);
	readonly methods: readonly string[];
	readonly bindJurisdiction?: boolean;
	readonly dispatch?: (
		claims: DpopAccessTokenClaims,
		proof: VerifiedDpopProof,
		sanitizedHeaders: Headers,
	) => Effect.Effect<Response>;
	readonly forward?: (
		service: DurableObjectStubPort,
		headers: Headers,
		claims: DpopAccessTokenClaims,
	) => Effect.Effect<Response>;
}

const decodeAccountId = Schema.decodeUnknownOption(AccountId);
const decodePrincipalId = Schema.decodeUnknownOption(PrincipalId);

export function denyJson(error: string, status: number, serverTime?: number): Response {
	return Response.json(
		{ error, ...(serverTime !== undefined ? { serverTime } : {}) },
		{ status, headers: { "cache-control": "no-store" } },
	);
}

export function sanitizeForwardedHeaders(incoming: Headers): Headers {
	// invariant(AD-16): unconditionally strip all internal x-hudson-* and credential headers before trusted substitution
	const headers = new Headers(incoming);
	for (const key of [...headers.keys()]) {
		if (key.toLowerCase().startsWith("x-hudson-")) {
			headers.delete(key);
		}
	}
	headers.delete("authorization");
	headers.delete("dpop");
	headers.delete("hudson-invite");
	headers.delete("cookie");
	return headers;
}

export function attachTrustedDpopProofHeaders(headers: Headers, proof: VerifiedDpopProof): void {
	// invariant(AD-16): attach trusted DPoP proof claims strictly AFTER stripping incoming x-hudson-* headers and verifying proof signature
	headers.set("x-hudson-proof", JSON.stringify(proof));
	headers.set("x-hudson-dpop-jti", proof.jti);
	headers.set("x-hudson-dpop-iat", String(proof.iat));
	headers.set("x-hudson-dpop-htm", proof.method);
	headers.set("x-hudson-dpop-htu", proof.uri);
	headers.set("x-hudson-dpop-thumbprint", proof.thumbprint);
}

export function extractClaimsJurisdiction(
	claims: DpopAccessTokenClaims,
): AccountJurisdiction | undefined {
	const raw = (claims as Record<string, unknown>).jurisdiction;
	if (raw === undefined) return "default";
	if (raw === "default" || raw === "eu") return raw;
	return undefined;
}

export function selectScopedNamespace(
	ns: DurableObjectNamespacePort,
	jurisdiction: AccountJurisdiction,
): DurableObjectNamespacePort {
	if (jurisdiction === "eu" && ns.jurisdiction) {
		return ns.jurisdiction("eu");
	}
	return ns;
}

export function selectAccountNamespace(
	request: Request,
	hub: DurableObjectNamespacePort,
	callerJurisdiction?: unknown,
):
	| { readonly namespace: DurableObjectNamespacePort; readonly jurisdiction: AccountJurisdiction }
	| undefined {
	const hint = new URL(request.url).searchParams.get("jurisdiction");
	if (hint !== null && hint !== "default" && hint !== "eu") {
		return undefined;
	}
	if (callerJurisdiction !== undefined && callerJurisdiction !== null) {
		if (callerJurisdiction !== "default" && callerJurisdiction !== "eu") {
			return undefined;
		}
		if (hint !== null && hint !== callerJurisdiction) {
			return undefined;
		}
		return {
			namespace: selectScopedNamespace(hub, callerJurisdiction),
			jurisdiction: callerJurisdiction,
		};
	}
	const selected: AccountJurisdiction = hint === "eu" ? "eu" : "default";
	return {
		namespace: selectScopedNamespace(hub, selected),
		jurisdiction: selected,
	};
}

export function resolveUnauthenticatedAccountNamespace(
	request: Request,
	env: ControlAuthEnvironment,
	accountId: string,
	callerJurisdiction?: unknown,
	options?: { readonly requireRegistered?: boolean },
): Effect.Effect<
	| {
			readonly ok: true;
			readonly namespace: DurableObjectNamespacePort;
			readonly jurisdiction: AccountJurisdiction;
	  }
	| { readonly ok: false; readonly response: Response }
> {
	return Effect.gen(function* () {
		const hint = new URL(request.url).searchParams.get("jurisdiction");
		if (hint !== null && hint !== "default" && hint !== "eu") {
			return { ok: false as const, response: denyJson("invalid_jurisdiction", 400) };
		}
		if (
			callerJurisdiction !== undefined &&
			callerJurisdiction !== null &&
			callerJurisdiction !== "default" &&
			callerJurisdiction !== "eu"
		) {
			return { ok: false as const, response: denyJson("invalid_jurisdiction", 400) };
		}
		if (
			hint !== null &&
			callerJurisdiction !== undefined &&
			callerJurisdiction !== null &&
			hint !== callerJurisdiction
		) {
			return { ok: false as const, response: denyJson("invalid_jurisdiction", 400) };
		}
		const explicitJurisdiction: AccountJurisdiction | undefined =
			(callerJurisdiction === "default" || callerJurisdiction === "eu"
				? callerJurisdiction
				: undefined) ?? (hint === "default" || hint === "eu" ? hint : undefined);

		// invariant(AD-16): resolve recorded account jurisdiction before instantiating any DO so unauthenticated requests for EU accounts never create empty default-namespace objects
		if (env.SHARD) {
			const shard = env.SHARD;
			const regRes = yield* Effect.tryPromise({
				try: () =>
					shard
						.getByName(shardBucketName("acct-idx", accountId))
						.fetch(new Request(`https://shard.internal/__hudson/account-region/${accountId}`)),
				catch: () => null,
			}).pipe(Effect.orElseSucceed(() => null));
			if (regRes?.ok) {
				const regBody = yield* Effect.tryPromise({
					try: () => regRes.json() as Promise<{ readonly jurisdiction?: AccountJurisdiction }>,
					catch: () => null,
				}).pipe(Effect.orElseSucceed(() => null));
				if (regBody?.jurisdiction === "eu" || regBody?.jurisdiction === "default") {
					if (explicitJurisdiction !== undefined && explicitJurisdiction !== regBody.jurisdiction) {
						return { ok: false as const, response: denyJson("not_found", 404) };
					}
					return {
						ok: true as const,
						namespace: selectScopedNamespace(env.HUB, regBody.jurisdiction),
						jurisdiction: regBody.jurisdiction,
					};
				}
			}
			if (options?.requireRegistered) {
				if (!regRes || regRes.status >= 500) {
					return { ok: false as const, response: denyJson("hub_unavailable", 503) };
				}
				return { ok: false as const, response: denyJson("not_found", 404) };
			}
		}

		const fallback = selectAccountNamespace(request, env.HUB, explicitJurisdiction);
		if (!fallback) {
			return { ok: false as const, response: denyJson("invalid_jurisdiction", 400) };
		}
		return {
			ok: true as const,
			namespace: fallback.namespace,
			jurisdiction: fallback.jurisdiction,
		};
	});
}

export function consumeGlobalGuestDpopProof(
	env: ControlAuthEnvironment,
	proof: VerifiedDpopProof,
): Effect.Effect<Response | undefined> {
	return Effect.gen(function* () {
		if (!env.SHARD) return undefined;
		const shard = env.SHARD;
		const res = yield* Effect.tryPromise({
			try: () =>
				shard.getByName(shardBucketName("guest-dpop-idx", proof.thumbprint)).fetch(
					new Request("https://shard.internal/__hudson/dpop/consume", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ proof }),
					}),
				),
			catch: () => null,
		}).pipe(Effect.orElseSucceed(() => null));
		if (!res) return denyJson("hub_unavailable", 503);
		if (res.status === 401) return denyJson("dpop_replay", 401);
		if (!res.ok) return denyJson("hub_unavailable", 503);
		return undefined;
	});
}

function issueJurisdictionAccessToken(
	input: {
		readonly iss: string;
		readonly aud: string;
		readonly sub: string;
		readonly acct: string;
		readonly scope: string;
		readonly thumbprint: string;
		readonly kid: string;
		readonly kind: "device" | "browser" | "host" | "sandbox" | "container";
		readonly mseq: number;
		readonly epoch: number;
		readonly jurisdiction: AccountJurisdiction;
	},
	key: CryptoKey,
): Effect.Effect<string, DpopError> {
	return Effect.gen(function* () {
		const iat = Math.floor((yield* Clock.currentTimeMillis) / 1000);
		const claims = yield* Effect.try({
			try: () =>
				Schema.decodeUnknownSync(DpopAccessTokenClaimsSchema)({
					iss: input.iss,
					aud: input.aud,
					sub: input.sub,
					acct: input.acct,
					scope: input.scope,
					cnf: { jkt: input.thumbprint },
					iat,
					exp: iat + DPOP_ACCESS_TOKEN_LIFETIME_SECONDS,
					jti: base64UrlEncode(randomBytes(16)),
					kind: input.kind,
					mseq: input.mseq,
					epoch: input.epoch,
					jurisdiction: input.jurisdiction,
				}),
			catch: (error) =>
				new DpopError({
					code: "invalid_access_token",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const header = {
			typ: "hudson-at+jwt" as const,
			alg: "ES256" as const,
			kid: input.kid,
		};
		const signingInput = `${base64UrlEncode(canonicalBytes(header))}.${base64UrlEncode(canonicalBytes(claims))}`;
		const signingBytes = toOwnedBytes(TEXT_ENCODER.encode(signingInput));
		const signature = yield* Effect.tryPromise({
			try: () => signES256Bytes(key, signingBytes, "raw"),
			catch: (error) =>
				new DpopError({
					code: "invalid_key",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		return `${signingInput}.${base64UrlEncode(signature)}`;
	});
}

function pollCommandReceipt(
	acceptance: Response,
	service: DurableObjectStubPort,
	actor: { readonly account: string; readonly principal: string; readonly kid: string },
	offsetsMs: readonly number[] = [500, 1000, 1500],
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const queued = yield* Effect.tryPromise({
			try: () => acceptance.json() as Promise<unknown>,
			catch: () => undefined,
		}).pipe(Effect.orElseSucceed(() => undefined));
		if (
			!queued ||
			typeof queued !== "object" ||
			!("host" in queued) ||
			!("requestId" in queued) ||
			typeof queued.host !== "string" ||
			typeof queued.requestId !== "string"
		) {
			return denyJson("invalid_receipt", 502);
		}
		const url = new URL("https://hub.internal/__hudson/mail/receipt");
		url.searchParams.set("host", queued.host);
		url.searchParams.set("requestId", queued.requestId);
		const headers = {
			"x-hudson-account": actor.account,
			"x-hudson-principal": actor.principal,
			"x-hudson-kid": actor.kid,
		};
		const startedAt = yield* Clock.currentTimeMillis;
		for (const offset of offsetsMs) {
			const now = yield* Clock.currentTimeMillis;
			const waitMs = Math.max(0, startedAt + offset - now);
			if (waitMs > 0) {
				yield* Effect.sleep(waitMs);
			}
			const result = yield* Effect.tryPromise({
				try: () => service.fetch(new Request(url.href, { headers })),
				catch: () => denyJson("hub_unavailable", 503),
			}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
			if (result.status !== 202) return result;
			yield* Effect.tryPromise({
				try: async () => {
					await result.body?.cancel();
				},
				catch: () => undefined,
			}).pipe(Effect.ignore);
		}
		return Response.json(
			{ queued: true, host: queued.host, requestId: queued.requestId },
			{ status: 202, headers: { "cache-control": "no-store" } },
		);
	});
}

export function checkRateLimit(
	limiter: RateLimiterPort | undefined,
	key: string,
): Effect.Effect<boolean> {
	if (!limiter) return Effect.succeed(true);
	return Effect.tryPromise({
		try: async () => (await limiter.limit({ key })).success,
		catch: () => false,
	}).pipe(Effect.orElseSucceed(() => false));
}

export function authorizeControlRequest(
	request: Request,
	env: ControlAuthEnvironment,
	resource?: ResourceAuthSpec,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
		const issuer = new URL(request.url).origin;
		const isTokenExchange = resource === undefined;
		const headers = sanitizeForwardedHeaders(request.headers);

		let account = "";
		let principal = "";
		let resourceClaims: DpopAccessTokenClaims | undefined;
		let accessBinding: { readonly token: string; readonly thumbprint: string } | undefined;
		let tokenBody: Record<string, unknown> | undefined;

		if (isTokenExchange) {
			if (request.method !== "POST") {
				return new Response(null, { status: 405, headers: { Allow: "POST" } });
			}
			const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
			const allowed = yield* checkRateLimit(env.AUTH_LIMIT, `token:${ip}`);
			if (!allowed) return denyJson("rate_limited", 429);

			const rawPayload = yield* Effect.tryPromise({
				try: () => request.json() as Promise<unknown>,
				catch: () => undefined,
			}).pipe(Effect.orElseSucceed(() => undefined));
			if (
				!rawPayload ||
				typeof rawPayload !== "object" ||
				Array.isArray(rawPayload) ||
				!("account" in rawPayload) ||
				!("principal" in rawPayload)
			) {
				return denyJson("invalid", 400);
			}
			const acctOpt = decodeAccountId((rawPayload as Record<string, unknown>).account);
			const prinOpt = decodePrincipalId((rawPayload as Record<string, unknown>).principal);
			if (acctOpt._tag === "None" || prinOpt._tag === "None") {
				return denyJson("invalid", 400);
			}
			account = acctOpt.value;
			principal = prinOpt.value;
			tokenBody = rawPayload as Record<string, unknown>;
		} else {
			if (!resource.methods.includes(request.method)) {
				return new Response(null, {
					status: 405,
					headers: { Allow: resource.methods.join(", ") },
				});
			}
			const token = extractDpopAuthorization(request.headers.get("authorization"));
			if (!token) return denyJson("invalid_token", 401);

			const signingKeys = new TokenSigningKeys(env.TOKEN_SIGNING_KEY);
			const verifiedClaims = yield* verifyDpopAccessToken({
				token,
				issuer,
				audience: issuer,
				resolveKey: (kid) =>
					Effect.tryPromise({
						try: async () => {
							const keys = await signingKeys.publicKeys(nowSeconds);
							return keys.find((k) => k.kid === kid);
						},
						catch: (error) =>
							new DpopError({
								code: "invalid_access_token",
								message: error instanceof Error ? error.message : String(error),
							}),
					}),
			}).pipe(Effect.result);

			if (verifiedClaims._tag === "Failure") {
				return denyJson("invalid_token", 401);
			}
			resourceClaims = verifiedClaims.success;
			if (resource.account !== undefined && resourceClaims.acct !== resource.account) {
				return denyJson("invalid_token", 401);
			}
			const requiredScope =
				typeof resource.scope === "string" ? resource.scope : resource.scope(resourceClaims);
			if (!resourceClaims.scope.split(" ").includes(requiredScope)) {
				return denyJson("insufficient_scope", 403);
			}
			if (resourceClaims.kind !== undefined) {
				headers.set("x-hudson-token-kind", resourceClaims.kind);
			}
			if (resourceClaims.epoch !== undefined) {
				headers.set("x-hudson-token-epoch", String(resourceClaims.epoch));
			}
			const tokenJurisdiction = extractClaimsJurisdiction(resourceClaims);
			if (!tokenJurisdiction) {
				return denyJson("invalid_token", 401);
			}
			headers.set("x-hudson-account-jurisdiction", tokenJurisdiction);
			headers.set("x-hudson-scope", requiredScope);
			account = resourceClaims.acct;
			principal = resourceClaims.sub;
			accessBinding = { token, thumbprint: resourceClaims.cnf.jkt };
		}

		const dpopHeader = request.headers.get("dpop");
		if (!dpopHeader) {
			return denyJson("invalid_dpop_proof", isTokenExchange ? 400 : 401);
		}
		const verifiedProof = yield* verifyDpopProof({
			proof: dpopHeader,
			request: { method: request.method, url: request.url },
			...(accessBinding !== undefined ? { access: accessBinding } : {}),
		}).pipe(Effect.result);

		if (verifiedProof._tag === "Failure") {
			return denyJson(
				verifiedProof.failure.code,
				isTokenExchange ? 400 : 401,
				verifiedProof.failure.serverTime,
			);
		}

		// invariant(AD-16): trusted proof headers are only attached AFTER edge cryptographic verification
		headers.set("x-hudson-account", account);
		headers.set("x-hudson-principal", principal);
		attachTrustedDpopProofHeaders(headers, verifiedProof.success);

		if (resource?.dispatch && resourceClaims) {
			return yield* resource.dispatch(resourceClaims, verifiedProof.success, headers);
		}

		let nsSelected:
			| {
					readonly namespace: DurableObjectNamespacePort;
					readonly jurisdiction: AccountJurisdiction;
			  }
			| undefined;
		if (isTokenExchange) {
			const resolved = yield* resolveUnauthenticatedAccountNamespace(
				request,
				env,
				account,
				tokenBody && "jurisdiction" in tokenBody ? tokenBody.jurisdiction : undefined,
				{ requireRegistered: true },
			);
			if (!resolved.ok) return resolved.response;
			nsSelected = { namespace: resolved.namespace, jurisdiction: resolved.jurisdiction };
		} else {
			const callerJurisdiction =
				resource?.bindJurisdiction && resourceClaims
					? extractClaimsJurisdiction(resourceClaims)
					: undefined;
			nsSelected = selectAccountNamespace(request, env.HUB, callerJurisdiction);
			if (!nsSelected) {
				return denyJson("invalid_jurisdiction", 400);
			}
		}
		headers.set("x-hudson-account-jurisdiction", nsSelected.jurisdiction);

		const service = nsSelected.namespace.getByName(account);
		if (resource?.forward && resourceClaims) {
			return yield* resource.forward(service, headers, resourceClaims);
		}

		const internalRequest = new Request(request.url, {
			method: request.method,
			headers,
			...(isTokenExchange
				? { body: JSON.stringify(tokenBody) }
				: request.method !== "GET" && request.method !== "HEAD" && request.body !== null
					? { body: request.body }
					: {}),
		});
		const upstream = yield* Effect.tryPromise({
			try: () => service.fetch(internalRequest),
			catch: () => denyJson("hub_unavailable", 503),
		}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));

		if (accessBinding && new URL(request.url).pathname === "/v1/cmd" && upstream.status === 202) {
			return yield* pollCommandReceipt(
				upstream,
				service,
				{ account, principal, kid: accessBinding.thumbprint },
				env.CMD_POLL_OFFSETS_MS ?? [500, 1000, 1500],
			);
		}

		if (!isTokenExchange || !upstream.ok) {
			return upstream;
		}

		const authority = yield* Effect.tryPromise({
			try: () => upstream.json() as Promise<ResolvedPrincipalAuthority>,
			catch: () => undefined,
		}).pipe(Effect.orElseSucceed(() => undefined));
		if (
			!authority ||
			authority.account !== account ||
			authority.principal !== principal ||
			authority.thumbprint !== verifiedProof.success.thumbprint
		) {
			return denyJson("invalid_principal", 403);
		}

		const signingKey = yield* Effect.tryPromise({
			try: () => new TokenSigningKeys(env.TOKEN_SIGNING_KEY).signingKey(),
			catch: () => undefined,
		}).pipe(Effect.orElseSucceed(() => undefined));
		if (!signingKey) {
			return denyJson("signing_unavailable", 503);
		}

		const issuedToken = yield* issueJurisdictionAccessToken(
			{
				iss: issuer,
				aud: issuer,
				sub: authority.principal,
				acct: authority.account,
				scope: authority.scope,
				thumbprint: authority.thumbprint,
				kid: signingKey.kid,
				kind: authority.kind,
				mseq: authority.mseq,
				epoch: authority.epoch,
				jurisdiction: nsSelected.jurisdiction,
			},
			signingKey.key,
		).pipe(Effect.result);

		if (issuedToken._tag === "Failure") {
			return denyJson("token_issue_failed", 500);
		}

		return Response.json(
			{
				access_token: issuedToken.success,
				token_type: "DPoP",
				expires_in: DPOP_ACCESS_TOKEN_LIFETIME_SECONDS,
			},
			{ status: 200, headers: { "cache-control": "no-store" } },
		);
	});
}

export function authorizeBareRecovery(
	request: Request,
	env: ControlAuthEnvironment,
	accountId: string,
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const acctOpt = decodeAccountId(accountId);
		if (acctOpt._tag === "None" || request.headers.has("authorization")) {
			return denyJson("invalid_recovery", 401);
		}
		const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
		const allowed = yield* checkRateLimit(env.AUTH_LIMIT, `recovery:${ip}`);
		if (!allowed) return denyJson("rate_limited", 429);

		const dpopHeader = request.headers.get("dpop");
		if (!dpopHeader) return denyJson("invalid_dpop_proof", 401);

		const verified = yield* verifyDpopProof({
			proof: dpopHeader,
			request: { method: request.method, url: request.url },
		}).pipe(Effect.result);
		if (verified._tag === "Failure") {
			return denyJson(verified.failure.code, 401, verified.failure.serverTime);
		}

		const resolvedNs = yield* resolveUnauthenticatedAccountNamespace(
			request,
			env,
			acctOpt.value,
			undefined,
			{ requireRegistered: true },
		);
		if (!resolvedNs.ok) return resolvedNs.response;
		const ns = { namespace: resolvedNs.namespace, jurisdiction: resolvedNs.jurisdiction };

		const headers = sanitizeForwardedHeaders(request.headers);
		headers.set("x-hudson-account", acctOpt.value);
		attachTrustedDpopProofHeaders(headers, verified.success);
		headers.set("x-hudson-recovery", "1");
		if (ns.jurisdiction) {
			headers.set("x-hudson-account-jurisdiction", ns.jurisdiction);
		}

		const stub = ns.namespace.getByName(acctOpt.value);
		let body: ArrayBuffer | undefined;
		if (request.method !== "GET" && request.method !== "HEAD") {
			const bodyResult = yield* Effect.tryPromise({
				try: () => request.arrayBuffer(),
				catch: () => denyJson("invalid_request", 400),
			}).pipe(Effect.result);
			if (bodyResult._tag === "Failure") {
				return bodyResult.failure;
			}
			body = bodyResult.success;
		}
		return yield* Effect.tryPromise({
			try: () =>
				stub.fetch(
					new Request(request.url, {
						method: request.method,
						headers,
						...(body !== undefined ? { body } : {}),
					}),
				),
			catch: () => denyJson("hub_unavailable", 503),
		}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
	});
}

export function authorizeDpopOnlyGuest(
	request: Request,
	env: ControlAuthEnvironment,
	accountId: string,
	options?: { readonly bodyText?: string; readonly ratePrefix?: string },
): Effect.Effect<Response> {
	return Effect.gen(function* () {
		const acctOpt = decodeAccountId(accountId);
		if (acctOpt._tag === "None") {
			return denyJson("invalid_account", 400);
		}
		const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
		const limiter =
			options?.ratePrefix?.startsWith("device-code") || options?.ratePrefix?.startsWith("pair")
				? (env.PAIR_LIMIT ?? env.AUTH_LIMIT)
				: env.AUTH_LIMIT;
		const allowed = yield* checkRateLimit(limiter, `${options?.ratePrefix ?? "guest"}:${ip}`);
		if (!allowed) return denyJson("rate_limited", 429);

		const dpopHeader = request.headers.get("dpop");
		if (!dpopHeader) return denyJson("invalid_dpop_proof", 401);

		const verified = yield* verifyDpopProof({
			proof: dpopHeader,
			request: { method: request.method, url: request.url },
		}).pipe(Effect.result);
		if (verified._tag === "Failure") {
			return denyJson(verified.failure.code, 401, verified.failure.serverTime);
		}

		const resolvedNs = yield* resolveUnauthenticatedAccountNamespace(
			request,
			env,
			acctOpt.value,
			undefined,
			{ requireRegistered: true },
		);
		if (!resolvedNs.ok) return resolvedNs.response;
		const ns = { namespace: resolvedNs.namespace, jurisdiction: resolvedNs.jurisdiction };

		// invariant(AD-16): consume guest DPoP proof in a cross-account shard so a proof used against account A cannot be replayed against account B
		const globalReplayDenied = yield* consumeGlobalGuestDpopProof(env, verified.success);
		if (globalReplayDenied) return globalReplayDenied;

		const headers = sanitizeForwardedHeaders(request.headers);
		headers.set("x-hudson-account", acctOpt.value);
		headers.set("x-hudson-guest-dpop", "1");
		attachTrustedDpopProofHeaders(headers, verified.success);
		headers.set("x-hudson-account-jurisdiction", ns.jurisdiction);

		const stub = ns.namespace.getByName(acctOpt.value);
		const forwardInit: RequestInit = {
			method: request.method,
			headers,
			...(options?.bodyText !== undefined
				? { body: options.bodyText }
				: request.method !== "GET" && request.method !== "HEAD" && request.body !== null
					? { body: request.body }
					: {}),
		};
		return yield* Effect.tryPromise({
			try: () => stub.fetch(new Request(request.url, forwardInit)),
			catch: () => denyJson("hub_unavailable", 503),
		}).pipe(Effect.orElseSucceed(() => denyJson("hub_unavailable", 503)));
	});
}

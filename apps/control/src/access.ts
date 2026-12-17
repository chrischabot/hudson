import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
	createRemoteJWKSet,
	customFetch,
	decodeProtectedHeader,
	type JWKSCacheInput,
	jwksCache,
	jwtVerify,
} from "jose";

export interface AccessEnvironment {
	readonly OUTER_GATE?: string;
	readonly ACCESS_TEAM_DOMAIN?: string;
	readonly ACCESS_AUD?: string;
	readonly CUSTOM_FETCH?: typeof fetch;
}

const jwksCacheByIssuer = new Map<string, JWKSCacheInput>();

export function verifyAccessGate(
	request: Request,
	env: AccessEnvironment,
): Effect.Effect<Response | undefined> {
	return Effect.gen(function* () {
		if (env.OUTER_GATE !== "access") return undefined;
		if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
			return Response.json(
				{ error: "access_unconfigured" },
				{ status: 503, headers: { "cache-control": "no-store" } },
			);
		}
		const token = request.headers.get("Cf-Access-Jwt-Assertion");
		if (!token) {
			return Response.json(
				{ error: "access_required" },
				{ status: 401, headers: { "cache-control": "no-store" } },
			);
		}
		const nowMs = yield* Clock.currentTimeMillis;
		const teamDomain = env.ACCESS_TEAM_DOMAIN;
		const audience = env.ACCESS_AUD;
		const fetcher = env.CUSTOM_FETCH ?? fetch;

		const verified = yield* Effect.tryPromise({
			try: async () => {
				const issuer = new URL(teamDomain);
				if (
					issuer.protocol !== "https:" ||
					issuer.username !== "" ||
					issuer.password !== "" ||
					issuer.pathname !== "/" ||
					issuer.search !== "" ||
					issuer.hash !== ""
				) {
					throw new Error("Invalid Access team origin");
				}
				const header = decodeProtectedHeader(token);
				if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
					throw new Error("Invalid Access JWT header");
				}
				let cache = jwksCacheByIssuer.get(issuer.origin);
				if (!cache) {
					cache = {};
					jwksCacheByIssuer.set(issuer.origin, cache);
				}
				const keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), {
					[jwksCache]: cache,
					[customFetch]: (input, init) => fetcher(input, init),
				});
				await jwtVerify(token, keys, {
					issuer: issuer.origin,
					audience,
					algorithms: ["RS256"],
					requiredClaims: ["exp"],
					currentDate: new Date(nowMs),
				});
				return true;
			},
			catch: () => false,
		}).pipe(Effect.orElseSucceed(() => false));

		if (!verified) {
			return Response.json(
				{ error: "access_required" },
				{ status: 401, headers: { "cache-control": "no-store" } },
			);
		}
		return undefined;
	});
}

import { base64UrlEncode, constantTimeEqual, randomBytes, sha256 } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
	classifyUrlLiteral,
	isLoopbackUrl,
	pinnedHttpFetch,
	readBoundedResponseText,
	validateFetchTargetWithPin,
} from "../capabilities.ts";
import {
	type BrokerFault,
	brokerFault,
	brokerPreEffectFault,
	WebTransportError,
} from "../errors.ts";
import { encodeSecretBytes, sealCustodyBytes } from "../secrets.ts";
import {
	MCP_LEGACY_DISCOVERY_TTL_MS,
	type McpManagerService,
	type McpManagerState,
} from "./types.ts";

const MAX_OAUTH_TOKEN_RESPONSE_BYTES = 256 * 1024;
const textEncoder = new TextEncoder();

export function normalizeOAuthIssuer(raw: string): string | undefined {
	const parsed = URL.parse(raw);
	if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash) {
		return undefined;
	}
	const pathname = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/u, "");
	return `${parsed.origin}${pathname}`;
}

export function makeOAuthOps(state: McpManagerState) {
	const validateOAuthLiteralUrl = (
		rawUrl: string,
		allowLoopbackHttp: boolean,
		field: string,
	): Effect.Effect<URL, BrokerFault> =>
		Effect.suspend(() => {
			const parsed = URL.parse(rawUrl);
			if (!parsed) {
				return Effect.fail(
					brokerPreEffectFault(
						"invalid",
						{ reason: "oauth_invalid_url", field, url: rawUrl },
						`Invalid OAuth URL for ${field}: ${rawUrl}`,
					),
				);
			}
			if (parsed.username || parsed.password) {
				return Effect.fail(
					brokerPreEffectFault(
						"invalid",
						{ reason: "oauth_url_userinfo_forbidden", field },
						`Embedded credentials in OAuth ${field} URL are forbidden`,
					),
				);
			}
			const loopbackHttpAllowed =
				allowLoopbackHttp && parsed.protocol === "http:" && isLoopbackUrl(parsed);
			if (parsed.protocol !== "https:" && !loopbackHttpAllowed) {
				return Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "oauth_insecure_scheme", field, protocol: parsed.protocol },
						`Disallowed OAuth URL scheme '${parsed.protocol}' for ${field}`,
					),
				);
			}
			const literal = classifyUrlLiteral(parsed);
			if (literal === "reserved") {
				return Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "reserved_address", field, url: rawUrl },
						`Reserved network address blocked for OAuth ${field}: ${parsed.hostname}`,
					),
				);
			}
			if (literal === "local" && !state.allowPrivateMcpUrls) {
				return Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "local_blocked", field, url: rawUrl },
						`Local or private network address blocked for OAuth ${field}: ${parsed.hostname}`,
					),
				);
			}
			return Effect.succeed(parsed);
		});

	const validateOAuthPinUrl = (
		rawUrl: string,
		allowLoopbackHttp: boolean,
		field: string,
	): Effect.Effect<{ readonly url: URL; readonly pinnedAddress?: string }, BrokerFault> =>
		Effect.gen(function* () {
			yield* validateOAuthLiteralUrl(rawUrl, allowLoopbackHttp, field);
			return yield* validateFetchTargetWithPin(rawUrl, {
				allowLocal: state.allowPrivateMcpUrls,
				...(state.options.resolveDns !== undefined ? { resolveDns: state.options.resolveDns } : {}),
			}).pipe(
				Effect.mapError((err) =>
					brokerPreEffectFault(
						err.code === "local_blocked" || err.code === "reserved_address"
							? "denied"
							: err.code === "invalid_url"
								? "invalid"
								: "unavailable",
						{ field, url: rawUrl, reason: err.code },
						err.message,
					),
				),
			);
		});

	const beginOAuthPkce: McpManagerService["beginOAuthPkce"] = (input) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* validateOAuthLiteralUrl(input.issuer, state.allowPrivateMcpUrls, "issuer");
			const discovered = state.options.discoverOAuthMetadata
				? yield* state.options.discoverOAuthMetadata(input.issuer)
				: undefined;
			const clientId = input.clientId ?? state.defaultClientId;
			const redirectUri = input.redirectUri ?? state.defaultRedirectUri;
			const authorizationEndpoint =
				input.authorizationEndpoint ??
				discovered?.authorizationEndpoint ??
				new URL("/authorize", input.issuer).toString();
			const tokenEndpoint =
				input.tokenEndpoint ??
				discovered?.tokenEndpoint ??
				new URL("/token", input.issuer).toString();
			const authEndpointUrl = yield* validateOAuthLiteralUrl(
				authorizationEndpoint,
				state.allowPrivateMcpUrls,
				"authorization_endpoint",
			);
			yield* validateOAuthLiteralUrl(tokenEndpoint, state.allowPrivateMcpUrls, "token_endpoint");
			const verifier = base64UrlEncode(randomBytes(32));
			const challenge = base64UrlEncode(sha256(textEncoder.encode(verifier)));
			const stateNonce = base64UrlEncode(randomBytes(24));
			const discoveryTtlMs =
				input.protocolMode === "legacy"
					? MCP_LEGACY_DISCOVERY_TTL_MS
					: (input.negotiatedTtlMs ?? 3_600_000);
			yield* state.ledger.withTx((db) => {
				db.query(
					`INSERT INTO broker_oauth_grant (
						server, issuer, resource, client_id, redirect_uri, token_endpoint,
						state_nonce, code_verifier, scopes_json,
						revoked_at, discovery_ttl_ms, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
					ON CONFLICT(server, issuer, resource) DO UPDATE SET
						client_id = excluded.client_id,
						redirect_uri = excluded.redirect_uri,
						token_endpoint = excluded.token_endpoint,
						state_nonce = excluded.state_nonce,
						code_verifier = excluded.code_verifier,
						scopes_json = excluded.scopes_json,
						revoked_at = NULL,
						discovery_ttl_ms = excluded.discovery_ttl_ms,
						updated_at = excluded.updated_at`,
				).run(
					input.server,
					input.issuer,
					input.resource,
					clientId,
					redirectUri,
					tokenEndpoint,
					stateNonce,
					verifier,
					JSON.stringify(input.scopes),
					discoveryTtlMs,
					now,
				);
			});
			const url = new URL(authEndpointUrl.toString());
			url.searchParams.set("response_type", "code");
			url.searchParams.set("client_id", clientId);
			url.searchParams.set("redirect_uri", redirectUri);
			url.searchParams.set("resource", input.resource);
			url.searchParams.set("state", stateNonce);
			url.searchParams.set("code_challenge", challenge);
			url.searchParams.set("code_challenge_method", "S256");
			url.searchParams.set("scope", input.scopes.join(" "));
			return {
				server: input.server,
				issuer: input.issuer,
				resource: input.resource,
				clientId,
				redirectUri,
				state: stateNonce,
				codeChallenge: challenge,
				codeChallengeMethod: "S256",
				authorizationUrl: url.toString(),
				tokenEndpoint,
				discoveryTtlMs,
			};
		});

	const reconcileOAuthCallback: McpManagerService["reconcileOAuthCallback"] = (input) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const row = state.ledger.db
				.query<
					{
						client_id: string | null;
						redirect_uri: string | null;
						token_endpoint: string | null;
						state_nonce: string | null;
						code_verifier: string | null;
						revoked_at: number | null;
						access_token_sealed: Uint8Array | null;
					},
					[string, string, string]
				>(
					`SELECT client_id, redirect_uri, token_endpoint, state_nonce, code_verifier, revoked_at, access_token_sealed
					FROM broker_oauth_grant WHERE server = ? AND issuer = ? AND resource = ?`,
				)
				.get(input.server, input.issuer, input.resource);
			if (!row) return { outcome: "mismatch" as const };
			if (row.revoked_at !== null) return { outcome: "late_ignored" as const };
			const expectedState = row.state_nonce ? textEncoder.encode(row.state_nonce) : undefined;
			const actualState = textEncoder.encode(input.state);
			if (
				!expectedState ||
				expectedState.length !== actualState.length ||
				!constantTimeEqual(expectedState, actualState)
			) {
				return {
					outcome:
						row.access_token_sealed !== null ? ("late_ignored" as const) : ("mismatch" as const),
				};
			}
			if (!row.code_verifier || row.code_verifier.length < 32 || !input.code.trim()) {
				return { outcome: "mismatch" as const };
			}
			if (
				input.codeVerifier !== undefined &&
				!constantTimeEqual(
					textEncoder.encode(row.code_verifier),
					textEncoder.encode(input.codeVerifier),
				)
			) {
				return { outcome: "mismatch" as const };
			}

			let resolvedAccessToken = input.accessToken;
			let resolvedRefreshToken = input.refreshToken;
			let resolvedExpiresIn = input.expiresInSeconds;
			const tokenEndpoint = row.token_endpoint ?? new URL("/token", input.issuer).toString();
			yield* validateOAuthLiteralUrl(tokenEndpoint, state.allowPrivateMcpUrls, "token_endpoint");
			const clientId = row.client_id ?? state.defaultClientId;
			const redirectUri = row.redirect_uri ?? state.defaultRedirectUri;

			if (state.options.exchangeOAuthToken) {
				const exchanged = yield* state.options.exchangeOAuthToken({
					tokenEndpoint,
					code: input.code,
					codeVerifier: row.code_verifier,
					clientId,
					redirectUri,
					resource: input.resource,
				});
				resolvedAccessToken = exchanged.accessToken;
				resolvedRefreshToken = exchanged.refreshToken ?? resolvedRefreshToken;
				resolvedExpiresIn = exchanged.expiresInSeconds ?? resolvedExpiresIn;
			} else if (!resolvedAccessToken) {
				const validatedTokenEndpoint = yield* validateOAuthPinUrl(
					tokenEndpoint,
					state.allowPrivateMcpUrls,
					"token_endpoint",
				);
				const exchanged = yield* Effect.tryPromise({
					try: async () => {
						const body = new URLSearchParams({
							grant_type: "authorization_code",
							code: input.code,
							code_verifier: row.code_verifier as string,
							client_id: clientId,
							redirect_uri: redirectUri,
							resource: input.resource,
							...(input.clientSecret !== undefined ? { client_secret: input.clientSecret } : {}),
						});
						const res = await pinnedHttpFetch(validatedTokenEndpoint, {
							method: "POST",
							headers: {
								"Content-Type": "application/x-www-form-urlencoded",
								Accept: "application/json",
							},
							body: body.toString(),
							redirect: "error",
							signal: AbortSignal.timeout(state.connectTimeoutMs),
						});
						if (!res.ok) {
							await res.body?.cancel().catch(() => undefined);
							throw new Error(`OAuth token exchange failed with HTTP ${res.status}`);
						}
						const rawText = await readBoundedResponseText(res, MAX_OAUTH_TOKEN_RESPONSE_BYTES);
						const json = JSON.parse(rawText) as {
							access_token?: string;
							refresh_token?: string;
							expires_in?: number;
						};
						if (!json.access_token) {
							throw new Error("OAuth token response missing access_token");
						}
						return {
							accessToken: json.access_token,
							...(json.refresh_token !== undefined ? { refreshToken: json.refresh_token } : {}),
							...(json.expires_in !== undefined ? { expiresInSeconds: json.expires_in } : {}),
						};
					},
					catch: (cause) =>
						cause instanceof WebTransportError
							? brokerFault(
									cause.code === "redirect_blocked" ||
										cause.code === "local_blocked" ||
										cause.code === "reserved_address"
										? "denied"
										: cause.code === "too_large"
											? "too_large"
											: "unavailable",
									{ server: input.server, reason: `oauth_${cause.code}` },
									{ message: cause.message, cause },
								)
							: brokerFault(
									"unavailable",
									{ server: input.server, reason: "oauth_token_exchange_failed" },
									{ message: String(cause), cause },
								),
				});
				resolvedAccessToken = exchanged.accessToken;
				resolvedRefreshToken = exchanged.refreshToken ?? resolvedRefreshToken;
				resolvedExpiresIn = exchanged.expiresInSeconds ?? resolvedExpiresIn;
			}

			if (!resolvedAccessToken) {
				return { outcome: "mismatch" as const };
			}

			const accessBytes = encodeSecretBytes(resolvedAccessToken);
			const accessSealed = yield* Effect.tryPromise({
				try: () =>
					sealCustodyBytes(
						state.options.masterKey,
						`oauth:${input.server}:${input.issuer}:${input.resource}:access`,
						accessBytes,
					),
				catch: (cause) => brokerFault("internal", undefined, { cause }),
			}).pipe(Effect.ensuring(Effect.sync(() => accessBytes.fill(0))));

			let refreshSealed: Uint8Array<ArrayBuffer> | null = null;
			if (resolvedRefreshToken) {
				const refreshBytes = encodeSecretBytes(resolvedRefreshToken);
				refreshSealed = yield* Effect.tryPromise({
					try: () =>
						sealCustodyBytes(
							state.options.masterKey,
							`oauth:${input.server}:${input.issuer}:${input.resource}:refresh`,
							refreshBytes,
						),
					catch: (cause) => brokerFault("internal", undefined, { cause }),
				}).pipe(Effect.ensuring(Effect.sync(() => refreshBytes.fill(0))));
			}

			const expiresAt = resolvedExpiresIn !== undefined ? now + resolvedExpiresIn * 1_000 : null;
			yield* state.ledger.withTx((db) => {
				db.query(
					`UPDATE broker_oauth_grant
					SET state_nonce = NULL, code_verifier = NULL, access_token_sealed = ?, refresh_token_sealed = ?,
						expires_at = ?, updated_at = ?
					WHERE server = ? AND issuer = ? AND resource = ?`,
				).run(
					accessSealed,
					refreshSealed,
					expiresAt,
					now,
					input.server,
					input.issuer,
					input.resource,
				);
			});
			return { outcome: "accepted" as const };
		});

	const revokeOAuthGrant: McpManagerService["revokeOAuthGrant"] = (server, issuer, resource) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* state.ledger.withTx((db) => {
				const res = db
					.query(
						`UPDATE broker_oauth_grant
						SET revoked_at = ?, access_token_sealed = NULL, refresh_token_sealed = NULL, state_nonce = NULL, updated_at = ?
						WHERE server = ? AND issuer = ? AND resource = ?`,
					)
					.run(now, now, server, issuer, resource);
				return res.changes > 0;
			});
		});

	return {
		validateOAuthLiteralUrl,
		validateOAuthPinUrl,
		beginOAuthPkce,
		reconcileOAuthCallback,
		revokeOAuthGrant,
	};
}

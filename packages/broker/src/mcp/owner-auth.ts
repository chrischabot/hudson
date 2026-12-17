import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import { pinnedHttpFetch, readBoundedResponseText } from "../capabilities.ts";
import {
	type BrokerFault,
	brokerFault,
	brokerPreEffectFault,
	WebTransportError,
} from "../errors.ts";
import { type makeOAuthOps, normalizeOAuthIssuer } from "./oauth.ts";
import type { McpManagerService, McpManagerState } from "./types.ts";

const MAX_OAUTH_METADATA_BYTES = 64 * 1024;
const OWNER_AUTH_FLOW_MS = 10 * 60_000;

interface OwnerAuthFlow {
	readonly grant: string;
	readonly issuer: string;
	readonly resource: string;
	readonly expiresAt: number;
	readonly secretName?: string;
	outcome?: "signed_in" | "failed" | "cancelled";
	error?: string;
}

const callbackPage = (status: number, text: string) =>
	new Response(`<!doctype html><meta charset="utf-8"><title>Hudson sign-in</title><p>${text}</p>`, {
		status,
		headers: { "content-type": "text/html; charset=utf-8" },
	});

export function makeOwnerAuthOps(
	state: McpManagerState,
	deps: Pick<
		ReturnType<typeof makeOAuthOps>,
		"validateOAuthPinUrl" | "beginOAuthPkce" | "reconcileOAuthCallback"
	>,
): Effect.Effect<
	Pick<
		McpManagerService,
		"ownerAuthBegin" | "ownerAuthStatus" | "ownerAuthCancel" | "ownerSignOut"
	>,
	never,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const authFlows = new Map<string, OwnerAuthFlow>();
		let callbackServer: ReturnType<typeof Bun.serve> | undefined;
		yield* Effect.addFinalizer(() => Effect.sync(() => callbackServer?.stop(true)));

		const discoverIssuer = (
			issuer: string,
		): Effect.Effect<
			{ readonly authorizationEndpoint?: string; readonly tokenEndpoint?: string },
			BrokerFault
		> =>
			Effect.gen(function* () {
				const validatedIssuer = yield* deps.validateOAuthPinUrl(
					issuer,
					state.allowPrivateMcpUrls,
					"issuer",
				);
				if (validatedIssuer.url.search || validatedIssuer.url.hash) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"invalid",
							{ reason: "oauth_issuer_invalid", issuer },
							"OAuth issuer URL must not contain query or fragment components",
						),
					);
				}
				const expectedIssuer = normalizeOAuthIssuer(validatedIssuer.url.toString());
				const path =
					validatedIssuer.url.pathname === "/"
						? ""
						: validatedIssuer.url.pathname.replace(/\/+$/u, "");
				for (const wellKnown of [
					`/.well-known/oauth-authorization-server${path}`,
					`/.well-known/openid-configuration${path}`,
				]) {
					const wellKnownUrl = new URL(wellKnown, validatedIssuer.url).toString();
					const validatedTarget = yield* deps.validateOAuthPinUrl(
						wellKnownUrl,
						state.allowPrivateMcpUrls,
						"well_known",
					);
					const outcome = yield* Effect.tryPromise({
						try: async () => {
							const res = await pinnedHttpFetch(validatedTarget, {
								method: "GET",
								headers: { Accept: "application/json" },
								redirect: "error",
								signal: AbortSignal.timeout(state.connectTimeoutMs),
							});
							if (res.status === 404) {
								await res.body?.cancel().catch(() => undefined);
								return { kind: "not_found" as const };
							}
							if (!res.ok) {
								await res.body?.cancel().catch(() => undefined);
								throw new WebTransportError({
									code: "http_error",
									status: res.status,
									message: `OAuth metadata discovery failed with HTTP ${res.status}`,
								});
							}
							const text = await readBoundedResponseText(res, MAX_OAUTH_METADATA_BYTES);
							return { kind: "ok" as const, text };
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
										{
											reason:
												cause.code === "redirect_blocked"
													? "oauth_discovery_redirect_blocked"
													: `oauth_${cause.code}`,
											url: wellKnownUrl,
										},
										{ message: cause.message, cause },
									)
								: brokerFault(
										"unavailable",
										{ reason: "oauth_discovery_failed", url: wellKnownUrl },
										{ message: String(cause), cause },
									),
					});
					if (outcome.kind === "not_found") continue;
					let parsed: unknown;
					try {
						parsed = JSON.parse(outcome.text);
					} catch {
						return yield* Effect.fail(
							brokerFault(
								"invalid",
								{ reason: "oauth_metadata_invalid_json", url: wellKnownUrl },
								{ message: "OAuth discovery response is not valid JSON" },
							),
						);
					}
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
						return yield* Effect.fail(
							brokerFault(
								"invalid",
								{ reason: "oauth_metadata_invalid_shape", url: wellKnownUrl },
								{ message: "OAuth discovery response must be a JSON object" },
							),
						);
					}
					const body = parsed as {
						issuer?: unknown;
						authorization_endpoint?: unknown;
						token_endpoint?: unknown;
					};
					const returnedIssuer =
						typeof body.issuer === "string" ? normalizeOAuthIssuer(body.issuer) : undefined;
					if (!returnedIssuer || returnedIssuer !== expectedIssuer) {
						return yield* Effect.fail(
							brokerFault(
								"denied",
								{
									reason: "oauth_issuer_mismatch",
									expected: expectedIssuer ?? issuer,
									observed: typeof body.issuer === "string" ? body.issuer : null,
								},
								{ message: "OAuth discovery metadata issuer mismatch" },
							),
						);
					}
					if (
						typeof body.authorization_endpoint !== "string" ||
						typeof body.token_endpoint !== "string"
					) {
						return yield* Effect.fail(
							brokerFault(
								"invalid",
								{ reason: "oauth_metadata_missing_endpoints", url: wellKnownUrl },
								{
									message:
										"OAuth discovery metadata missing authorization_endpoint or token_endpoint",
								},
							),
						);
					}
					yield* deps.validateOAuthPinUrl(
						body.authorization_endpoint,
						state.allowPrivateMcpUrls,
						"authorization_endpoint",
					);
					yield* deps.validateOAuthPinUrl(
						body.token_endpoint,
						state.allowPrivateMcpUrls,
						"token_endpoint",
					);
					return {
						authorizationEndpoint: body.authorization_endpoint,
						tokenEndpoint: body.token_endpoint,
					};
				}
				return {};
			});

		const clientSecretFor = (
			secretName: string | undefined,
		): Effect.Effect<string | undefined, BrokerFault> =>
			secretName === undefined
				? Effect.succeed(undefined)
				: state.secrets.handleForName(secretName, "command").pipe(
						Effect.flatMap((handle) =>
							state.secrets.withResolvedSecret({ handle, purpose: "command" }, (secret) =>
								Effect.sync(() => new TextDecoder().decode(Redacted.value(secret))),
							),
						),
						Effect.mapError((error) =>
							brokerPreEffectFault(
								"unavailable",
								{ reason: "oauth_client_secret" },
								`The client secret '${secretName}' could not be read: ${error.message}`,
							),
						),
					);

		const completeOwnerAuth = async (request: Request) => {
			const url = new URL(request.url);
			if (url.pathname !== "/oauth/callback") return new Response("Not found", { status: 404 });
			const flow = authFlows.get(url.searchParams.get("state") ?? "");
			if (!flow || flow.outcome !== undefined || Date.now() > flow.expiresAt)
				return callbackPage(400, "This sign-in link is no longer active. Start again from Hudson.");
			const denied = url.searchParams.get("error");
			if (denied !== null) {
				flow.outcome = "failed";
				flow.error = url.searchParams.get("error_description") ?? denied;
				return callbackPage(400, "Sign-in was not completed. You can close this window.");
			}
			const exit = await Effect.runPromiseExit(
				clientSecretFor(flow.secretName).pipe(
					Effect.flatMap((clientSecret) =>
						deps.reconcileOAuthCallback({
							server: flow.grant,
							issuer: flow.issuer,
							resource: flow.resource,
							state: url.searchParams.get("state") ?? "",
							code: url.searchParams.get("code") ?? "",
							...(clientSecret !== undefined ? { clientSecret } : {}),
						}),
					),
				),
			);
			if (Exit.isSuccess(exit) && exit.value.outcome === "accepted") {
				flow.outcome = "signed_in";
				return callbackPage(200, "Signed in. You can close this window and return to Hudson.");
			}
			flow.outcome = "failed";
			const failure = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
			flow.error =
				failure?._tag === "Some"
					? failure.value.message
					: Exit.isSuccess(exit)
						? "The authorisation server's answer did not match this sign-in."
						: "The token exchange failed.";
			return callbackPage(400, "Sign-in failed. You can close this window.");
		};

		const ownerAuthBegin: McpManagerService["ownerAuthBegin"] = (params) =>
			Effect.gen(function* () {
				const endpoints = yield* discoverIssuer(params.issuer);
				callbackServer ??= Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: completeOwnerAuth });
				const redirect = `http://127.0.0.1:${callbackServer.port}/oauth/callback`;
				const begun = yield* deps.beginOAuthPkce({
					server: params.grant,
					issuer: params.issuer,
					resource: params.resource,
					scopes: params.scopes,
					redirectUri: redirect,
					...(params.clientId !== undefined ? { clientId: params.clientId } : {}),
					...endpoints,
				});
				const expiresAt = (yield* Clock.currentTimeMillis) + OWNER_AUTH_FLOW_MS;
				for (const flow of authFlows.values())
					if (flow.grant === params.grant && flow.outcome === undefined) flow.outcome = "cancelled";
				authFlows.set(begun.state, {
					grant: params.grant,
					issuer: params.issuer,
					resource: params.resource,
					expiresAt,
					...(params.secretName !== undefined ? { secretName: params.secretName } : {}),
				});
				return { flowId: begun.state, authoriseUrl: begun.authorizationUrl, redirect, expiresAt };
			});

		const requireFlow = (flowId: string) => {
			const flow = authFlows.get(flowId);
			return flow
				? Effect.succeed(flow)
				: Effect.fail(
						brokerPreEffectFault(
							"not_found",
							{ flowId },
							"No sign-in is in progress with that id.",
						),
					);
		};

		const ownerAuthStatus: McpManagerService["ownerAuthStatus"] = (flowId) =>
			Effect.gen(function* () {
				const flow = yield* requireFlow(flowId);
				const now = yield* Clock.currentTimeMillis;
				return {
					state: flow.outcome ?? (now > flow.expiresAt ? "expired" : "pending"),
					grant: flow.grant,
					...(flow.error !== undefined ? { error: flow.error } : {}),
				};
			});

		const ownerAuthCancel: McpManagerService["ownerAuthCancel"] = (flowId) =>
			Effect.gen(function* () {
				const flow = yield* requireFlow(flowId);
				if (flow.outcome !== undefined) return {};
				flow.outcome = "cancelled";
				yield* state.ledger.withTx((db) => {
					db.query(
						"UPDATE broker_oauth_grant SET state_nonce = NULL, code_verifier = NULL WHERE server = ? AND state_nonce = ?",
					).run(flow.grant, flowId);
				});
				return {};
			});

		const ownerSignOut: McpManagerService["ownerSignOut"] = (grant) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				for (const flow of authFlows.values())
					if (flow.grant === grant && flow.outcome === undefined) flow.outcome = "cancelled";
				const revoked = yield* state.ledger.withTx(
					(db) =>
						db
							.query(
								`UPDATE broker_oauth_grant
								SET revoked_at = ?, access_token_sealed = NULL, refresh_token_sealed = NULL, state_nonce = NULL, code_verifier = NULL, updated_at = ?
								WHERE server = ? AND revoked_at IS NULL`,
							)
							.run(now, now, grant).changes > 0,
				);
				return { revoked };
			});

		return {
			ownerAuthBegin,
			ownerAuthStatus,
			ownerAuthCancel,
			ownerSignOut,
		};
	});
}

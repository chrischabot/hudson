import { createHash } from "node:crypto";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base32Encode,
	base64UrlEncode,
	constantTimeEqual,
	derivedKey,
	randomBytes,
	sha256,
} from "@hudson/protocol/crypto";
import type {
	InferenceProfileId,
	RequestId,
	SessionId,
	SignInAttemptId,
} from "@hudson/protocol/ids";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
	createLocalJWKSet,
	decodeProtectedHeader,
	type JSONWebKeySet,
	errors as joseErrors,
	jwtVerify,
} from "jose";
import {
	computeTokenId,
	type ProtectedSessionRecord,
	type ProtectedSessionStoreService,
} from "./credstore.ts";
import {
	assertNoAmbientApiKey,
	hasAmbientApiKey,
	type InferenceConfigError,
	isSubscriptionToken,
	OPENAI_API_RESOURCE,
	OPENAI_CALLBACK_HOST,
	OPENAI_CALLBACK_PATH,
	OPENAI_ISSUER,
	OPENAI_PLAN_SCOPE,
	OPENAI_SIWC_SCOPE,
	SignInError,
} from "./types.ts";

const OPENAI_DISCOVERY_PATH = "/.well-known/openid-configuration";
const OPENAI_FIRST_CLIENT_ID = "dynamic_agent_client";

export { OPENAI_PLAN_SCOPE } from "./types.ts";
export const SIGNIN_ATTEMPT_LIFETIME_MS = 600_000;
const SIGNIN_JWKS_CACHE_MS = 600_000;
const SIGNIN_CLOCK_SKEW_TOLERANCE_SECONDS = 5;
const SIGNIN_CLOCK_SKEW_DIAGNOSTIC_MS = 60_000;

const TEXT_ENCODER = new TextEncoder();
const COMPLETION_SCRIPT = 'history.replaceState(null,"","/auth/complete")';
const COMPLETION_SCRIPT_SHA256 = createHash("sha256").update(COMPLETION_SCRIPT).digest("base64");
const COMPLETION_HEADERS: Readonly<Record<string, string>> = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy": `default-src 'none'; script-src 'sha256-${COMPLETION_SCRIPT_SHA256}'`,
};

const VALID_CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/u;
const VALID_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,79}$/u;

type SignInClientSurface = "desktop" | "mobile" | "web" | "cli";
type SignInMode = "first" | "returning" | "reconsent";
type SignInListenMode = "loopback" | "client";
type SignInAttemptPhase =
	| "pending"
	| "exchanging"
	| "completed"
	| "failed"
	| "cancelled"
	| "expired"
	| "interrupted";

export interface OidcDiscoveryDocument {
	readonly issuer: string;
	readonly authorizationEndpoint: string;
	readonly tokenEndpoint: string;
	readonly revocationEndpoint: string;
	readonly jwksUri: string;
}

interface PkcePair {
	readonly codeVerifier: string;
	readonly codeChallenge: string;
	readonly codeChallengeMethod: "S256";
}

interface AuthorizationUrlParams {
	readonly authorizationEndpoint: string;
	readonly clientId: string;
	readonly redirectUri: string;
	readonly state: string;
	readonly nonce: string;
	readonly codeChallenge: string;
	readonly mode?: SignInMode;
	readonly agentName?: string;
	readonly hostThumbprint?: string;
	readonly loginHint?: string;
	readonly scope?: string;
	readonly resource?: string;
}

interface ParsedCallbackParams {
	readonly code: string | null;
	readonly clientId: string | null;
	readonly error: string | null;
	readonly state: string;
}

interface TokenEndpointResult {
	readonly accessToken: string | null;
	readonly refreshToken: string | null;
	readonly expiresInSeconds: number;
	readonly scope?: string;
	readonly earliestRefreshAtMs: number | null;
	readonly earliestRefreshKind: "absent" | "seconds" | "date" | "invalid";
	readonly idToken?: string;
	readonly serverDateMs?: number;
}

interface VerifiedIdTokenClaims {
	readonly subject: string;
	readonly email?: string;
	readonly displayName?: string;
	readonly issuer: string;
	readonly audience: string;
	readonly issuedAtMs: number;
	readonly expiresAtMs: number;
}

interface IdTokenVerifyExpected {
	readonly issuer?: string;
	readonly clientId: string;
	readonly nonce?: string;
	readonly subject?: string;
	readonly nowMs: number;
	readonly serverDateMs?: number;
	readonly clockToleranceSeconds?: number;
	readonly algorithms?: readonly string[];
}

export type HttpTransport = (
	url: string,
	init?: RequestInit,
) => Effect.Effect<Response, SignInError> | Promise<Response>;

export type IdTokenVerifier = (
	idToken: string,
	expected: IdTokenVerifyExpected,
) => Effect.Effect<VerifiedIdTokenClaims, SignInError>;

interface LoopbackCallbackServerHandle {
	readonly port: number;
	readonly redirectUri: string;
	readonly close: () => Effect.Effect<void>;
}

interface CallbackListenerFactory {
	readonly listen: (options: {
		readonly onCallback: (rawUrl: string) => Effect.Effect<void, SignInError>;
		readonly avoidPorts?: readonly number[];
		readonly port?: number;
	}) => Effect.Effect<LoopbackCallbackServerHandle, SignInError>;
}

interface PublicSignInAttempt {
	readonly attemptId: SignInAttemptId;
	readonly phase: SignInAttemptPhase;
	readonly expiresAtMs?: number;
	readonly profileId?: InferenceProfileId;
	readonly errorCode?: SignInError["code"];
}

export type SignInEvent =
	| {
			readonly type: "started";
			readonly attemptId: SignInAttemptId;
			readonly authUrl: string;
			readonly expiresAtMs: number;
	  }
	| {
			readonly type: "retry";
			readonly attemptId: SignInAttemptId;
			readonly authUrl: string;
	  }
	| {
			readonly type: "completed";
			readonly attemptId: SignInAttemptId;
			readonly profileId: InferenceProfileId;
			readonly sessionRef: SessionId;
	  }
	| {
			readonly type: "failed";
			readonly attemptId: SignInAttemptId;
			readonly code: SignInError["code"];
	  };

interface SignInStartInput {
	readonly requestId?: RequestId;
	readonly surface: SignInClientSurface;
	readonly mode: SignInMode;
	readonly listen?: SignInListenMode;
	readonly redirectPort?: number;
	readonly avoidPorts?: readonly number[];
	readonly slot?: string;
	readonly clientId?: string;
	readonly profileId?: InferenceProfileId;
	readonly expectedSubject?: string;
	readonly loginHint?: string;
	readonly label?: string;
}

interface SignInStartResult {
	readonly attemptId: SignInAttemptId;
	readonly authUrl: string;
	readonly expiresAtMs: number;
	readonly redirectUri: string;
	readonly port?: number;
}

interface SignInCompletionResult {
	readonly attempt: PublicSignInAttempt;
	readonly profileId: InferenceProfileId;
	readonly sessionRef: SessionId;
	readonly claims: VerifiedIdTokenClaims;
	readonly record: ProtectedSessionRecord;
}

interface RequestDigestRecord {
	readonly requestId: string;
	readonly digest: string;
	readonly status: "pending" | "settled" | "failed";
	readonly attemptId?: SignInAttemptId;
	readonly errorCode?: SignInError["code"];
}

interface RequestDigestStore {
	readonly reserve: (
		requestId: string,
		digest: string,
	) => Effect.Effect<
		| { readonly kind: "acquired" }
		| { readonly kind: "existing"; readonly record: RequestDigestRecord }
		| { readonly kind: "conflict" },
		SignInError
	>;
	readonly settle: (
		requestId: string,
		digest: string,
		outcome: {
			readonly status: "settled" | "failed";
			readonly attemptId?: SignInAttemptId;
			readonly errorCode?: SignInError["code"];
		},
	) => Effect.Effect<void, SignInError>;
}

interface SignInServiceOptions {
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly issuer?: string;
	readonly agentName?: string;
	readonly hostThumbprint?: string;
	readonly http?: HttpTransport;
	readonly discovery?: OidcDiscoveryDocument;
	readonly idTokenVerifier?: IdTokenVerifier;
	readonly jwks?: JSONWebKeySet;
	readonly callbackListenerFactory?: CallbackListenerFactory;
	readonly digestStore?: RequestDigestStore;
	readonly sessionStore?: ProtectedSessionStoreService;
	readonly attemptLifetimeMs?: number;
	readonly clockToleranceSeconds?: number;
	readonly onEvent?: (event: SignInEvent) => Effect.Effect<void>;
	readonly nextAttemptId?: () => SignInAttemptId;
	readonly nextSessionRef?: () => SessionId;
}

interface SignInServiceInterface {
	readonly start: (input: SignInStartInput) => Effect.Effect<SignInStartResult, SignInError>;
	readonly complete: (
		attemptId: SignInAttemptId,
		callbackUrl: string,
		requestId?: RequestId,
	) => Effect.Effect<
		SignInCompletionResult | { readonly retried: true; readonly authUrl: string },
		SignInError
	>;
	readonly cancel: (
		attemptId: SignInAttemptId,
		requestId?: RequestId,
	) => Effect.Effect<PublicSignInAttempt, SignInError>;
	readonly interrupt: (slot: string) => Effect.Effect<void>;
	readonly getAttempt: (attemptId: SignInAttemptId) => Effect.Effect<PublicSignInAttempt>;
	readonly getDiscovery: () => Effect.Effect<OidcDiscoveryDocument, SignInError>;
}

export { assertNoAmbientApiKey, hasAmbientApiKey };

function callbackUriForPort(port: number, host: string = OPENAI_CALLBACK_HOST): string {
	if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
		throw new SignInError({
			code: "invalid_callback",
			message: `Invalid loopback callback port: ${String(port)}`,
		});
	}
	if (host !== "127.0.0.1" && host !== "localhost") {
		throw new SignInError({
			code: "invalid_callback",
			message: `Loopback callback host must be 127.0.0.1 or localhost, received ${host}`,
		});
	}
	return `http://${host}:${port}${OPENAI_CALLBACK_PATH}`;
}

function generateOAuthState(): string {
	return base64UrlEncode(randomBytes(32));
}

function generateOAuthNonce(): string {
	return base64UrlEncode(randomBytes(32));
}

export function computePkceChallenge(codeVerifier: string): string {
	return base64UrlEncode(sha256(TEXT_ENCODER.encode(codeVerifier)));
}

function generatePkcePair(): PkcePair {
	const codeVerifier = base64UrlEncode(randomBytes(32));
	const codeChallenge = computePkceChallenge(codeVerifier);
	return {
		codeVerifier,
		codeChallenge,
		codeChallengeMethod: "S256",
	};
}

export function deriveProfileId(
	clientId: string,
	subject: string,
	issuer: string = OPENAI_ISSUER,
): InferenceProfileId {
	if (
		!VALID_CLIENT_ID_PATTERN.test(clientId) ||
		clientId === OPENAI_FIRST_CLIENT_ID ||
		subject.length === 0 ||
		/[\r\n]/u.test(subject)
	) {
		throw new SignInError({
			code: "invalid_token",
			message: "Cannot derive profile ID from invalid clientId or subject",
		});
	}
	const digest = sha256(
		TEXT_ENCODER.encode(`hudson.profile.v1\n${issuer}\n${clientId}\n${subject}`),
	);
	return `prof_${base32Encode(digest).slice(0, 26)}` as InferenceProfileId;
}

function buildAuthorizationUrl(params: AuthorizationUrlParams): string {
	let url: URL;
	try {
		url = new URL(params.authorizationEndpoint);
	} catch {
		throw new SignInError({
			code: "discovery_failed",
			message: "Invalid OIDC authorization endpoint URL",
		});
	}
	const query = new URLSearchParams();
	query.set("client_id", params.clientId);
	if (params.mode === "first" && params.agentName) {
		query.set("agent_name_hint", params.agentName);
	}
	if (params.hostThumbprint) {
		query.set("ext_agent_host_id", params.hostThumbprint);
	}
	if (params.loginHint) {
		query.set("login_hint", params.loginHint);
	}
	if (params.mode === "reconsent") {
		query.set("prompt", "consent");
	}
	query.set("response_type", "code");
	query.set("redirect_uri", params.redirectUri);
	query.set("scope", params.scope ?? OPENAI_SIWC_SCOPE);
	query.set("resource", params.resource ?? OPENAI_API_RESOURCE);
	query.set("state", params.state);
	query.set("nonce", params.nonce);
	query.set("code_challenge", params.codeChallenge);
	query.set("code_challenge_method", "S256");
	url.search = query.toString();
	return url.href;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSameOriginEndpoint(
	value: unknown,
	expectedIssuer: string,
	fieldName: string,
): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new SignInError({
			code: "discovery_failed",
			message: `OIDC discovery field ${fieldName} must be a non-empty URL string`,
		});
	}
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new SignInError({
			code: "discovery_failed",
			message: `OIDC discovery field ${fieldName} is not a valid URL`,
		});
	}
	const expectedOrigin = new URL(expectedIssuer).origin;
	if (
		parsed.origin !== expectedOrigin ||
		parsed.username.length > 0 ||
		parsed.password.length > 0 ||
		parsed.hash.length > 0
	) {
		throw new SignInError({
			code: "discovery_failed",
			message: `OIDC discovery field ${fieldName} violates strict issuer origin pinning`,
		});
	}
	return parsed.href;
}

function validateOidcDiscovery(
	doc: unknown,
	expectedIssuer: string = OPENAI_ISSUER,
): Effect.Effect<OidcDiscoveryDocument, SignInError> {
	return Effect.try({
		try: () => {
			if (!isPlainObject(doc) || doc.issuer !== expectedIssuer) {
				throw new SignInError({
					code: "discovery_failed",
					message: `OIDC discovery issuer mismatch; expected ${expectedIssuer}`,
				});
			}
			for (const [key, value] of Object.entries(doc)) {
				if (key.endsWith("_endpoint") || key === "jwks_uri") {
					validateSameOriginEndpoint(value, expectedIssuer, key);
				}
			}
			return {
				issuer: expectedIssuer,
				authorizationEndpoint: validateSameOriginEndpoint(
					doc.authorization_endpoint,
					expectedIssuer,
					"authorization_endpoint",
				),
				tokenEndpoint: validateSameOriginEndpoint(
					doc.token_endpoint,
					expectedIssuer,
					"token_endpoint",
				),
				revocationEndpoint: validateSameOriginEndpoint(
					doc.revocation_endpoint,
					expectedIssuer,
					"revocation_endpoint",
				),
				jwksUri: validateSameOriginEndpoint(doc.jwks_uri, expectedIssuer, "jwks_uri"),
			};
		},
		catch: (error) =>
			error instanceof SignInError
				? error
				: new SignInError({
						code: "discovery_failed",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export function toHttpEffect(
	http: HttpTransport,
	url: string,
	init: RequestInit | undefined,
	failureCode: SignInError["code"],
): Effect.Effect<Response, SignInError> {
	return Effect.suspend(() => {
		const res = http(url, init);
		if (Effect.isEffect(res)) return res;
		return Effect.tryPromise({
			try: () => res,
			catch: (error) =>
				error instanceof SignInError
					? error
					: new SignInError({
							code: failureCode,
							message: `HTTP request failed: ${error instanceof Error ? error.message : String(error)}`,
						}),
		});
	});
}

export const defaultBunHttpTransport: HttpTransport = (url, init) => fetch(url, init);

export function fetchOidcDiscovery(
	http: HttpTransport,
	options?: { readonly issuer?: string },
): Effect.Effect<OidcDiscoveryDocument, SignInError> {
	const issuer = options?.issuer ?? OPENAI_ISSUER;
	return Effect.gen(function* () {
		const response = yield* toHttpEffect(
			http,
			`${issuer}${OPENAI_DISCOVERY_PATH}`,
			{ method: "GET", redirect: "error", headers: { Accept: "application/json" } },
			"discovery_failed",
		);
		if (!response.ok) {
			return yield* Effect.fail(
				new SignInError({
					code: "discovery_failed",
					message: `OIDC discovery returned HTTP ${response.status}`,
				}),
			);
		}
		const body = yield* Effect.tryPromise({
			try: () => response.json(),
			catch: () =>
				new SignInError({
					code: "discovery_failed",
					message: "OIDC discovery returned malformed JSON",
				}),
		});
		return yield* validateOidcDiscovery(body, issuer);
	});
}

function isAllowedLoopbackHostHeader(hostHeader: string | null, port: number): boolean {
	if (hostHeader === null) return false;
	return hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`;
}

function normalizeCallbackRawUrl(raw: string): string {
	if (raw.startsWith("127.0.0.1:") || raw.startsWith("localhost:")) {
		return `http://${raw}`;
	}
	return raw;
}

function parseCallbackUrlInternal(
	raw: string,
	expectedRedirectUri: string,
	expectedState?: string,
): URL {
	const normalized = normalizeCallbackRawUrl(raw);
	let url: URL;
	let expected: URL;
	try {
		url = new URL(normalized);
		expected = new URL(expectedRedirectUri);
	} catch {
		throw new SignInError({
			code: "invalid_callback",
			message: "Malformed OAuth callback URL",
		});
	}
	const allowedHost =
		(url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
		url.port === expected.port &&
		url.protocol === "http:";
	const exactPath = url.pathname === OPENAI_CALLBACK_PATH && url.pathname === expected.pathname;
	const exactPrefix =
		normalized === `${url.origin}${url.pathname}` ||
		normalized.startsWith(`${url.origin}${url.pathname}?`);
	if (
		!allowedHost ||
		!exactPath ||
		!exactPrefix ||
		url.username.length > 0 ||
		url.password.length > 0 ||
		url.hash.length > 0
	) {
		throw new SignInError({
			code: "invalid_callback",
			message: "OAuth callback URL failed host or path validation",
		});
	}
	const states = url.searchParams.getAll("state");
	if (states.length !== 1) {
		throw new SignInError({
			code: "invalid_state",
			message: "OAuth callback must contain exactly one state parameter",
		});
	}
	const actualState = states[0] ?? "";
	if (expectedState !== undefined) {
		// invariant(02-agent-runner-inference-and-harnesses §Sign in): compare OAuth state parameter in constant time to prevent CSRF timing side channels.
		if (!constantTimeEqual(TEXT_ENCODER.encode(actualState), TEXT_ENCODER.encode(expectedState))) {
			throw new SignInError({
				code: "invalid_state",
				message: "OAuth callback state mismatch",
			});
		}
	}
	for (const field of ["code", "client_id", "error"]) {
		if (url.searchParams.getAll(field).length > 1) {
			throw new SignInError({
				code: "invalid_callback",
				message: `Duplicate OAuth callback parameter: ${field}`,
			});
		}
	}
	return url;
}

export function readCallback(
	rawUrl: string,
	expectedRedirectUri: string,
	expectedState: string,
): Effect.Effect<ParsedCallbackParams, SignInError> {
	return Effect.try({
		try: () => {
			const url = parseCallbackUrlInternal(rawUrl, expectedRedirectUri, expectedState);
			return {
				code: url.searchParams.get("code"),
				clientId: url.searchParams.get("client_id"),
				error: url.searchParams.get("error"),
				state: url.searchParams.get("state") ?? "",
			};
		},
		catch: (error) =>
			error instanceof SignInError
				? error
				: new SignInError({
						code: "invalid_callback",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

export function readForwardedCallback(
	rawUrl: string,
	expectedRedirectUri: string,
): Effect.Effect<string, SignInError> {
	return Effect.try({
		try: () => {
			const url = parseCallbackUrlInternal(rawUrl, expectedRedirectUri);
			const forwarded = new URL(expectedRedirectUri);
			for (const key of ["state", "code", "client_id", "error"]) {
				const value = url.searchParams.get(key);
				if (value !== null) forwarded.searchParams.set(key, value);
			}
			return forwarded.href;
		},
		catch: (error) =>
			error instanceof SignInError
				? error
				: new SignInError({
						code: "invalid_callback",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

function callbackCompletionResponse(status = 200): Response {
	return new Response(
		status === 200
			? `<!doctype html><meta charset=utf-8><title>Hudson sign-in</title><p>Return to Hudson to see the result.</p><script>${COMPLETION_SCRIPT}</script>`
			: null,
		{ status, headers: COMPLETION_HEADERS },
	);
}

export const bunCallbackListenerFactory: CallbackListenerFactory = {
	listen: ({ onCallback, avoidPorts = [], port: requestedPort = 0 }) =>
		Effect.try({
			try: () => {
				const avoided = new Set(avoidPorts);
				for (let attempt = 0; attempt <= avoided.size; attempt++) {
					let inFlight = 0;
					let stopped = false;
					let stopPromise: Promise<void> | undefined;
					const server = Bun.serve({
						hostname: OPENAI_CALLBACK_HOST,
						port: requestedPort,
						idleTimeout: 10,
						async fetch(req, listener) {
							if (stopped) {
								return callbackCompletionResponse(404);
							}
							inFlight += 1;
							try {
								listener.timeout(req, 15);
								const boundPort = listener.port ?? 0;
								if (
									req.method !== "GET" ||
									!isAllowedLoopbackHostHeader(req.headers.get("host"), boundPort)
								) {
									return callbackCompletionResponse(404);
								}
								let pathname: string;
								try {
									pathname = new URL(req.url).pathname;
								} catch {
									return callbackCompletionResponse(400);
								}
								if (pathname !== OPENAI_CALLBACK_PATH) {
									return callbackCompletionResponse(404);
								}
								const outcome = await Effect.runPromise(Effect.result(onCallback(req.url)));
								if (outcome._tag === "Success") {
									return callbackCompletionResponse(200);
								}
								return callbackCompletionResponse(
									outcome.failure.code === "invalid_callback" ? 404 : 400,
								);
							} finally {
								inFlight -= 1;
							}
						},
					});
					const boundPort = server.port;
					if (!boundPort) {
						void server.stop(true);
						throw new SignInError({
							code: "invalid_callback",
							message: "Loopback callback listener failed to bind port",
						});
					}
					if (!avoided.has(boundPort)) {
						const initiateStop = (): Promise<void> => {
							if (!stopPromise) {
								stopped = true;
								stopPromise = Promise.resolve(server.stop(false)).catch(() => undefined);
							}
							return stopPromise;
						};
						return {
							port: boundPort,
							redirectUri: callbackUriForPort(boundPort),
							close: () =>
								Effect.promise(async () => {
									const pending = initiateStop();
									if (inFlight === 0) {
										await pending;
									}
								}),
						};
					}
					void server.stop(true);
				}
				throw new SignInError({
					code: "invalid_callback",
					message: "No available loopback callback port",
				});
			},
			catch: (error) =>
				error instanceof SignInError
					? error
					: new SignInError({
							code: "invalid_callback",
							message: error instanceof Error ? error.message : String(error),
						}),
		}),
};

function acquireLoopbackCallbackServer(
	onCallback: (rawUrl: string) => Effect.Effect<void, SignInError>,
	options?: {
		readonly factory?: CallbackListenerFactory;
		readonly avoidPorts?: readonly number[];
		readonly port?: number;
	},
): Effect.Effect<LoopbackCallbackServerHandle, SignInError, Scope.Scope> {
	const factory = options?.factory ?? bunCallbackListenerFactory;
	return Effect.acquireRelease(
		factory.listen({
			onCallback,
			...(options?.avoidPorts !== undefined ? { avoidPorts: options.avoidPorts } : {}),
			...(options?.port !== undefined ? { port: options.port } : {}),
		}),
		(handle) => handle.close(),
	);
}

function parseEarliestRefreshAt(value: unknown): {
	readonly ms: number | null;
	readonly kind: "absent" | "seconds" | "date" | "invalid";
} {
	if (value === undefined || value === null) {
		return { ms: null, kind: "absent" };
	}
	if (typeof value === "number") {
		const ms = Math.trunc(value * 1000);
		return Number.isSafeInteger(ms) && ms >= 0
			? { ms, kind: "seconds" }
			: { ms: null, kind: "invalid" };
	}
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isSafeInteger(parsed) && parsed >= 0
			? { ms: parsed, kind: "date" }
			: { ms: null, kind: "invalid" };
	}
	return { ms: null, kind: "invalid" };
}

export function parseOAuthErrorCode(body: unknown): string {
	if (isPlainObject(body)) {
		if (typeof body.error === "string" && body.error.length > 0) return body.error;
		if (isPlainObject(body.error) && typeof body.error.code === "string") return body.error.code;
		if (typeof body.code === "string" && body.code.length > 0) return body.code;
	}
	return "exchange_failed";
}

function parseTokenEndpointResponse(
	status: number,
	rawText: string,
	dateHeader: string | null,
	grantType: "authorization_code" | "refresh_token",
):
	| { readonly ok: true; readonly result: TokenEndpointResult }
	| { readonly ok: false; readonly status: number; readonly errorCode: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		parsed = rawText;
	}
	if (status < 200 || status >= 300) {
		return { ok: false, status, errorCode: parseOAuthErrorCode(parsed) };
	}
	if (
		!isPlainObject(parsed) ||
		typeof parsed.token_type !== "string" ||
		parsed.token_type.toLowerCase() !== "bearer" ||
		typeof parsed.expires_in !== "number" ||
		!Number.isFinite(parsed.expires_in) ||
		parsed.expires_in <= 0 ||
		(grantType === "authorization_code" && typeof parsed.scope !== "string") ||
		(parsed.scope !== undefined && typeof parsed.scope !== "string")
	) {
		return { ok: false, status, errorCode: "invalid_token_response" };
	}
	const scope = typeof parsed.scope === "string" ? parsed.scope : undefined;
	const scopes = scope?.split(/\s+/u).filter(Boolean);
	const accessToken =
		typeof parsed.access_token === "string" && parsed.access_token.length > 0
			? parsed.access_token
			: null;
	const refreshToken =
		typeof parsed.refresh_token === "string" && parsed.refresh_token.length > 0
			? parsed.refresh_token
			: null;
	if (
		(accessToken !== null && !isSubscriptionToken(accessToken)) ||
		(refreshToken !== null && !isSubscriptionToken(refreshToken)) ||
		(scopes?.includes(OPENAI_PLAN_SCOPE) && !accessToken) ||
		(scopes?.includes("offline_access") && !refreshToken) ||
		(grantType === "refresh_token" && !refreshToken)
	) {
		return { ok: false, status, errorCode: "invalid_token_response" };
	}
	const earliest = parseEarliestRefreshAt(parsed.earliest_refresh_at);
	const parsedDate = dateHeader ? Date.parse(dateHeader) : Number.NaN;
	return {
		ok: true,
		result: {
			accessToken,
			refreshToken,
			expiresInSeconds: parsed.expires_in,
			...(scope !== undefined ? { scope } : {}),
			earliestRefreshAtMs: earliest.ms,
			earliestRefreshKind: earliest.kind,
			...(typeof parsed.id_token === "string" && parsed.id_token.length > 0
				? { idToken: parsed.id_token }
				: {}),
			...(Number.isFinite(parsedDate) ? { serverDateMs: parsedDate } : {}),
		},
	};
}

function exchangeAuthorizationCode(
	http: HttpTransport,
	tokenEndpoint: string,
	params: {
		readonly clientId: string;
		readonly code: string;
		readonly codeVerifier: string;
		readonly redirectUri: string;
		readonly resource?: string;
	},
): Effect.Effect<TokenEndpointResult, SignInError> {
	return Effect.gen(function* () {
		const form = new URLSearchParams({
			client_id: params.clientId,
			resource: params.resource ?? OPENAI_API_RESOURCE,
			grant_type: "authorization_code",
			code: params.code,
			code_verifier: params.codeVerifier,
			redirect_uri: params.redirectUri,
		});
		const response = yield* toHttpEffect(
			http,
			tokenEndpoint,
			{
				method: "POST",
				body: form,
				headers: { Accept: "application/json" },
				redirect: "error",
			},
			"exchange_failed",
		);
		const rawText = yield* Effect.tryPromise({
			try: () => response.text(),
			catch: () =>
				new SignInError({
					code: "exchange_failed",
					message: "Failed to read token endpoint response body",
				}),
		});
		const outcome = parseTokenEndpointResponse(
			response.status,
			rawText,
			response.headers.get("date"),
			"authorization_code",
		);
		if (!outcome.ok) {
			return yield* Effect.fail(
				new SignInError({
					code: outcome.errorCode === "invalid_grant" ? "invalid_grant" : "exchange_failed",
					message: `Token exchange failed (${outcome.status}): ${outcome.errorCode}`,
				}),
			);
		}
		return outcome.result;
	});
}

interface RefreshEndpointError {
	readonly status: number;
	readonly errorCode: string;
	readonly message: string;
}

export function requestRefreshTokens(
	http: HttpTransport,
	tokenEndpoint: string,
	params: {
		readonly clientId: string;
		readonly refreshToken: string;
		readonly resource?: string;
	},
): Effect.Effect<TokenEndpointResult, RefreshEndpointError> {
	return Effect.gen(function* () {
		const form = new URLSearchParams({
			client_id: params.clientId,
			resource: params.resource ?? OPENAI_API_RESOURCE,
			grant_type: "refresh_token",
			refresh_token: params.refreshToken,
		});
		const response = yield* toHttpEffect(
			http,
			tokenEndpoint,
			{
				method: "POST",
				body: form,
				headers: { Accept: "application/json" },
				redirect: "error",
			},
			"exchange_failed",
		).pipe(
			Effect.mapError((error) => ({
				status: 0,
				errorCode: "network_error",
				message: error.message,
			})),
		);
		const rawText = yield* Effect.tryPromise({
			try: () => response.text(),
			catch: () => ({
				status: response.status,
				errorCode: "network_error",
				message: "Failed to read refresh endpoint response body",
			}),
		});
		const outcome = parseTokenEndpointResponse(
			response.status,
			rawText,
			response.headers.get("date"),
			"refresh_token",
		);
		if (!outcome.ok) {
			return yield* Effect.fail({
				status: outcome.status,
				errorCode: outcome.errorCode,
				message: `Token refresh failed (${outcome.status}): ${outcome.errorCode}`,
			});
		}
		return outcome.result;
	});
}

export function makeJoseIdTokenVerifier(options: {
	readonly issuer?: string;
	readonly jwks?: JSONWebKeySet;
	readonly jwksUri?: string;
	readonly http?: HttpTransport;
	readonly clockToleranceSeconds?: number;
	readonly algorithms?: readonly string[];
}): IdTokenVerifier {
	const issuer = options.issuer ?? OPENAI_ISSUER;
	const defaultClockTolerance =
		options.clockToleranceSeconds ?? SIGNIN_CLOCK_SKEW_TOLERANCE_SECONDS;
	const defaultAlgorithms = options.algorithms ?? ["RS256"];
	let cachedKeySet:
		| { readonly loadedAtMs: number; readonly resolver: ReturnType<typeof createLocalJWKSet> }
		| undefined = options.jwks
		? { loadedAtMs: Number.POSITIVE_INFINITY, resolver: createLocalJWKSet(options.jwks) }
		: undefined;

	const loadKeySet = (
		nowMs: number,
		forceReload: boolean,
	): Effect.Effect<ReturnType<typeof createLocalJWKSet>, SignInError> =>
		Effect.gen(function* () {
			if (
				!forceReload &&
				cachedKeySet !== undefined &&
				(cachedKeySet.loadedAtMs === Number.POSITIVE_INFINITY ||
					nowMs - cachedKeySet.loadedAtMs < SIGNIN_JWKS_CACHE_MS)
			) {
				return cachedKeySet.resolver;
			}
			if (options.jwks) {
				const resolver = createLocalJWKSet(options.jwks);
				cachedKeySet = { loadedAtMs: Number.POSITIVE_INFINITY, resolver };
				return resolver;
			}
			if (!options.jwksUri || !options.http) {
				return yield* Effect.fail(
					new SignInError({
						code: "invalid_token",
						message: "No JWKS or jwksUri configured for ID token verification",
					}),
				);
			}
			const response = yield* toHttpEffect(
				options.http,
				options.jwksUri,
				{ method: "GET", redirect: "error", headers: { Accept: "application/json" } },
				"discovery_failed",
			);
			if (!response.ok) {
				return yield* Effect.fail(
					new SignInError({
						code: "discovery_failed",
						message: `JWKS fetch failed with HTTP ${response.status}`,
					}),
				);
			}
			const doc = yield* Effect.tryPromise({
				try: () => response.json(),
				catch: () =>
					new SignInError({
						code: "discovery_failed",
						message: "Malformed JWKS JSON response",
					}),
			});
			if (
				!isPlainObject(doc) ||
				!Array.isArray(doc.keys) ||
				!doc.keys.every((key) => isPlainObject(key) && typeof key.kty === "string")
			) {
				return yield* Effect.fail(
					new SignInError({
						code: "discovery_failed",
						message: "JWKS payload missing valid keys array",
					}),
				);
			}
			const resolver = createLocalJWKSet({ keys: doc.keys });
			cachedKeySet = { loadedAtMs: nowMs, resolver };
			return resolver;
		});

	return (idToken, expected) =>
		Effect.gen(function* () {
			const expectedIssuer = expected.issuer ?? issuer;
			const algorithms = expected.algorithms ?? defaultAlgorithms;
			const toleranceSec = expected.clockToleranceSeconds ?? defaultClockTolerance;
			const header = yield* Effect.try({
				try: () => decodeProtectedHeader(idToken),
				catch: () =>
					new SignInError({
						code: "invalid_token",
						message: "ID token has malformed protected header",
					}),
			});
			if (
				typeof header.alg !== "string" ||
				!algorithms.includes(header.alg) ||
				typeof header.kid !== "string" ||
				header.kid.length === 0
			) {
				return yield* Effect.fail(
					new SignInError({
						code: "invalid_token",
						message: "ID token header rejected: unexpected alg or missing kid",
					}),
				);
			}
			const verifyWithResolver = (resolver: ReturnType<typeof createLocalJWKSet>) =>
				Effect.tryPromise({
					// @guard:inference-id-token
					try: () =>
						jwtVerify(idToken, resolver, {
							algorithms: [...algorithms],
							issuer: expectedIssuer,
							audience: expected.clientId,
							requiredClaims: ["iss", "aud", "exp", "iat", "sub"],
							clockTolerance: toleranceSec,
							currentDate: new Date(expected.nowMs),
						}),
					catch: (error) => error,
				});

			const initialResolver = yield* loadKeySet(expected.nowMs, false);
			let verifiedOutcome = yield* Effect.result(verifyWithResolver(initialResolver));
			if (
				verifiedOutcome._tag === "Failure" &&
				verifiedOutcome.failure instanceof joseErrors.JWKSNoMatchingKey &&
				options.jwksUri !== undefined &&
				options.http !== undefined
			) {
				const reloaded = yield* loadKeySet(expected.nowMs, true);
				verifiedOutcome = yield* Effect.result(verifyWithResolver(reloaded));
			}
			if (verifiedOutcome._tag === "Failure") {
				const cause = verifiedOutcome.failure;
				const timeClaim =
					(cause instanceof joseErrors.JWTClaimValidationFailed &&
						(cause.claim === "iat" || cause.claim === "exp")) ||
					cause instanceof joseErrors.JWTExpired;
				const clockSkew =
					timeClaim &&
					expected.serverDateMs !== undefined &&
					Math.abs(expected.serverDateMs - expected.nowMs) > SIGNIN_CLOCK_SKEW_DIAGNOSTIC_MS;
				return yield* Effect.fail(
					new SignInError({
						code: "invalid_token",
						message: clockSkew
							? "ID token time validation failed (clock_skew_suspected)"
							: `ID token verification failed: ${cause instanceof Error ? cause.message : String(cause)}`,
					}),
				);
			}
			const { payload } = verifiedOutcome.success;
			if (
				typeof payload.iat !== "number" ||
				payload.iat * 1000 > expected.nowMs + toleranceSec * 1000
			) {
				return yield* Effect.fail(
					new SignInError({
						code: "invalid_token",
						message: "ID token iat claim is in the future beyond clock tolerance",
					}),
				);
			}
			if (
				typeof payload.sub !== "string" ||
				payload.sub.length === 0 ||
				typeof payload.exp !== "number" ||
				("azp" in payload && payload.azp !== expected.clientId) ||
				("sid" in payload && (typeof payload.sid !== "string" || payload.sid.length === 0)) ||
				(expected.nonce !== undefined && payload.nonce !== expected.nonce)
			) {
				return yield* Effect.fail(
					new SignInError({
						code: "invalid_token",
						message: "ID token claims validation failed",
					}),
				);
			}
			if (expected.subject !== undefined && payload.sub !== expected.subject) {
				return yield* Effect.fail(
					new SignInError({
						code: "invalid_token",
						message: "ID token subject does not match expected account subject",
					}),
				);
			}
			const email =
				payload.email_verified === true &&
				typeof payload.email === "string" &&
				payload.email.length > 0
					? payload.email
					: undefined;
			const displayName =
				typeof payload.name === "string" && payload.name.length > 0 ? payload.name : undefined;
			return {
				subject: payload.sub,
				...(email !== undefined ? { email } : {}),
				...(displayName !== undefined ? { displayName } : {}),
				issuer: expectedIssuer,
				audience: expected.clientId,
				issuedAtMs: payload.iat * 1000,
				expiresAtMs: payload.exp * 1000,
			};
		});
}

function makeInMemoryRequestDigestStore(): RequestDigestStore {
	const records = new Map<string, RequestDigestRecord>();
	return {
		reserve: (requestId, digest) =>
			Effect.sync(() => {
				const existing = records.get(requestId);
				if (!existing) {
					records.set(requestId, { requestId, digest, status: "pending" });
					return { kind: "acquired" as const };
				}
				if (existing.digest !== digest) {
					return { kind: "conflict" as const };
				}
				return { kind: "existing" as const, record: existing };
			}),
		settle: (requestId, digest, outcome) =>
			Effect.sync(() => {
				const existing = records.get(requestId);
				if (existing && existing.digest !== digest) return;
				records.set(requestId, {
					requestId,
					digest,
					status: outcome.status,
					...(outcome.attemptId !== undefined ? { attemptId: outcome.attemptId } : {}),
					...(outcome.errorCode !== undefined ? { errorCode: outcome.errorCode } : {}),
				});
			}),
	};
}

interface InternalSignInAttempt {
	readonly id: SignInAttemptId;
	readonly slot: string;
	readonly surface: SignInClientSurface;
	mode: SignInMode;
	clientId: string;
	readonly expectedProfileId?: InferenceProfileId;
	readonly expectedSubject?: string;
	readonly loginHint?: string;
	readonly label?: string;
	readonly redirectUri: string;
	readonly port?: number;
	readonly expiresAtMs: number;
	state: string;
	nonce: string;
	codeVerifier: string;
	retried: boolean;
	phase: SignInAttemptPhase;
	profileId?: InferenceProfileId;
	errorCode?: SignInError["code"];
	listenerScope?: Scope.Closeable | undefined;
	expiryFiber?: Fiber.Fiber<void, never> | undefined;
	authUrl: string;
}

function projectPublicAttempt(attempt: InternalSignInAttempt): PublicSignInAttempt {
	// invariant(02-agent-runner-inference-and-harnesses §Sign in): public attempt projection must never contain state, nonce, PKCE verifier, tokens, or JWTs.
	return {
		attemptId: attempt.id,
		phase: attempt.phase,
		expiresAtMs: attempt.expiresAtMs,
		...(attempt.profileId !== undefined ? { profileId: attempt.profileId } : {}),
		...(attempt.errorCode !== undefined ? { errorCode: attempt.errorCode } : {}),
	};
}

export function makeSignInService(
	options: SignInServiceOptions = {},
): Effect.Effect<SignInServiceInterface, InferenceConfigError, Scope.Scope> {
	return Effect.gen(function* () {
		yield* assertNoAmbientApiKey(options.env);
		const clock = yield* Clock.Clock;
		const serviceScope = yield* Effect.scope;
		const issuer = options.issuer ?? OPENAI_ISSUER;
		const http = options.http ?? defaultBunHttpTransport;
		const digestStore = options.digestStore ?? makeInMemoryRequestDigestStore();
		const attemptLifetimeMs = options.attemptLifetimeMs ?? SIGNIN_ATTEMPT_LIFETIME_MS;
		const callbackFactory = options.callbackListenerFactory ?? bunCallbackListenerFactory;

		let cachedDiscovery: OidcDiscoveryDocument | undefined = options.discovery;
		const discoverySemaphore = Semaphore.makeUnsafe(1);
		const slotSemaphores = new Map<string, Semaphore.Semaphore>();
		const attempts = new Map<SignInAttemptId, InternalSignInAttempt>();
		const activeBySlot = new Map<string, InternalSignInAttempt>();
		let idSeq = 0;

		const nextAttemptId = (): SignInAttemptId => {
			if (options.nextAttemptId) return options.nextAttemptId();
			const suffix = base32Encode(randomBytes(16)).toUpperCase().slice(0, 25);
			return `att_0${suffix}` as SignInAttemptId;
		};

		const nextSessionRef = (): SessionId => {
			if (options.nextSessionRef) return options.nextSessionRef();
			const suffix = base32Encode(randomBytes(16)).toUpperCase().slice(0, 25);
			return `ses_0${suffix}` as SessionId;
		};

		const semaphoreForSlot = (slot: string): Semaphore.Semaphore => {
			let sem = slotSemaphores.get(slot);
			if (!sem) {
				sem = Semaphore.makeUnsafe(1);
				slotSemaphores.set(slot, sem);
			}
			return sem;
		};

		const emitEvent = (event: SignInEvent): Effect.Effect<void> =>
			options.onEvent ? options.onEvent(event) : Effect.void;

		const getDiscovery: SignInServiceInterface["getDiscovery"] = () =>
			discoverySemaphore.withPermit(
				Effect.gen(function* () {
					if (cachedDiscovery) return cachedDiscovery;
					const doc = yield* fetchOidcDiscovery(http, { issuer });
					cachedDiscovery = doc;
					return doc;
				}),
			);

		let resolvedVerifier: IdTokenVerifier | undefined = options.idTokenVerifier;
		const getVerifier = (doc: OidcDiscoveryDocument): IdTokenVerifier => {
			if (!resolvedVerifier) {
				resolvedVerifier = makeJoseIdTokenVerifier({
					issuer: doc.issuer,
					...(options.jwks !== undefined ? { jwks: options.jwks } : {}),
					jwksUri: doc.jwksUri,
					http,
					...(options.clockToleranceSeconds !== undefined
						? { clockToleranceSeconds: options.clockToleranceSeconds }
						: {}),
				});
			}
			return resolvedVerifier;
		};

		const releaseAttemptResources = (
			attempt: InternalSignInAttempt,
			deferListenerClose = false,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				const listenerScope = attempt.listenerScope;
				attempt.listenerScope = undefined;
				if (listenerScope) {
					if (deferListenerClose) {
						yield* Effect.forkDetach(Scope.close(listenerScope, Exit.void));
					} else {
						yield* Scope.close(listenerScope, Exit.void);
					}
				}
				const expiryFiber = attempt.expiryFiber;
				attempt.expiryFiber = undefined;
				if (expiryFiber && expiryFiber !== Fiber.getCurrent()) {
					yield* Fiber.interrupt(expiryFiber);
				}
			});

		const transitionTerminal = (
			attempt: InternalSignInAttempt,
			phase: Exclude<SignInAttemptPhase, "pending" | "exchanging">,
			errorCode?: SignInError["code"],
			profileId?: InferenceProfileId,
			deferListenerClose = false,
		): Effect.Effect<void> =>
			Effect.gen(function* () {
				attempt.phase = phase;
				if (errorCode !== undefined) attempt.errorCode = errorCode;
				if (profileId !== undefined) attempt.profileId = profileId;
				if (activeBySlot.get(attempt.slot) === attempt) {
					activeBySlot.delete(attempt.slot);
				}
				yield* releaseAttemptResources(attempt, deferListenerClose);
				if (phase !== "completed" && errorCode !== undefined) {
					yield* emitEvent({ type: "failed", attemptId: attempt.id, code: errorCode });
				}
			});

		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				for (const attempt of attempts.values()) {
					if (attempt.phase === "pending" || attempt.phase === "exchanging") {
						yield* transitionTerminal(attempt, "interrupted", "interrupted");
					} else {
						yield* releaseAttemptResources(attempt);
					}
				}
			}),
		);

		const runCompletion = (
			attempt: InternalSignInAttempt,
			rawCallbackUrl: string,
			fromCallback = false,
		): Effect.Effect<
			SignInCompletionResult | { readonly retried: true; readonly authUrl: string },
			SignInError
		> =>
			Effect.gen(function* () {
				const nowMs = clock.currentTimeMillisUnsafe();
				if (attempt.phase !== "pending") {
					return yield* Effect.fail(
						new SignInError({
							code:
								attempt.phase === "expired"
									? "expired"
									: attempt.phase === "cancelled"
										? "cancelled"
										: attempt.phase === "interrupted"
											? "interrupted"
											: "attempt_busy",
							message: `Sign-in attempt ${attempt.id} is not pending (current phase: ${attempt.phase})`,
						}),
					);
				}
				if (nowMs >= attempt.expiresAtMs) {
					yield* transitionTerminal(attempt, "expired", "expired", undefined, fromCallback);
					return yield* Effect.fail(
						new SignInError({
							code: "expired",
							message: `Sign-in attempt ${attempt.id} has expired`,
						}),
					);
				}
				const parsed = yield* readCallback(rawCallbackUrl, attempt.redirectUri, attempt.state);
				attempt.phase = "exchanging";

				if (parsed.error !== null) {
					const code = VALID_ERROR_CODE_PATTERN.test(parsed.error)
						? parsed.error
						: "authorization_failed";
					yield* transitionTerminal(attempt, "failed", "exchange_failed", undefined, fromCallback);
					return yield* Effect.fail(
						new SignInError({
							code: "exchange_failed",
							message: `Authorization server returned error: ${code}`,
						}),
					);
				}
				if (attempt.mode === "first") {
					if (
						!parsed.clientId ||
						!VALID_CLIENT_ID_PATTERN.test(parsed.clientId) ||
						parsed.clientId === OPENAI_FIRST_CLIENT_ID
					) {
						yield* transitionTerminal(
							attempt,
							"failed",
							"invalid_callback",
							undefined,
							fromCallback,
						);
						return yield* Effect.fail(
							new SignInError({
								code: "invalid_callback",
								message: "First registration callback missing valid dynamic client_id",
							}),
						);
					}
					attempt.clientId = parsed.clientId;
				} else if (parsed.clientId !== null && parsed.clientId !== attempt.clientId) {
					yield* transitionTerminal(attempt, "failed", "invalid_callback", undefined, fromCallback);
					return yield* Effect.fail(
						new SignInError({
							code: "invalid_callback",
							message: "Callback client_id does not match expected client",
						}),
					);
				}
				if (!parsed.code) {
					yield* transitionTerminal(attempt, "failed", "invalid_callback", undefined, fromCallback);
					return yield* Effect.fail(
						new SignInError({
							code: "invalid_callback",
							message: "OAuth callback missing authorization code",
						}),
					);
				}

				const discovery = yield* getDiscovery();
				const exchangeOutcome = yield* Effect.result(
					exchangeAuthorizationCode(http, discovery.tokenEndpoint, {
						clientId: attempt.clientId,
						code: parsed.code,
						codeVerifier: attempt.codeVerifier,
						redirectUri: attempt.redirectUri,
					}),
				);
				if (exchangeOutcome._tag === "Failure") {
					const err = exchangeOutcome.failure;
					// invariant(02-agent-runner-inference-and-harnesses §Sign in): only the first invalid_grant receives a single fresh-authorization retry.
					if (err.code === "invalid_grant" && !attempt.retried) {
						attempt.retried = true;
						attempt.mode = "returning";
						attempt.state = generateOAuthState();
						attempt.nonce = generateOAuthNonce();
						const pkce = generatePkcePair();
						attempt.codeVerifier = pkce.codeVerifier;
						const retryAuthUrl = buildAuthorizationUrl({
							authorizationEndpoint: discovery.authorizationEndpoint,
							clientId: attempt.clientId,
							redirectUri: attempt.redirectUri,
							state: attempt.state,
							nonce: attempt.nonce,
							codeChallenge: pkce.codeChallenge,
							mode: attempt.mode,
							...(options.hostThumbprint !== undefined
								? { hostThumbprint: options.hostThumbprint }
								: {}),
							...(attempt.loginHint !== undefined ? { loginHint: attempt.loginHint } : {}),
						});
						attempt.authUrl = retryAuthUrl;
						attempt.phase = "pending";
						yield* emitEvent({ type: "retry", attemptId: attempt.id, authUrl: retryAuthUrl });
						return { retried: true as const, authUrl: retryAuthUrl };
					}
					yield* transitionTerminal(attempt, "failed", err.code, undefined, fromCallback);
					return yield* Effect.fail(err);
				}

				const tokenResult = exchangeOutcome.success;
				if (!tokenResult.idToken) {
					yield* transitionTerminal(attempt, "failed", "invalid_token", undefined, fromCallback);
					return yield* Effect.fail(
						new SignInError({
							code: "invalid_token",
							message: "Token response missing required id_token",
						}),
					);
				}
				const receivedAtMs = clock.currentTimeMillisUnsafe();
				const verifier = getVerifier(discovery);
				const claimsOutcome = yield* Effect.result(
					verifier(tokenResult.idToken, {
						issuer: discovery.issuer,
						clientId: attempt.clientId,
						nonce: attempt.nonce,
						...(attempt.expectedSubject !== undefined ? { subject: attempt.expectedSubject } : {}),
						nowMs: receivedAtMs,
						...(tokenResult.serverDateMs !== undefined
							? { serverDateMs: tokenResult.serverDateMs }
							: {}),
						...(options.clockToleranceSeconds !== undefined
							? { clockToleranceSeconds: options.clockToleranceSeconds }
							: {}),
					}),
				);
				if (claimsOutcome._tag === "Failure") {
					yield* transitionTerminal(
						attempt,
						"failed",
						claimsOutcome.failure.code,
						undefined,
						fromCallback,
					);
					return yield* Effect.fail(claimsOutcome.failure);
				}
				const claims = claimsOutcome.success;
				const derivedProfile = deriveProfileId(attempt.clientId, claims.subject, discovery.issuer);
				if (
					attempt.expectedProfileId !== undefined &&
					attempt.expectedProfileId !== derivedProfile
				) {
					yield* transitionTerminal(attempt, "failed", "invalid_token", undefined, fromCallback);
					return yield* Effect.fail(
						new SignInError({
							code: "invalid_token",
							message: "Authenticated profile does not match expected profileId",
						}),
					);
				}

				const scopes = [...new Set((tokenResult.scope ?? "").split(/\s+/u).filter(Boolean))].sort();
				const sessionRef = nextSessionRef();
				const record: ProtectedSessionRecord = {
					sessionRef,
					profileId: derivedProfile,
					issuer: discovery.issuer,
					clientId: attempt.clientId,
					accessToken: tokenResult.accessToken,
					refreshToken: tokenResult.refreshToken,
					tokenId:
						tokenResult.accessToken !== null ? computeTokenId(tokenResult.accessToken) : null,
					accountSubject: claims.subject,
					...(claims.email !== undefined ? { email: claims.email } : {}),
					...(claims.displayName !== undefined ? { displayName: claims.displayName } : {}),
					scopes,
					expiresAtMs: receivedAtMs + Math.round(tokenResult.expiresInSeconds * 1000),
					earliestRefreshAtMs: tokenResult.earliestRefreshAtMs,
					obtainedAtMs: receivedAtMs,
					generation: 1,
					updatedAtMs: receivedAtMs,
					state: scopes.includes(OPENAI_PLAN_SCOPE) ? "ok" : "plan_disabled",
					refusedRefreshSha256: [],
					pendingRotation: null,
				};

				if (options.sessionStore) {
					const writeOutcome = yield* Effect.result(options.sessionStore.write(sessionRef, record));
					if (writeOutcome._tag === "Failure") {
						yield* transitionTerminal(attempt, "failed", "storage_failed", undefined, fromCallback);
						return yield* Effect.fail(
							new SignInError({
								code: "storage_failed",
								message: writeOutcome.failure.message,
							}),
						);
					}
				}

				yield* transitionTerminal(attempt, "completed", undefined, derivedProfile, fromCallback);
				yield* emitEvent({
					type: "completed",
					attemptId: attempt.id,
					profileId: derivedProfile,
					sessionRef,
				});
				return {
					attempt: projectPublicAttempt(attempt),
					profileId: derivedProfile,
					sessionRef,
					claims,
					record,
				};
			}).pipe(
				Effect.onExit((exit) => {
					if (attempt.phase !== "exchanging") {
						return Effect.void;
					}
					if (Exit.isFailure(exit)) {
						const interrupted = Cause.hasInterruptsOnly(exit.cause);
						const failureOpt = Cause.findErrorOption(exit.cause);
						const errorCode: SignInError["code"] = interrupted
							? "interrupted"
							: Option.isSome(failureOpt) && failureOpt.value instanceof SignInError
								? failureOpt.value.code
								: "exchange_failed";
						return transitionTerminal(
							attempt,
							interrupted ? "interrupted" : "failed",
							errorCode,
							undefined,
							fromCallback,
						);
					}
					return Effect.void;
				}),
			);

		const start: SignInServiceInterface["start"] = (input) =>
			Effect.gen(function* () {
				if (input.surface === "web") {
					return yield* Effect.fail(
						new SignInError({
							code: "web_unsupported",
							message: "Sign-in with ChatGPT is unsupported on the web surface",
						}),
					);
				}
				const listenMode: SignInListenMode =
					input.listen ?? (input.surface === "mobile" ? "client" : "loopback");
				if (input.surface === "mobile" && listenMode !== "client") {
					return yield* Effect.fail(
						new SignInError({
							code: "invalid_callback",
							message: "Mobile sign-in requires client callback mode",
						}),
					);
				}
				if (listenMode === "client" && input.redirectPort === undefined) {
					return yield* Effect.fail(
						new SignInError({
							code: "invalid_callback",
							message: "Client callback mode requires redirectPort",
						}),
					);
				}

				const slot = input.slot ?? input.profileId ?? "first";
				return yield* semaphoreForSlot(slot).withPermit(
					Effect.gen(function* () {
						const requestDigest =
							input.requestId !== undefined
								? derivedKey(
										"hudson/inference/signin-mutation/v1",
										"start",
										canonicalJson({
											surface: input.surface,
											mode: input.mode,
											listen: listenMode,
											redirectPort: input.redirectPort ?? null,
											slot,
											clientId: input.clientId ?? null,
											profileId: input.profileId ?? null,
											expectedSubject: input.expectedSubject ?? null,
											loginHint: input.loginHint ?? null,
											label: input.label ?? null,
										}),
									)
								: undefined;

						if (input.requestId !== undefined && requestDigest !== undefined) {
							const reservation = yield* digestStore.reserve(input.requestId, requestDigest);
							if (reservation.kind === "conflict") {
								return yield* Effect.fail(
									new SignInError({
										code: "invalid_state",
										message: `Request ID ${input.requestId} conflicts with a different sign-in payload`,
									}),
								);
							}
							if (reservation.kind === "existing") {
								const prior = reservation.record;
								if (prior.status === "failed") {
									return yield* Effect.fail(
										new SignInError({
											code: prior.errorCode ?? "interrupted",
											message: `Replayed sign-in request ${input.requestId} previously failed`,
										}),
									);
								}
								if (prior.attemptId !== undefined) {
									const existingAttempt = attempts.get(prior.attemptId);
									if (
										existingAttempt &&
										existingAttempt.phase === "pending" &&
										!existingAttempt.retried
									) {
										return {
											attemptId: existingAttempt.id,
											authUrl: existingAttempt.authUrl,
											expiresAtMs: existingAttempt.expiresAtMs,
											redirectUri: existingAttempt.redirectUri,
											...(existingAttempt.port !== undefined ? { port: existingAttempt.port } : {}),
										};
									}
								}
								return yield* Effect.fail(
									new SignInError({
										code: "interrupted",
										message: `Replayed sign-in request ${input.requestId} is no longer active`,
									}),
								);
							}
						}

						const previous = activeBySlot.get(slot);
						if (previous && previous.phase === "exchanging") {
							if (input.requestId !== undefined && requestDigest !== undefined) {
								yield* digestStore.settle(input.requestId, requestDigest, {
									status: "failed",
									errorCode: "attempt_busy",
								});
							}
							return yield* Effect.fail(
								new SignInError({
									code: "attempt_busy",
									message: `Slot ${slot} is currently exchanging credentials`,
								}),
							);
						}
						if (previous) {
							yield* transitionTerminal(previous, "cancelled", "cancelled");
						}

						const discoveryOutcome = yield* Effect.result(getDiscovery());
						if (discoveryOutcome._tag === "Failure") {
							if (input.requestId !== undefined && requestDigest !== undefined) {
								yield* digestStore.settle(input.requestId, requestDigest, {
									status: "failed",
									errorCode: discoveryOutcome.failure.code,
								});
							}
							return yield* Effect.fail(discoveryOutcome.failure);
						}
						const discovery = discoveryOutcome.success;

						const attemptId = nextAttemptId();
						idSeq += 1;
						const nowMs = clock.currentTimeMillisUnsafe();
						const expiresAtMs = nowMs + attemptLifetimeMs;
						const pkce = generatePkcePair();
						const state = generateOAuthState();
						const nonce = generateOAuthNonce();
						const clientId = input.clientId ?? OPENAI_FIRST_CLIENT_ID;

						let redirectUri: string;
						let boundPort: number | undefined;
						let listenerScope: Scope.Closeable | undefined;

						if (listenMode === "client") {
							redirectUri = callbackUriForPort(input.redirectPort as number);
							boundPort = input.redirectPort;
						} else {
							const childScope = yield* Scope.make();
							const serverOutcome = yield* Effect.result(
								acquireLoopbackCallbackServer(
									(rawUrl) =>
										semaphoreForSlot(slot).withPermit(
											Effect.gen(function* () {
												const currentAttempt = attempts.get(attemptId);
												if (!currentAttempt) {
													return yield* Effect.fail(
														new SignInError({
															code: "interrupted",
															message: "Sign-in attempt no longer exists",
														}),
													);
												}
												yield* runCompletion(currentAttempt, rawUrl, true);
											}),
										),
									{
										factory: callbackFactory,
										...(input.avoidPorts !== undefined ? { avoidPorts: input.avoidPorts } : {}),
										...(input.redirectPort !== undefined ? { port: input.redirectPort } : {}),
									},
								).pipe(Scope.provide(childScope)),
							);
							if (serverOutcome._tag === "Failure") {
								yield* Scope.close(childScope, Exit.void);
								if (input.requestId !== undefined && requestDigest !== undefined) {
									yield* digestStore.settle(input.requestId, requestDigest, {
										status: "failed",
										errorCode: serverOutcome.failure.code,
									});
								}
								return yield* Effect.fail(serverOutcome.failure);
							}
							listenerScope = childScope;
							redirectUri = serverOutcome.success.redirectUri;
							boundPort = serverOutcome.success.port;
						}

						const authUrl = buildAuthorizationUrl({
							authorizationEndpoint: discovery.authorizationEndpoint,
							clientId,
							redirectUri,
							state,
							nonce,
							codeChallenge: pkce.codeChallenge,
							mode: input.mode,
							...(options.agentName !== undefined ? { agentName: options.agentName } : {}),
							...(options.hostThumbprint !== undefined
								? { hostThumbprint: options.hostThumbprint }
								: {}),
							...(input.loginHint !== undefined ? { loginHint: input.loginHint } : {}),
						});

						const attempt: InternalSignInAttempt = {
							id: attemptId,
							slot,
							surface: input.surface,
							mode: input.mode,
							clientId,
							...(input.profileId !== undefined ? { expectedProfileId: input.profileId } : {}),
							...(input.expectedSubject !== undefined
								? { expectedSubject: input.expectedSubject }
								: {}),
							...(input.loginHint !== undefined ? { loginHint: input.loginHint } : {}),
							...(input.label !== undefined ? { label: input.label } : {}),
							redirectUri,
							...(boundPort !== undefined ? { port: boundPort } : {}),
							expiresAtMs,
							state,
							nonce,
							codeVerifier: pkce.codeVerifier,
							retried: false,
							phase: "pending",
							...(listenerScope !== undefined ? { listenerScope } : {}),
							authUrl,
						};

						attempts.set(attemptId, attempt);
						activeBySlot.set(slot, attempt);

						let selfExpiryFiber: Fiber.Fiber<void, never> | undefined;
						const expiryFiber = yield* Effect.forkIn(
							clock.sleep(Duration.millis(attemptLifetimeMs)).pipe(
								Effect.flatMap(() =>
									semaphoreForSlot(slot).withPermit(
										Effect.gen(function* () {
											if (
												selfExpiryFiber !== undefined &&
												attempt.expiryFiber === selfExpiryFiber
											) {
												attempt.expiryFiber = undefined;
											}
											if (attempt.phase === "pending") {
												yield* transitionTerminal(attempt, "expired", "expired");
											}
										}),
									),
								),
							),
							serviceScope,
						);
						selfExpiryFiber = expiryFiber;
						attempt.expiryFiber = expiryFiber;

						if (input.requestId !== undefined && requestDigest !== undefined) {
							yield* digestStore.settle(input.requestId, requestDigest, {
								status: "settled",
								attemptId,
							});
						}

						yield* emitEvent({
							type: "started",
							attemptId,
							authUrl,
							expiresAtMs,
						});

						return {
							attemptId,
							authUrl,
							expiresAtMs,
							redirectUri,
							...(boundPort !== undefined ? { port: boundPort } : {}),
						};
					}),
				);
			});

		const complete: SignInServiceInterface["complete"] = (attemptId, callbackUrl, requestId) =>
			Effect.gen(function* () {
				const attempt = attempts.get(attemptId);
				if (!attempt) {
					return yield* Effect.fail(
						new SignInError({
							code: "interrupted",
							message: `Unknown sign-in attempt ${attemptId}`,
						}),
					);
				}
				return yield* semaphoreForSlot(attempt.slot).withPermit(
					Effect.gen(function* () {
						if (requestId !== undefined) {
							const digest = derivedKey(
								"hudson/inference/signin-mutation/v1",
								"complete",
								attemptId,
								callbackUrl,
							);
							const reservation = yield* digestStore.reserve(requestId, digest);
							if (reservation.kind === "conflict") {
								return yield* Effect.fail(
									new SignInError({
										code: "invalid_state",
										message: `Request ID ${requestId} conflicts with a prior completion`,
									}),
								);
							}
							const outcome = yield* Effect.result(runCompletion(attempt, callbackUrl));
							if (outcome._tag === "Failure") {
								yield* digestStore.settle(requestId, digest, {
									status: "failed",
									errorCode: outcome.failure.code,
								});
								return yield* Effect.fail(outcome.failure);
							}
							yield* digestStore.settle(requestId, digest, {
								status: "settled",
								attemptId,
							});
							return outcome.success;
						}
						return yield* runCompletion(attempt, callbackUrl);
					}),
				);
			});

		const cancel: SignInServiceInterface["cancel"] = (attemptId, requestId) =>
			Effect.gen(function* () {
				const attempt = attempts.get(attemptId);
				if (!attempt) {
					return { attemptId, phase: "interrupted" as const };
				}
				return yield* semaphoreForSlot(attempt.slot).withPermit(
					Effect.gen(function* () {
						if (requestId !== undefined) {
							const digest = derivedKey("hudson/inference/signin-mutation/v1", "cancel", attemptId);
							const reservation = yield* digestStore.reserve(requestId, digest);
							if (reservation.kind === "conflict") {
								return yield* Effect.fail(
									new SignInError({
										code: "invalid_state",
										message: `Request ID ${requestId} conflicts with prior cancel request`,
									}),
								);
							}
						}
						if (attempt.phase === "pending") {
							yield* transitionTerminal(attempt, "cancelled", "cancelled");
						}
						return projectPublicAttempt(attempt);
					}),
				);
			});

		const interrupt: SignInServiceInterface["interrupt"] = (slot) =>
			semaphoreForSlot(slot).withPermit(
				Effect.gen(function* () {
					const active = activeBySlot.get(slot);
					if (active && (active.phase === "pending" || active.phase === "exchanging")) {
						yield* transitionTerminal(active, "interrupted", "interrupted");
					}
				}),
			);

		const getAttempt: SignInServiceInterface["getAttempt"] = (attemptId) =>
			Effect.sync(() => {
				const attempt = attempts.get(attemptId);
				if (!attempt) {
					return { attemptId, phase: "interrupted" as const };
				}
				if (attempt.phase === "pending" && clock.currentTimeMillisUnsafe() >= attempt.expiresAtMs) {
					return {
						attemptId: attempt.id,
						phase: "expired" as const,
						expiresAtMs: attempt.expiresAtMs,
					};
				}
				return projectPublicAttempt(attempt);
			});

		void idSeq;

		return {
			start,
			complete,
			cancel,
			interrupt,
			getAttempt,
			getDiscovery,
		};
	});
}

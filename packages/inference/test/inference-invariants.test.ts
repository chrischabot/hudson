import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { p256Keygen, p256PublicKeyToJwk } from "@hudson/protocol/crypto";
import {
	NATIVE_OPENAI_MODELS,
	OPTIONAL_ANTHROPIC_MODELS,
	OPTIONAL_GOOGLE_MODELS,
} from "@hudson/protocol/harness-models";
import {
	AccountId,
	CredentialLeaseId,
	HostId,
	InferenceProfileId,
	PrincipalId,
	ProjectId,
	RequestId,
	SandboxId,
	SessionId,
	StaffId,
	ThreadId,
} from "@hudson/protocol/ids";
import { encodeUlidFromParts } from "@hudson/shared/identity";
import { bunSqliteToSqlExecutor, openSqliteDatabase } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import type OpenAI from "openai";
import {
	AMBIENT_API_KEY_EXIT_CODE,
	applyQualificationToCapabilities,
	assertNoAmbientApiKey,
	type BudgetCap,
	bunCallbackListenerFactory,
	CAPABILITY_LEARNING_TTL_MS,
	type CapabilityObservation,
	CredentialError,
	CUSTODY_FREEZE_MIN_READINESS_MS,
	canonicalizeReplayRequest,
	classifyContextOverflow,
	computePkceChallenge,
	computePrefixDigest,
	computeTokenId,
	createHudsonGuardedFetch,
	createReplayCredentials,
	createResponsesWebSocket,
	DECISION_SYSTEM_FRAMING,
	type DecisionAnswer,
	type DecisionQuestion,
	type DecisionRequest,
	DecisionServiceLive,
	decide,
	deriveProfileId,
	disallowLiveFallback,
	eligibleModel,
	ensureCatalogueSchema,
	evaluateHierarchicalCaps,
	evaluateQualification,
	finalizeOpenAIResponsesRequest,
	generateTombstoneKeyPair,
	hasAmbientApiKey,
	InferenceProvider,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceResponse,
	type InferenceStreamEvent,
	isLargeProxy503,
	isPaced,
	LEASE_MAX_TTL_MS,
	LEASE_RENEW_BEFORE_MS,
	LEASE_RENEW_JITTER_MS,
	LeaseError,
	LIMIT_PROBE_CONFIRMATION_COUNT,
	type ModelPin,
	makeAnthropicMessagesProvider,
	makeCatalogueService,
	makeCredentialBroker,
	makeCredentialCustodian,
	makeCredentialLessee,
	makeCustodyController,
	makeDecisionService,
	makeGoogleGeminiProvider,
	makeJoseIdTokenVerifier,
	makeOpenAIResponsesProvider,
	makePlanGovernor,
	makeProjectBudgetTracker,
	makeProtectedSessionStore,
	makeQualificationService,
	makeRefreshCoordinator,
	makeReplayProvider,
	makeSignInService,
	makeSignOutCoordinator,
	makeUsageLedger,
	makeUtilityInferenceService,
	type OidcDiscoveryDocument,
	OPENAI_API_RESOURCE,
	OPENAI_ISSUER,
	OPENAI_SIWC_SCOPE,
	OpenAIResponsesLive,
	openGrant,
	PLAN_IDLE_EXPIRY_MS,
	PRIORITY_AGE_MS,
	type ProtectedSessionRecord,
	parseSseBytes,
	persistAdmissionResult,
	QUALIFICATION_QUESTIONS,
	type RefreshCrashPoint,
	type RunnerBinding,
	readCallback,
	readCatalogueModels,
	readForwardedCallback,
	recordCassette,
	runAdmission,
	type SandboxGenerationPort,
	SHIPPED_MODELS,
	SIGNIN_ATTEMPT_LIFETIME_MS,
	type SignInEvent,
	type SseFrame,
	SseFrameParser,
	sandboxCheckpointEffectKey,
	sealGrant,
	sendGuardedRequest,
	sharedCapacity,
	shouldFallbackToHttp,
	signProfileTombstone,
	steerActiveInference,
	subscriptionCapabilities,
	TokenEstimator,
	type TokenGrant,
	type TypedDecisionsPort,
	UNCOMPRESSED_REFUSAL_BYTES,
	UtilityInferenceServiceLive,
	verifyCassette,
	verifyContinuationEligibility,
	verifyProfileTombstone,
	verifyQualificationReportDigest,
	type WebSocketEventType,
	type WebSocketLike,
	WS_READY_STATE_OPEN,
	webFetchToCatalogueHttp,
	ZSTD_THRESHOLD_BYTES,
} from "../src/index.ts";

const INFERENCE_PACKAGE_DIR = resolve(import.meta.dir, "..");
const tempRoots: string[] = [];

function createCanonicalTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
}

function cleanupTempDir(dir: string): void {
	try {
		const walk = (current: string) => {
			for (const entry of readdirSync(current)) {
				const full = join(current, entry);
				const st = lstatSync(full, { throwIfNoEntry: false });
				if (!st) continue;
				if (st.isDirectory() && !st.isSymbolicLink()) {
					chmodSync(full, 0o700);
					walk(full);
				} else if (!st.isSymbolicLink()) {
					chmodSync(full, 0o600);
				}
			}
		};
		chmodSync(dir, 0o700);
		walk(dir);
	} catch {}
	rmSync(dir, { recursive: true, force: true });
}

afterAll(() => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) cleanupTempDir(dir);
	}
});

function makeUlid(seed: number): string {
	return encodeUlidFromParts(1_700_000_000_000, BigInt(seed));
}

function makeUuidV7(seed: number): string {
	const tail = seed.toString(16).padStart(12, "0");
	return `019378a0-0000-7000-8000-${tail}`;
}

const TEST_ACCOUNT = Schema.decodeSync(AccountId)("acct_abcdefghijklmnopqrstuvwxyz");
const TEST_HOST = Schema.decodeSync(HostId)("host_abcdefghijklmnopqrstuvwxyz");
const TEST_HOST_PEER = Schema.decodeSync(HostId)("host_bcdefghijklmnopqrstuvwxyza");
const TEST_PRINCIPAL = Schema.decodeSync(PrincipalId)("p_abcdefghijklmnopqrst");
const TEST_PROFILE = Schema.decodeSync(InferenceProfileId)("prof_abcdefghijklmnopqrstuvwxyz");
const TEST_PROFILE_ALT = Schema.decodeSync(InferenceProfileId)("prof_bcdefghijklmnopqrstuvwxyza");
const TEST_SANDBOX = Schema.decodeSync(SandboxId)(`sbx_${makeUlid(1)}`);
const TEST_THREAD_A = Schema.decodeSync(ThreadId)(`thr_${makeUlid(10)}`);
const TEST_THREAD_B = Schema.decodeSync(ThreadId)(`thr_${makeUlid(11)}`);
const TEST_PROJECT_A = Schema.decodeSync(ProjectId)(`proj_${makeUlid(20)}`);
const TEST_PROJECT_B = Schema.decodeSync(ProjectId)(`proj_${makeUlid(21)}`);
const TEST_STAFF_A = Schema.decodeSync(StaffId)(`st_${makeUlid(30)}`);
const TEST_LEASE_ID = Schema.decodeSync(CredentialLeaseId)(`cl_${makeUlid(40)}`);

function makeSessionId(seed: number): SessionId {
	return Schema.decodeSync(SessionId)(`ses_${makeUlid(100 + seed)}`);
}

function makeRequestId(seed: number): RequestId {
	return Schema.decodeSync(RequestId)(makeUuidV7(seed));
}

const TEST_DISCOVERY: OidcDiscoveryDocument = {
	issuer: OPENAI_ISSUER,
	authorizationEndpoint: `${OPENAI_ISSUER}/oauth/authorize`,
	tokenEndpoint: `${OPENAI_ISSUER}/oauth/token`,
	revocationEndpoint: `${OPENAI_ISSUER}/oauth/revoke`,
	jwksUri: `${OPENAI_ISSUER}/.well-known/jwks.json`,
};

function makeSessionRecord(
	sessionRef: SessionId,
	overrides: Partial<ProtectedSessionRecord> = {},
): ProtectedSessionRecord {
	const accessToken =
		overrides.accessToken !== undefined ? overrides.accessToken : "at_initial_tok";
	return {
		sessionRef,
		profileId: TEST_PROFILE,
		issuer: OPENAI_ISSUER,
		clientId: "client_hudson_01",
		accessToken,
		refreshToken: "rt_initial_tok",
		tokenId: accessToken !== null ? computeTokenId(accessToken) : null,
		accountSubject: "user_subject_001",
		email: "owner@example.com",
		displayName: "Owner",
		scopes: OPENAI_SIWC_SCOPE.split(" ").sort(),
		expiresAtMs: 1_760_003_600_000,
		earliestRefreshAtMs: null,
		obtainedAtMs: 1_760_000_000_000,
		generation: 1,
		updatedAtMs: 1_760_000_000_000,
		state: "ok",
		refusedRefreshSha256: [],
		pendingRotation: null,
		...overrides,
	};
}

class FakeWebSocket implements WebSocketLike {
	readyState = WS_READY_STATE_OPEN;
	readonly sentFrames: Record<string, unknown>[] = [];
	readonly closeCalls: { readonly code?: number; readonly reason?: string }[] = [];
	private readonly listeners = new Map<WebSocketEventType, Set<(event: unknown) => void>>();

	send(data: string): void {
		if (this.readyState !== WS_READY_STATE_OPEN) {
			throw new Error("socket closed");
		}
		this.sentFrames.push(JSON.parse(data) as Record<string, unknown>);
	}

	close(code?: number, reason?: string): void {
		this.readyState = 3;
		this.closeCalls.push({
			...(code !== undefined ? { code } : {}),
			...(reason !== undefined ? { reason } : {}),
		});
	}

	addEventListener(type: WebSocketEventType, listener: (event: unknown) => void): void {
		const set = this.listeners.get(type) ?? new Set<(event: unknown) => void>();
		set.add(listener);
		this.listeners.set(type, set);
	}

	removeEventListener(type: WebSocketEventType, listener: (event: unknown) => void): void {
		this.listeners.get(type)?.delete(listener);
	}

	emit(type: WebSocketEventType, event: unknown = {}): void {
		const set = this.listeners.get(type);
		if (!set) return;
		for (const listener of [...set]) {
			listener(event);
		}
	}

	emitJson(payload: Record<string, unknown>): void {
		this.emit("message", { data: JSON.stringify(payload) });
	}
}

function makeCompletedSseBytes(
	responseId: string,
	model: string,
	text: string,
): Uint8Array<ArrayBuffer> {
	const frames = [
		`event: response.created\ndata: ${JSON.stringify({
			type: "response.created",
			response: { id: responseId, model },
		})}\n\n`,
		`event: response.output_text.delta\ndata: ${JSON.stringify({
			type: "response.output_text.delta",
			delta: text,
			output_index: 0,
		})}\n\n`,
		`event: response.completed\ndata: ${JSON.stringify({
			type: "response.completed",
			response: {
				id: responseId,
				model,
				output: [
					{
						type: "message",
						content: [{ type: "output_text", text }],
					},
				],
				usage: {
					input_tokens: 42,
					output_tokens: 8,
					total_tokens: 50,
					input_tokens_details: { cached_tokens: 10 },
					output_tokens_details: { reasoning_tokens: 2 },
				},
			},
		})}\n\n`,
	].join("");
	return new Uint8Array(new TextEncoder().encode(frames));
}

describe("@hudson/inference Ring 2 invariants", () => {
	test("1. UJ-01 SIWC auth, ambient key refusal, JWT verification & protected credstore durability", async () => {
		const keyPair = await generateKeyPair("RS256");
		const publicJwk: JWK = {
			...(await exportJWK(keyPair.publicKey)),
			kid: "siwc-kid-1",
			alg: "RS256",
		};
		const jwks = { keys: [publicJwk] };
		const baseTimeMs = 1_760_000_000_000;
		const baseTimeSec = Math.floor(baseTimeMs / 1_000);

		const signIdToken = async (claims: {
			readonly iss?: string;
			readonly aud?: string;
			readonly sub?: string;
			readonly nonce?: string;
			readonly iat?: number;
			readonly exp?: number;
			readonly email?: string;
			readonly email_verified?: boolean;
			readonly name?: string;
			readonly kid?: string;
			readonly signingKey?: CryptoKey;
		}) =>
			new SignJWT({
				...(claims.nonce !== undefined ? { nonce: claims.nonce } : {}),
				...(claims.email !== undefined ? { email: claims.email } : {}),
				...(claims.email_verified !== undefined ? { email_verified: claims.email_verified } : {}),
				...(claims.name !== undefined ? { name: claims.name } : {}),
			})
				.setProtectedHeader({ alg: "RS256", kid: claims.kid ?? "siwc-kid-1" })
				.setIssuer(claims.iss ?? OPENAI_ISSUER)
				.setAudience(claims.aud ?? "client_dyn_99")
				.setSubject(claims.sub ?? "sub_owner_42")
				.setIssuedAt(claims.iat ?? baseTimeSec)
				.setExpirationTime(claims.exp ?? baseTimeSec + 600)
				.sign(claims.signingKey ?? keyPair.privateKey);

		const ambientCases: readonly {
			readonly env: Readonly<Record<string, string | undefined>>;
			readonly shouldFail: boolean;
		}[] = [
			{ env: {}, shouldFail: false },
			{ env: { OPENAI_API_KEY: undefined }, shouldFail: false },
			{ env: { OPENAI_API_KEY: "" }, shouldFail: true },
			{ env: { OPENAI_API_KEY: "sk-proj-forbidden" }, shouldFail: true },
		];
		for (const c of ambientCases) {
			expect(hasAmbientApiKey(c.env)).toBe(c.shouldFail);
			const res = await Effect.runPromise(Effect.result(assertNoAmbientApiKey(c.env)));
			if (c.shouldFail) {
				expect(res._tag).toBe("Failure");
				if (res._tag === "Failure") {
					expect(res.failure.code).toBe("ambient_api_key");
					expect(res.failure.exitCode).toBe(AMBIENT_API_KEY_EXIT_CODE);
				}
			} else {
				expect(res._tag).toBe("Success");
			}
		}

		const wrongKeyPair = await generateKeyPair("RS256");
		const verifier = makeJoseIdTokenVerifier({ issuer: OPENAI_ISSUER, jwks });
		const validJwt = await signIdToken({
			nonce: "nonce_ok",
			email: "alice@example.com",
			email_verified: true,
			name: "Alice",
		});
		const verified = await Effect.runPromise(
			verifier(validJwt, {
				issuer: OPENAI_ISSUER,
				clientId: "client_dyn_99",
				nonce: "nonce_ok",
				subject: "sub_owner_42",
				nowMs: baseTimeMs,
			}),
		);
		expect(verified.subject).toBe("sub_owner_42");
		expect(verified.email).toBe("alice@example.com");

		const jwtRejectionCases: readonly {
			readonly label: string;
			readonly token: string;
			readonly expectedServerDateMs?: number;
			readonly expectClockSkewHint?: boolean;
		}[] = [
			{
				label: "wrong signature",
				token: await signIdToken({ nonce: "nonce_ok", signingKey: wrongKeyPair.privateKey }),
			},
			{
				label: "wrong iss",
				token: await signIdToken({ iss: "https://evil.example", nonce: "nonce_ok" }),
			},
			{
				label: "wrong aud",
				token: await signIdToken({ aud: "wrong_client", nonce: "nonce_ok" }),
			},
			{
				label: "wrong sub",
				token: await signIdToken({ sub: "sub_other", nonce: "nonce_ok" }),
			},
			{
				label: "wrong nonce",
				token: await signIdToken({ nonce: "nonce_forged" }),
			},
			{
				label: "expired beyond 5s skew",
				token: await signIdToken({
					nonce: "nonce_ok",
					iat: baseTimeSec - 120,
					exp: baseTimeSec - 10,
				}),
				expectedServerDateMs: baseTimeMs - 120_000,
				expectClockSkewHint: true,
			},
			{
				label: "future iat beyond 5s skew",
				token: await signIdToken({
					nonce: "nonce_ok",
					iat: baseTimeSec + 30,
					exp: baseTimeSec + 600,
				}),
			},
		];
		for (const item of jwtRejectionCases) {
			const res = await Effect.runPromise(
				Effect.result(
					verifier(item.token, {
						issuer: OPENAI_ISSUER,
						clientId: "client_dyn_99",
						nonce: "nonce_ok",
						subject: "sub_owner_42",
						nowMs: baseTimeMs,
						...(item.expectedServerDateMs !== undefined
							? { serverDateMs: item.expectedServerDateMs }
							: {}),
					}),
				),
			);
			expect(res._tag).toBe("Failure");
			if (res._tag === "Failure") {
				expect(res.failure.code).toBe("invalid_token");
				if (item.expectClockSkewHint) {
					expect(res.failure.message).toContain("clock_skew_suspected");
				}
			}
		}

		const tmpRoot = createCanonicalTempDir("hudson-siwc-cred-");
		const storeDir = join(tmpRoot, "sessions");
		const quarantinedEvents: { readonly sessionRef: string; readonly quarantinePath?: string }[] =
			[];

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(baseTimeMs);

					const sessionStore = yield* makeProtectedSessionStore({
						mode: "private-files",
						directory: storeDir,
						stopAt: tmpRoot,
						onQuarantine: (info) =>
							Effect.sync(() => {
								quarantinedEvents.push(info);
							}),
					});

					const dirStat = lstatSync(storeDir);
					expect(dirStat.mode & 0o777).toBe(0o700);

					let exchangeCalls = 0;
					let failNextInvalidGrant = true;
					let lastNonceFromAuth = "";
					let lastChallengeFromAuth = "";
					const recordedFormParams: URLSearchParams[] = [];

					const mockHttp = async (url: string, init?: RequestInit): Promise<Response> => {
						if (url === TEST_DISCOVERY.tokenEndpoint) {
							exchangeCalls += 1;
							const params = new URLSearchParams(String(init?.body ?? ""));
							recordedFormParams.push(params);
							const verifierParam = params.get("code_verifier") ?? "";
							expect(computePkceChallenge(verifierParam)).toBe(lastChallengeFromAuth);
							if (failNextInvalidGrant) {
								failNextInvalidGrant = false;
								return new Response(JSON.stringify({ error: "invalid_grant" }), {
									status: 400,
									headers: { "content-type": "application/json" },
								});
							}
							const idToken = await signIdToken({
								aud: params.get("client_id") ?? "client_dyn_99",
								nonce: lastNonceFromAuth,
								email: "owner@example.com",
								email_verified: true,
							});
							return new Response(
								JSON.stringify({
									token_type: "Bearer",
									access_token: `at_live_${exchangeCalls}`,
									refresh_token: `rt_live_${exchangeCalls}`,
									expires_in: 3600,
									scope: OPENAI_SIWC_SCOPE,
									id_token: idToken,
								}),
								{ status: 200, headers: { "content-type": "application/json" } },
							);
						}
						return new Response("not found", { status: 404 });
					};

					const signInEvents: SignInEvent[] = [];
					const signIn = yield* makeSignInService({
						env: {},
						discovery: TEST_DISCOVERY,
						jwks,
						http: mockHttp,
						sessionStore,
						callbackListenerFactory: bunCallbackListenerFactory,
						onEvent: (event) =>
							Effect.sync(() => {
								signInEvents.push(event);
							}),
					});

					const webResult = yield* Effect.result(signIn.start({ surface: "web", mode: "first" }));
					expect(webResult._tag).toBe("Failure");
					if (webResult._tag === "Failure") {
						expect(webResult.failure.code).toBe("web_unsupported");
					}

					const loopbackStart = yield* signIn.start({
						surface: "desktop",
						mode: "first",
						listen: "loopback",
						slot: "loopback-slot",
					});
					const loopbackAuthUrl = new URL(loopbackStart.authUrl);
					const loopbackState = loopbackAuthUrl.searchParams.get("state") ?? "";
					lastNonceFromAuth = loopbackAuthUrl.searchParams.get("nonce") ?? "";
					lastChallengeFromAuth = loopbackAuthUrl.searchParams.get("code_challenge") ?? "";
					expect(loopbackAuthUrl.searchParams.get("code_challenge_method")).toBe("S256");

					const publicBefore = yield* signIn.getAttempt(loopbackStart.attemptId);
					const publicBeforeJson = JSON.stringify(publicBefore);
					expect(publicBefore.phase).toBe("pending");
					expect(publicBeforeJson).not.toContain(loopbackState);
					expect(publicBeforeJson).not.toContain(lastNonceFromAuth);
					expect(publicBeforeJson).not.toContain(lastChallengeFromAuth);

					const badPathRes = yield* Effect.promise(() =>
						fetch(
							`http://127.0.0.1:${loopbackStart.port}/wrong/path?state=${loopbackState}&code=abc`,
						),
					);
					expect(badPathRes.status).toBe(404);

					const badHostRes = yield* Effect.promise(() =>
						fetch(
							`http://127.0.0.1:${loopbackStart.port}/auth/callback?state=${loopbackState}&code=abc`,
							{ headers: { host: "evil.example:9999" } },
						),
					);
					expect(badHostRes.status).toBe(404);

					const badStateRes = yield* Effect.promise(() =>
						fetch(
							`http://127.0.0.1:${loopbackStart.port}/auth/callback?state=forged_state_value&code=abc&client_id=client_dyn_99`,
						),
					);
					expect(badStateRes.status).toBe(400);

					const badCallbackRead = yield* Effect.result(
						readCallback(
							`http://evil.example:${loopbackStart.port}/auth/callback?state=${loopbackState}&code=c1`,
							loopbackStart.redirectUri,
							loopbackState,
						),
					);
					expect(badCallbackRead._tag).toBe("Failure");
					if (badCallbackRead._tag === "Failure") {
						expect(badCallbackRead.failure.code).toBe("invalid_callback");
					}

					const firstCallbackRes = yield* Effect.promise(() =>
						fetch(
							`http://127.0.0.1:${loopbackStart.port}/auth/callback?state=${encodeURIComponent(loopbackState)}&code=code_first&client_id=client_dyn_99`,
						),
					);
					expect(firstCallbackRes.status).toBe(200);
					expect(exchangeCalls).toBe(1);

					const afterRetryAttempt = yield* signIn.getAttempt(loopbackStart.attemptId);
					expect(afterRetryAttempt.phase).toBe("pending");
					const retryEvent = signInEvents.find(
						(ev): ev is Extract<SignInEvent, { readonly type: "retry" }> =>
							ev.type === "retry" && ev.attemptId === loopbackStart.attemptId,
					);
					if (!retryEvent) throw new Error("expected retry event for loopback attempt");
					const loopbackRetryUrl = new URL(retryEvent.authUrl);
					const loopbackRetryState = loopbackRetryUrl.searchParams.get("state") ?? "";
					lastNonceFromAuth = loopbackRetryUrl.searchParams.get("nonce") ?? "";
					lastChallengeFromAuth = loopbackRetryUrl.searchParams.get("code_challenge") ?? "";

					const loopbackSuccessRes = yield* Effect.promise(() =>
						fetch(
							`http://127.0.0.1:${loopbackStart.port}/auth/callback?state=${encodeURIComponent(loopbackRetryState)}&code=code_loopback_ok&client_id=client_dyn_99`,
						),
					);
					expect(loopbackSuccessRes.status).toBe(200);
					const loopbackSuccessHtml = yield* Effect.promise(() => loopbackSuccessRes.text());
					expect(loopbackSuccessHtml).toContain("Return to Hudson");
					expect((yield* signIn.getAttempt(loopbackStart.attemptId)).phase).toBe("completed");
					expect(
						signInEvents.some(
							(ev) => ev.type === "completed" && ev.attemptId === loopbackStart.attemptId,
						),
					).toBe(true);

					const deniedLoopbackStart = yield* signIn.start({
						surface: "desktop",
						mode: "first",
						listen: "loopback",
						slot: "loopback-slot",
					});
					const deniedState = new URL(deniedLoopbackStart.authUrl).searchParams.get("state") ?? "";
					const deniedCallbackRes = yield* Effect.promise(() =>
						fetch(
							`http://127.0.0.1:${deniedLoopbackStart.port}/auth/callback?state=${encodeURIComponent(deniedState)}&error=access_denied`,
						),
					);
					expect(deniedCallbackRes.status).toBe(400);
					expect((yield* signIn.getAttempt(deniedLoopbackStart.attemptId)).phase).toBe("failed");
					expect(
						signInEvents.some(
							(ev) =>
								ev.type === "failed" &&
								ev.attemptId === deniedLoopbackStart.attemptId &&
								ev.code === "exchange_failed",
						),
					).toBe(true);

					const postDeniedStart = yield* signIn.start({
						surface: "desktop",
						mode: "first",
						listen: "loopback",
						slot: "loopback-slot",
					});
					yield* signIn.cancel(postDeniedStart.attemptId);

					const digestReqId = makeRequestId(101);
					const digestStart = yield* signIn.start({
						requestId: digestReqId,
						surface: "mobile",
						mode: "first",
						listen: "client",
						redirectPort: 1455,
						slot: "digest-slot",
						loginHint: "owner@example.com",
					});
					const digestConflict = yield* Effect.result(
						signIn.start({
							requestId: digestReqId,
							surface: "mobile",
							mode: "first",
							listen: "client",
							redirectPort: 1455,
							slot: "digest-slot",
							loginHint: "other@example.com",
						}),
					);
					expect(digestConflict._tag).toBe("Failure");
					if (digestConflict._tag === "Failure") {
						expect(digestConflict.failure.code).toBe("invalid_state");
					}
					yield* signIn.cancel(digestStart.attemptId);

					const expiringStart = yield* signIn.start({
						surface: "mobile",
						mode: "first",
						listen: "client",
						redirectPort: 1455,
						slot: "expiring-slot",
					});
					yield* TestClock.adjust(Duration.millis(SIGNIN_ATTEMPT_LIFETIME_MS));
					expect((yield* signIn.getAttempt(expiringStart.attemptId)).phase).toBe("expired");
					expect(
						signInEvents.some(
							(ev) =>
								ev.type === "failed" &&
								ev.attemptId === expiringStart.attemptId &&
								ev.code === "expired",
						),
					).toBe(true);

					failNextInvalidGrant = true;
					const clientStart = yield* signIn.start({
						surface: "mobile",
						mode: "first",
						listen: "client",
						redirectPort: 1455,
						slot: "mobile-slot",
					});
					const clientAuthUrl1 = new URL(clientStart.authUrl);
					const clientState1 = clientAuthUrl1.searchParams.get("state") ?? "";
					lastNonceFromAuth = clientAuthUrl1.searchParams.get("nonce") ?? "";
					lastChallengeFromAuth = clientAuthUrl1.searchParams.get("code_challenge") ?? "";

					const forwarded1 = yield* readForwardedCallback(
						`127.0.0.1:1455/auth/callback?state=${encodeURIComponent(clientState1)}&code=code_m1&client_id=client_dyn_99&extra=ignored`,
						clientStart.redirectUri,
					);
					expect(forwarded1).not.toContain("extra=");

					const retryOutcome = yield* signIn.complete(clientStart.attemptId, forwarded1);
					expect("retried" in retryOutcome && retryOutcome.retried).toBe(true);
					if (!("retried" in retryOutcome)) {
						throw new Error("expected first invalid_grant retry");
					}
					const retryAuthUrl = new URL(retryOutcome.authUrl);
					const retryState = retryAuthUrl.searchParams.get("state") ?? "";
					expect(retryState).not.toBe(clientState1);
					lastNonceFromAuth = retryAuthUrl.searchParams.get("nonce") ?? "";
					lastChallengeFromAuth = retryAuthUrl.searchParams.get("code_challenge") ?? "";

					const forwarded2 = yield* readForwardedCallback(
						`http://127.0.0.1:1455/auth/callback?state=${encodeURIComponent(retryState)}&code=code_m2&client_id=client_dyn_99`,
						clientStart.redirectUri,
					);
					const completedOutcome = yield* signIn.complete(clientStart.attemptId, forwarded2);
					expect("record" in completedOutcome).toBe(true);
					if (!("record" in completedOutcome)) {
						throw new Error("expected sign-in completion");
					}
					const expectedProfileId = deriveProfileId("client_dyn_99", "sub_owner_42", OPENAI_ISSUER);
					expect(completedOutcome.profileId).toBe(expectedProfileId);
					expect(completedOutcome.attempt.phase).toBe("completed");
					expect(JSON.stringify(completedOutcome.attempt)).not.toContain("at_live_");
					expect(JSON.stringify(completedOutcome.attempt)).not.toContain("rt_live_");

					const secondInvalidGrantStart = yield* signIn.start({
						surface: "mobile",
						mode: "returning",
						clientId: "client_dyn_99",
						listen: "client",
						redirectPort: 1455,
						slot: "double-invalid-grant",
					});
					const digUrl1 = new URL(secondInvalidGrantStart.authUrl);
					lastNonceFromAuth = digUrl1.searchParams.get("nonce") ?? "";
					lastChallengeFromAuth = digUrl1.searchParams.get("code_challenge") ?? "";
					failNextInvalidGrant = true;
					const digRetry = yield* signIn.complete(
						secondInvalidGrantStart.attemptId,
						`http://127.0.0.1:1455/auth/callback?state=${encodeURIComponent(digUrl1.searchParams.get("state") ?? "")}&code=c_bad1`,
					);
					expect("retried" in digRetry && digRetry.retried).toBe(true);
					if ("retried" in digRetry) {
						const digUrl2 = new URL(digRetry.authUrl);
						lastNonceFromAuth = digUrl2.searchParams.get("nonce") ?? "";
						lastChallengeFromAuth = digUrl2.searchParams.get("code_challenge") ?? "";
						failNextInvalidGrant = true;
						const digSecondFail = yield* Effect.result(
							signIn.complete(
								secondInvalidGrantStart.attemptId,
								`http://127.0.0.1:1455/auth/callback?state=${encodeURIComponent(digUrl2.searchParams.get("state") ?? "")}&code=c_bad2`,
							),
						);
						expect(digSecondFail._tag).toBe("Failure");
						if (digSecondFail._tag === "Failure") {
							expect(digSecondFail.failure.code).toBe("invalid_grant");
						}
					}

					const writtenFile = join(storeDir, `${completedOutcome.sessionRef}.json`);
					const fileStat = lstatSync(writtenFile);
					expect(fileStat.mode & 0o777).toBe(0o600);

					const gen2Record = { ...completedOutcome.record, generation: 2 };
					yield* sessionStore.write(completedOutcome.sessionRef, gen2Record, {
						expectedGeneration: 1,
						requireStrictGenerationIncrease: true,
					});

					const staleGenRes = yield* Effect.result(
						sessionStore.write(completedOutcome.sessionRef, { ...gen2Record, generation: 1 }),
					);
					expect(staleGenRes._tag).toBe("Failure");
					if (staleGenRes._tag === "Failure") {
						expect(staleGenRes.failure.code).toBe("generation_conflict");
					}

					const strictSameGenRes = yield* Effect.result(
						sessionStore.write(completedOutcome.sessionRef, gen2Record, {
							requireStrictGenerationIncrease: true,
						}),
					);
					expect(strictSameGenRes._tag).toBe("Failure");
					if (strictSameGenRes._tag === "Failure") {
						expect(strictSameGenRes.failure.code).toBe("generation_conflict");
					}

					const corruptRef = makeSessionId(1);
					const corruptFile = join(storeDir, `${corruptRef}.json`);
					writeFileSync(
						corruptFile,
						JSON.stringify({
							v: 1,
							kind: "hudson.session",
							enc: "none",
							record: { corrupt: true },
						}),
						{ mode: 0o600 },
					);
					chmodSync(corruptFile, 0o600);
					const corruptRead = yield* Effect.result(sessionStore.read(corruptRef));
					expect(corruptRead._tag).toBe("Failure");
					if (corruptRead._tag === "Failure") {
						expect(corruptRead.failure.code).toBe("quarantined");
						expect(corruptRead.failure.path).toBeDefined();
						if (corruptRead.failure.path) {
							expect(lstatSync(corruptRead.failure.path).mode & 0o777).toBe(0o400);
						}
					}
					expect(lstatSync(corruptFile, { throwIfNoEntry: false })).toBeUndefined();

					const permRef = makeSessionId(2);
					const permRecord = makeSessionRecord(permRef);
					yield* sessionStore.write(permRef, permRecord);
					const permFile = join(storeDir, `${permRef}.json`);
					chmodSync(permFile, 0o644);
					const permRead = yield* Effect.result(sessionStore.read(permRef));
					expect(permRead._tag).toBe("Failure");
					if (permRead._tag === "Failure") {
						expect(permRead.failure.code).toBe("quarantined");
						expect(permRead.failure.path).toBeDefined();
						if (permRead.failure.path) {
							expect(lstatSync(permRead.failure.path).mode & 0o777).toBe(0o400);
						}
					}
					expect(lstatSync(permFile, { throwIfNoEntry: false })).toBeUndefined();

					const symRef = makeSessionId(3);
					const symTarget = join(tmpRoot, "external-target.json");
					writeFileSync(symTarget, JSON.stringify({ v: 1 }), { mode: 0o600 });
					const symFile = join(storeDir, `${symRef}.json`);
					symlinkSync(symTarget, symFile);
					const symRead = yield* Effect.result(sessionStore.read(symRef));
					expect(symRead._tag).toBe("Failure");
					if (symRead._tag === "Failure") {
						expect(symRead.failure.code).toBe("quarantined");
					}
					expect(lstatSync(symFile, { throwIfNoEntry: false })).toBeUndefined();
					expect(lstatSync(symTarget, { throwIfNoEntry: false })).toBeDefined();
					expect(quarantinedEvents.length).toBe(3);

					const truncRef = makeSessionId(4);
					const truncFile = join(storeDir, `${truncRef}.json`);
					writeFileSync(truncFile, '{"v":1,"kind":"hudson.session","enc":"none","record":', {
						mode: 0o600,
					});
					chmodSync(truncFile, 0o600);
					const truncRead = yield* Effect.result(sessionStore.read(truncRef));
					expect(truncRead._tag).toBe("Failure");
					if (truncRead._tag === "Failure") {
						expect(truncRead.failure.code).toBe("quarantined");
						expect(truncRead.failure.path).toBeDefined();
						if (truncRead.failure.path) {
							expect(lstatSync(truncRead.failure.path).mode & 0o777).toBe(0o400);
						}
					}
					expect(lstatSync(truncFile, { throwIfNoEntry: false })).toBeUndefined();
					expect(quarantinedEvents.length).toBe(4);

					const healthyRef = makeSessionId(5);
					const healthyRecord = makeSessionRecord(healthyRef);
					yield* sessionStore.write(healthyRef, healthyRecord);
					const healthyFile = join(storeDir, `${healthyRef}.json`);
					chmodSync(storeDir, 0o755);
					const dirDriftRead = yield* Effect.result(sessionStore.read(healthyRef));
					expect(dirDriftRead._tag).toBe("Failure");
					if (dirDriftRead._tag === "Failure") {
						expect(dirDriftRead.failure.code).toBe("permission_denied");
					}
					expect(quarantinedEvents.length).toBe(4);
					expect(lstatSync(healthyFile, { throwIfNoEntry: false })).toBeDefined();
					chmodSync(storeDir, 0o700);
					const recoveredHealthy = yield* sessionStore.read(healthyRef);
					expect(recoveredHealthy?.sessionRef).toBe(healthyRef);
				}).pipe(Effect.provide(TestClock.layer())),
			),
		);
	});

	test("2. Refresh crash matrix, custody freeze/turnover, HPKE leases, broker & signed sign-out tombstones", async () => {
		const baseTimeMs = 1_760_100_000_000;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(baseTimeMs);

					const store = yield* makeProtectedSessionStore({ mode: "process-memory" });
					const coalesceRef = makeSessionId(10);
					yield* store.write(
						coalesceRef,
						makeSessionRecord(coalesceRef, { expiresAtMs: baseTimeMs + 30_000 }),
					);

					let refreshHttpCalls = 0;
					const gate = yield* Deferred.make<void>();
					const gatedHttp = (url: string) =>
						Effect.gen(function* () {
							if (url === TEST_DISCOVERY.tokenEndpoint) {
								refreshHttpCalls += 1;
								yield* Deferred.await(gate);
								return new Response(
									JSON.stringify({
										token_type: "Bearer",
										access_token: `at_coalesced_${refreshHttpCalls}`,
										refresh_token: `rt_coalesced_${refreshHttpCalls}`,
										expires_in: 3600,
										scope: OPENAI_SIWC_SCOPE,
									}),
									{ status: 200, headers: { "content-type": "application/json" } },
								);
							}
							return new Response("not found", { status: 404 });
						});

					const coalescingRefresher = yield* makeRefreshCoordinator({
						sessionStore: store,
						discovery: TEST_DISCOVERY,
						http: gatedHttp,
					});

					const fibers = yield* Effect.all(
						Array.from({ length: 5 }, () =>
							Effect.forkChild(coalescingRefresher.refresh(coalesceRef)),
						),
					);
					yield* TestClock.adjust(Duration.millis(0));
					yield* Deferred.succeed(gate, undefined);
					const results = yield* Effect.all(fibers.map((f) => Fiber.join(f)));
					expect(refreshHttpCalls).toBe(1);
					for (const rec of results) {
						expect(rec.generation).toBe(2);
						expect(rec.accessToken).toBe("at_coalesced_1");
					}

					const crashPoints: readonly RefreshCrashPoint[] = [
						"request",
						"receipt",
						"pending",
						"promote",
					];
					for (let idx = 0; idx < crashPoints.length; idx++) {
						const targetPoint = crashPoints[idx] as RefreshCrashPoint;
						const ref = makeSessionId(20 + idx);
						yield* store.write(
							ref,
							makeSessionRecord(ref, { generation: 1, expiresAtMs: baseTimeMs + 30_000 }),
						);

						let httpCount = 0;
						let shouldCrash = true;
						const crashRefresher = yield* makeRefreshCoordinator({
							sessionStore: store,
							discovery: TEST_DISCOVERY,
							http: () => {
								httpCount += 1;
								return Effect.succeed(
									new Response(
										JSON.stringify({
											token_type: "Bearer",
											access_token: `at_${targetPoint}_${httpCount}`,
											refresh_token: `rt_${targetPoint}_${httpCount}`,
											expires_in: 3600,
											scope: OPENAI_SIWC_SCOPE,
										}),
										{ status: 200, headers: { "content-type": "application/json" } },
									),
								);
							},
							onCrashPoint: (point) =>
								shouldCrash && point === targetPoint
									? Effect.fail(
											new CredentialError({
												code: "transient",
												message: `injected crash at ${point}`,
											}),
										)
									: Effect.void,
						});

						const crashed = yield* Effect.result(crashRefresher.refresh(ref, { force: true }));
						expect(crashed._tag).toBe("Failure");
						shouldCrash = false;

						const afterCrash = yield* store.read(ref);
						if (targetPoint === "request" || targetPoint === "receipt") {
							expect(afterCrash?.generation).toBe(1);
							expect(afterCrash?.pendingRotation ?? null).toBeNull();
							const recovered = yield* crashRefresher.refresh(ref, { force: true });
							expect(recovered.generation).toBe(2);
						} else if (targetPoint === "pending") {
							expect(afterCrash?.generation).toBe(1);
							expect(afterCrash?.pendingRotation?.generation).toBe(2);
							const callsBeforeRecover = httpCount;
							const recovered = yield* crashRefresher.recoverPending(ref);
							expect(httpCount).toBe(callsBeforeRecover);
							expect(recovered?.generation).toBe(2);
							expect(recovered?.pendingRotation ?? null).toBeNull();
						} else {
							expect(afterCrash?.generation).toBe(2);
							expect(afterCrash?.pendingRotation ?? null).toBeNull();
							const callsBeforeRecover = httpCount;
							const recovered = yield* crashRefresher.recoverPending(ref);
							expect(httpCount).toBe(callsBeforeRecover);
							expect(recovered?.generation).toBe(2);
						}
					}

					const recipientKp = p256Keygen();
					const recipientJwk = p256PublicKeyToJwk(recipientKp.publicKey);
					const sealedOk = yield* sealGrant({
						leaseId: TEST_LEASE_ID,
						hostId: TEST_HOST,
						recipientId: TEST_PRINCIPAL,
						profileId: TEST_PROFILE,
						placementEpoch: 3,
						recipientPublicKey: recipientJwk,
						accessToken: "at_leased_secret_v1",
						generation: 2,
						expiresAtMs: baseTimeMs + 1_800_000,
						nowMs: baseTimeMs,
					});
					expect(sealedOk.domain).toBe("hudson/cred-lease/v1");

					const openedOk = yield* openGrant(
						{
							leaseId: TEST_LEASE_ID,
							hostId: TEST_HOST,
							recipientId: TEST_PRINCIPAL,
							profileId: TEST_PROFILE,
							placementEpoch: 3,
						},
						recipientKp.privateKey,
						sealedOk,
					);
					expect(Redacted.value(openedOk.accessToken)).toBe("at_leased_secret_v1");

					const ttlTooLong = yield* Effect.result(
						sealGrant({
							leaseId: TEST_LEASE_ID,
							hostId: TEST_HOST,
							recipientId: TEST_PRINCIPAL,
							profileId: TEST_PROFILE,
							placementEpoch: 3,
							recipientPublicKey: recipientJwk,
							accessToken: "at_too_long",
							generation: 2,
							expiresAtMs: baseTimeMs + LEASE_MAX_TTL_MS + 1_000,
							nowMs: baseTimeMs,
						}),
					);
					expect(ttlTooLong._tag).toBe("Failure");
					if (ttlTooLong._tag === "Failure") {
						expect(ttlTooLong.failure.code).toBe("ttl_exceeded");
					}

					const tamperedAadCases = [
						{ ...sealedOk, aad: { ...sealedOk.aad, placementEpoch: 4 } },
						{
							...sealedOk,
							aad: { ...sealedOk.aad, expiresAtMs: sealedOk.aad.expiresAtMs + 1_000 },
						},
						{ ...sealedOk, aad: { ...sealedOk.aad, profileId: TEST_PROFILE_ALT } },
					];
					for (const tampered of tamperedAadCases) {
						const opened = yield* Effect.result(
							openGrant(
								{
									leaseId: TEST_LEASE_ID,
									hostId: TEST_HOST,
									recipientId: TEST_PRINCIPAL,
									profileId: TEST_PROFILE,
									placementEpoch: 3,
								},
								recipientKp.privateKey,
								tampered,
							),
						);
						expect(opened._tag).toBe("Failure");
					}

					const leaseDb = bunSqliteToSqlExecutor(
						yield* openSqliteDatabase(
							join(createCanonicalTempDir("hudson-lease-db-"), "host.sqlite"),
							"service",
						),
					);
					let custodianGen = 2;
					const custodian = yield* makeCredentialCustodian({
						db: leaseDb,
						verifyRecipientPlacement: () =>
							Effect.succeed({
								kind: "admitted" as const,
								publicKey: recipientJwk,
								revision: "rev-1",
								membershipSeq: 1,
								placementEpoch: 3,
							}),
						credentialSource: {
							getAccessToken: () =>
								Effect.succeed({
									accessToken: Redacted.make(`at_custodian_gen_${custodianGen}`),
									tokenId: computeTokenId(`at_custodian_gen_${custodianGen}`),
									generation: custodianGen,
									expiresAtMs: baseTimeMs + 900_000,
								}),
						},
					});

					const issuedGen2 = yield* custodian.issueGrant({
						leaseId: TEST_LEASE_ID,
						hostId: TEST_HOST,
						recipientId: TEST_PRINCIPAL,
						profileId: TEST_PROFILE,
						threads: [TEST_THREAD_A],
					});

					const lessee = yield* makeCredentialLessee({
						db: leaseDb,
						leaseId: TEST_LEASE_ID,
						custodianHostId: TEST_HOST,
						recipientId: TEST_PRINCIPAL,
						profileId: TEST_PROFILE,
						placementEpoch: 3,
						recipientKey: recipientKp.privateKey,
						enableBackgroundTasks: false,
					});

					expect(yield* lessee.installGrant(TEST_HOST, issuedGen2)).toBe("ok");
					const staleInstall = yield* Effect.result(lessee.installGrant(TEST_HOST, issuedGen2));
					expect(staleInstall._tag).toBe("Failure");
					if (staleInstall._tag === "Failure") {
						expect(staleInstall.failure.code).toBe("generation_stale");
					}

					custodianGen = 3;
					const issuedGen3 = yield* custodian.issueGrant({
						leaseId: TEST_LEASE_ID,
						hostId: TEST_HOST,
						recipientId: TEST_PRINCIPAL,
						profileId: TEST_PROFILE,
						threads: [TEST_THREAD_A],
					});
					expect(yield* lessee.installGrant(TEST_HOST, issuedGen3)).toBe("ok");

					const binding: RunnerBinding = {
						hostId: TEST_HOST,
						threadId: TEST_THREAD_A,
						profileId: TEST_PROFILE,
						placementEpoch: 3,
						role: "runner",
					};
					const leasedTok = yield* lessee.token({ binding });
					expect(issuedGen2.generation).toBe(1);
					expect(issuedGen3.generation).toBe(2);
					expect(leasedTok.generation).toBe(2);
					expect(leasedTok.shortGrant).toBe(false);

					const revNotices = yield* custodian.revokeProfile(TEST_PROFILE, "signout");
					expect(revNotices.length).toBe(1);
					const firstRevNotice = revNotices[0];
					if (!firstRevNotice) throw new Error("expected revocation notice");
					expect(yield* lessee.revoke(TEST_HOST, firstRevNotice)).toBe(true);
					const revokedToken = yield* Effect.result(lessee.token({ binding }));
					expect(revokedToken._tag).toBe("Failure");
					if (revokedToken._tag === "Failure") {
						expect(revokedToken.failure.code).toBe("revoked");
					}

					const renewLeaseId = Schema.decodeSync(CredentialLeaseId)(`cl_${makeUlid(41)}`);
					const renewGrantLifetimeMs = 3_600_000;
					const minRenewDelayMs =
						renewGrantLifetimeMs - LEASE_RENEW_BEFORE_MS - LEASE_RENEW_JITTER_MS;
					const maxRenewDelayMs =
						renewGrantLifetimeMs - LEASE_RENEW_BEFORE_MS + LEASE_RENEW_JITTER_MS;
					const renewalTimesMs: number[] = [];
					const scheduledDelaysMs: number[] = [];
					let nextInstallWaiter: Deferred.Deferred<number> | undefined;
					let nextAutoGen = 1;
					const issueAutoGrant = () =>
						Effect.gen(function* () {
							const nowMs = yield* Clock.currentTimeMillis;
							const gen = nextAutoGen++;
							return yield* sealGrant({
								leaseId: renewLeaseId,
								hostId: TEST_HOST,
								recipientId: TEST_PRINCIPAL,
								profileId: TEST_PROFILE,
								placementEpoch: 3,
								recipientPublicKey: recipientJwk,
								accessToken: `at_auto_renew_${gen}`,
								generation: gen,
								expiresAtMs: nowMs + renewGrantLifetimeMs,
								nowMs,
							});
						});

					const autoRenewLessee = yield* makeCredentialLessee({
						db: leaseDb,
						leaseId: renewLeaseId,
						custodianHostId: TEST_HOST,
						recipientId: TEST_PRINCIPAL,
						profileId: TEST_PROFILE,
						placementEpoch: 3,
						recipientKey: recipientKp.privateKey,
						enableBackgroundTasks: true,
						watchdogIntervalMs: 0,
						jitterSeed: 7,
						requestRenewal: () =>
							Effect.gen(function* () {
								const nowMs = yield* Clock.currentTimeMillis;
								renewalTimesMs.push(nowMs);
								return yield* issueAutoGrant();
							}),
						onGrantInstalled: (info) =>
							Effect.gen(function* () {
								if (info.nextRenewalDelayMs !== undefined) {
									scheduledDelaysMs.push(info.nextRenewalDelayMs);
								}
								if (nextInstallWaiter) {
									const waiter = nextInstallWaiter;
									nextInstallWaiter = undefined;
									yield* Deferred.succeed(waiter, info.generation);
								}
							}),
					});

					const initialAutoGrant = yield* issueAutoGrant();
					expect(yield* autoRenewLessee.installGrant(TEST_HOST, initialAutoGrant)).toBe("ok");
					yield* TestClock.adjust(Duration.millis(0));

					for (let cycle = 1; cycle <= 3; cycle++) {
						const cycleStartMs = yield* Clock.currentTimeMillis;
						const installedDeferred = yield* Deferred.make<number>();
						nextInstallWaiter = installedDeferred;
						const dueInMs = scheduledDelaysMs[cycle - 1] ?? maxRenewDelayMs;
						yield* TestClock.adjust(Duration.millis(dueInMs - 1));
						expect(renewalTimesMs.length).toBe(cycle - 1);
						yield* TestClock.adjust(Duration.millis(1));
						const installedGen = yield* Deferred.await(installedDeferred);
						yield* TestClock.adjust(Duration.millis(0));
						expect(installedGen).toBe(cycle + 1);
						expect(renewalTimesMs.length).toBe(cycle);
						const deltaMs = (renewalTimesMs[cycle - 1] ?? 0) - cycleStartMs;
						expect(deltaMs).toBeGreaterThanOrEqual(minRenewDelayMs);
						expect(deltaMs).toBeLessThanOrEqual(maxRenewDelayMs);
						const scheduledDelay = scheduledDelaysMs[cycle] ?? -1;
						expect(scheduledDelay).toBeGreaterThanOrEqual(minRenewDelayMs);
						expect(scheduledDelay).toBeLessThanOrEqual(maxRenewDelayMs);
					}
					expect((yield* autoRenewLessee.state()).generation).toBe(4);

					let transientAttempts = 0;
					let retryNextGen = 1;
					let retryFirstDelayMs = 0;
					const retryRecoveredDeferred = yield* Deferred.make<number>();
					const retryLeaseId = Schema.decodeSync(CredentialLeaseId)(`cl_${makeUlid(42)}`);
					const retryLessee = yield* makeCredentialLessee({
						db: leaseDb,
						leaseId: retryLeaseId,
						custodianHostId: TEST_HOST,
						recipientId: TEST_PRINCIPAL,
						profileId: TEST_PROFILE,
						placementEpoch: 3,
						recipientKey: recipientKp.privateKey,
						enableBackgroundTasks: true,
						watchdogIntervalMs: 0,
						jitterSeed: 11,
						onGrantInstalled: (info) =>
							Effect.gen(function* () {
								if (info.generation === 1 && info.nextRenewalDelayMs !== undefined) {
									retryFirstDelayMs = info.nextRenewalDelayMs;
								}
								if (info.generation >= 2) {
									yield* Deferred.succeed(retryRecoveredDeferred, info.generation);
								}
							}),
						requestRenewal: () =>
							Effect.gen(function* () {
								transientAttempts += 1;
								if (transientAttempts <= 2) {
									return yield* Effect.fail(
										new LeaseError({
											code: "seal_failed",
											message: `transient authority outage #${transientAttempts}`,
										}),
									);
								}
								const nowMs = yield* Clock.currentTimeMillis;
								const gen = retryNextGen++;
								return yield* sealGrant({
									leaseId: retryLeaseId,
									hostId: TEST_HOST,
									recipientId: TEST_PRINCIPAL,
									profileId: TEST_PROFILE,
									placementEpoch: 3,
									recipientPublicKey: recipientJwk,
									accessToken: `at_retry_recover_${gen}`,
									generation: gen,
									expiresAtMs: nowMs + renewGrantLifetimeMs,
									nowMs,
								});
							}),
					});
					const retryInitNow = yield* Clock.currentTimeMillis;
					const retryInitialGrant = yield* sealGrant({
						leaseId: retryLeaseId,
						hostId: TEST_HOST,
						recipientId: TEST_PRINCIPAL,
						profileId: TEST_PROFILE,
						placementEpoch: 3,
						recipientPublicKey: recipientJwk,
						accessToken: "at_retry_init_1",
						generation: retryNextGen++,
						expiresAtMs: retryInitNow + renewGrantLifetimeMs,
						nowMs: retryInitNow,
					});
					expect(yield* retryLessee.installGrant(TEST_HOST, retryInitialGrant)).toBe("ok");
					expect(retryFirstDelayMs).toBeGreaterThan(0);
					yield* TestClock.adjust(Duration.millis(retryFirstDelayMs));
					expect(transientAttempts).toBe(1);
					expect((yield* retryLessee.state()).generation).toBe(1);
					yield* TestClock.adjust(Duration.millis(1_000));
					expect(transientAttempts).toBe(2);
					expect((yield* retryLessee.state()).generation).toBe(1);
					yield* TestClock.adjust(Duration.millis(1_999));
					expect(transientAttempts).toBe(2);
					yield* TestClock.adjust(Duration.millis(1));
					const recoveredGen = yield* Deferred.await(retryRecoveredDeferred);
					yield* TestClock.adjust(Duration.millis(0));
					expect(transientAttempts).toBe(3);
					expect(recoveredGen).toBe(2);
					expect((yield* retryLessee.state()).generation).toBe(2);
					expect((yield* retryLessee.state()).availability).toBe("available");

					const interruptRef = makeSessionId(29);
					yield* store.write(
						interruptRef,
						makeSessionRecord(interruptRef, {
							refreshToken: "rt_0_int",
							generation: 1,
							expiresAtMs: baseTimeMs + 30_000,
						}),
					);
					const httpEntered = yield* Deferred.make<void>();
					const releaseHttp = yield* Deferred.make<void>();
					const interruptRefresher = yield* makeRefreshCoordinator({
						sessionStore: store,
						discovery: TEST_DISCOVERY,
						http: (url) =>
							Effect.gen(function* () {
								if (url === TEST_DISCOVERY.tokenEndpoint) {
									yield* Deferred.succeed(httpEntered, undefined);
									yield* Deferred.await(releaseHttp);
									return new Response(
										JSON.stringify({
											token_type: "Bearer",
											access_token: "at_1_int",
											refresh_token: "rt_1_int",
											expires_in: 3600,
											scope: OPENAI_SIWC_SCOPE,
										}),
										{ status: 200, headers: { "content-type": "application/json" } },
									);
								}
								return new Response("not found", { status: 404 });
							}),
					});
					const leaderFiber = yield* Effect.forkChild(
						interruptRefresher.refresh(interruptRef, { force: true }),
					);
					yield* Deferred.await(httpEntered);
					yield* Fiber.interrupt(leaderFiber);
					yield* Deferred.succeed(releaseHttp, undefined);
					yield* interruptRefresher.drain();
					const afterInterruptRec = yield* store.read(interruptRef);
					expect(afterInterruptRec?.refreshToken).toBe("rt_1_int");
					expect(afterInterruptRec?.generation).toBe(2);

					const hungRef = makeSessionId(28);
					yield* store.write(
						hungRef,
						makeSessionRecord(hungRef, {
							refreshToken: "rt_0_hung",
							generation: 1,
							expiresAtMs: baseTimeMs + 30_000,
						}),
					);
					const hungEntered = yield* Deferred.make<void>();
					const hungRefresher = yield* makeRefreshCoordinator({
						sessionStore: store,
						discovery: TEST_DISCOVERY,
						exchangeTimeoutMs: 5_000,
						http: () =>
							Effect.gen(function* () {
								yield* Deferred.succeed(hungEntered, undefined);
								return yield* Effect.never;
							}),
					});
					const hungFiber = yield* Effect.forkChild(
						Effect.result(hungRefresher.refresh(hungRef, { force: true })),
					);
					yield* Deferred.await(hungEntered);
					yield* TestClock.adjust(Duration.millis(5_000));
					const hungOutcome = yield* Fiber.join(hungFiber);
					expect(hungOutcome._tag).toBe("Failure");
					if (hungOutcome._tag === "Failure") {
						expect(hungOutcome.failure.code).toBe("transient");
					}
					yield* hungRefresher.drain();

					yield* TestClock.setTime(baseTimeMs);

					const brokerRef = makeSessionId(30);
					yield* store.write(
						brokerRef,
						makeSessionRecord(brokerRef, {
							accessToken: "at_short_grant",
							expiresAtMs: baseTimeMs + 180_000,
							earliestRefreshAtMs: baseTimeMs + 300_000,
						}),
					);
					const broker = yield* makeCredentialBroker({
						sessionStore: store,
						refresher: coalescingRefresher,
						authorization: {
							verifyCallerBinding: (b) => Effect.succeed(b.threadId === TEST_THREAD_A),
							lookupProfile: (profileId) =>
								Effect.succeed({
									profileId,
									sessionRef: brokerRef,
									role: "authority" as const,
									connection: "connected" as const,
									planUsage: "enabled" as const,
									admission: "ok" as const,
									limitState: "ok" as const,
								}),
						},
					});

					const boundRunner = broker.forRunner(binding);
					const shortGrant = yield* boundRunner.token({ binding });
					expect(shortGrant.shortGrant).toBe(true);
					expect(Redacted.value(shortGrant.accessToken)).toBe("at_short_grant");

					const wrongBindingRes = yield* Effect.result(
						boundRunner.token({
							binding: { ...binding, threadId: TEST_THREAD_B },
						}),
					);
					expect(wrongBindingRes._tag).toBe("Failure");
					if (wrongBindingRes._tag === "Failure") {
						expect(wrongBindingRes.failure.code).toBe("scope_denied");
					}

					yield* store.write(
						brokerRef,
						makeSessionRecord(brokerRef, {
							generation: 2,
							accessToken: "at_sub_60s",
							expiresAtMs: baseTimeMs + 30_000,
							earliestRefreshAtMs: baseTimeMs + 120_000,
						}),
					);
					const subMinValidity = yield* Effect.result(boundRunner.token({ binding }));
					expect(subMinValidity._tag).toBe("Failure");
					if (subMinValidity._tag === "Failure") {
						expect(subMinValidity.failure.code).toBe("rate_limited");
					}

					yield* store.write(
						brokerRef,
						makeSessionRecord(brokerRef, {
							generation: 3,
							accessToken: "at_too_short_after_refresh",
							expiresAtMs: baseTimeMs + 30_000,
							earliestRefreshAtMs: null,
						}),
					);
					const shortExpiryRefresher = yield* makeRefreshCoordinator({
						sessionStore: store,
						discovery: TEST_DISCOVERY,
						http: () =>
							Effect.succeed(
								new Response(
									JSON.stringify({
										token_type: "Bearer",
										access_token: "at_only_30s",
										refresh_token: "rt_only_30s",
										expires_in: 30,
										scope: OPENAI_SIWC_SCOPE,
									}),
									{ status: 200, headers: { "content-type": "application/json" } },
								),
							),
					});
					const shortBroker = yield* makeCredentialBroker({
						sessionStore: store,
						refresher: shortExpiryRefresher,
						authorization: {
							verifyCallerBinding: () => Effect.succeed(true),
							lookupProfile: (profileId) =>
								Effect.succeed({
									profileId,
									sessionRef: brokerRef,
									role: "authority" as const,
									connection: "connected" as const,
									planUsage: "enabled" as const,
									admission: "ok" as const,
									limitState: "ok" as const,
								}),
						},
					});
					const expiredMinRes = yield* Effect.result(shortBroker.token({ binding }));
					expect(expiredMinRes._tag).toBe("Failure");
					if (expiredMinRes._tag === "Failure") {
						expect(expiredMinRes.failure.code).toBe("expired");
					}

					const custodyStore = yield* makeProtectedSessionStore({ mode: "process-memory" });
					const custodyRef = makeSessionId(40);
					yield* custodyStore.write(
						custodyRef,
						makeSessionRecord(custodyRef, {
							expiresAtMs: baseTimeMs + 5 * 60_000,
							generation: 1,
						}),
					);

					let refreshTtlSeconds = 600;
					const custodyRefresher = yield* makeRefreshCoordinator({
						sessionStore: custodyStore,
						discovery: TEST_DISCOVERY,
						http: () =>
							Effect.succeed(
								new Response(
									JSON.stringify({
										token_type: "Bearer",
										access_token: `at_custody_${refreshTtlSeconds}`,
										refresh_token: `rt_custody_${refreshTtlSeconds}`,
										expires_in: refreshTtlSeconds,
										scope: OPENAI_SIWC_SCOPE,
									}),
									{ status: 200, headers: { "content-type": "application/json" } },
								),
							),
					});

					let successorCommitted = false;
					let successorGone = false;
					let turnoverBegun = false;
					const turnoverKeys: string[] = [];
					const makePort = (
						role: "active" | "successor",
						epoch: number,
					): SandboxGenerationPort => ({
						fence: { hostId: TEST_HOST, sandboxId: TEST_SANDBOX, epoch },
						claim: () => Effect.succeed(role),
						isSuperseded: () => role === "active" && successorCommitted,
						beginTurnover: () =>
							Effect.sync(() => {
								turnoverBegun = true;
							}),
						turnoverInProgress: () => Effect.sync(() => turnoverBegun),
						abandonTurnover: () =>
							Effect.sync(() => {
								turnoverBegun = false;
							}),
						commitTurnover: (_ref, _rot, key) =>
							Effect.sync(() => {
								turnoverKeys.push(key);
								successorCommitted = true;
							}),
						confirmSuccessorCommitted: () => Effect.succeed(successorCommitted),
						confirmSuccessorGone: () => Effect.succeed(successorGone),
					});

					const activeCustody = yield* makeCustodyController({
						port: makePort("active", 1),
						sessionStore: custodyStore,
						refresher: custodyRefresher,
					});

					const freezeShort = yield* Effect.result(activeCustody.freeze());
					expect(freezeShort._tag).toBe("Failure");
					if (freezeShort._tag === "Failure") {
						expect(freezeShort.failure.detail).toBe("turnover_token_too_short");
					}

					const unfreezeDenied = yield* Effect.result(activeCustody.unfreeze());
					expect(unfreezeDenied._tag).toBe("Failure");
					if (unfreezeDenied._tag === "Failure") {
						expect(unfreezeDenied.failure.detail).toBe("successor_not_confirmed_gone");
					}

					successorGone = true;
					yield* activeCustody.unfreeze();
					yield* activeCustody.assertActive();

					refreshTtlSeconds = 2_400;
					const frozenSummary = yield* activeCustody.freeze();
					expect(frozenSummary.frozen).toBe(true);
					expect(frozenSummary.readyUntilMs - baseTimeMs).toBeGreaterThanOrEqual(
						CUSTODY_FREEZE_MIN_READINESS_MS,
					);

					const assertWhileFrozen = yield* Effect.result(activeCustody.assertActive());
					expect(assertWhileFrozen._tag).toBe("Failure");

					const retireUnconfirmed = yield* Effect.result(activeCustody.retire());
					expect(retireUnconfirmed._tag).toBe("Failure");
					if (retireUnconfirmed._tag === "Failure") {
						expect(retireUnconfirmed.failure.detail).toBe("successor_commit_unconfirmed");
					}

					const successorCustody = yield* makeCustodyController({
						port: makePort("successor", 2),
						sessionStore: custodyStore,
						refresher: custodyRefresher,
					});
					const custodyRow = yield* custodyStore.read(custodyRef);
					if (!custodyRow) throw new Error("expected custody session row");
					const rotatedGen = custodyRow.generation + 1;
					yield* successorCustody.observeRotation(custodyRef, rotatedGen);
					expect(turnoverKeys).toEqual([
						sandboxCheckpointEffectKey(
							{ hostId: TEST_HOST, sandboxId: TEST_SANDBOX, epoch: 2 },
							custodyRef,
							rotatedGen,
						),
					]);

					yield* activeCustody.retire();
					expect(yield* custodyStore.read(custodyRef)).toBeNull();

					const tombstoneKeys = generateTombstoneKeyPair();
					const otherKeys = generateTombstoneKeyPair();
					const signedTombstone = signProfileTombstone(
						{
							accountId: TEST_ACCOUNT,
							profileId: TEST_PROFILE,
							by: TEST_PRINCIPAL,
							atMs: baseTimeMs,
						},
						tombstoneKeys.privateKeyPem,
					);
					expect(verifyProfileTombstone(signedTombstone, tombstoneKeys.publicKeyPem)).toBe(true);
					expect(verifyProfileTombstone(signedTombstone, otherKeys.publicKeyPem)).toBe(false);
					expect(
						verifyProfileTombstone(
							{
								...signedTombstone,
								payload: { ...signedTombstone.payload, atMs: baseTimeMs + 1 },
							},
							tombstoneKeys.publicKeyPem,
						),
					).toBe(false);

					const signOutStore = yield* makeProtectedSessionStore({ mode: "process-memory" });
					const signOutRef = makeSessionId(50);
					yield* signOutStore.write(signOutRef, makeSessionRecord(signOutRef));
					const order: string[] = [];
					const queuedTombstones: string[] = [];

					const signOut = yield* makeSignOutCoordinator({
						sessionStore: signOutStore,
						signingPrivateKey: tombstoneKeys.privateKeyPem,
						discovery: TEST_DISCOVERY,
						http: (url) => {
							order.push(`revoke:${url}`);
							return Effect.succeed(new Response("", { status: 200 }));
						},
						fenceProfile: () =>
							Effect.sync(() => {
								order.push("fence");
							}),
						drainStreams: () =>
							Effect.sync(() => {
								order.push("drain");
							}),
						peerHosts: () => Effect.succeed([TEST_HOST_PEER]),
						deliverTombstone: () =>
							Effect.sync(() => {
								order.push("deliver");
								return false;
							}),
						enqueueSealedTombstone: (_hostId, key) =>
							Effect.sync(() => {
								order.push("enqueue");
								queuedTombstones.push(key);
							}),
					});

					const signOutReqId = makeRequestId(501);
					const signOutResult = yield* signOut.signOut({
						requestId: signOutReqId,
						accountId: TEST_ACCOUNT,
						profileId: TEST_PROFILE,
						by: TEST_PRINCIPAL,
						sessionRef: signOutRef,
					});
					expect(signOutResult.revocation).toBe("confirmed");
					expect(verifyProfileTombstone(signOutResult.tombstone, tombstoneKeys.publicKeyPem)).toBe(
						true,
					);
					expect(signOutResult.pendingHosts).toEqual([TEST_HOST_PEER]);
					expect(queuedTombstones.length).toBe(1);
					expect(yield* signOut.isProfileFenced(TEST_PROFILE)).toBe(true);
					expect(yield* signOutStore.read(signOutRef)).toBeNull();
					expect(order[0]).toBe("fence");
					expect(order[1]).toBe("drain");
					expect(order[2]).toBe(`revoke:${TEST_DISCOVERY.revocationEndpoint}`);

					const idempotentReplay = yield* signOut.signOut({
						requestId: signOutReqId,
						accountId: TEST_ACCOUNT,
						profileId: TEST_PROFILE,
						by: TEST_PRINCIPAL,
						sessionRef: signOutRef,
					});
					expect(idempotentReplay.tombstone.signature).toBe(signOutResult.tombstone.signature);
				}).pipe(Effect.provide(TestClock.layer())),
			),
		);
	});

	test("3. Differential SSE fuzzing (fast-check) & guarded transport security invariants", async () => {
		const encoder = new TextEncoder();
		const lineEndArb = fc.constantFrom("\n", "\r", "\r\n");
		const safeTextArb = fc.string({
			unit: fc.constantFrom("a", "Z", "0", " ", ":", "-", "{", "}", "é", "日", "🚀", "🧪", "𐐷"),
			minLength: 0,
			maxLength: 18,
		});
		const sseEventArb = fc.record({
			comment: fc.option(safeTextArb, { nil: undefined }),
			event: fc.option(fc.constantFrom("message", "response.delta", "ping", "🚀evt"), {
				nil: undefined,
			}),
			id: fc.option(fc.constantFrom("1", "ev-42", "id_🧪"), { nil: undefined }),
			retry: fc.option(fc.integer({ min: 0, max: 5000 }), { nil: undefined }),
			dataLines: fc.array(safeTextArb, { minLength: 0, maxLength: 4 }),
			eol: lineEndArb,
		});

		const parseWithChunkSizes = (bytes: Uint8Array, sizes: readonly number[]): SseFrame[] => {
			const parser = new SseFrameParser();
			const out: SseFrame[] = [];
			let offset = 0;
			let idx = 0;
			while (offset < bytes.byteLength) {
				const step = sizes[idx % sizes.length] ?? 1;
				const next = Math.min(bytes.byteLength, offset + Math.max(1, step));
				out.push(...parser.push(bytes.subarray(offset, next)));
				offset = next;
				idx += 1;
			}
			out.push(...parser.finish());
			return out;
		};

		fc.assert(
			fc.property(
				fc.boolean(),
				fc.array(sseEventArb, { minLength: 1, maxLength: 8 }),
				fc.array(fc.integer({ min: 1, max: 19 }), { minLength: 1, maxLength: 16 }),
				(withBom, events, randomSizes) => {
					let wire = "";
					for (const ev of events) {
						if (ev.comment !== undefined) wire += `:${ev.comment}${ev.eol}`;
						if (ev.event !== undefined) wire += `event: ${ev.event}${ev.eol}`;
						if (ev.id !== undefined) wire += `id: ${ev.id}${ev.eol}`;
						if (ev.retry !== undefined) wire += `retry: ${ev.retry}${ev.eol}`;
						for (const line of ev.dataLines) {
							wire += `data: ${line}${ev.eol}`;
						}
						wire += ev.eol;
					}
					const bodyBytes = encoder.encode(wire);
					const fullBytes = withBom ? new Uint8Array([0xef, 0xbb, 0xbf, ...bodyBytes]) : bodyBytes;

					const refParser = new SseFrameParser();
					const reference = [...refParser.push(fullBytes), ...refParser.finish()];

					expect(parseWithChunkSizes(fullBytes, [1])).toEqual(reference);
					expect(parseWithChunkSizes(fullBytes, [7])).toEqual(reference);
					expect(parseWithChunkSizes(fullBytes, randomSizes)).toEqual(reference);
				},
			),
			{ numRuns: 50 },
		);

		const streamedBytes = new Uint8Array([
			0xef,
			0xbb,
			0xbf,
			...encoder.encode("event: delta\r\ndata: hello 🚀\r\ndata: world\r\n\r\n"),
		]);
		const oneByteChunks = Array.from({ length: streamedBytes.byteLength }, (_, i) =>
			streamedBytes.subarray(i, i + 1),
		);
		const parsedStreamFrames = await Effect.runPromise(
			Stream.runCollect(parseSseBytes(Stream.fromIterable(oneByteChunks), { idleTimeoutMs: 0 })),
		);
		expect(parsedStreamFrames).toEqual([{ event: "delta", data: "hello 🚀\nworld" }]);

		const invalidUtf8Parser = new SseFrameParser();
		expect(() => invalidUtf8Parser.push(new Uint8Array([0xff, 0xfe]))).toThrow();
		const tinyLimitParser = new SseFrameParser({ maxFrameBytes: 8 });
		expect(() => tinyLimitParser.push(encoder.encode("data: 1234567890\n\n"))).toThrow();

		await Effect.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(1_760_200_000_000);
				const testClock = yield* Clock.Clock;

				const forbiddenOrigin = yield* Effect.result(
					sendGuardedRequest(
						{
							clock: testClock,
							baseFetch: async () => new Response("ok"),
						},
						"https://evil.example/v1/responses",
						{ method: "POST", body: "{}" },
					),
				);
				expect(forbiddenOrigin._tag).toBe("Failure");
				if (forbiddenOrigin._tag === "Failure") {
					expect(forbiddenOrigin.failure.code).toBe("origin_forbidden");
				}

				let redirectFetchCalls = 0;
				const redirectRes = yield* Effect.result(
					sendGuardedRequest(
						{
							clock: testClock,
							baseFetch: async (_url, init) => {
								redirectFetchCalls += 1;
								expect(init?.redirect).toBe("manual");
								return new Response(null, {
									status: 302,
									headers: { location: "https://evil.example/steal" },
								});
							},
						},
						`${OPENAI_API_RESOURCE}/responses`,
						{ method: "POST", body: "{}" },
					),
				);
				expect(redirectFetchCalls).toBe(1);
				expect(redirectRes._tag).toBe("Failure");
				if (redirectRes._tag === "Failure") {
					expect(redirectRes.failure.code).toBe("redirect_forbidden");
				}

				let capturedHeaders: Headers | undefined;
				let capturedBody: Uint8Array | undefined;
				const largePayload = JSON.stringify({ pad: "x".repeat(ZSTD_THRESHOLD_BYTES + 2048) });
				let dispatchMeta:
					| {
							readonly compressed: boolean;
							readonly plainBytes: number;
							readonly wireBytes: number;
					  }
					| undefined;

				const zstdResponse = yield* sendGuardedRequest(
					{
						clock: testClock,
						capabilities: { zstd: "yes" },
						onDispatch: (info) => {
							dispatchMeta = info;
						},
						baseFetch: async (_url, init) => {
							capturedHeaders = new Headers(init?.headers);
							capturedBody = init?.body instanceof Uint8Array ? init.body : undefined;
							return new Response(JSON.stringify({ ok: true }), { status: 200 });
						},
					},
					`${OPENAI_API_RESOURCE}/responses`,
					{
						method: "POST",
						headers: {
							authorization: "Bearer tok_ok",
							"content-type": "application/json",
							"x-client-request-id": "req-1",
							"x-secret-leak": "must-be-stripped",
							cookie: "session=forbidden",
						},
						body: largePayload,
					},
				);
				expect(zstdResponse.status).toBe(200);
				expect(capturedHeaders?.get("authorization")).toBe("Bearer tok_ok");
				expect(capturedHeaders?.get("content-encoding")).toBe("zstd");
				expect(capturedHeaders?.get("x-secret-leak")).toBeNull();
				expect(capturedHeaders?.get("cookie")).toBeNull();
				if (!dispatchMeta || !capturedBody)
					throw new Error("expected zstd dispatch metadata and body");
				expect(dispatchMeta.compressed).toBe(true);
				expect(dispatchMeta.wireBytes).toBeLessThan(dispatchMeta.plainBytes);
				expect(new TextDecoder().decode(zstdDecompressSync(capturedBody))).toBe(largePayload);

				const oversizedUncompressed = yield* Effect.result(
					sendGuardedRequest(
						{
							clock: testClock,
							capabilities: { zstd: "no" },
							baseFetch: async () => new Response("never"),
						},
						`${OPENAI_API_RESOURCE}/responses`,
						{
							method: "POST",
							body: "a".repeat(UNCOMPRESSED_REFUSAL_BYTES + 1),
						},
					),
				);
				expect(oversizedUncompressed._tag).toBe("Failure");
				if (oversizedUncompressed._tag === "Failure") {
					expect(oversizedUncompressed.failure.code).toBe("payload_too_large");
				}

				expect(isLargeProxy503(503, 128, "text/html", "<html>503</html>")).toBe(true);
				expect(isLargeProxy503(503, 128, "application/json", '{"error":"busy"}')).toBe(false);

				const proxy503Res = yield* Effect.result(
					sendGuardedRequest(
						{
							clock: testClock,
							baseFetch: async () =>
								new Response("<!doctype html><html><body>503 Service Unavailable</body></html>", {
									status: 503,
									headers: { "content-type": "text/html", "retry-after": "7" },
								}),
						},
						`${OPENAI_API_RESOURCE}/responses`,
						{ method: "POST", body: "{}" },
					),
				);
				expect(proxy503Res._tag).toBe("Failure");
				if (proxy503Res._tag === "Failure") {
					expect(proxy503Res.failure.code).toBe("proxy_large_503");
					expect(proxy503Res.failure.retryAfterMs).toBe(7_000);
				}

				const json503Res = yield* sendGuardedRequest(
					{
						clock: testClock,
						baseFetch: async () =>
							new Response(JSON.stringify({ error: { code: "temporarily_unavailable" } }), {
								status: 503,
								headers: { "content-type": "application/json" },
							}),
					},
					`${OPENAI_API_RESOURCE}/responses`,
					{ method: "POST", body: "{}" },
				);
				expect(json503Res.status).toBe(503);

				const headerTimeoutFiber = yield* Effect.forkChild(
					Effect.result(
						sendGuardedRequest(
							{
								clock: testClock,
								headerTimeoutMs: 5_000,
								baseFetch: (_url, init) =>
									new Promise<Response>((_resolve, reject) => {
										init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
											once: true,
										});
									}),
							},
							`${OPENAI_API_RESOURCE}/responses`,
							{ method: "POST", body: "{}" },
						),
					),
				);
				yield* TestClock.adjust(Duration.millis(5_000));
				const headerTimeoutOutcome = yield* Fiber.join(headerTimeoutFiber);
				expect(headerTimeoutOutcome._tag).toBe("Failure");
				if (headerTimeoutOutcome._tag === "Failure") {
					expect(headerTimeoutOutcome.failure.code).toBe("header_timeout");
				}

				const guardedFetch = createHudsonGuardedFetch({
					clock: testClock,
					eventIdleTimeoutMs: 2_000,
					baseFetch: async () =>
						new Response(
							new ReadableStream<Uint8Array>({
								start() {},
							}),
							{ status: 200, headers: { "content-type": "text/event-stream" } },
						),
				});
				const idleRes = yield* guardedFetch.send(`${OPENAI_API_RESOURCE}/responses`, {
					method: "POST",
					body: "{}",
				});
				if (!idleRes.body) throw new Error("expected idle response body");
				const reader = idleRes.body.getReader();
				const readPromise = reader.read().catch((err: unknown) => err);
				yield* TestClock.adjust(Duration.millis(2_000));
				const idleErr = yield* Effect.promise(() => readPromise);
				expect(idleErr).toBeInstanceOf(Error);
				expect((idleErr as { readonly code?: string }).code).toBe("idle_timeout");
			}).pipe(Effect.provide(TestClock.layer())),
		);
	});

	test("4. WebSocket continuation, G-02 steerActiveInference, finalizer/estimator/overflow & S4 lazy SDK loading", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(1_760_300_000_000);
					const fakeWs = new FakeWebSocket();
					const fallbackReasons: string[] = [];

					const wsSession = yield* createResponsesWebSocket({
						accessToken: Redacted.make("at_ws_token"),
						createSocket: () => fakeWs,
						onHttpFallback: (sig) => {
							fallbackReasons.push(sig.reason);
						},
					});

					const turn1Input = [{ type: "message", role: "user", content: "step 1" }];
					const turn1 = yield* wsSession.sendTurn({
						streamId: "main",
						prefixEpoch: 1,
						body: { model: "gpt-5.2-codex", stream: true },
						input: turn1Input,
					});
					expect(turn1.continued).toBe(false);

					const turn1Fiber = yield* Effect.forkChild(Stream.runCollect(turn1.stream));
					yield* TestClock.adjust(Duration.millis(0));

					fakeWs.emitJson({
						type: "response.created",
						stream_id: "main",
						response: { id: "resp_ws_1", model: "gpt-5.2-codex" },
					});
					expect(wsSession.activeTurn("main")?.responseId).toBe("resp_ws_1");

					const steerDisabled = yield* steerActiveInference({
						session: wsSession,
						capabilities: { webSocketSteer: "hold" },
						responseId: "resp_ws_1",
						prefixEpoch: 1,
						input: [{ role: "user", content: "nudge" }],
					});
					expect(steerDisabled.ok).toBe(false);
					if (!steerDisabled.ok) expect(steerDisabled.reason).toBe("capability_disabled");

					const steerWrongIdentity = yield* steerActiveInference({
						session: wsSession,
						capabilities: { webSocketSteer: "yes" },
						responseId: "resp_wrong",
						prefixEpoch: 1,
						input: [{ role: "user", content: "nudge" }],
					});
					expect(steerWrongIdentity.ok).toBe(false);
					if (!steerWrongIdentity.ok) expect(steerWrongIdentity.reason).toBe("identity_mismatch");

					const steerWrongEpoch = yield* steerActiveInference({
						session: wsSession,
						capabilities: { webSocketSteer: "yes" },
						responseId: "resp_ws_1",
						prefixEpoch: 2,
						input: [{ role: "user", content: "nudge" }],
					});
					expect(steerWrongEpoch.ok).toBe(false);
					if (!steerWrongEpoch.ok) expect(steerWrongEpoch.reason).toBe("identity_mismatch");

					const steerOk = yield* steerActiveInference({
						session: wsSession,
						capabilities: { webSocketSteer: "yes" },
						responseId: "resp_ws_1",
						prefixEpoch: 1,
						socket: fakeWs,
						input: [{ role: "user", content: "focus on tests" }],
					});
					expect(steerOk.ok).toBe(true);
					expect(fakeWs.sentFrames.at(-1)?.type).toBe("response.steer");

					fakeWs.emitJson({
						type: "response.completed",
						stream_id: "main",
						response: { id: "resp_ws_1", model: "gpt-5.2-codex" },
					});
					const turn1Events = yield* Fiber.join(turn1Fiber);
					expect(turn1Events.length).toBe(2);

					const steerIdle = yield* steerActiveInference({
						session: wsSession,
						capabilities: { webSocketSteer: "yes" },
						responseId: "resp_ws_1",
						prefixEpoch: 1,
						input: [{ role: "user", content: "too late" }],
					});
					expect(steerIdle.ok).toBe(false);
					if (!steerIdle.ok) expect(steerIdle.reason).toBe("no_active_turn");

					const prior = wsSession.continuationState("main");
					expect(prior?.responseId).toBe("resp_ws_1");
					const otherWs = new FakeWebSocket();

					const mismatchCases = [
						{
							socket: otherWs,
							streamId: "main",
							prefixEpoch: 1,
							priorPrefixDigest: computePrefixDigest(turn1Input),
							itemCount: 2,
						},
						{
							socket: fakeWs,
							streamId: "other",
							prefixEpoch: 1,
							priorPrefixDigest: computePrefixDigest(turn1Input),
							itemCount: 2,
						},
						{
							socket: fakeWs,
							streamId: "main",
							prefixEpoch: 2,
							priorPrefixDigest: computePrefixDigest(turn1Input),
							itemCount: 2,
						},
						{
							socket: fakeWs,
							streamId: "main",
							prefixEpoch: 1,
							priorPrefixDigest: computePrefixDigest([
								{ type: "message", role: "user", content: "tampered" },
							]),
							itemCount: 2,
						},
						{
							socket: fakeWs,
							streamId: "main",
							prefixEpoch: 1,
							priorPrefixDigest: computePrefixDigest(turn1Input),
							itemCount: 1,
						},
					];
					for (const candidate of mismatchCases) {
						const verified = yield* Effect.result(verifyContinuationEligibility(prior, candidate));
						expect(verified._tag).toBe("Failure");
						if (verified._tag === "Failure") {
							expect(verified.failure.code).toBe("websocket_prefix_mismatch");
							expect(shouldFallbackToHttp(verified.failure)).toBe(true);
						}
					}

					const turn2Input = [...turn1Input, { type: "message", role: "user", content: "step 2" }];
					const turn2 = yield* wsSession.sendTurn({
						streamId: "main",
						prefixEpoch: 1,
						previousResponseId: "resp_ws_1",
						body: { model: "gpt-5.2-codex", stream: true },
						input: turn2Input,
					});
					expect(turn2.continued).toBe(true);
					const turn2Fiber = yield* Effect.forkChild(Stream.runCollect(turn2.stream));
					yield* TestClock.adjust(Duration.millis(0));
					const sentTurn2 = fakeWs.sentFrames.at(-1);
					expect(sentTurn2?.previous_response_id).toBe("resp_ws_1");
					expect(sentTurn2?.input).toEqual([{ type: "message", role: "user", content: "step 2" }]);
					fakeWs.emitJson({
						type: "response.completed",
						stream_id: "main",
						response: { id: "resp_ws_2", model: "gpt-5.2-codex" },
					});
					yield* Fiber.join(turn2Fiber);

					const mismatchTurn = yield* Effect.result(
						wsSession.sendTurn({
							streamId: "main",
							prefixEpoch: 2,
							previousResponseId: "resp_ws_2",
							body: { model: "gpt-5.2-codex" },
							input: [...turn2Input, { type: "message", role: "user", content: "step 3" }],
						}),
					);
					expect(mismatchTurn._tag).toBe("Failure");
					if (mismatchTurn._tag === "Failure") {
						expect(mismatchTurn.failure.code).toBe("websocket_prefix_mismatch");
					}
					expect(wsSession.httpFallbackTriggered()).toBe(true);
					expect(fallbackReasons).toContain("websocket_prefix_mismatch");

					const baseReq: InferenceRequest = {
						requestId: "req-fin-1",
						model: "gpt-5.2-codex",
						provider: "openai",
						messages: [{ role: "user", content: "hello" }],
						tools: [
							{
								kind: "function",
								name: "lookup",
								description: "lookup tool",
								parameters: { type: "object", properties: {} },
								...({ async: true } as Record<string, unknown>),
							},
						],
					};
					const finalized1 = yield* finalizeOpenAIResponsesRequest(baseReq);
					const finalized2 = yield* finalizeOpenAIResponsesRequest(baseReq);
					expect(finalized1.payload.stream).toBe(true);
					expect(finalized1.payload.store).toBe(false);
					expect(finalized1.strippedFields).toContain("tools.lookup.async");
					const toolsOut = finalized1.payload.tools as readonly Record<string, unknown>[];
					expect("async" in (toolsOut[0] ?? {})).toBe(false);
					expect(finalized1.requestDigest).toBe(finalized2.requestDigest);
					expect(finalized1.prefixDigest).toBe(finalized2.prefixDigest);

					const httpPrevResp = yield* Effect.result(
						finalizeOpenAIResponsesRequest(
							{ ...baseReq, previousResponseId: "resp_1" },
							{ transport: "http" },
						),
					);
					expect(httpPrevResp._tag).toBe("Failure");
					if (httpPrevResp._tag === "Failure") {
						expect(httpPrevResp.failure.code).toBe("bad_request");
					}

					const estimator = new TokenEstimator(0.2);
					expect(estimator.ratio).toBe(1.0);
					const frame1 = {
						model: "gpt-5.2-codex",
						prefixEpoch: 1,
						bytes: 400,
						sectionDigests: {},
						groupDigests: [],
						tailItemDigests: ["d1"],
						itemCount: 1,
					};
					expect(estimator.recordUsage(frame1, 900)).toBe(2.5);
					expect(estimator.recordUsage(frame1, 20)).toBe(1.0);
					expect(estimator.recordUsage(frame1, 150)).toBe(1.5);
					const estNext = estimator.estimate({
						...frame1,
						bytes: 500,
						tailItemDigests: ["d1", "d2"],
						itemCount: 2,
					});
					expect(estNext.reusedPrefix).toBe(true);
					expect(estNext.byteDelta).toBe(100);
					expect(estNext.estimatedTokens).toBe(150 + Math.ceil((100 * 1.5) / 4));

					const overflowCases = [
						{
							status: 400,
							code: "context_length_exceeded",
							message:
								"This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.",
							expectedProvider: "openai",
							expectedObserved: 140_000,
							expectedLimit: 128_000,
						},
						{
							status: 400,
							code: undefined,
							message: "prompt is too long: 210000 tokens > 200000 maximum",
							expectedProvider: "anthropic",
							expectedObserved: 210_000,
							expectedLimit: 200_000,
						},
						{
							status: 400,
							code: undefined,
							message:
								"The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).",
							expectedProvider: "google",
							expectedObserved: 1_050_000,
							expectedLimit: 1_048_576,
						},
					] as const;
					for (const oc of overflowCases) {
						const classified = classifyContextOverflow(oc.status, oc.code, oc.message);
						expect(classified.isOverflow).toBe(true);
						expect(classified.providerHint).toBe(oc.expectedProvider);
						expect(classified.observedTokens).toBe(oc.expectedObserved);
						expect(classified.limitTokens).toBe(oc.expectedLimit);
					}
					expect(classifyContextOverflow(500, "server_error", "temporary failure").isOverflow).toBe(
						false,
					);

					const coldProbe = Bun.spawnSync(
						[
							"bun",
							"-e",
							'await import("./src/index.ts"); const loaded = Object.keys(require.cache).filter((k) => /\\/node_modules\\/(?:openai|@anthropic-ai\\/sdk|@google\\/genai)\\//.test(k)); console.log(JSON.stringify(loaded));',
						],
						{ cwd: INFERENCE_PACKAGE_DIR, stdout: "pipe", stderr: "pipe" },
					);
					expect(coldProbe.exitCode).toBe(0);
					const coldLoaded = JSON.parse(
						new TextDecoder().decode(coldProbe.stdout).trim(),
					) as string[];
					expect(coldLoaded).toEqual([]);

					const createdClients: OpenAI[] = [];
					let seenAuth = "";
					let seenStrippedHeader: string | null = "present";
					const grant: TokenGrant = {
						accessToken: Redacted.make("at_openai_live"),
						tokenId: "tok_live",
						expiresAtMs: 1_760_400_000_000,
						generation: 1,
						shortGrant: false,
						profileId: TEST_PROFILE,
					};

					const provider = makeOpenAIResponsesProvider({
						baseURL: "http://127.0.0.1:8080/v1",
						getGrant: () => Effect.succeed(grant),
						defaultHeaders: { "x-forbidden-leak": "nope", "user-agent": "hudson-test/1" },
						onSdkClientCreated: (client) => {
							createdClients.push(client);
						},
						baseFetch: async (_url, init) => {
							const headers = new Headers(init?.headers);
							seenAuth = headers.get("authorization") ?? "";
							seenStrippedHeader = headers.get("x-forbidden-leak");
							return new Response(makeCompletedSseBytes("resp_sdk_1", "gpt-5.2-codex", "pong"), {
								status: 200,
								headers: { "content-type": "text/event-stream" },
							});
						},
					});
					expect(createdClients.length).toBe(0);

					const turnResponse = yield* provider.complete({
						requestId: "req-sdk-1",
						model: "gpt-5.2-codex",
						provider: "openai",
						messages: [{ role: "user", content: "ping" }],
					});
					expect(turnResponse.text).toBe("pong");
					expect(turnResponse.responseId).toBe("resp_sdk_1");
					expect(createdClients.length).toBe(1);
					expect(createdClients[0]?.maxRetries).toBe(0);
					expect(seenAuth).toBe("Bearer at_openai_live");
					expect(seenStrippedHeader).toBeNull();

					const layerCheck = yield* Effect.provide(
						Effect.succeed(true),
						OpenAIResponsesLive({ getGrant: () => Effect.succeed(grant) }),
					);
					expect(layerCheck).toBe(true);
				}).pipe(Effect.provide(TestClock.layer())),
			),
		);
	});

	test("Host model selection survives restart and qualification controls the outgoing Responses wire", async () => {
		const dbPath = join(createCanonicalTempDir("hudson-family-cache-"), "host.sqlite");
		const now = 1_760_400_000_000;
		let listed = ["gpt-5.1-vision", "gpt-5.2-pro", "gpt-5.2-codex", "gpt-5-mini"];
		const openCatalogue = Effect.gen(function* () {
			const conn = yield* openSqliteDatabase(dbPath, "service");
			return yield* makeCatalogueService({
				db: bunSqliteToSqlExecutor(conn),
				userAgent: "hudson-contract/1",
				credential: () => Effect.succeed({ accessToken: "fixture" }),
				http: webFetchToCatalogueHttp(async () =>
					Response.json({
						models: listed.map((slug) => ({ slug, display_name: slug, visibility: "list" })),
					}),
				),
			});
		});
		const makeInput = (n: number) => ({
			profileId: TEST_PROFILE,
			threadId: Schema.decodeSync(ThreadId)(`thr_${makeUlid(n)}`),
			release: "contract",
			cacheLineage: "contract",
		});
		const strictVision = {
			...makeInput(40),
			model_family: "vision",
			allow_fallback: false,
		} as const;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const catalogue = yield* openCatalogue;
					for (const [index, [family, expected]] of (
						[
							["vision", "gpt-5.1-vision"],
							["pro", "gpt-5.2-pro"],
							["codex", "gpt-5.2-codex"],
							["mini", "gpt-5-mini"],
						] as const
					).entries()) {
						const pin = yield* catalogue.resolvePin({
							...makeInput(40 + index),
							model_family: family,
							allow_fallback: false,
						});
						expect(pin.modelSlug).toBe(expected);
					}
					const restricted = yield* catalogue.resolvePin({
						...makeInput(52),
						model_family: "pro",
						model_class: "utility",
						allow_fallback: true,
					});
					expect(restricted.modelSlug).toBe("gpt-5-mini");
					const conflicting = yield* Effect.result(
						catalogue.resolvePin({ ...makeInput(52), model_family: "vision" }),
					);
					expect(conflicting._tag).toBe("Failure");
					const strictCost = yield* Effect.result(
						catalogue.resolvePin({
							...makeInput(53),
							model_family: "pro",
							model_class: "standard",
							allow_fallback: false,
						}),
					);
					expect(strictCost._tag).toBe("Failure");
					const legacyDefault = yield* catalogue.resolvePin({
						...makeInput(44),
						model_class: "default",
					});
					const legacyFast = yield* catalogue.resolvePin({ ...makeInput(45), model_class: "fast" });
					expect(legacyDefault.modelSlug).toBe("gpt-5.2-codex");
					expect(legacyFast.modelSlug).toBe("gpt-5-mini");

					listed = ["gpt-5.2-codex", "gpt-5-mini"];
					yield* catalogue.refresh(TEST_PROFILE);
					yield* catalogue.refresh(TEST_PROFILE);
					for (const [index, family] of (["vision", "pro"] as const).entries()) {
						const input = { ...makeInput(46 + index), model_family: family };
						const result = yield* Effect.result(
							catalogue.resolvePin({ ...input, allow_fallback: false }),
						);
						if (result._tag !== "Failure")
							throw new Error("Unavailable family received a strict pin");
						expect(result.failure.message).toContain(family);
						expect(Option.isNone(yield* catalogue.readPin(input.threadId))).toBe(true);
						const fallback = yield* catalogue.resolvePin({ ...input, allow_fallback: true });
						expect(fallback.modelSlug).toBe("gpt-5.2-codex");
					}
				}),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const catalogue = yield* openCatalogue;
					const pinned = yield* catalogue.resolvePin(strictVision);
					expect(pinned.modelSlug).toBe("gpt-5.1-vision");
					expect(
						(yield* catalogue.rebind({
							profileId: TEST_PROFILE,
							threadId: strictVision.threadId,
							current: pinned,
							cause: "withdrawn",
						})).kind,
					).toBe("suspended");

					const model = "gpt-5.2-codex";
					const wire: Record<string, unknown>[] = [];
					const provider = makeOpenAIResponsesProvider({
						baseURL: "http://127.0.0.1:8080/v1",
						catalogue,
						getGrant: () =>
							Effect.succeed({
								accessToken: Redacted.make("fixture"),
								tokenId: "fixture",
								expiresAtMs: now + 60_000,
								generation: 1,
								shortGrant: false,
								profileId: TEST_PROFILE,
							}),
						baseFetch: async (_url, init) => {
							wire.push(await new Response(init?.body).json());
							return new Response(makeCompletedSseBytes("resp_contract", model, "ok"), {
								headers: { "content-type": "text/event-stream" },
							});
						},
					});
					const send = Effect.gen(function* () {
						yield* provider.complete({
							messages: [
								{ role: "developer", content: "prefix" },
								{ role: "user", content: "task" },
							],
							provider: "openai",
							model,
							requestId: "req-contract",
							promptCacheTtl: "12h",
						});
					});
					const evidence = {
						profileId: TEST_PROFILE,
						questionId: 5,
						provenance: "probe",
						observedAtMs: now,
						accepted: true,
					} as const;
					yield* catalogue.recordQualification(model, {
						...evidence,
						provenance: "replay",
						capability: "promptCacheOptionsTtl12h",
					});
					yield* catalogue.recordQualification("gpt-5-mini", {
						...evidence,
						capability: "promptCacheOptionsTtl12h",
					});
					expect((yield* Effect.result(catalogue.recordQualification(model, evidence)))._tag).toBe(
						"Failure",
					);
					yield* send;
					yield* catalogue.recordQualification(model, {
						...evidence,
						capability: "promptCacheOptionsTtl",
					});
					yield* send;
					yield* catalogue.recordQualification(model, {
						...evidence,
						capability: "promptCacheOptionsTtl12h",
					});
					yield* catalogue.recordQualification(model, {
						...evidence,
						capability: "promptCacheOptionsExplicit",
					});
					yield* catalogue.recordQualification(model, {
						...evidence,
						capability: "promptCacheOptionsTtl12h",
						accepted: false,
						observedAtMs: now - 1,
					});
					yield* send;
					expect(wire).toHaveLength(3);
					expect(wire[0]).not.toHaveProperty("prompt_cache_retention");
					expect(wire[1]?.prompt_cache_retention).toBe("30m");
					expect(wire[2]?.prompt_cache_retention).toBe("12h");
					for (const body of wire) expect(body).not.toHaveProperty("prompt_cache_options");
					expect(JSON.stringify(wire[0])).not.toContain("prompt_cache_breakpoint");
					expect(JSON.stringify(wire[1])).not.toContain("prompt_cache_breakpoint");
					expect(wire[2]?.input).toEqual([
						{
							type: "message",
							role: "developer",
							content: [
								{
									type: "input_text",
									text: "prefix",
									prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
								},
							],
						},
						{ type: "message", role: "user", content: [{ type: "input_text", text: "task" }] },
					]);
				}),
			),
		);
	});

	test("5. Catalogue, admission, PlanGovernor priority/pacing/limits & UsageLedger SQLite durability", async () => {
		const tmpRoot = createCanonicalTempDir("hudson-cat-gov-usage-");
		const dbPath = join(tmpRoot, "inference.sqlite");
		const baseTimeMs = 1_760_400_000_000;

		expect(SHIPPED_MODELS.map((model) => model.slug)).toContain("gpt-5.1-vision");

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(baseTimeMs);
					const conn = yield* openSqliteDatabase(dbPath, "service");
					const sql = bunSqliteToSqlExecutor(conn);

					let fetchRound = 0;
					const catalogueHttp = webFetchToCatalogueHttp(async (url) => {
						if (url.endsWith("/models")) {
							fetchRound += 1;
							const modelsPayload =
								fetchRound === 1
									? [
											{ slug: "gpt-5.2-codex", display_name: "GPT-5.2 Codex", visibility: "list" },
											{ slug: "gpt-5-mini", display_name: "GPT-5 Mini", visibility: "list" },
										]
									: fetchRound <= 3
										? [{ slug: "gpt-5.2-codex", display_name: "GPT-5.2 Codex", visibility: "list" }]
										: [
												{
													slug: "gpt-5.2-codex",
													display_name: "GPT-5.2 Codex",
													visibility: "list",
												},
												{ slug: "gpt-5-mini", display_name: "GPT-5 Mini", visibility: "list" },
											];
							return new Response(JSON.stringify({ models: modelsPayload }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						}
						return new Response("not found", { status: 404 });
					});

					const catalogue = yield* makeCatalogueService({
						db: sql,
						http: catalogueHttp,
						userAgent: "hudson-test/1",
						credential: () => Effect.succeed({ accessToken: "at_cat_token" }),
					});

					const initialSnap = yield* sql.transaction((tx) => readCatalogueModels(tx, TEST_PROFILE));
					expect(initialSnap.status).toBe("snapshot");
					expect(initialSnap.models.map((model) => model.slug)).toContain("gpt-5.1-vision");

					yield* catalogue.refresh(TEST_PROFILE);
					expect((yield* catalogue.models(TEST_PROFILE)).models.map((m) => m.slug)).toEqual([
						"gpt-5.2-codex",
						"gpt-5-mini",
					]);

					yield* catalogue.refresh(TEST_PROFILE);
					const after1Absence = yield* sql.transaction((tx) =>
						readCatalogueModels(tx, TEST_PROFILE),
					);
					const mini1 = after1Absence.models.find((m) => m.slug === "gpt-5-mini");
					if (!mini1) throw new Error("expected gpt-5-mini model");
					expect(mini1.missingFetches).toBe(1);
					expect(eligibleModel(mini1)).toBe(true);

					yield* catalogue.refresh(TEST_PROFILE);
					const after2Absences = yield* catalogue.models(TEST_PROFILE);
					expect(after2Absences.models.map((m) => m.slug)).toEqual(["gpt-5.2-codex"]);

					yield* catalogue.refresh(TEST_PROFILE);
					expect((yield* catalogue.models(TEST_PROFILE)).models.map((m) => m.slug)).toEqual([
						"gpt-5.2-codex",
						"gpt-5-mini",
					]);

					const observations: readonly CapabilityObservation[] = [
						{
							route: "siwc",
							model: "gpt-5.2-codex",
							capability: "zstd",
							source: "learned",
							state: "no",
							observedAtMs: baseTimeMs,
						},
						{
							route: "siwc",
							model: "gpt-5.2-codex",
							capability: "zstd",
							source: "probe",
							state: "yes",
							observedAtMs: baseTimeMs,
						},
						{
							route: "siwc",
							model: "gpt-5.2-codex",
							capability: "zstd",
							source: "owner",
							state: "no",
							observedAtMs: baseTimeMs,
						},
						{
							route: "replay",
							model: "gpt-5.2-codex",
							capability: "webSocket",
							source: "replay",
							state: "yes",
							observedAtMs: baseTimeMs,
						},
						{
							route: "siwc",
							model: "gpt-5.2-codex",
							capability: "textVerbosity",
							source: "learned",
							state: "no",
							observedAtMs: baseTimeMs,
						},
					];
					for (const obs of observations) {
						yield* catalogue.recordObservation(obs);
					}
					const ctxLive = yield* catalogue.context(TEST_PROFILE);
					expect(ctxLive.capabilities.zstd).toBe("no");
					expect(ctxLive.capabilities.webSocket).toBe("no");
					expect(ctxLive.capabilities.textVerbosity).toBe("no");

					yield* TestClock.adjust(Duration.millis(CAPABILITY_LEARNING_TTL_MS));
					const ctxAfter14d = yield* catalogue.context(TEST_PROFILE);
					expect(ctxAfter14d.capabilities.textVerbosity).toBe(
						subscriptionCapabilities.textVerbosity,
					);
					expect(ctxAfter14d.capabilities.zstd).toBe("no");

					const initialPin: ModelPin = {
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						reasoningEffort: "medium",
						release: "2026-11",
						cacheLineage: "lin-1",
						prefixEpoch: 1,
						capabilities: subscriptionCapabilities,
						contextWindow: 256_000,
						pinnedAtMs: baseTimeMs,
					};
					yield* catalogue.savePin(TEST_THREAD_A, initialPin);
					const advanced = yield* catalogue.advancePinEpoch(TEST_THREAD_A, "capability_learned");
					expect(advanced.pin.prefixEpoch).toBe(2);
					expect(advanced.change.previousEpoch).toBe(1);

					let admissionAttempt = 0;
					const admissionHttp = webFetchToCatalogueHttp(async (url) => {
						if (url.endsWith("/models")) {
							return new Response(
								JSON.stringify({
									models: [{ slug: "gpt-5-mini", display_name: "GPT-5 Mini", visibility: "list" }],
								}),
								{ status: 200, headers: { "content-type": "application/json" } },
							);
						}
						admissionAttempt += 1;
						if (admissionAttempt === 1) {
							return new Response(
								JSON.stringify({
									error: {
										code: "subscription_sharing_unsupported_capability",
										param: "content-encoding",
									},
								}),
								{ status: 400, headers: { "content-type": "application/json" } },
							);
						}
						if (admissionAttempt === 2) {
							return new Response(
								JSON.stringify({
									error: {
										code: "subscription_sharing_unsupported_capability",
										param: "text.verbosity",
									},
								}),
								{ status: 400, headers: { "content-type": "application/json" } },
							);
						}
						return new Response(makeCompletedSseBytes("resp_adm_1", "gpt-5-mini", "Ready"), {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						});
					});

					const admRes = yield* runAdmission({
						http: admissionHttp,
						accessToken: "at_adm_token",
						requestId: "req-adm-1",
						userAgent: "hudson-test/1",
					});
					expect(admRes.admission).toBe("ok");
					expect(admRes.capabilities.find((c) => c.capability === "zstd")?.state).toBe("no");
					expect(admRes.capabilities.find((c) => c.capability === "textVerbosity")?.state).toBe(
						"no",
					);
					expect(admRes.capabilities.find((c) => c.capability === "promptCacheKey")?.state).toBe(
						"yes",
					);
					yield* sql.transaction((tx) =>
						persistAdmissionResult(tx, TEST_PROFILE_ALT, admRes, baseTimeMs),
					);

					const capScopeRef: BudgetCap[] = [
						{
							id: "cap-account",
							scope: { kind: "account" },
							window: "day",
							unit: "credits",
							limit: 10,
							action: "pause",
						},
						{
							id: "cap-thread",
							scope: { kind: "thread", ref: TEST_THREAD_A },
							window: "total",
							unit: "credits",
							limit: 5,
							action: "pause",
						},
						{
							id: "cap-project-notify",
							scope: { kind: "project", ref: TEST_PROJECT_A },
							window: "day",
							unit: "tokens",
							limit: 100,
							action: "notify",
						},
					];
					const capEval = yield* evaluateHierarchicalCaps({
						request: {
							requestId: "cap-eval-1",
							profileId: TEST_PROFILE,
							priority: "interactive",
							threadId: TEST_THREAD_A,
							staffId: TEST_STAFF_A,
							projectId: TEST_PROJECT_A,
							chiefId: "chief_1",
							accountId: TEST_ACCOUNT,
						},
						caps: capScopeRef,
						nowMs: baseTimeMs,
						usageForCap: (cap) =>
							Effect.succeed(
								cap.unit === "credits" ? { credits: 12, tokens: 0 } : { credits: 0, tokens: 150 },
							),
					});
					expect(capEval.denied?.cap.scope.kind).toBe("thread");
					expect(capEval.notices.map((n) => n.cap.id)).toEqual(["cap-project-notify"]);

					expect(isPaced([{ usedPercent: 95 }], "principal", { nowMs: baseTimeMs })).toBe(true);
					expect(isPaced([{ usedPercent: 95 }], "interactive", { nowMs: baseTimeMs })).toBe(false);
					expect(isPaced([{ usedPercent: 85 }], "background", { nowMs: baseTimeMs })).toBe(true);
					expect(
						isPaced([{ usedPercent: 85 }], "background", { isRenewal: true, nowMs: baseTimeMs }),
					).toBe(false);
					expect(
						isPaced([{ usedPercent: 70, velocity: 1.5 }], "utility", {
							purpose: "summary",
							nowMs: baseTimeMs,
						}),
					).toBe(true);
					expect(
						isPaced([{ usedPercent: 70, velocity: 1.5 }], "utility", {
							purpose: "guard",
							nowMs: baseTimeMs,
						}),
					).toBe(false);

					const governor = yield* makePlanGovernor({ db: sql, defaultCapacity: 1 });

					const consentDenied = yield* Effect.result(
						Effect.scoped(
							governor.acquireLease({
								requestId: "bg-no-consent",
								profileId: TEST_PROFILE,
								priority: "background",
							}),
						),
					);
					expect(consentDenied._tag).toBe("Failure");
					if (consentDenied._tag === "Failure") {
						expect(consentDenied.failure.code).toBe("consent_required");
					}

					const parentScope = yield* Scope.make();
					const parentLease = yield* governor
						.acquireLease({
							requestId: "parent-1",
							profileId: TEST_PROFILE,
							priority: "background",
							projectId: TEST_PROJECT_A,
							backgroundConsentVersion: 1,
						})
						.pipe(Scope.provide(parentScope));

					const nestedUtil = yield* Effect.scoped(
						governor.acquireLease({
							requestId: "nested-util-1",
							profileId: TEST_PROFILE,
							priority: "utility",
							nestedParentLeaseId: parentLease.leaseId,
						}),
					);
					expect(nestedUtil.priority).toBe("utility");

					const grantOrder: string[] = [];
					const bgFiber = yield* Effect.forkChild(
						Effect.scoped(
							governor
								.acquireLease({
									requestId: "q-bg",
									profileId: TEST_PROFILE,
									priority: "background",
									projectId: TEST_PROJECT_A,
									backgroundConsentVersion: 1,
								})
								.pipe(
									Effect.tap((l) =>
										Effect.sync(() => {
											grantOrder.push("background");
										}).pipe(Effect.andThen(l.release)),
									),
								),
						),
					);
					yield* TestClock.adjust(Duration.millis(0));
					const prFiber = yield* Effect.forkChild(
						Effect.scoped(
							governor
								.acquireLease({
									requestId: "q-pr",
									profileId: TEST_PROFILE,
									priority: "principal",
								})
								.pipe(
									Effect.tap((l) =>
										Effect.sync(() => {
											grantOrder.push("principal");
										}).pipe(Effect.andThen(l.release)),
									),
								),
						),
					);
					yield* TestClock.adjust(Duration.millis(0));
					const intFiber = yield* Effect.forkChild(
						Effect.scoped(
							governor
								.acquireLease({
									requestId: "q-int",
									profileId: TEST_PROFILE,
									priority: "interactive",
								})
								.pipe(
									Effect.tap((l) =>
										Effect.sync(() => {
											grantOrder.push("interactive");
										}).pipe(Effect.andThen(l.release)),
									),
								),
						),
					);
					yield* TestClock.adjust(Duration.millis(0));
					expect(yield* parentLease.preempted()).toBe(true);
					yield* Scope.close(parentScope, Exit.void);
					yield* Fiber.join(intFiber);
					yield* Fiber.join(prFiber);
					yield* Fiber.join(bgFiber);
					yield* TestClock.adjust(Duration.millis(0));
					expect(grantOrder).toEqual(["interactive", "principal", "background"]);

					const rrHoldScope = yield* Scope.make();
					yield* governor
						.acquireLease({
							requestId: "rr-hold",
							profileId: TEST_PROFILE,
							priority: "interactive",
						})
						.pipe(Scope.provide(rrHoldScope));
					const rrOrder: string[] = [];
					const rrFibers = [
						yield* Effect.forkChild(
							Effect.scoped(
								governor
									.acquireLease({
										requestId: "rr-a1",
										profileId: TEST_PROFILE,
										priority: "background",
										projectId: TEST_PROJECT_A,
										backgroundConsentVersion: 1,
									})
									.pipe(
										Effect.tap((l) =>
											Effect.sync(() => {
												rrOrder.push("A1");
											}).pipe(Effect.andThen(l.release)),
										),
									),
							),
						),
						yield* Effect.forkChild(
							Effect.scoped(
								governor
									.acquireLease({
										requestId: "rr-a2",
										profileId: TEST_PROFILE,
										priority: "background",
										projectId: TEST_PROJECT_A,
										backgroundConsentVersion: 1,
									})
									.pipe(
										Effect.tap((l) =>
											Effect.sync(() => {
												rrOrder.push("A2");
											}).pipe(Effect.andThen(l.release)),
										),
									),
							),
						),
						yield* Effect.forkChild(
							Effect.scoped(
								governor
									.acquireLease({
										requestId: "rr-b1",
										profileId: TEST_PROFILE,
										priority: "background",
										projectId: TEST_PROJECT_B,
										backgroundConsentVersion: 1,
									})
									.pipe(
										Effect.tap((l) =>
											Effect.sync(() => {
												rrOrder.push("B1");
											}).pipe(Effect.andThen(l.release)),
										),
									),
							),
						),
					];
					yield* TestClock.adjust(Duration.millis(0));
					yield* Scope.close(rrHoldScope, Exit.void);
					for (const f of rrFibers) yield* Fiber.join(f);
					yield* TestClock.adjust(Duration.millis(0));
					expect(rrOrder[0]).toBe("B1");
					expect(rrOrder.slice(1)).toEqual(["A1", "A2"]);

					const ageHoldScope = yield* Scope.make();
					const ageHolder = yield* governor
						.acquireLease({
							requestId: "age-hold",
							profileId: TEST_PROFILE,
							priority: "interactive",
						})
						.pipe(Scope.provide(ageHoldScope));
					yield* ageHolder.markActiveRequest(true);

					const ageOrder: string[] = [];
					const agedPrincipalFiber = yield* Effect.forkChild(
						Effect.scoped(
							governor
								.acquireLease({
									requestId: "aged-pr",
									profileId: TEST_PROFILE,
									priority: "principal",
								})
								.pipe(
									Effect.tap((l) =>
										Effect.sync(() => {
											ageOrder.push("aged-principal");
										}).pipe(Effect.andThen(l.release)),
									),
								),
						),
					);
					yield* TestClock.adjust(Duration.millis(0));
					yield* TestClock.adjust(Duration.millis(PRIORITY_AGE_MS));
					const freshInteractiveFiber = yield* Effect.forkChild(
						Effect.scoped(
							governor
								.acquireLease({
									requestId: "fresh-int",
									profileId: TEST_PROFILE,
									priority: "interactive",
								})
								.pipe(
									Effect.tap((l) =>
										Effect.sync(() => {
											ageOrder.push("fresh-interactive");
										}).pipe(Effect.andThen(l.release)),
									),
								),
						),
					);
					yield* TestClock.adjust(Duration.millis(0));
					yield* Scope.close(ageHoldScope, Exit.void);
					yield* Fiber.join(agedPrincipalFiber);
					yield* Fiber.join(freshInteractiveFiber);
					yield* TestClock.adjust(Duration.millis(0));
					expect(ageOrder).toEqual(["aged-principal", "fresh-interactive"]);

					const idleHoldScope = yield* Scope.make();
					yield* governor
						.acquireLease({
							requestId: "idle-hold",
							profileId: TEST_PROFILE,
							priority: "background",
							projectId: TEST_PROJECT_A,
							backgroundConsentVersion: 1,
						})
						.pipe(Scope.provide(idleHoldScope));
					let idleWokeInteractive = false;
					const idleWaiterFiber = yield* Effect.forkChild(
						Effect.scoped(
							governor
								.acquireLease({
									requestId: "idle-wait-int",
									profileId: TEST_PROFILE,
									priority: "interactive",
								})
								.pipe(
									Effect.tap((l) =>
										Effect.sync(() => {
											idleWokeInteractive = true;
										}).pipe(Effect.andThen(l.release)),
									),
								),
						),
					);
					yield* TestClock.adjust(Duration.millis(0));
					expect(idleWokeInteractive).toBe(false);
					yield* TestClock.adjust(Duration.millis(PLAN_IDLE_EXPIRY_MS));
					yield* Fiber.join(idleWaiterFiber);
					expect(idleWokeInteractive).toBe(true);
					yield* Scope.close(idleHoldScope, Exit.void);

					const peerCap = sharedCapacity({
						hostId: "host-a",
						entries: [
							{
								hostId: "host-a",
								holding: 3,
								demand: { interactive: 1, principal: 0, background: 2 },
							},
							{
								hostId: "host-b",
								holding: 0,
								demand: { interactive: 0, principal: 1, background: 1, waitingSince: 0 },
							},
						],
						connected: new Set(["host-a", "host-b"]),
						reachable: true,
						cap: 4,
						nowMs: PRIORITY_AGE_MS + 10_000,
					});
					expect(peerCap.slots).toBe(2);
					expect(peerCap.yieldAtBoundary).toBe(true);

					const probe1 = yield* Effect.scoped(
						governor
							.acquireProbeLease({ profileId: TEST_PROFILE })
							.pipe(
								Effect.flatMap((lease) =>
									lease.settle({ _tag: "StillLimited", retryAfterMs: 60_000 }),
								),
							),
					);
					expect(probe1.applied).toBe(false);
					expect(probe1.phase).toBe("ok");
					const probe2 = yield* Effect.scoped(
						governor
							.acquireProbeLease({ profileId: TEST_PROFILE })
							.pipe(
								Effect.flatMap((lease) =>
									lease.settle({ _tag: "StillLimited", retryAfterMs: 60_000 }),
								),
							),
					);
					expect(probe2.applied).toBe(false);
					expect(LIMIT_PROBE_CONFIRMATION_COUNT).toBe(3);

					const ledger = yield* makeUsageLedger({ db: sql });
					const a1 = yield* ledger.beginAttempt({
						settlementKey: "sk-1",
						threadId: TEST_THREAD_A,
						projectId: TEST_PROJECT_A,
						runId: "run-1",
						hostId: TEST_HOST,
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						prefixEpoch: 1,
						route: "siwc",
						trigger: "turn",
						replay: false,
					});
					const a1Dup = yield* ledger.beginAttempt({
						settlementKey: "sk-1",
						threadId: TEST_THREAD_A,
						projectId: TEST_PROJECT_A,
						runId: "run-1",
						hostId: TEST_HOST,
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						prefixEpoch: 1,
						route: "siwc",
						trigger: "turn",
						replay: false,
					});
					expect(a1Dup.seq).toBe(a1.seq);
					yield* ledger.finishAttempt({
						settlementKey: "sk-1",
						outcome: "completed",
						usage: {
							inputTokens: 1_000,
							outputTokens: 200,
							cachedTokens: 400,
							reasoningTokens: 50,
							totalTokens: 1_200,
							estimatedPlanCredits: null,
							replay: false,
						},
						cacheHitObserved: true,
					});
					yield* ledger.finishAttempt({
						settlementKey: "sk-1",
						outcome: "failed",
						usage: {
							inputTokens: 9_999,
							outputTokens: 9_999,
							cachedTokens: 0,
							reasoningTokens: 0,
							totalTokens: 19_998,
							estimatedPlanCredits: null,
							replay: false,
						},
					});
					const storedA1 = yield* ledger.readAttempt("sk-1");
					expect(Option.isSome(storedA1) && storedA1.value.inputTokens).toBe(1_000);
					expect(Option.isSome(storedA1) && storedA1.value.state).toBe("completed");

					const a2 = yield* ledger.beginAttempt({
						settlementKey: "sk-2",
						rootSettlementKey: "sk-1",
						threadId: TEST_THREAD_A,
						projectId: TEST_PROJECT_A,
						runId: "run-1",
						hostId: TEST_HOST,
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						prefixEpoch: 1,
						route: "siwc",
						trigger: "turn",
						replay: false,
					});
					yield* ledger.finishAttempt({
						settlementKey: "sk-2",
						outcome: "completed",
						usage: {
							inputTokens: 0,
							outputTokens: 0,
							cachedTokens: 0,
							reasoningTokens: 0,
							totalTokens: 0,
							estimatedPlanCredits: null,
							replay: false,
						},
					});
					const storedA2 = yield* ledger.readAttempt("sk-2");
					expect(Option.isSome(storedA2) && storedA2.value.rootSettlementKey).toBe("sk-1");

					yield* ledger.beginAttempt({
						settlementKey: "sk-3-unknown",
						threadId: TEST_THREAD_A,
						projectId: TEST_PROJECT_A,
						runId: "run-1",
						hostId: TEST_HOST,
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						prefixEpoch: 1,
						route: "siwc",
						trigger: "turn",
						replay: false,
					});
					yield* ledger.finishAttempt({
						settlementKey: "sk-3-unknown",
						outcome: "failed",
						usage: {
							inputTokens: null,
							outputTokens: null,
							cachedTokens: null,
							reasoningTokens: null,
							totalTokens: null,
							estimatedPlanCredits: null,
							replay: false,
						},
					});

					yield* ledger.beginAttempt({
						settlementKey: "sk-4-replay",
						threadId: TEST_THREAD_A,
						projectId: TEST_PROJECT_A,
						runId: "run-1",
						hostId: TEST_HOST,
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						prefixEpoch: 1,
						route: "replay",
						trigger: "turn",
						replay: true,
					});
					yield* ledger.finishAttempt({
						settlementKey: "sk-4-replay",
						outcome: "completed",
						usage: {
							inputTokens: 500_000,
							outputTokens: 100_000,
							cachedTokens: 0,
							reasoningTokens: 0,
							totalTokens: 600_000,
							estimatedPlanCredits: 999,
							replay: true,
						},
					});
					const storedReplay = yield* ledger.readAttempt("sk-4-replay");
					expect(Option.isSome(storedReplay) && storedReplay.value.estimatedPlanCredits).toBe(0);

					yield* ledger.beginAttempt({
						settlementKey: "sk-5-inflight",
						threadId: TEST_THREAD_A,
						projectId: TEST_PROJECT_A,
						runId: "run-1",
						hostId: TEST_HOST,
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						prefixEpoch: 1,
						route: "siwc",
						trigger: "turn",
						replay: false,
					});

					expect(yield* ledger.acknowledgeSeq(a2.seq)).toBe(0);
					expect(yield* ledger.acknowledgeSeq(a1.seq)).toBe(2);
					expect(yield* ledger.highestAckedSeq()).toBe(2);

					const totalsBeforeRollup = yield* ledger.queryTotals({ profileId: TEST_PROFILE });
					expect(totalsBeforeRollup.unknownCount).toBe(2);
					const rollupCutoffMs = (yield* Clock.currentTimeMillis) + 1_000;
					const rollupPartial = yield* ledger.rollupBefore(rollupCutoffMs);
					expect(rollupPartial.rolledUpAttempts).toBe(2);
					expect(Option.isNone(yield* ledger.readAttempt("sk-1"))).toBe(true);
					expect(Option.isSome(yield* ledger.readAttempt("sk-3-unknown"))).toBe(true);
					expect(Option.isSome(yield* ledger.readAttempt("sk-4-replay"))).toBe(true);
					expect(yield* ledger.queryTotals({ profileId: TEST_PROFILE })).toEqual(
						totalsBeforeRollup,
					);

					const a1ReplayAfterRollup = yield* ledger.beginAttempt({
						settlementKey: "sk-1",
						threadId: TEST_THREAD_A,
						projectId: TEST_PROJECT_A,
						runId: "run-1",
						hostId: TEST_HOST,
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						prefixEpoch: 1,
						route: "siwc",
						trigger: "turn",
						replay: false,
					});
					expect(a1ReplayAfterRollup.seq).toBe(a1.seq);
					expect(Option.isNone(yield* ledger.readAttempt("sk-1"))).toBe(true);
					expect(yield* ledger.queryTotals({ profileId: TEST_PROFILE })).toEqual(
						totalsBeforeRollup,
					);

					expect(yield* ledger.acknowledgeSeq(3)).toBe(3);
					expect(yield* ledger.acknowledgeSeq(4)).toBe(4);
					const rollupRemaining = yield* ledger.rollupBefore(rollupCutoffMs);
					expect(rollupRemaining.rolledUpAttempts).toBe(2);
					const totalsAfterRollup = yield* ledger.queryTotals({ profileId: TEST_PROFILE });
					expect(totalsAfterRollup).toEqual(totalsBeforeRollup);

					const postRollupAttempt = yield* ledger.beginAttempt({
						settlementKey: "sk-6-post-rollup",
						threadId: TEST_THREAD_A,
						projectId: TEST_PROJECT_A,
						runId: "run-1",
						hostId: TEST_HOST,
						profileId: TEST_PROFILE,
						provider: "openai",
						modelSlug: "gpt-5.2-codex",
						prefixEpoch: 1,
						route: "siwc",
						trigger: "turn",
						replay: false,
					});
					expect(postRollupAttempt.seq).toBe(6);
					yield* ledger.finishAttempt({
						settlementKey: "sk-6-post-rollup",
						outcome: "completed",
						usage: {
							inputTokens: 10,
							outputTokens: 5,
							cachedTokens: 0,
							reasoningTokens: 0,
							totalTokens: 15,
							estimatedPlanCredits: null,
							replay: false,
						},
					});

					let runTokens = 100;
					let runCredits = 1.5;
					const reportedPackets: string[] = [];
					const tracker = yield* makeProjectBudgetTracker({
						reportIntervalMs: () => 30_000,
						isHome: () => false,
						localTotals: (projectId) =>
							Effect.succeed({ projectId, credits: 0, tokens: 0, asOfMs: baseTimeMs }),
						runUsage: () =>
							Effect.succeed([
								{
									trigger: "turn",
									model: "gpt-5.2-codex",
									requests: 1,
									failedRequests: 0,
									inputTokens: runTokens,
									cachedInputTokens: 0,
									outputTokens: 0,
									credits: runCredits,
								},
							]),
						report: (pkt) =>
							Effect.sync(() => {
								reportedPackets.push(pkt.effectKey);
								return {
									projectTotals: {
										projectId: pkt.projectId,
										credits: 10 + runCredits,
										tokens: 500 + runTokens,
										asOfMs: baseTimeMs + reportedPackets.length * 100,
									},
								};
							}),
					});
					yield* tracker.renew(TEST_PROJECT_A, "run-remote-1", true);
					runTokens = 250;
					runCredits = 3.0;
					const midTotals = yield* tracker.totals(TEST_PROJECT_A);
					expect(midTotals.tokens).toBe(500 + 100 + 150);
					expect(midTotals.credits).toBeCloseTo(10 + 1.5 + 1.5, 6);
					yield* tracker.finish(TEST_PROJECT_A, "run-remote-1", true);
					expect(reportedPackets.length).toBe(2);
				}).pipe(Effect.provide(TestClock.layer())),
			),
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(baseTimeMs + 20 * 86_400_000);
					const reopened = yield* openSqliteDatabase(dbPath, "service", { create: false });
					const sql2 = bunSqliteToSqlExecutor(reopened);
					yield* sql2.transaction((tx) => ensureCatalogueSchema(tx));

					const cat2 = yield* makeCatalogueService({
						db: sql2,
						http: webFetchToCatalogueHttp(async () => new Response("{}", { status: 500 })),
						userAgent: "hudson-test/1",
						credential: () => Effect.succeed(undefined),
					});
					const persistedPin = yield* cat2.readPin(TEST_THREAD_A);
					expect(Option.isSome(persistedPin)).toBe(true);
					if (Option.isSome(persistedPin)) {
						expect(persistedPin.value.prefixEpoch).toBe(2);
					}

					const gov2 = yield* makePlanGovernor({ db: sql2, defaultCapacity: 1 });
					const probe3 = yield* Effect.scoped(
						gov2
							.acquireProbeLease({ profileId: TEST_PROFILE })
							.pipe(
								Effect.flatMap((lease) =>
									lease.settle({ _tag: "StillLimited", retryAfterMs: 60_000 }),
								),
							),
					);
					expect(probe3.applied).toBe(true);
					expect(probe3.phase).toBe("limited");
					const stateAfterConfirm = yield* gov2.profileState(TEST_PROFILE);
					expect(stateAfterConfirm.phase).toBe("limited");

					const ledger2 = yield* makeUsageLedger({ db: sql2 });
					const recoveredCount = yield* ledger2.recoverUnfinished();
					expect(recoveredCount).toBe(1);
					const recoveredRow = yield* ledger2.readAttempt("sk-5-inflight");
					expect(Option.isSome(recoveredRow) && recoveredRow.value.state).toBe("incomplete");
					expect(Option.isSome(recoveredRow) && recoveredRow.value.cacheBreakReason).toBe(
						"stream_lost",
					);
				}).pipe(Effect.provide(TestClock.layer())),
			),
		);
	});

	test("6. Strict replay cassette, UtilityInferenceService, R28 decide() & 16-question qualification", async () => {
		const baseTimeMs = 1_760_500_000_000;
		const codexModel = SHIPPED_MODELS.find((m) => m.slug === "gpt-5.2-codex");
		if (!codexModel) throw new Error("expected gpt-5.2-codex in SHIPPED_MODELS");

		const makeCompletedTurnEvents = (
			responseId: string,
			text: string,
			stopReason: InferenceResponse["stopReason"] = "stop",
		): readonly InferenceStreamEvent[] => {
			const usage = {
				inputTokens: 120,
				outputTokens: 30,
				cachedTokens: 0,
				reasoningTokens: 0,
				totalTokens: 150,
				estimatedPlanCredits: 99,
				replay: false,
			};
			return [
				{ _tag: "ResponseStarted", responseId, model: codexModel.slug },
				{ _tag: "TextDelta", delta: text, outputIndex: 0 },
				{
					_tag: "ResponseCompleted",
					responseId,
					model: codexModel.slug,
					stopReason,
					usage,
					response: {
						responseId,
						model: codexModel.slug,
						provider: "openai",
						stopReason,
						text,
						toolCalls: [],
						usage,
					},
				},
			];
		};

		await Effect.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(baseTimeMs);

				const expectedReq: InferenceRequest = {
					requestId: "req-rep-1",
					model: codexModel.slug,
					provider: "openai",
					messages: [{ role: "user", content: "exact payload" }],
				};
				const cassette = recordCassette({
					cassetteId: "cas-strict-1",
					mode: "strict",
					provider: "openai",
					includeRestoreSeal: true,
					turns: [
						{
							request: expectedReq,
							events: makeCompletedTurnEvents("resp_rep_1", "hello from replay"),
						},
					],
				});
				yield* verifyCassette(cassette);

				const tamperedManifest = {
					...cassette,
					manifestSha256: "0".repeat(64),
				};
				const tamperedRes = yield* Effect.result(verifyCassette(tamperedManifest));
				expect(tamperedRes._tag).toBe("Failure");
				if (tamperedRes._tag === "Failure") {
					expect(tamperedRes.failure.code).toBe("digest_mismatch");
				}

				const liveFallbackRes = yield* Effect.result(disallowLiveFallback("test"));
				expect(liveFallbackRes._tag).toBe("Failure");
				if (liveFallbackRes._tag === "Failure") {
					expect(liveFallbackRes.failure.code).toBe("live_disallowed");
				}

				const replayHandle = yield* makeReplayProvider(cassette);
				const driftedRes = yield* Effect.result(
					replayHandle.provider.complete({
						...expectedReq,
						messages: [{ role: "user", content: "exact payloaD" }],
					}),
				);
				expect(driftedRes._tag).toBe("Failure");
				if (driftedRes._tag === "Failure") {
					expect(driftedRes.failure._tag).toBe("ReplayError");
					if (driftedRes.failure._tag === "ReplayError") {
						expect(driftedRes.failure.code).toBe("request_mismatch");
					}
				}
				const capDriftedRes = yield* Effect.result(
					replayHandle.provider.complete({
						...expectedReq,
						capabilities: { zstd: "no" },
					}),
				);
				expect(capDriftedRes._tag).toBe("Failure");
				if (capDriftedRes._tag === "Failure") {
					expect(capDriftedRes.failure._tag).toBe("ReplayError");
					if (capDriftedRes.failure._tag === "ReplayError") {
						expect(capDriftedRes.failure.code).toBe("request_mismatch");
					}
				}
				expect(
					canonicalizeReplayRequest({ ...expectedReq, capabilities: { zstd: "yes" } }).sha256,
				).not.toBe(
					canonicalizeReplayRequest({ ...expectedReq, capabilities: { zstd: "no" } }).sha256,
				);
				expect(yield* replayHandle.consumedTurns).toBe(0);

				const exactReply = yield* replayHandle.provider.complete(expectedReq);
				expect(exactReply.text).toBe("hello from replay");
				expect(exactReply.usage.replay).toBe(true);
				expect(exactReply.usage.estimatedPlanCredits).toBe(0);
				expect(yield* replayHandle.consumedTurns).toBe(1);

				const replayBinding: RunnerBinding = {
					hostId: TEST_HOST,
					threadId: TEST_THREAD_A,
					profileId: TEST_PROFILE,
					placementEpoch: 1,
					role: "runner",
				};
				const replayCreds = createReplayCredentials(replayBinding);
				const replayGrant = yield* replayCreds.token({ binding: replayBinding });
				expect(replayGrant.profileId).toBe(TEST_PROFILE);
				const wrongScopeReplay = yield* Effect.result(
					replayCreds.token({
						binding: { ...replayBinding, placementEpoch: 2 },
					}),
				);
				expect(wrongScopeReplay._tag).toBe("Failure");
				if (wrongScopeReplay._tag === "Failure") {
					expect(wrongScopeReplay.failure.code).toBe("scope_denied");
				}

				const capturedUtilRequests: InferenceRequest[] = [];
				let nextUtilText = JSON.stringify({ verdict: "allow", score: 1 });
				let nextUtilStopReason: InferenceResponse["stopReason"] = "stop";
				const fakeUtilProvider: InferenceProviderService = {
					provider: "openai",
					stream: () => Stream.empty,
					complete: (req) =>
						Effect.sync(() => {
							capturedUtilRequests.push(req);
							const usage = {
								inputTokens: 50,
								outputTokens: 10,
								cachedTokens: 0,
								reasoningTokens: 0,
								totalTokens: 60,
								estimatedPlanCredits: 0,
								replay: true,
							};
							return {
								responseId: `resp_u_${capturedUtilRequests.length}`,
								model: req.model,
								provider: req.provider,
								stopReason: nextUtilStopReason,
								text: nextUtilText,
								toolCalls: [],
								usage,
							};
						}),
				};

				const utility = yield* makeUtilityInferenceService({
					provider: fakeUtilProvider,
					defaultModel: codexModel,
					defaultProfileId: TEST_PROFILE,
				});
				const utilSchema = {
					type: "object",
					properties: {
						verdict: { type: "string", enum: ["allow", "deny"] },
						score: { type: "integer", minimum: 0, maximum: 5 },
					},
					required: ["verdict", "score"],
					additionalProperties: false,
				};
				const utilOk = yield* utility.complete<{
					readonly verdict: string;
					readonly score: number;
				}>({
					purpose: "guard",
					formatName: "guard_check",
					schema: utilSchema,
					messages: [
						{ role: "system", content: "system policy" },
						{
							role: "user",
							content: [
								{ type: "input_text", text: "inspect" },
								{ type: "input_json", data: { k: 1 } },
								{ type: "input_image", image_url: "data:image/png;base64,AAAA" },
							],
						},
					],
				});
				expect(utilOk.output).toEqual({ verdict: "allow", score: 1 });
				const sentUtil = capturedUtilRequests[0];
				if (!sentUtil) throw new Error("expected captured utility request");
				expect(sentUtil.messages[0]?.role).toBe("developer");
				const secondContent = sentUtil.messages[1]?.content;
				expect(Array.isArray(secondContent)).toBe(true);
				expect(Array.isArray(secondContent) ? secondContent.length : 0).toBe(3);
				expect(sentUtil.tools).toEqual([]);
				expect(sentUtil.toolChoice).toBe("none");
				expect(sentUtil.reasoningEffort).toBe("high");

				nextUtilText = JSON.stringify({ verdict: "invalid_enum", score: 99 });
				const schemaFail = yield* Effect.result(
					utility.complete({
						purpose: "guard",
						formatName: "guard_check",
						schema: utilSchema,
						messages: [{ role: "user", content: "bad" }],
					}),
				);
				expect(schemaFail._tag).toBe("Failure");
				if (schemaFail._tag === "Failure") {
					expect(schemaFail.failure.code).toBe("schema_mismatch");
				}

				nextUtilText = JSON.stringify({ verdict: "allow", score: 1 });
				nextUtilStopReason = "length";
				const stopFail = yield* Effect.result(
					utility.complete({
						purpose: "guard",
						formatName: "guard_check",
						schema: utilSchema,
						messages: [{ role: "user", content: "truncated" }],
					}),
				);
				expect(stopFail._tag).toBe("Failure");
				if (stopFail._tag === "Failure") {
					expect(stopFail.failure.code).toBe("incomplete_stop");
				}

				const batchFramings: string[] = [];
				const batchSizes: number[] = [];
				const decisionProvider: InferenceProviderService = {
					provider: "openai",
					stream: () => Stream.empty,
					complete: (req) =>
						Effect.sync(() => {
							const firstMsg = req.messages[0];
							if (typeof firstMsg?.content === "string") {
								batchFramings.push(firstMsg.content);
							}
							const schemaProps = (req.textFormat?.schema?.properties ?? {}) as Record<
								string,
								{ readonly properties?: Record<string, unknown> }
							>;
							const names = Object.keys(schemaProps);
							batchSizes.push(names.length);
							const out: Record<string, unknown> = {};
							for (const name of names) {
								const propKeys = Object.keys(schemaProps[name]?.properties ?? {});
								if (propKeys.includes("choice")) {
									out[name] = {
										choice: "b",
										probabilities: [
											{ value: "a", probability: 0.2 },
											{ value: "b", probability: 0.6 },
										],
										confidence: 0.75,
										refused: false,
									};
								} else if (propKeys.includes("probabilities")) {
									out[name] = {
										probabilities: [
											{ value: 0, probability: 0.2 },
											{ value: 1, probability: 0.2 },
											{ value: 2, probability: 0.6 },
										],
										confidence: 0.8,
										refused: false,
									};
								} else {
									out[name] = { probability: 0.85, refused: false };
								}
							}
							return {
								responseId: `resp_dec_${batchSizes.length}`,
								model: req.model,
								provider: "openai",
								stopReason: "stop",
								text: JSON.stringify(out),
								toolCalls: [],
								usage: {
									inputTokens: 100,
									outputTokens: 50,
									cachedTokens: 0,
									reasoningTokens: 0,
									totalTokens: 150,
									estimatedPlanCredits: 0,
									replay: true,
								},
							};
						}),
				};

				const decisionUtility = yield* makeUtilityInferenceService({
					provider: decisionProvider,
					defaultModel: codexModel,
				});

				let typedPortCalls = 0;
				const typedPort: TypedDecisionsPort = {
					decide: (req) =>
						Effect.sync(() => {
							typedPortCalls += 1;
							return req.questions.map(
								(q): DecisionAnswer => ({
									type: "predicate",
									name: q.name,
									probability: 0.9,
								}),
							);
						}),
				};

				let typedDecisionsEnabled = false;
				const decisionService = yield* makeDecisionService({
					utility: decisionUtility,
					capabilities: () => ({ typedDecisions: typedDecisionsEnabled ? "yes" : "no" }),
					typedDecisionsPort: typedPort,
				});

				const zeroQ = yield* Effect.result(
					decisionService.decide({
						type: "triage",
						purpose: "triage",
						input: "data",
						questions: [],
					}),
				);
				expect(zeroQ._tag).toBe("Failure");
				if (zeroQ._tag === "Failure") expect(zeroQ.failure.code).toBe("invalid_question_count");

				const tooManyQ = yield* Effect.result(
					decisionService.decide({
						type: "triage",
						purpose: "triage",
						input: "data",
						questions: Array.from({ length: 401 }, (_, i) => ({
							type: "predicate" as const,
							name: `q_${i}`,
							instructions: "check",
						})),
					}),
				);
				expect(tooManyQ._tag).toBe("Failure");
				if (tooManyQ._tag === "Failure")
					expect(tooManyQ.failure.code).toBe("invalid_question_count");

				const dupQ = yield* Effect.result(
					decisionService.decide({
						type: "triage",
						purpose: "triage",
						input: "data",
						questions: [
							{ type: "predicate", name: "dup", instructions: "a" },
							{ type: "predicate", name: "dup", instructions: "b" },
						],
					}),
				);
				expect(dupQ._tag).toBe("Failure");
				if (dupQ._tag === "Failure") expect(dupQ.failure.code).toBe("duplicate_question_name");

				const questions130: DecisionQuestion[] = Array.from({ length: 130 }, (_, i) => {
					if (i % 3 === 1) {
						return {
							type: "choice",
							name: `q_${String(i).padStart(3, "0")}`,
							instructions: `choose ${i}`,
							choices: [{ value: "a" }, { value: "b" }],
						};
					}
					if (i % 3 === 2) {
						return {
							type: "score",
							name: `q_${String(i).padStart(3, "0")}`,
							instructions: `score ${i}`,
							levels: [{ label: "low" }, { label: "mid" }, { label: "high" }],
						};
					}
					return {
						type: "predicate",
						name: `q_${String(i).padStart(3, "0")}`,
						instructions: `pred ${i}`,
					};
				});

				const chunkedRes = yield* decisionService.decide({
					type: "batch_eval",
					purpose: "triage",
					input: "shared evidence body",
					questions: questions130,
				});
				expect(chunkedRes.transport).toBe("utility_responses");
				expect(chunkedRes.chunks).toBe(3);
				expect(batchSizes).toEqual([64, 64, 2]);
				expect(batchFramings).toEqual([
					DECISION_SYSTEM_FRAMING,
					DECISION_SYSTEM_FRAMING,
					DECISION_SYSTEM_FRAMING,
				]);
				expect(chunkedRes.answers.map((a) => a.name)).toEqual(questions130.map((q) => q.name));
				const sampleChoice = chunkedRes.answers[1];
				expect(sampleChoice?.type).toBe("choice");
				if (sampleChoice?.type === "choice") {
					const sum = sampleChoice.probabilities.reduce((acc, p) => acc + p.probability, 0);
					expect(sum).toBeCloseTo(1.0, 6);
				}
				expect(typedPortCalls).toBe(0);

				typedDecisionsEnabled = true;
				const typedReq: DecisionRequest = {
					type: "typed_eval",
					purpose: "guard",
					input: "evidence",
					questions: [{ type: "predicate", name: "safe", instructions: "is safe?" }],
				};
				const typedRes = yield* decisionService.decide(typedReq);
				expect(typedRes.transport).toBe("typed_decisions");
				expect(typedRes.chunks).toBe(1);
				expect(typedPortCalls).toBe(1);

				const noPortLayer = DecisionServiceLive().pipe(
					Layer.provide(UtilityInferenceServiceLive({ defaultModel: codexModel })),
					Layer.provide(Layer.succeed(InferenceProvider, decisionProvider)),
				);
				const noPortRes = yield* decide(typedReq, { capabilities: { typedDecisions: "yes" } }).pipe(
					Effect.provide(noPortLayer),
				);
				expect(noPortRes.transport).toBe("utility_responses");

				expect(QUALIFICATION_QUESTIONS.length).toBe(17);
				const qualService = yield* makeQualificationService();
				yield* qualService.recordObservation({
					questionId: 3,
					provenance: "owner",
					observedAtMs: baseTimeMs,
					accepted: true,
					compressedBytes: 400,
					decodedBytes: 1200,
				});
				const blockedReplay = yield* qualService.recordObservation({
					questionId: 3,
					provenance: "replay",
					observedAtMs: baseTimeMs + 1_000,
					accepted: false,
				});
				expect(blockedReplay[0]?.applied).toBe(false);
				expect(blockedReplay[0]?.reason).toBe("replay_cannot_overwrite_live");

				yield* qualService.recordObservation({
					questionId: 8,
					provenance: "probe",
					observedAtMs: baseTimeMs,
					accepted: true,
				});
				yield* qualService.recordObservation({
					questionId: 8,
					provenance: "learned",
					observedAtMs: baseTimeMs + 1_000,
					rejectedParam: "text.verbosity",
				});
				yield* qualService.recordObservation({
					questionId: 14,
					provenance: "replay",
					observedAtMs: baseTimeMs,
					accepted: true,
				});

				const reportActive = yield* qualService.report({
					modelSlug: codexModel.slug,
					profileId: TEST_PROFILE,
				});
				expect(verifyQualificationReportDigest(reportActive)).toBe(true);
				expect(
					verifyQualificationReportDigest({
						...reportActive,
						evaluatedAtMs: reportActive.evaluatedAtMs + 1,
					}),
				).toBe(false);
				const q3 = reportActive.questions.find((q) => q.id === 3);
				expect(q3?.setting).toBe("yes");
				expect(q3?.liveVerified).toBe(true);
				const q8Active = reportActive.questions.find((q) => q.id === 8);
				expect(q8Active?.setting).toBe("no");
				expect(q8Active?.expired).toBe(false);

				const appliedNoReplay = applyQualificationToCapabilities(
					subscriptionCapabilities,
					reportActive,
				);
				expect(appliedNoReplay.zstd).toBe("yes");
				expect(appliedNoReplay.textVerbosity).toBe("no");
				expect(appliedNoReplay.webSocket).toBe("no");

				const reportDirectReplay = yield* evaluateQualification({
					nowMs: baseTimeMs + 2_000,
					observations: [
						{ questionId: 3, provenance: "probe", observedAtMs: baseTimeMs, accepted: true },
						{
							questionId: 3,
							provenance: "replay",
							observedAtMs: baseTimeMs + 500,
							accepted: false,
						},
					],
				});
				expect(reportDirectReplay.summary.blockedReplayOverwrites).toBe(1);
				expect(reportDirectReplay.questions.find((q) => q.id === 3)?.setting).toBe("yes");

				yield* TestClock.adjust(Duration.millis(CAPABILITY_LEARNING_TTL_MS + 2_000));
				const reportExpired = yield* qualService.report({
					modelSlug: codexModel.slug,
					profileId: TEST_PROFILE,
				});
				expect(verifyQualificationReportDigest(reportExpired)).toBe(true);
				const q8Expired = reportExpired.questions.find((q) => q.id === 8);
				expect(q8Expired?.expired).toBe(true);
				expect(reportExpired.summary.expiredLearned).toBeGreaterThanOrEqual(1);
				const appliedAfterExpiry = applyQualificationToCapabilities(
					subscriptionCapabilities,
					reportExpired,
				);
				expect(appliedAfterExpiry.textVerbosity).toBe(subscriptionCapabilities.textVerbosity);
			}).pipe(Effect.provide(TestClock.layer())),
		);
	});

	test("7. Default HIGH effort, descriptor output budgets, and catalogue selection effort across every model", async () => {
		const allModels = [
			...NATIVE_OPENAI_MODELS,
			...OPTIONAL_ANTHROPIC_MODELS,
			...OPTIONAL_GOOGLE_MODELS,
		];
		for (const model of allModels) {
			const expectedDefault = model.slug.endsWith("-low") ? "low" : "high";
			expect(model.defaultThinkingLevel).toBe(expectedDefault);
			if (model.provider === "openai") {
				const finalized = await Effect.runPromise(
					finalizeOpenAIResponsesRequest({
						requestId: `req_def_${model.slug}`,
						provider: "openai",
						model: model.slug,
						messages: [{ role: "user", content: "ping" }],
					}),
				);
				expect(
					(finalized.payload.reasoning as { readonly effort?: string } | undefined)?.effort,
				).toBe(expectedDefault);
				expect(finalized.payload.max_output_tokens).toBe(model.capabilities.maxOutputTokens);
			} else if (model.provider === "anthropic") {
				let captured: Record<string, unknown> = {};
				const provider = makeAnthropicMessagesProvider({
					enabled: true,
					apiKey: Redacted.make("test-anthropic-key"),
					onSdkClientCreated: (client) => {
						Object.assign(client.messages, {
							create: async (body: Record<string, unknown>) => {
								captured = body;
								return {
									async *[Symbol.asyncIterator]() {
										yield {
											type: "message_start",
											message: { id: "msg_inv", usage: { input_tokens: 1, output_tokens: 1 } },
										};
										yield { type: "message_stop" };
									},
								};
							},
						});
					},
				});
				await Effect.runPromise(
					Stream.runDrain(
						provider.stream({
							requestId: `req_anth_${model.slug}`,
							provider: "anthropic",
							model: model.slug,
							messages: [{ role: "user", content: "ping" }],
						}),
					),
				);
				expect(captured.max_tokens).toBe(model.capabilities.maxOutputTokens);
				expect((captured.output_config as { readonly effort?: string } | undefined)?.effort).toBe(
					expectedDefault,
				);
			} else {
				let captured: Record<string, unknown> = {};
				const provider = makeGoogleGeminiProvider({
					enabled: true,
					apiKey: Redacted.make("test-gemini-key"),
					onSdkClientCreated: (client) => {
						Object.assign(client.models, {
							generateContentStream: async (args: {
								readonly config?: Record<string, unknown>;
							}) => {
								captured = args.config ?? {};
								return {
									async *[Symbol.asyncIterator]() {
										yield { text: "ok", candidates: [{ finishReason: "STOP" }] };
									},
								};
							},
						});
					},
				});
				await Effect.runPromise(
					Stream.runDrain(
						provider.stream({
							requestId: `req_gem_${model.slug}`,
							provider: "google",
							model: model.slug,
							messages: [{ role: "user", content: "ping" }],
						}),
					),
				);
				expect(captured.maxOutputTokens).toBe(model.capabilities.maxOutputTokens);
				expect(
					(captured.thinkingConfig as { readonly thinkingLevel?: string } | undefined)
						?.thinkingLevel,
				).toBe(expectedDefault === "low" ? "LOW" : "HIGH");
			}
		}

		for (const shipped of SHIPPED_MODELS) {
			expect(shipped.defaultReasoningLevel).toBe("high");
		}

		const dir = mkdtempSync(join(tmpdir(), "hudson-effort-pin-"));
		chmodSync(dir, 0o700);
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const conn = yield* openSqliteDatabase(join(dir, "cat.sqlite"), "service");
						const catalogue = yield* makeCatalogueService({
							db: bunSqliteToSqlExecutor(conn),
							userAgent: "hudson-effort-test/1",
							credential: () => Effect.succeed(undefined),
							http: webFetchToCatalogueHttp(async () => new Response("{}", { status: 500 })),
						});
						const pinThread = Schema.decodeSync(ThreadId)("thr_01J9MANT000000000000000095");
						const pinMedium = yield* catalogue.resolvePin({
							profileId: TEST_PROFILE,
							threadId: pinThread,
							cacheLineage: pinThread,
							release: "1.0.0",
							reasoning_effort: "medium",
						});
						expect(pinMedium.reasoningEffort).toBe("medium");
						const pinXhigh = yield* catalogue.resolvePin({
							profileId: TEST_PROFILE,
							threadId: pinThread,
							cacheLineage: pinThread,
							release: "1.0.0",
							reasoning_effort: "xhigh",
						});
						expect(pinXhigh.reasoningEffort).toBe("xhigh");
						const pinDefaultThread = Schema.decodeSync(ThreadId)("thr_01J9MANT000000000000000096");
						const pinDefault = yield* catalogue.resolvePin({
							profileId: TEST_PROFILE,
							threadId: pinDefaultThread,
							cacheLineage: pinDefaultThread,
							release: "1.0.0",
						});
						expect(pinDefault.reasoningEffort).toBe("high");
					}),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

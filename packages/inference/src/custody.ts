import {
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
	sign as nodeSign,
	verify as nodeVerify,
} from "node:crypto";
import { signedBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	derivedKey,
	hexEncode,
	sha256,
} from "@hudson/protocol/crypto";
import type {
	AccountId,
	HostId,
	InferenceProfileId,
	PrincipalId,
	RequestId,
	SandboxId,
	SessionId,
} from "@hudson/protocol/ids";
import type { SqlError, SqlExecutor } from "@hudson/shared/sql";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import {
	computeTokenId,
	type PendingRotationRecord,
	type ProtectedSessionRecord,
	type ProtectedSessionStoreService,
} from "./credstore.ts";
import {
	defaultBunHttpTransport,
	fetchOidcDiscovery,
	type HttpTransport,
	type IdTokenVerifier,
	makeJoseIdTokenVerifier,
	type OidcDiscoveryDocument,
	OPENAI_PLAN_SCOPE,
	parseOAuthErrorCode,
	requestRefreshTokens,
	toHttpEffect,
} from "./siwc.ts";
import {
	CredentialError,
	OPENAI_ISSUER,
	SANDBOX_CHECKPOINT_DOMAIN,
	SIGN_OUT_TOMBSTONE_DOMAIN,
} from "./types.ts";

export const CUSTODY_FREEZE_MIN_READINESS_MS = 20 * 60_000;
const REFRESH_TRANSIENT_BACKOFF_STEPS_MS = [
	1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000,
] as const;
const REVOCATION_RETRY_STEPS_MS = [1_000, 2_000, 4_000] as const;
const SIGNOUT_DRAIN_DEADLINE_MS = 30_000;
const REFRESH_EXCHANGE_TIMEOUT_MS = 30_000;

const TEXT_ENCODER = new TextEncoder();

const TERMINAL_REFRESH_CODES = new Set([
	"invalid_grant",
	"invalid_refresh_token",
	"token_expired",
	"refresh_token_expired",
	"refresh_token_invalidated",
	"refresh_token_reused",
	"revoked",
	"invalid_client",
]);

export type RefreshCrashPoint = "request" | "receipt" | "pending" | "promote";

interface RefreshCoordinatorOptions {
	readonly sessionStore: ProtectedSessionStoreService;
	readonly http?: HttpTransport;
	readonly issuer?: string;
	readonly discovery?: OidcDiscoveryDocument;
	readonly idTokenVerifier?: IdTokenVerifier;
	readonly beforeExchange?: () => Effect.Effect<void, CredentialError>;
	readonly onCrashPoint?: (
		point: RefreshCrashPoint,
		sessionRef: SessionId,
	) => Effect.Effect<void, CredentialError>;
	readonly onSessionChanged?: (
		record: ProtectedSessionRecord,
		reason: string,
	) => Effect.Effect<void>;
	readonly onObservedFloor?: (
		kind: "absent" | "seconds" | "date" | "invalid",
	) => Effect.Effect<void>;
	readonly backoffStepsMs?: readonly number[];
	readonly exchangeTimeoutMs?: number;
}

interface RefreshRequestOptions {
	readonly expectedGeneration?: number;
	readonly force?: boolean;
}

export interface RefreshCoordinatorService {
	readonly refresh: (
		ref: SessionId,
		options?: RefreshRequestOptions,
	) => Effect.Effect<ProtectedSessionRecord, CredentialError>;
	readonly recoverPending: (
		ref: SessionId,
	) => Effect.Effect<ProtectedSessionRecord | null, CredentialError>;
	readonly drain: () => Effect.Effect<void>;
	readonly backoffUntilMs: (ref: SessionId) => Effect.Effect<number | undefined>;
}

function refreshTokenDigest(refreshToken: string): string {
	return hexEncode(sha256(TEXT_ENCODER.encode(refreshToken)));
}

function mapTerminalCode(errorCode: string): CredentialError["code"] {
	if (errorCode === "revoked" || errorCode === "refresh_token_reused") {
		return "revoked";
	}
	return "invalid_grant";
}

export function makeRefreshCoordinator(
	options: RefreshCoordinatorOptions,
): Effect.Effect<RefreshCoordinatorService> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const http = options.http ?? defaultBunHttpTransport;
		const issuer = options.issuer ?? OPENAI_ISSUER;
		const backoffSteps = options.backoffStepsMs ?? REFRESH_TRANSIENT_BACKOFF_STEPS_MS;
		const exchangeTimeoutMs = options.exchangeTimeoutMs ?? REFRESH_EXCHANGE_TIMEOUT_MS;

		let cachedDiscovery: OidcDiscoveryDocument | undefined = options.discovery;
		const discoverySem = Semaphore.makeUnsafe(1);
		const mapLock = Semaphore.makeUnsafe(1);
		const flights = new Map<string, Deferred.Deferred<ProtectedSessionRecord, CredentialError>>();
		const transientFailures = new Map<
			string,
			{ readonly attempt: number; readonly retryAtMs: number; readonly rateLimited: boolean }
		>();

		const getDiscovery = (): Effect.Effect<OidcDiscoveryDocument, CredentialError> =>
			discoverySem.withPermit(
				Effect.gen(function* () {
					if (cachedDiscovery) return cachedDiscovery;
					const doc = yield* fetchOidcDiscovery(http, { issuer }).pipe(
						Effect.mapError(
							(err) =>
								new CredentialError({
									code: "transient",
									message: err.message,
								}),
						),
					);
					cachedDiscovery = doc;
					return doc;
				}),
			);

		let resolvedVerifier: IdTokenVerifier | undefined = options.idTokenVerifier;
		const getVerifier = (doc: OidcDiscoveryDocument): IdTokenVerifier => {
			if (!resolvedVerifier) {
				resolvedVerifier = makeJoseIdTokenVerifier({
					issuer: doc.issuer,
					jwksUri: doc.jwksUri,
					http,
				});
			}
			return resolvedVerifier;
		};

		const recordTransientBackoff = (ref: SessionId, nowMs: number, rateLimited = false): number => {
			const prev = transientFailures.get(ref);
			const attempt = prev ? prev.attempt + 1 : 1;
			const delayMs = backoffSteps[Math.min(attempt - 1, backoffSteps.length - 1)] ?? 60_000;
			const retryAtMs = nowMs + delayMs;
			transientFailures.set(ref, { attempt, retryAtMs, rateLimited });
			return retryAtMs;
		};

		const promotePending = (
			ref: SessionId,
			saved: ProtectedSessionRecord,
			pending: PendingRotationRecord,
		): Effect.Effect<ProtectedSessionRecord, CredentialError> =>
			Effect.gen(function* () {
				// invariant(02-agent-runner-inference-and-harnesses §Rotate and transfer custody): validate successor generation monotonicity and account subject before promoting pending rotation.
				if (pending.generation <= saved.generation) {
					return yield* Effect.fail(
						new CredentialError({
							code: "generation_stale",
							message: `Pending rotation generation ${pending.generation} is not greater than active generation ${saved.generation}`,
						}),
					);
				}
				if (pending.idToken) {
					const doc = yield* getDiscovery();
					const verifier = getVerifier(doc);
					const verified = yield* verifier(pending.idToken, {
						issuer: saved.issuer,
						clientId: saved.clientId,
						subject: saved.accountSubject,
						nowMs: pending.receivedAtMs,
					}).pipe(
						Effect.mapError(
							(err) =>
								new CredentialError({
									code: err.code === "discovery_failed" ? "transient" : "invalid_grant",
									message: err.message,
								}),
						),
					);
					if (verified.subject !== saved.accountSubject) {
						return yield* Effect.fail(
							new CredentialError({
								code: "invalid_grant",
								message: "Pending rotation ID token subject mismatch",
							}),
						);
					}
				}

				const nowMs = clock.currentTimeMillisUnsafe();
				const promoted = yield* options.sessionStore
					.modify<CredentialError>(ref, (current) => {
						if (!current) {
							return Effect.fail(
								new CredentialError({
									code: "unauthenticated",
									message: `Session ${ref} disappeared before promotion`,
								}),
							);
						}
						if (current.state !== "ok") {
							return Effect.fail(
								new CredentialError({
									code: "unauthenticated",
									message: `Session ${ref} is in non-ok state ${current.state}`,
								}),
							);
						}
						if (
							current.generation !== saved.generation ||
							current.pendingRotation?.refreshToken !== pending.refreshToken
						) {
							return current;
						}
						const scopes =
							pending.scope === undefined
								? current.scopes
								: [...new Set(pending.scope.split(/\s+/u).filter(Boolean))].sort();
						const nextState = scopes.includes(OPENAI_PLAN_SCOPE) ? "ok" : "plan_disabled";
						return {
							...current,
							accessToken: pending.accessToken,
							refreshToken: pending.refreshToken,
							tokenId: pending.tokenId,
							scopes,
							expiresAtMs: pending.expiresAtMs,
							earliestRefreshAtMs: pending.earliestRefreshAtMs ?? null,
							obtainedAtMs: pending.receivedAtMs,
							generation: pending.generation,
							updatedAtMs: nowMs,
							state: nextState,
							pendingRotation: null,
						};
					})
					.pipe(
						Effect.mapError((err) =>
							err instanceof CredentialError
								? err
								: new CredentialError({
										code:
											err.code === "generation_conflict" ? "generation_stale" : "storage_failed",
										message: err.message,
									}),
						),
					);

				if (options.onCrashPoint) {
					yield* options.onCrashPoint("promote", ref);
				}
				transientFailures.delete(ref);
				if (options.onSessionChanged) {
					yield* options.onSessionChanged(promoted, "refreshed");
				}
				return promoted;
			});

		const runRefreshInternal = (
			ref: SessionId,
			requestOptions?: RefreshRequestOptions,
		): Effect.Effect<ProtectedSessionRecord, CredentialError> =>
			Effect.gen(function* () {
				const nowMs = clock.currentTimeMillisUnsafe();
				const activeBackoff = transientFailures.get(ref);
				if (!requestOptions?.force && activeBackoff && activeBackoff.retryAtMs > nowMs) {
					return yield* Effect.fail(
						new CredentialError({
							code: activeBackoff.rateLimited ? "rate_limited" : "transient",
							retryAtMs: activeBackoff.retryAtMs,
							message: `Refresh backoff active until ${activeBackoff.retryAtMs}`,
						}),
					);
				}

				const current = yield* options.sessionStore.read(ref).pipe(
					Effect.mapError(
						(err) =>
							new CredentialError({
								code: "storage_failed",
								message: err.message,
							}),
					),
				);
				if (!current) {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `No protected session found for ${ref}`,
						}),
					);
				}
				if (current.state === "plan_disabled") {
					return yield* Effect.fail(
						new CredentialError({
							code: "scope_denied",
							message: "Plan usage scope is disabled for this session",
						}),
					);
				}
				if (current.state !== "ok") {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `Session ${ref} requires sign-in (state: ${current.state})`,
						}),
					);
				}

				if (current.pendingRotation) {
					return yield* promotePending(ref, current, current.pendingRotation);
				}

				if (
					requestOptions?.expectedGeneration !== undefined &&
					current.generation !== requestOptions.expectedGeneration
				) {
					return current;
				}

				const refreshToken = current.refreshToken;
				if (!refreshToken) {
					return yield* Effect.fail(
						new CredentialError({
							code: "unauthenticated",
							message: `Session ${ref} has no refresh token`,
						}),
					);
				}

				const digest = refreshTokenDigest(refreshToken);
				if (current.refusedRefreshSha256.includes(digest)) {
					const invalidated = yield* options.sessionStore
						.modify(ref, (row) => {
							if (!row) {
								return Effect.fail(
									new CredentialError({
										code: "unauthenticated",
										message: `Session ${ref} missing during invalidation`,
									}),
								);
							}
							return {
								...row,
								state: "reauth_required" as const,
								accessToken: null,
								refreshToken: null,
								tokenId: null,
								pendingRotation: null,
								updatedAtMs: clock.currentTimeMillisUnsafe(),
							};
						})
						.pipe(
							Effect.mapError((err) =>
								err instanceof CredentialError
									? err
									: new CredentialError({ code: "storage_failed", message: err.message }),
							),
						);
					if (options.onSessionChanged) {
						yield* options.onSessionChanged(invalidated, "refresh_token_reused");
					}
					return yield* Effect.fail(
						new CredentialError({
							code: "revoked",
							detail: "refresh_token_reused",
							message: "Refresh token was previously refused and cannot be reused",
						}),
					);
				}

				if (current.earliestRefreshAtMs !== null && current.earliestRefreshAtMs > nowMs) {
					return yield* Effect.fail(
						new CredentialError({
							code: "rate_limited",
							retryAtMs: current.earliestRefreshAtMs,
							detail: "refresh_not_ready",
							message: `Refresh floor active until ${current.earliestRefreshAtMs}`,
						}),
					);
				}

				if (options.beforeExchange) {
					yield* options.beforeExchange();
				}

				const discovery = yield* getDiscovery();
				if (options.onCrashPoint) {
					yield* options.onCrashPoint("request", ref);
				}

				const tokenOutcome = yield* Effect.result(
					Effect.raceFirst(
						Effect.interruptible(
							requestRefreshTokens(http, discovery.tokenEndpoint, {
								clientId: current.clientId,
								refreshToken,
							}),
						),
						Effect.interruptible(
							clock.sleep(Duration.millis(exchangeTimeoutMs)).pipe(
								Effect.andThen(
									Effect.fail({
										status: 504,
										errorCode: "timeout",
										message: `Token refresh timed out after ${exchangeTimeoutMs}ms`,
									}),
								),
							),
						),
					),
				);

				if (tokenOutcome._tag === "Failure") {
					const failure = tokenOutcome.failure;
					const isTerminal =
						failure.status >= 400 &&
						failure.status < 500 &&
						TERMINAL_REFRESH_CODES.has(failure.errorCode);
					if (isTerminal) {
						const invalidated = yield* options.sessionStore
							.modify(ref, (row) => {
								if (!row) {
									return Effect.fail(
										new CredentialError({
											code: "unauthenticated",
											message: `Session ${ref} missing during terminal invalidation`,
										}),
									);
								}
								if (failure.errorCode === "invalid_client") {
									return {
										...row,
										state: "misconfigured" as const,
										updatedAtMs: clock.currentTimeMillisUnsafe(),
									};
								}
								return {
									...row,
									state: "reauth_required" as const,
									accessToken: null,
									refreshToken: null,
									tokenId: null,
									pendingRotation: null,
									refusedRefreshSha256: [...new Set([...row.refusedRefreshSha256, digest])].slice(
										-4,
									),
									updatedAtMs: clock.currentTimeMillisUnsafe(),
								};
							})
							.pipe(
								Effect.mapError((err) =>
									err instanceof CredentialError
										? err
										: new CredentialError({ code: "storage_failed", message: err.message }),
								),
							);
						transientFailures.delete(ref);
						if (options.onSessionChanged) {
							yield* options.onSessionChanged(invalidated, failure.errorCode);
						}
						return yield* Effect.fail(
							new CredentialError({
								code: mapTerminalCode(failure.errorCode),
								detail: failure.errorCode,
								message: failure.message,
							}),
						);
					}
					const isRateLimited =
						failure.status === 429 ||
						failure.errorCode === "rate_limited" ||
						failure.errorCode === "too_many_requests";
					const retryAtMs = recordTransientBackoff(
						ref,
						clock.currentTimeMillisUnsafe(),
						isRateLimited,
					);
					return yield* Effect.fail(
						new CredentialError({
							code: isRateLimited ? "rate_limited" : "transient",
							retryAtMs,
							detail: failure.errorCode,
							message: failure.message,
						}),
					);
				}

				const tokens = tokenOutcome.success;
				const receivedAtMs = clock.currentTimeMillisUnsafe();
				if (options.onCrashPoint) {
					yield* options.onCrashPoint("receipt", ref);
				}

				const nextScopes = tokens.scope
					? tokens.scope.split(/\s+/u).filter(Boolean)
					: current.scopes;
				if (
					!tokens.refreshToken ||
					(!tokens.accessToken && nextScopes.includes(OPENAI_PLAN_SCOPE))
				) {
					const retryAtMs = recordTransientBackoff(ref, receivedAtMs);
					return yield* Effect.fail(
						new CredentialError({
							code: "transient",
							retryAtMs,
							message: "Refresh response missing required access or refresh token",
						}),
					);
				}

				if (options.onObservedFloor) {
					yield* options.onObservedFloor(tokens.earliestRefreshKind);
				}

				const accessToken = tokens.accessToken ?? "";
				const pendingRotation: PendingRotationRecord = {
					accessToken,
					refreshToken: tokens.refreshToken,
					tokenId: accessToken.length > 0 ? computeTokenId(accessToken) : "none",
					expiresAtMs: receivedAtMs + Math.round(tokens.expiresInSeconds * 1000),
					receivedAtMs,
					generation: current.generation + 1,
					earliestRefreshAtMs: tokens.earliestRefreshAtMs,
					...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
					...(tokens.idToken !== undefined ? { idToken: tokens.idToken } : {}),
				};

				// invariant(02-agent-runner-inference-and-harnesses §Rotate and transfer custody): persist pending successor durably before promoting so crashes never lose a rotated refresh token.
				const savedWithPending = yield* options.sessionStore
					.modify<CredentialError>(ref, (row) => {
						if (row?.state !== "ok") {
							return Effect.fail(
								new CredentialError({
									code: "unauthenticated",
									message: `Session ${ref} no longer active while staging pending rotation`,
								}),
							);
						}
						if (row.pendingRotation || row.generation !== current.generation) {
							return row;
						}
						return {
							...row,
							pendingRotation,
							updatedAtMs: receivedAtMs,
						};
					})
					.pipe(
						Effect.mapError((err) =>
							err instanceof CredentialError
								? err
								: new CredentialError({ code: "storage_failed", message: err.message }),
						),
					);

				if (options.onCrashPoint) {
					yield* options.onCrashPoint("pending", ref);
				}

				if (!savedWithPending.pendingRotation) {
					return savedWithPending;
				}
				return yield* promotePending(ref, savedWithPending, savedWithPending.pendingRotation);
			});

		const refresh: RefreshCoordinatorService["refresh"] = (ref, requestOptions) =>
			Effect.uninterruptibleMask((restore) =>
				Effect.gen(function* () {
					const decision = yield* mapLock.withPermit(
						Effect.gen(function* () {
							const active = flights.get(ref);
							if (active) {
								return { leader: false as const, deferred: active };
							}
							const deferred = yield* Deferred.make<ProtectedSessionRecord, CredentialError>();
							flights.set(ref, deferred);
							return { leader: true as const, deferred };
						}),
					);

					if (decision.leader) {
						// invariant(02-agent-runner-inference-and-harnesses §Rotate and transfer custody): run single-flight token rotation uninterruptibly in a detached fiber so interrupting one caller never drops an already-rotated refresh token or cancels waiting peers.
						yield* Effect.forkDetach(
							Effect.uninterruptible(runRefreshInternal(ref, requestOptions)).pipe(
								Effect.onExit((flightExit) =>
									Effect.gen(function* () {
										yield* mapLock.withPermit(
											Effect.sync(() => {
												if (flights.get(ref) === decision.deferred) {
													flights.delete(ref);
												}
											}),
										);
										yield* Deferred.done(decision.deferred, flightExit);
									}),
								),
							),
						);
					}

					return yield* restore(Deferred.await(decision.deferred));
				}),
			);

		const recoverPending: RefreshCoordinatorService["recoverPending"] = (ref) =>
			Effect.gen(function* () {
				const current = yield* options.sessionStore
					.read(ref)
					.pipe(
						Effect.mapError(
							(err) => new CredentialError({ code: "storage_failed", message: err.message }),
						),
					);
				if (!current?.pendingRotation) return current;
				return yield* refresh(ref, { force: true });
			});

		const drain: RefreshCoordinatorService["drain"] = () =>
			Effect.gen(function* () {
				const activeDeferreds = yield* mapLock.withPermit(Effect.sync(() => [...flights.values()]));
				for (const deferred of activeDeferreds) {
					yield* Effect.result(Deferred.await(deferred));
				}
			});

		const backoffUntilMs: RefreshCoordinatorService["backoffUntilMs"] = (ref) =>
			Effect.sync(() => {
				const entry = transientFailures.get(ref);
				if (!entry) return undefined;
				return entry.retryAtMs > clock.currentTimeMillisUnsafe() ? entry.retryAtMs : undefined;
			});

		return {
			refresh,
			recoverPending,
			drain,
			backoffUntilMs,
		};
	});
}

interface SandboxGenerationFence {
	readonly hostId: HostId;
	readonly sandboxId: SandboxId;
	readonly epoch: number;
}

export function sandboxCheckpointEffectKey(
	fence: SandboxGenerationFence,
	sessionRef: SessionId,
	rotation: number,
): string {
	if (!Number.isSafeInteger(fence.epoch) || fence.epoch < 0) {
		throw new CredentialError({
			code: "frozen",
			message: `Invalid sandbox generation fence epoch: ${String(fence.epoch)}`,
		});
	}
	if (!Number.isSafeInteger(rotation) || rotation <= 1) {
		throw new CredentialError({
			code: "generation_stale",
			message: `Sandbox checkpoint rotation must be an integer > 1, received ${String(rotation)}`,
		});
	}
	return derivedKey(
		SANDBOX_CHECKPOINT_DOMAIN,
		fence.hostId,
		fence.sandboxId,
		String(fence.epoch),
		sessionRef,
		String(rotation),
	);
}

export interface SandboxGenerationPort {
	readonly fence: SandboxGenerationFence;
	readonly claim: () => Effect.Effect<"active" | "successor", CredentialError>;
	readonly isSuperseded: () => boolean;
	readonly beginTurnover: () => Effect.Effect<void, CredentialError>;
	readonly turnoverInProgress: () => Effect.Effect<boolean, CredentialError>;
	readonly abandonTurnover: () => Effect.Effect<void, CredentialError>;
	readonly commitTurnover: (
		sessionRef: SessionId,
		rotation: number,
		effectKey: string,
	) => Effect.Effect<void, CredentialError>;
	readonly checkpointAfterRefresh?: (
		sessionRef: SessionId,
		rotation: number,
		effectKey: string,
	) => Effect.Effect<void, CredentialError>;
	readonly confirmSuccessorCommitted: () => Effect.Effect<boolean, CredentialError>;
	readonly confirmSuccessorGone: () => Effect.Effect<boolean, CredentialError>;
}

export type SandboxGenerationAuthority = Pick<
	SandboxGenerationPort,
	| "claim"
	| "commitTurnover"
	| "checkpointAfterRefresh"
	| "confirmSuccessorCommitted"
	| "confirmSuccessorGone"
>;

type SandboxGenerationPhase = "serving" | "turnover" | "superseded";

const SANDBOX_GENERATION_DDL = `CREATE TABLE IF NOT EXISTS inference_custody_generations (
	host_id TEXT NOT NULL,
	sandbox_id TEXT NOT NULL,
	epoch INTEGER NOT NULL CHECK (epoch >= 0),
	phase TEXT NOT NULL CHECK (phase IN ('serving', 'turnover', 'superseded')),
	updated_at_ms INTEGER NOT NULL,
	PRIMARY KEY (host_id, sandbox_id, epoch)
)`;

const generationStorageFailure = (error: SqlError) =>
	new CredentialError({
		code: "storage_failed",
		message: `Custody generation store failed: ${error.message}`,
	});

export function makeDurableSandboxGenerationPort(options: {
	readonly db: SqlExecutor;
	readonly fence: SandboxGenerationFence;
	readonly authority: SandboxGenerationAuthority;
}): Effect.Effect<SandboxGenerationPort, CredentialError> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const { fence, authority } = options;
		const readPhase = (): Effect.Effect<SandboxGenerationPhase, CredentialError> =>
			options.db
				.transaction((tx) =>
					tx.get<{ readonly phase: SandboxGenerationPhase }>(
						"SELECT phase FROM inference_custody_generations WHERE host_id = ? AND sandbox_id = ? AND epoch = ?",
						fence.hostId,
						fence.sandboxId,
						fence.epoch,
					),
				)
				.pipe(
					Effect.map((row) => (Option.isSome(row) ? row.value.phase : "serving")),
					Effect.mapError(generationStorageFailure),
				);
		const writePhase = (phase: SandboxGenerationPhase): Effect.Effect<void, CredentialError> =>
			options.db
				.transaction((tx) =>
					tx.run(
						`INSERT INTO inference_custody_generations(host_id, sandbox_id, epoch, phase, updated_at_ms)
						VALUES(?, ?, ?, ?, ?)
						ON CONFLICT(host_id, sandbox_id, epoch) DO UPDATE SET
							phase = excluded.phase,
							updated_at_ms = excluded.updated_at_ms
						WHERE inference_custody_generations.phase <> 'superseded'`,
						fence.hostId,
						fence.sandboxId,
						fence.epoch,
						phase,
						clock.currentTimeMillisUnsafe(),
					),
				)
				.pipe(Effect.mapError(generationStorageFailure));

		yield* options.db
			.transaction((tx) => tx.run(SANDBOX_GENERATION_DDL))
			.pipe(Effect.mapError(generationStorageFailure));
		let superseded = (yield* readPhase()) === "superseded";

		return {
			fence,
			claim: authority.claim,
			isSuperseded: () => superseded,
			beginTurnover: () => writePhase("turnover"),
			turnoverInProgress: () => readPhase().pipe(Effect.map((phase) => phase === "turnover")),
			abandonTurnover: () => writePhase("serving"),
			commitTurnover: authority.commitTurnover,
			...(authority.checkpointAfterRefresh !== undefined
				? { checkpointAfterRefresh: authority.checkpointAfterRefresh }
				: {}),
			confirmSuccessorCommitted: () =>
				Effect.gen(function* () {
					if (superseded) return true;
					const committed = yield* authority.confirmSuccessorCommitted();
					if (!committed) return false;
					yield* writePhase("superseded");
					superseded = true;
					return true;
				}),
			confirmSuccessorGone: authority.confirmSuccessorGone,
		};
	});
}

interface CustodyFreezeSummary {
	readonly frozen: true;
	readonly readyUntilMs: number;
	readonly capturedGenerations: Readonly<Record<string, number>>;
}

interface CustodyStateSnapshot {
	readonly fence: SandboxGenerationFence;
	readonly role: "active" | "successor";
	readonly frozen: boolean;
	readonly retired: boolean;
	readonly needsFirstRefresh: boolean;
	readonly readyUntilMs: number | null;
	readonly capturedGenerations: Readonly<Record<string, number>>;
}

interface CustodyControllerOptions {
	readonly port: SandboxGenerationPort;
	readonly sessionStore: ProtectedSessionStoreService;
	readonly refresher: RefreshCoordinatorService;
	readonly drainOperations?: () => Effect.Effect<void>;
	readonly minReadinessMs?: number;
}

export interface CustodyControllerService {
	readonly state: () => Effect.Effect<CustodyStateSnapshot>;
	readonly assertEpoch: () => Effect.Effect<void, CredentialError>;
	readonly assertActive: () => Effect.Effect<void, CredentialError>;
	readonly observeRotation: (
		sessionRef: SessionId,
		generation: number,
	) => Effect.Effect<void, CredentialError>;
	readonly freeze: () => Effect.Effect<CustodyFreezeSummary, CredentialError>;
	readonly retire: () => Effect.Effect<void, CredentialError>;
	readonly unfreeze: () => Effect.Effect<void, CredentialError>;
}

export function makeCustodyController(
	options: CustodyControllerOptions,
): Effect.Effect<CustodyControllerService, CredentialError> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const minReadinessMs = options.minReadinessMs ?? CUSTODY_FREEZE_MIN_READINESS_MS;
		const role = yield* options.port.claim();
		const observedGenerations = new Map<SessionId, number>();

		const initialRefs = yield* options.sessionStore
			.list()
			.pipe(
				Effect.mapError(
					(err) => new CredentialError({ code: "storage_failed", message: err.message }),
				),
			);
		for (const ref of initialRefs) {
			const row = yield* options.sessionStore
				.read(ref)
				.pipe(
					Effect.mapError(
						(err) => new CredentialError({ code: "storage_failed", message: err.message }),
					),
				);
			if (row) observedGenerations.set(ref, row.generation);
		}

		// invariant(specs/tla/siwc SiwcCustodyWithoutDurableFreeze): an active custodian restarted while a turnover it began is unresolved stays frozen, so it never rotates the token family its successor holds.
		let frozen = role === "active" ? yield* options.port.turnoverInProgress() : false;
		let retired = false;
		let needsFirstRefresh = role === "successor";
		let readyUntilMs: number | null = null;
		const transitionSem = Semaphore.makeUnsafe(1);
		const rotationSem = Semaphore.makeUnsafe(1);

		const assertEpoch: CustodyControllerService["assertEpoch"] = () =>
			Effect.suspend(() => {
				if (retired || options.port.isSuperseded()) {
					return Effect.fail(
						new CredentialError({
							code: "frozen",
							detail: "epoch_superseded",
							message: "Custody generation epoch has been superseded or retired",
						}),
					);
				}
				return Effect.void;
			});

		const assertActive: CustodyControllerService["assertActive"] = () =>
			Effect.gen(function* () {
				yield* assertEpoch();
				if (frozen) {
					return yield* Effect.fail(
						new CredentialError({
							code: "frozen",
							detail: "credential_service_frozen",
							message: "Custody controller is currently frozen for turnover",
						}),
					);
				}
			});

		const observeRotation: CustodyControllerService["observeRotation"] = (sessionRef, generation) =>
			rotationSem.withPermit(
				Effect.gen(function* () {
					yield* assertEpoch();
					const prev = observedGenerations.get(sessionRef);
					if (prev !== undefined && prev >= generation) return;
					if (generation > 1) {
						const effectKey = sandboxCheckpointEffectKey(
							options.port.fence,
							sessionRef,
							generation,
						);
						if (needsFirstRefresh) {
							yield* options.port.commitTurnover(sessionRef, generation, effectKey);
							needsFirstRefresh = false;
						}
						if (options.port.checkpointAfterRefresh) {
							yield* options.port.checkpointAfterRefresh(sessionRef, generation, effectKey);
						}
					}
					observedGenerations.set(sessionRef, generation);
				}),
			);

		const freeze: CustodyControllerService["freeze"] = () =>
			transitionSem.withPermit(
				Effect.gen(function* () {
					yield* assertEpoch();
					const nowMs = clock.currentTimeMillisUnsafe();
					if (frozen) {
						if (readyUntilMs === null || readyUntilMs - nowMs < minReadinessMs) {
							return yield* Effect.fail(
								new CredentialError({
									code: "frozen",
									detail: "turnover_requires_recovery",
									message: "Frozen custody state no longer satisfies minimum readiness window",
								}),
							);
						}
						return {
							frozen: true as const,
							readyUntilMs,
							capturedGenerations: Object.fromEntries(observedGenerations),
						};
					}

					// invariant(specs/tla/siwc SiwcCustodyWithoutDurableFreeze): the turnover is durable at the port before the custodian freezes, so a restart cannot reopen a family the successor may already hold.
					yield* options.port.beginTurnover();
					frozen = true;
					readyUntilMs = null;

					if (options.drainOperations) {
						yield* options.drainOperations();
					}
					yield* options.refresher.drain();

					const refs = yield* options.sessionStore
						.list()
						.pipe(
							Effect.mapError(
								(err) => new CredentialError({ code: "storage_failed", message: err.message }),
							),
						);
					let earliestExpiry = Number.MAX_SAFE_INTEGER;
					for (const ref of refs) {
						let row = yield* options.sessionStore
							.read(ref)
							.pipe(
								Effect.mapError(
									(err) => new CredentialError({ code: "storage_failed", message: err.message }),
								),
							);
						if (!row) continue;
						if (row.state !== "ok") {
							observedGenerations.set(ref, row.generation);
							continue;
						}
						const checkNowMs = clock.currentTimeMillisUnsafe();
						if (row.pendingRotation || row.expiresAtMs - checkNowMs < minReadinessMs) {
							row = yield* options.refresher.refresh(ref, { force: true });
						}
						const afterRefreshNowMs = clock.currentTimeMillisUnsafe();
						// invariant(02-agent-runner-inference-and-harnesses §Rotate and transfer custody): freeze requires at least 20 minutes of remaining token validity for turnover readiness.
						if (row.expiresAtMs - afterRefreshNowMs < minReadinessMs) {
							return yield* Effect.fail(
								new CredentialError({
									code: "frozen",
									detail: "turnover_token_too_short",
									message: `Session ${ref} remaining validity is below required ${minReadinessMs}ms readiness threshold`,
								}),
							);
						}
						earliestExpiry = Math.min(earliestExpiry, row.expiresAtMs);
						observedGenerations.set(ref, row.generation);
					}
					readyUntilMs = earliestExpiry;
					return {
						frozen: true as const,
						readyUntilMs,
						capturedGenerations: Object.fromEntries(observedGenerations),
					};
				}),
			);

		const retire: CustodyControllerService["retire"] = () =>
			transitionSem.withPermit(
				Effect.gen(function* () {
					if (!frozen) {
						return yield* Effect.fail(
							new CredentialError({
								code: "frozen",
								detail: "generation_not_frozen",
								message: "Custody generation must be frozen before retirement",
							}),
						);
					}
					if (!retired) {
						// invariant(02-agent-runner-inference-and-harnesses §Rotate and transfer custody): never retire or erase local sessions without positive proof that the successor committed.
						const confirmed = yield* options.port.confirmSuccessorCommitted();
						if (!confirmed) {
							return yield* Effect.fail(
								new CredentialError({
									code: "frozen",
									detail: "successor_commit_unconfirmed",
									message: "Cannot retire custody generation until successor commit is confirmed",
								}),
							);
						}
						retired = true;
					}
					readyUntilMs = null;
					for (const [ref, observedGen] of observedGenerations) {
						yield* options.sessionStore
							.delete(ref, observedGen)
							.pipe(
								Effect.mapError(
									(err) => new CredentialError({ code: "storage_failed", message: err.message }),
								),
							);
					}
				}),
			);

		const unfreeze: CustodyControllerService["unfreeze"] = () =>
			transitionSem.withPermit(
				Effect.gen(function* () {
					yield* assertEpoch();
					if (!frozen) return;
					// invariant(02-agent-runner-inference-and-harnesses §Rotate and transfer custody): never unfreeze a frozen predecessor without positive proof that the successor is gone.
					const successorGone = yield* options.port.confirmSuccessorGone();
					if (!successorGone) {
						return yield* Effect.fail(
							new CredentialError({
								code: "frozen",
								detail: "successor_not_confirmed_gone",
								message: "Cannot unfreeze custody generation while successor may still exist",
							}),
						);
					}
					yield* options.port.claim();
					yield* options.port.abandonTurnover();
					frozen = false;
					readyUntilMs = null;
				}),
			);

		const state: CustodyControllerService["state"] = () =>
			Effect.sync(() => ({
				fence: options.port.fence,
				role,
				frozen,
				retired,
				needsFirstRefresh,
				readyUntilMs,
				capturedGenerations: Object.fromEntries(observedGenerations),
			}));

		return {
			state,
			assertEpoch,
			assertActive,
			observeRotation,
			freeze,
			retire,
			unfreeze,
		};
	});
}

interface TombstoneEd25519KeyPair {
	readonly publicKeyPem: string;
	readonly privateKeyPem: string;
}

interface ProfileTombstonePayload {
	readonly accountId: AccountId;
	readonly profileId: InferenceProfileId;
	readonly by: PrincipalId;
	readonly atMs: number;
}

export interface SignedProfileTombstone {
	readonly domain: typeof SIGN_OUT_TOMBSTONE_DOMAIN;
	readonly algorithm: "ed25519";
	readonly payload: ProfileTombstonePayload;
	readonly signature: string;
}

export function generateTombstoneKeyPair(): TombstoneEd25519KeyPair {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	return {
		publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	};
}

function toEd25519PrivateKey(key: string | Uint8Array | KeyObject): KeyObject {
	if (typeof key === "string") return createPrivateKey(key);
	if (key instanceof Uint8Array) {
		return createPrivateKey({ key: Buffer.from(key), format: "der", type: "pkcs8" });
	}
	return key;
}

function toEd25519PublicKey(key: string | Uint8Array | KeyObject): KeyObject {
	if (typeof key === "string") return createPublicKey(key);
	if (key instanceof Uint8Array) {
		return createPublicKey({ key: Buffer.from(key), format: "der", type: "spki" });
	}
	return key;
}

function validateTombstonePayload(payload: ProfileTombstonePayload): ProfileTombstonePayload {
	if (
		typeof payload.accountId !== "string" ||
		payload.accountId.length === 0 ||
		typeof payload.profileId !== "string" ||
		payload.profileId.length === 0 ||
		typeof payload.by !== "string" ||
		payload.by.length === 0 ||
		!Number.isSafeInteger(payload.atMs) ||
		payload.atMs < 0
	) {
		throw new CredentialError({
			code: "invalid_grant",
			message: "Invalid profile tombstone payload fields",
		});
	}
	return {
		accountId: payload.accountId,
		profileId: payload.profileId,
		by: payload.by,
		atMs: payload.atMs,
	};
}

export function signProfileTombstone(
	payload: ProfileTombstonePayload,
	privateKey: string | Uint8Array | KeyObject,
): SignedProfileTombstone {
	const normalized = validateTombstonePayload(payload);
	const message = signedBytes(SIGN_OUT_TOMBSTONE_DOMAIN, normalized);
	const sig = nodeSign(null, message, toEd25519PrivateKey(privateKey));
	return {
		domain: SIGN_OUT_TOMBSTONE_DOMAIN,
		algorithm: "ed25519",
		payload: normalized,
		signature: base64UrlEncode(new Uint8Array(sig)),
	};
}

export function verifyProfileTombstone(
	tombstone: SignedProfileTombstone,
	publicKey: string | Uint8Array | KeyObject,
): boolean {
	if (
		tombstone.domain !== SIGN_OUT_TOMBSTONE_DOMAIN ||
		tombstone.algorithm !== "ed25519" ||
		typeof tombstone.signature !== "string" ||
		tombstone.signature.length === 0
	) {
		return false;
	}
	try {
		const normalized = validateTombstonePayload(tombstone.payload);
		const message = signedBytes(SIGN_OUT_TOMBSTONE_DOMAIN, normalized);
		const sig = base64UrlDecode(tombstone.signature);
		return nodeVerify(null, message, toEd25519PublicKey(publicKey), sig);
	} catch {
		return false;
	}
}

type RevocationOutcome = "confirmed" | "nothing_to_revoke" | "unconfirmed";

export interface SignOutReceipt {
	readonly requestId: string;
	readonly profileId: InferenceProfileId;
	readonly status: "pending" | "settled";
	readonly sessionRef: SessionId | null;
	readonly revocation?: RevocationOutcome;
	readonly tombstone?: SignedProfileTombstone;
	readonly pendingHosts?: readonly HostId[];
}

interface SignOutReceiptStore {
	readonly reserve: (
		requestId: string,
		profileId: InferenceProfileId,
		sessionRef: SessionId | null,
	) => Effect.Effect<
		| { readonly kind: "acquired"; readonly receipt: SignOutReceipt }
		| { readonly kind: "existing"; readonly receipt: SignOutReceipt }
		| { readonly kind: "conflict" },
		CredentialError
	>;
	readonly settle: (receipt: SignOutReceipt) => Effect.Effect<void, CredentialError>;
	readonly listPending: () => Effect.Effect<readonly SignOutReceipt[], CredentialError>;
}

function makeInMemorySignOutReceiptStore(): SignOutReceiptStore {
	const receipts = new Map<string, SignOutReceipt>();
	return {
		reserve: (requestId, profileId, sessionRef) =>
			Effect.sync(() => {
				const existing = receipts.get(requestId);
				if (!existing) {
					const created: SignOutReceipt = {
						requestId,
						profileId,
						status: "pending",
						sessionRef,
					};
					receipts.set(requestId, created);
					return { kind: "acquired" as const, receipt: created };
				}
				if (existing.profileId !== profileId) {
					return { kind: "conflict" as const };
				}
				return { kind: "existing" as const, receipt: existing };
			}),
		settle: (receipt) =>
			Effect.sync(() => {
				receipts.set(receipt.requestId, receipt);
			}),
		listPending: () =>
			Effect.sync(() => [...receipts.values()].filter((r) => r.status === "pending")),
	};
}

interface SignOutInput {
	readonly requestId: RequestId;
	readonly accountId: AccountId;
	readonly profileId: InferenceProfileId;
	readonly by: PrincipalId;
	readonly sessionRef: SessionId | null;
	readonly obtainedBeforeMs?: number;
}

interface SignOutResult {
	readonly requestId: string;
	readonly profileId: InferenceProfileId;
	readonly revocation: RevocationOutcome;
	readonly tombstone: SignedProfileTombstone;
	readonly pendingHosts: readonly HostId[];
}

interface SignOutCoordinatorOptions {
	readonly sessionStore: ProtectedSessionStoreService;
	readonly signingPrivateKey: string | Uint8Array | KeyObject;
	readonly http?: HttpTransport;
	readonly issuer?: string;
	readonly discovery?: OidcDiscoveryDocument;
	readonly receiptStore?: SignOutReceiptStore;
	readonly fenceProfile: (params: {
		readonly profileId: InferenceProfileId;
		readonly sessionRef: SessionId | null;
		readonly atMs: number;
	}) => Effect.Effect<void, CredentialError>;
	readonly drainStreams?: (profileId: InferenceProfileId) => Effect.Effect<void>;
	readonly abortStreams?: (profileId: InferenceProfileId) => Effect.Effect<void>;
	readonly peerHosts?: () => Effect.Effect<readonly HostId[]>;
	readonly deliverTombstone?: (
		hostId: HostId,
		tombstone: SignedProfileTombstone,
	) => Effect.Effect<boolean>;
	readonly enqueueSealedTombstone?: (
		hostId: HostId,
		key: string,
		tombstone: SignedProfileTombstone,
	) => Effect.Effect<void>;
	readonly drainDeadlineMs?: number;
	readonly revocationRetryStepsMs?: readonly number[];
}

interface SignOutCoordinatorService {
	readonly signOut: (input: SignOutInput) => Effect.Effect<SignOutResult, CredentialError>;
	readonly isProfileFenced: (profileId: InferenceProfileId) => Effect.Effect<boolean>;
	readonly resumePending: (
		contextFor: (receipt: SignOutReceipt) => {
			readonly accountId: AccountId;
			readonly by: PrincipalId;
		},
	) => Effect.Effect<readonly SignOutResult[], CredentialError>;
}

export function makeSignOutCoordinator(
	options: SignOutCoordinatorOptions,
): Effect.Effect<SignOutCoordinatorService> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		const http = options.http ?? defaultBunHttpTransport;
		const issuer = options.issuer ?? OPENAI_ISSUER;
		const receiptStore = options.receiptStore ?? makeInMemorySignOutReceiptStore();
		const drainDeadlineMs = options.drainDeadlineMs ?? SIGNOUT_DRAIN_DEADLINE_MS;
		const retrySteps = options.revocationRetryStepsMs ?? REVOCATION_RETRY_STEPS_MS;

		let cachedDiscovery: OidcDiscoveryDocument | undefined = options.discovery;
		const fencedProfiles = new Set<InferenceProfileId>();
		const profileSemaphores = new Map<string, Semaphore.Semaphore>();

		const semForProfile = (profileId: InferenceProfileId): Semaphore.Semaphore => {
			let sem = profileSemaphores.get(profileId);
			if (!sem) {
				sem = Semaphore.makeUnsafe(1);
				profileSemaphores.set(profileId, sem);
			}
			return sem;
		};

		const getDiscovery = (): Effect.Effect<OidcDiscoveryDocument, CredentialError> =>
			Effect.gen(function* () {
				if (cachedDiscovery) return cachedDiscovery;
				const doc = yield* fetchOidcDiscovery(http, { issuer }).pipe(
					Effect.mapError(
						(err) => new CredentialError({ code: "transient", message: err.message }),
					),
				);
				cachedDiscovery = doc;
				return doc;
			});

		const revokeAtIssuer = (
			profileId: InferenceProfileId,
			sessionRef: SessionId | null,
		): Effect.Effect<RevocationOutcome, CredentialError> =>
			Effect.gen(function* () {
				if (sessionRef === null) return "nothing_to_revoke";
				const row = yield* options.sessionStore
					.read(sessionRef)
					.pipe(
						Effect.mapError(
							(err) => new CredentialError({ code: "storage_failed", message: err.message }),
						),
					);
				if (!row) return "nothing_to_revoke";
				if (row.profileId !== profileId) {
					return yield* Effect.fail(
						new CredentialError({
							code: "invalid_grant",
							message: `Session ${sessionRef} belongs to ${row.profileId}, not ${profileId}`,
						}),
					);
				}
				const token = row.pendingRotation?.refreshToken ?? row.refreshToken;
				if (!token) return "nothing_to_revoke";

				const totalAttempts = retrySteps.length + 1;
				for (let attempt = 1; attempt <= totalAttempts; attempt++) {
					const discOutcome = yield* Effect.result(getDiscovery());
					if (discOutcome._tag === "Success") {
						const resOutcome = yield* Effect.result(
							toHttpEffect(
								http,
								discOutcome.success.revocationEndpoint,
								{
									method: "POST",
									redirect: "error",
									body: new URLSearchParams({
										token,
										token_type_hint: "refresh_token",
										client_id: row.clientId,
									}),
								},
								"exchange_failed",
							),
						);
						if (resOutcome._tag === "Success") {
							const res = resOutcome.success;
							if (res.status === 200) {
								return "confirmed";
							}
							if (res.status === 400) {
								const bodyText = yield* Effect.tryPromise({
									try: () => res.text(),
									catch: () => "",
								}).pipe(Effect.orElseSucceed(() => ""));
								let parsed: unknown = bodyText;
								try {
									parsed = JSON.parse(bodyText);
								} catch {}
								if (parseOAuthErrorCode(parsed) === "invalid_client") {
									return "nothing_to_revoke";
								}
							}
							if (res.status < 500) {
								return "unconfirmed";
							}
						}
					}
					if (attempt < totalAttempts) {
						const delayMs = retrySteps[attempt - 1] ?? 1_000;
						yield* clock.sleep(Duration.millis(delayMs));
					}
				}
				return "unconfirmed";
			});

		const drainWithDeadline = (profileId: InferenceProfileId): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (!options.drainStreams) return;
				const finished = yield* Effect.raceFirst(
					options.drainStreams(profileId).pipe(Effect.as(true)),
					clock.sleep(Duration.millis(drainDeadlineMs)).pipe(Effect.as(false)),
				);
				if (!finished && options.abortStreams) {
					yield* options.abortStreams(profileId);
				}
			});

		const deliverTombstoneToPeers = (
			tombstone: SignedProfileTombstone,
		): Effect.Effect<readonly HostId[]> =>
			Effect.gen(function* () {
				if (!options.peerHosts) return [];
				const hosts = yield* options.peerHosts();
				const pendingHosts: HostId[] = [];
				for (const hostId of hosts) {
					const delivered = options.deliverTombstone
						? yield* options
								.deliverTombstone(hostId, tombstone)
								.pipe(Effect.orElseSucceed(() => false))
						: false;
					if (!delivered) {
						if (options.enqueueSealedTombstone) {
							const key = derivedKey(
								SIGN_OUT_TOMBSTONE_DOMAIN,
								tombstone.payload.accountId,
								tombstone.payload.by,
								tombstone.payload.profileId,
								String(tombstone.payload.atMs),
								hostId,
							);
							yield* options.enqueueSealedTombstone(hostId, key, tombstone);
						}
						pendingHosts.push(hostId);
					}
				}
				return pendingHosts;
			});

		const executePipeline = (
			requestId: string,
			accountId: AccountId,
			profileId: InferenceProfileId,
			by: PrincipalId,
			sessionRef: SessionId | null,
		): Effect.Effect<SignOutResult, CredentialError> =>
			Effect.gen(function* () {
				const atMs = clock.currentTimeMillisUnsafe();
				// invariant(02-agent-runner-inference-and-harnesses §Rotate and transfer custody): durably fence profile before draining streams, revoking tokens, erasing storage, or delivering tombstones.
				fencedProfiles.add(profileId);
				yield* options.fenceProfile({ profileId, sessionRef, atMs });

				yield* drainWithDeadline(profileId);

				const revocation = yield* revokeAtIssuer(profileId, sessionRef);

				if (sessionRef !== null) {
					yield* options.sessionStore
						.delete(sessionRef)
						.pipe(
							Effect.mapError(
								(err) => new CredentialError({ code: "storage_failed", message: err.message }),
							),
						);
				}

				const tombstone = signProfileTombstone(
					{ accountId, profileId, by, atMs },
					options.signingPrivateKey,
				);
				const pendingHosts = yield* deliverTombstoneToPeers(tombstone);

				yield* receiptStore.settle({
					requestId,
					profileId,
					status: "settled",
					sessionRef,
					revocation,
					tombstone,
					pendingHosts,
				});

				return {
					requestId,
					profileId,
					revocation,
					tombstone,
					pendingHosts,
				};
			});

		const signOut: SignOutCoordinatorService["signOut"] = (input) =>
			semForProfile(input.profileId).withPermit(
				Effect.gen(function* () {
					if (input.obtainedBeforeMs !== undefined && input.sessionRef !== null) {
						const current = yield* options.sessionStore
							.read(input.sessionRef)
							.pipe(
								Effect.mapError(
									(err) => new CredentialError({ code: "storage_failed", message: err.message }),
								),
							);
						if (current && current.obtainedAtMs >= input.obtainedBeforeMs) {
							const atMs = clock.currentTimeMillisUnsafe();
							const tombstone = signProfileTombstone(
								{
									accountId: input.accountId,
									profileId: input.profileId,
									by: input.by,
									atMs,
								},
								options.signingPrivateKey,
							);
							return {
								requestId: input.requestId,
								profileId: input.profileId,
								revocation: "nothing_to_revoke" as const,
								tombstone,
								pendingHosts: [],
							};
						}
					}

					const reservation = yield* receiptStore.reserve(
						input.requestId,
						input.profileId,
						input.sessionRef,
					);
					if (reservation.kind === "conflict") {
						return yield* Effect.fail(
							new CredentialError({
								code: "invalid_grant",
								message: `Sign-out request ${input.requestId} conflicts with a different profile`,
							}),
						);
					}
					if (
						reservation.kind === "existing" &&
						reservation.receipt.status === "settled" &&
						reservation.receipt.revocation !== undefined &&
						reservation.receipt.tombstone !== undefined
					) {
						return {
							requestId: reservation.receipt.requestId,
							profileId: reservation.receipt.profileId,
							revocation: reservation.receipt.revocation,
							tombstone: reservation.receipt.tombstone,
							pendingHosts: reservation.receipt.pendingHosts ?? [],
						};
					}

					return yield* executePipeline(
						input.requestId,
						input.accountId,
						input.profileId,
						input.by,
						reservation.receipt.sessionRef,
					);
				}),
			);

		const resumePending: SignOutCoordinatorService["resumePending"] = (contextFor) =>
			Effect.gen(function* () {
				const pending = yield* receiptStore.listPending();
				const results: SignOutResult[] = [];
				for (const receipt of pending) {
					const ctx = contextFor(receipt);
					const res = yield* semForProfile(receipt.profileId).withPermit(
						executePipeline(
							receipt.requestId,
							ctx.accountId,
							receipt.profileId,
							ctx.by,
							receipt.sessionRef,
						),
					);
					results.push(res);
				}
				return results;
			});

		const isProfileFenced: SignOutCoordinatorService["isProfileFenced"] = (profileId) =>
			Effect.sync(() => fencedProfiles.has(profileId));

		return {
			signOut,
			isProfileFenced,
			resumePending,
		};
	});
}

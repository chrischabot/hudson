import { join } from "node:path";
import { encodeUlidAt } from "@hudson/channels/profiles";
import {
	type CatalogueServiceOptions,
	makeCatalogueService,
	runAdmission,
	webFetchToCatalogueHttp,
} from "@hudson/inference/catalogue";
import {
	computeTokenId,
	makeProtectedSessionStore,
	type RedactedProtectedSession,
} from "@hudson/inference/credstore";
import {
	makeRefreshCoordinator,
	makeSignOutCoordinator,
	type SignedProfileTombstone,
	type SignOutReceipt,
	verifyProfileTombstone,
} from "@hudson/inference/custody";
import { type DecisionRequest, makeDecisionService } from "@hudson/inference/decisions";
import { type BudgetCap, makePlanGovernor } from "@hudson/inference/governor";
import {
	type BrokerProfileSnapshot,
	type CredentialLesseeService,
	type LeaseRevocationNotice,
	makeCredentialBroker,
	makeCredentialLessee,
	type SealedLeaseGrant,
} from "@hudson/inference/lease";
import { makeHostResponsesProvider, meterProvider } from "@hudson/inference/providers";
import { makeSignInService, OPENAI_PLAN_SCOPE } from "@hudson/inference/siwc";
import {
	CredentialError,
	DecisionError,
	isLoopbackInferenceEndpoint,
	isSubscriptionToken,
	LeaseError,
	OPENAI_ISSUER,
	type PlanLeaseRequest,
	type RunnerCredentials,
	UtilityError,
} from "@hudson/inference/types";
import { makeUsageLedger } from "@hudson/inference/usage";
import { makeUtilityInferenceService } from "@hudson/inference/utility";
import { base32Encode, base64UrlEncode, sha256 } from "@hudson/protocol/crypto";
import {
	AccountId,
	InferenceProfileId,
	RequestId,
	SessionId,
	SignInAttemptId,
	ThreadId,
} from "@hudson/protocol/ids";
import { subscriptionGrantBytes } from "@hudson/protocol/rp";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { mapStoreErr } from "./call-support.ts";
import { HostCallError, HostStoreError } from "./errors.ts";
import { makeHostUtilities } from "./host-utilities.ts";
import type { HostIdentityRecord } from "./identity.ts";
import { makePlanCapacity } from "./inference-capacity.ts";
import { makeHostCustody } from "./inference-custody.ts";
import { makeInferenceTransfer, type TransferUplink } from "./inference-transfer.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";
import { utilityModel } from "./thread-title.ts";

const agentHostIdUrn = (seed: string) => {
	const digest = Uint8Array.from(
		sha256(new TextEncoder().encode(`hudson/ext-agent-host-id/v1:${seed}`)).subarray(0, 16),
	);
	digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
	digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
	return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

const profileSchema = Schema.Struct({
	profileId: InferenceProfileId,
	sessionRef: Schema.NullOr(SessionId),
	role: Schema.Literals(["none", "authority", "lessee"]),
	connection: Schema.Literals(["connected", "disconnected", "reauth_required"]),
	planUsage: Schema.Literals(["enabled", "disabled"]),
	admission: Schema.Literals([
		"ok",
		"unchecked",
		"region_blocked",
		"not_eligible",
		"app_not_enabled",
		"failed",
	]),
	limitState: Schema.Literals(["ok", "limited", "unavailable"]),
	detail: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const planSession = (
	record: RedactedProtectedSession | null | undefined,
	id: typeof InferenceProfileId.Type,
): record is RedactedProtectedSession =>
	!!record &&
	record.profileId === id &&
	record.issuer === OPENAI_ISSUER &&
	record.state === "ok" &&
	record.scopes.includes(OPENAI_PLAN_SCOPE);
interface HostInferenceOptions {
	credentials?: RunnerCredentials;
	baseURL?: string;
	catalogueCredential?: CatalogueServiceOptions["credential"];
	accountId?: string;
	uplink?: TransferUplink;
}

const PROFILE_PREFIX = "inference_profile:";
const BORROW_PREFIX = "inference_borrow:";
const TOMBSTONE_PREFIX = "inference_tombstone:";
const SIGNOUT_PREFIX = "inference_signout:";
const SETTINGS_PREFIX = "inference_profile_settings:";
const BUDGET_CAPS_KEY = "inference_budget_caps";
const CATALOGUE_THREAD_ID = Schema.decodeUnknownSync(ThreadId)("thr_00000000000000000000000000");

interface ProfileSettings {
	readonly label?: string;
	readonly planTier?: string;
	readonly maxConcurrentRuns?: number | null;
	readonly pacing?: boolean;
	readonly defaultProfile?: boolean;
	readonly backgroundConsentAt?: number;
	readonly backgroundConsentVersion?: number;
	readonly planNoticeAcknowledgedAt?: number;
	readonly lastRevocation?: "confirmed" | "unconfirmed" | "nothing_to_revoke";
}

const windowStartMs = (window: BudgetCap["window"], nowMs: number) => {
	const at = new Date(nowMs);
	return window === "hour"
		? Math.floor(nowMs / 3_600_000) * 3_600_000
		: window === "day"
			? Math.floor(nowMs / 86_400_000) * 86_400_000
			: window === "month"
				? Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)
				: undefined;
};

export function validateHostInferenceOptions(options: HostInferenceOptions) {
	const injected = options.credentials !== undefined || options.catalogueCredential !== undefined;
	if (
		(!injected && options.baseURL === undefined) ||
		(options.credentials && isLoopbackInferenceEndpoint(options.baseURL))
	)
		return Effect.void;
	return Effect.fail(
		new HostCallError({
			code: "invalid",
			message: "Injected inference credentials require an explicit loopback endpoint and broker.",
		}),
	);
}

export function openHostInference(
	store: HostStoreWorkerService,
	home: string,
	identity: HostIdentityRecord,
	release: string,
	options: HostInferenceOptions,
) {
	return Effect.gen(function* () {
		const { hostId } = identity;
		const sessionStore = yield* makeProtectedSessionStore({
			mode: "private-files",
			directory: join(home, "inference", "sessions"),
			stopAt: home,
			useProcessLock: false,
		});
		const custody = yield* makeHostCustody({
			db: store.sqlExecutor,
			hostId,
			sessionStore,
			refresher: yield* makeRefreshCoordinator({ sessionStore }),
		});
		const { refresher } = custody;
		const lookupProfile = (id: typeof InferenceProfileId.Type) =>
			store.getKv(`inference_profile:${id}`).pipe(
				Effect.map((value) =>
					Schema.is(profileSchema)(value) && value.profileId === id
						? (value satisfies BrokerProfileSnapshot)
						: null,
				),
				Effect.mapError(
					() =>
						new CredentialError({
							code: "unauthenticated",
							message: "Host profile is unavailable",
						}),
				),
			);
		const clock = yield* Clock.Clock;
		const signInScope = yield* Effect.scope;
		const signIn = yield* Effect.cached(
			makeSignInService({
				sessionStore,
				agentName: "Hudson",
				hostThumbprint: agentHostIdUrn(identity.signingKeyThumbprint),
				nextAttemptId: () =>
					Schema.decodeUnknownSync(SignInAttemptId)(
						`att_${encodeUlidAt(clock.currentTimeMillisUnsafe())}`,
					),
				nextSessionRef: () =>
					Schema.decodeUnknownSync(SessionId)(
						`ses_${encodeUlidAt(clock.currentTimeMillisUnsafe())}`,
					),
				onEvent: (event) =>
					event.type === "completed"
						? store
								.setKv(`inference_profile:${event.profileId}`, {
									profileId: event.profileId,
									sessionRef: event.sessionRef,
									role: "authority",
									connection: "connected",
									planUsage: "disabled",
									admission: "unchecked",
									limitState: "unavailable",
								})
								.pipe(Effect.asVoid, Effect.orDie)
						: Effect.void,
			}).pipe(Scope.provide(signInScope)),
		);
		const invalid = () =>
			new HostCallError({ code: "invalid", message: "Invalid subscription request." });
		const unavailable = (message: string) => new HostCallError({ code: "unavailable", message });
		const localSubscription = (method: string, params: Record<string, unknown>, id: string) =>
			Effect.gen(function* () {
				if (options.baseURL || options.credentials)
					return yield* new HostCallError({
						code: "forbidden",
						message: "Sign-in requires the subscription transport.",
					});
				const requestId = yield* Schema.decodeUnknownEffect(RequestId)(id).pipe(
					Effect.mapError(invalid),
				);
				if (method === "inference.limit.probe") {
					const profileId = yield* Schema.decodeUnknownEffect(InferenceProfileId)(params.profileId);
					const binding = yield* lookupProfile(profileId);
					const refs = binding?.sessionRef ? [binding.sessionRef] : yield* sessionStore.list();
					const records = yield* Effect.forEach(refs, (ref) => sessionStore.readRedacted(ref));
					const session = records
						.filter((r) => planSession(r, profileId))
						.sort((a, b) => (b?.obtainedAtMs ?? 0) - (a?.obtainedAtMs ?? 0))[0];
					if (!session) return yield* invalid();
					const nowMs = yield* Clock.currentTimeMillis;
					const canReuseAccess =
						session.accessToken !== null && session.expiresAtMs > nowMs + 30_000;
					const refreshBlocked =
						session.earliestRefreshAtMs !== null && session.earliestRefreshAtMs > nowMs;
					const token =
						canReuseAccess && refreshBlocked
							? {
									accessToken: Redacted.value(session.accessToken),
									profileId: session.profileId,
									state: session.state,
								}
							: yield* refresher
									.refresh(session.sessionRef, {
										expectedGeneration: session.generation,
									})
									.pipe(
										Effect.catchIf(
											(err) => err.code === "rate_limited" && canReuseAccess,
											() =>
												Effect.succeed({
													accessToken: session.accessToken
														? Redacted.value(session.accessToken)
														: null,
													profileId: session.profileId,
													state: session.state,
												}),
										),
									);
					if (!token.accessToken || token.profileId !== profileId || token.state !== "ok")
						return yield* invalid();
					const result = yield* runAdmission({
						http: webFetchToCatalogueHttp(fetch),
						accessToken: token.accessToken,
						userAgent: `hudson/${release}`,
						requestId,
					});
					yield* store
						.write((tx, now) => {
							const key = `inference_profile:${profileId}`;
							const previous = tx.get<{ ref: string }>(
								"SELECT json_extract(value_json,'$.sessionRef') AS ref FROM kv WHERE key=?",
								key,
							);
							if (previous && previous.ref !== session.sessionRef) throw invalid();
							const snapshot = {
								profileId,
								sessionRef: session.sessionRef,
								role: "authority",
								connection: "connected",
								planUsage: "enabled",
								admission: result.admission,
								limitState: result.admission === "ok" ? result.limit : "unavailable",
							};
							tx.run(
								"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
								key,
								JSON.stringify(snapshot),
								now,
							);
							if (result.admission === "ok") {
								const accountRow = tx.get<{ value_json: string }>(
									"SELECT value_json FROM kv WHERE key='host:account'",
								);
								if (accountRow) {
									const account = JSON.parse(accountRow.value_json) as Record<string, unknown>;
									if (typeof account.profileId !== "string") {
										tx.run(
											"UPDATE kv SET value_json=?, revision=revision+1, updated_ms=? WHERE key='host:account'",
											JSON.stringify({ ...account, profileId }),
											now,
										);
									}
									if (typeof account.chiefThreadId === "string") {
										const launchKey = `runner_launch:${account.chiefThreadId}`;
										const launchRow = tx.get<{ value_json: string }>(
											"SELECT value_json FROM kv WHERE key=?",
											launchKey,
										);
										if (launchRow) {
											const launch = JSON.parse(launchRow.value_json) as Record<string, unknown>;
											if (typeof launch.profileId !== "string") {
												tx.run(
													"UPDATE kv SET value_json=?, revision=revision+1, updated_ms=? WHERE key=?",
													JSON.stringify({ ...launch, profileId }),
													now,
													launchKey,
												);
											}
										}
									}
								}
							}
						})
						.pipe(Effect.mapError(mapStoreErr));
					return {};
				}
				const svc = yield* signIn;
				if (method === "inference.signin.start") {
					const input = yield* Schema.decodeUnknownEffect(
						Schema.Struct({
							mode: Schema.Literals(["first", "returning", "reconsent"]),
							listen: Schema.Literals(["host", "client"]),
							profileId: Schema.optionalKey(InferenceProfileId),
							label: Schema.optionalKey(Schema.NonEmptyString),
							redirectPort: Schema.optionalKey(Schema.Int),
							avoidPorts: Schema.optionalKey(Schema.Array(Schema.Int)),
							registration: Schema.optionalKey(
								Schema.Struct({
									issuer: Schema.Literal(OPENAI_ISSUER),
									profileId: InferenceProfileId,
									clientId: Schema.NonEmptyString,
									subject: Schema.NonEmptyString,
									emailHint: Schema.optionalKey(Schema.NonEmptyString),
								}),
							),
						}),
					)(params);
					const ref = input.profileId ? (yield* lookupProfile(input.profileId))?.sessionRef : null;
					const local = ref ? yield* sessionStore.readRedacted(ref) : null;
					const reg = input.registration;
					if (
						(input.mode !== "first" && !reg && !local) ||
						(input.profileId && reg && input.profileId !== reg.profileId)
					)
						return yield* invalid();
					const result = yield* svc.start({
						surface: "cli",
						mode: input.mode,
						listen: input.listen === "client" ? "client" : "loopback",
						requestId,
						...(input.redirectPort ? { redirectPort: input.redirectPort } : {}),
						...(input.avoidPorts ? { avoidPorts: input.avoidPorts } : {}),
						...(input.label ? { label: input.label } : {}),
						...(local
							? {
									clientId: local.clientId,
									expectedSubject: local.accountSubject,
									profileId: local.profileId,
								}
							: reg
								? { clientId: reg.clientId, expectedSubject: reg.subject, profileId: reg.profileId }
								: {}),
					});
					return {
						attemptId: result.attemptId,
						authUrl: result.authUrl,
						expiresAt: result.expiresAtMs,
						...(result.port ? { port: result.port } : {}),
					};
				}
				const attempt = yield* Schema.decodeUnknownEffect(SignInAttemptId)(params.attemptId);
				if (method === "inference.signin.cancel") {
					yield* svc.cancel(attempt, requestId);
					return {};
				}
				const callback = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(
					params.callbackUrl,
				);
				const result = yield* svc.complete(attempt, callback, requestId);
				return "retried" in result
					? { retried: true, authUrl: result.authUrl }
					: { profileId: result.profileId, sessionRef: result.sessionRef };
			}).pipe(
				Effect.mapError((e) =>
					e instanceof HostCallError
						? e
						: e instanceof HostStoreError
							? mapStoreErr(e)
							: unavailable(`Subscription operation failed (${e._tag}).`),
				),
			);
		const storeFailure = (error: { readonly message: string }) =>
			new HostCallError({ code: "unavailable", message: error.message });
		const transfer = yield* makeInferenceTransfer({
			identity,
			uplink: options.uplink,
			sessionStore,
			registration: (profileId) =>
				Effect.gen(function* () {
					const binding = yield* lookupProfile(profileId).pipe(Effect.mapError(storeFailure));
					const record = binding?.sessionRef
						? yield* sessionStore
								.readRedacted(binding.sessionRef)
								.pipe(Effect.mapError(storeFailure))
						: null;
					return planSession(record, profileId)
						? {
								issuer: OPENAI_ISSUER,
								profileId,
								clientId: record.clientId,
								subject: record.accountSubject,
								...(record.email !== undefined ? { emailHint: record.email } : {}),
							}
						: undefined;
				}),
			readKv: (key) => store.getKv(key).pipe(Effect.mapError(mapStoreErr)),
			install: (record, receipt) =>
				Effect.gen(function* () {
					yield* sessionStore.write(record.sessionRef, record).pipe(Effect.mapError(storeFailure));
					yield* store
						.write((tx, now) => {
							const upsert =
								"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms";
							tx.run(
								upsert,
								`inference_profile:${record.profileId}`,
								JSON.stringify({
									profileId: record.profileId,
									sessionRef: record.sessionRef,
									role: "authority",
									connection: "connected",
									planUsage: "disabled",
									admission: "unchecked",
									limitState: "unavailable",
								}),
								now,
							);
							tx.run(upsert, receipt.key, JSON.stringify(receipt.value), now);
						})
						.pipe(Effect.mapError(mapStoreErr));
				}),
			admit: (profileId, requestId) =>
				Effect.gen(function* () {
					yield* localSubscription("inference.limit.probe", { profileId }, requestId);
					const binding = yield* lookupProfile(profileId).pipe(Effect.mapError(storeFailure));
					if (binding?.admission !== "ok")
						return yield* new HostCallError({
							code: "forbidden",
							message: `Admission ${binding?.admission ?? "missing"}.`,
						});
				}),
			forget: (profileId, sessionRef) =>
				Effect.gen(function* () {
					yield* sessionStore.delete(sessionRef).pipe(Effect.ignore);
					yield* store
						.write((tx) =>
							tx.run(
								"DELETE FROM kv WHERE key=? AND json_extract(value_json,'$.sessionRef')=?",
								`inference_profile:${profileId}`,
								sessionRef,
							),
						)
						.pipe(Effect.ignore);
				}),
			nextId: (prefix) => `${prefix}_${encodeUlidAt(clock.currentTimeMillisUnsafe())}`,
		}).pipe(Scope.provide(signInScope));
		const leases = new Map<string, { leaseId: string; lessee: CredentialLesseeService }>();
		let abortProfileStreams: (profileId: typeof InferenceProfileId.Type) => Effect.Effect<void> =
			() => Effect.void;
		const borrowedEndpoint = (id: typeof InferenceProfileId.Type) =>
			store.getKv(BORROW_PREFIX + id).pipe(
				Effect.map((value) => {
					const endpoint = (value as { endpoint?: unknown } | undefined)?.endpoint;
					return typeof endpoint === "string" && isLoopbackInferenceEndpoint(endpoint)
						? endpoint
						: undefined;
				}),
				Effect.orElseSucceed(() => undefined),
			);
		const baseBroker =
			options.credentials ??
			(yield* makeCredentialBroker({
				sessionStore,
				refresher,
				custody: custody.custody,
				authorization: {
					lookupProfile,
					verifyCallerBinding: (binding) =>
						store
							.read(
								(tx) =>
									!!tx.get(
										"SELECT 1 FROM threads t JOIN kv k ON k.key='runner_launch:'||t.thread_id WHERE t.thread_id=? AND t.host_id=? AND t.role=? AND t.placement_epoch=? AND t.placement_state='here' AND json_extract(k.value_json,'$.profileId')=?",
										binding.threadId,
										hostId,
										binding.role,
										binding.placementEpoch,
										binding.profileId,
									),
							)
							.pipe(Effect.orElseSucceed(() => false)),
				},
			}));
		const broker: typeof baseBroker = {
			...baseBroker,
			token: (request) => {
				const leased = leases.get(request.binding.profileId);
				return leased ? leased.lessee.token(request) : baseBroker.token(request);
			},
		};
		const setProfileConnection = (
			profileId: typeof InferenceProfileId.Type,
			connection: "connected" | "disconnected",
		) =>
			store
				.write((tx, now) => {
					tx.run(
						"UPDATE kv SET value_json=json_set(value_json,'$.connection',?),revision=revision+1,updated_ms=? WHERE key=?",
						connection,
						now,
						PROFILE_PREFIX + profileId,
					);
				})
				.pipe(Effect.ignore);
		const installLease = (
			custodianHostId: string,
			grant: SealedLeaseGrant,
			expectedPlacementEpoch?: number,
		) =>
			Effect.gen(function* () {
				const profileId = grant.aad.profileId;
				if (
					expectedPlacementEpoch !== undefined &&
					grant.aad.placementEpoch !== expectedPlacementEpoch
				)
					return yield* new LeaseError({
						code: "unauthorized",
						message: `Lease placementEpoch ${grant.aad.placementEpoch} does not match expected ${expectedPlacementEpoch}`,
					});
				const existing = leases.get(profileId);
				let leased: { leaseId: string; lessee: CredentialLesseeService };
				if (existing?.leaseId === grant.leaseId) {
					leased = existing;
					yield* leased.lessee.installGrant(custodianHostId as typeof grant.aad.hostId, grant);
				} else {
					const lessee = yield* makeCredentialLessee({
						db: store.sqlExecutor,
						leaseId: grant.leaseId,
						custodianHostId: custodianHostId as typeof grant.aad.hostId,
						recipientId: identity.principalId,
						profileId,
						placementEpoch: expectedPlacementEpoch ?? grant.aad.placementEpoch,
						recipientKey: identity.kxPrivateKey,
						enableBackgroundTasks: false,
						onRevokeFence: () => abortProfileStreams(profileId),
					}).pipe(Scope.provide(signInScope));
					yield* lessee.installGrant(custodianHostId as typeof grant.aad.hostId, grant);
					leased = { leaseId: grant.leaseId, lessee };
					leases.set(profileId, leased);
				}
				yield* setProfileConnection(profileId, "connected");
				return yield* leased.lessee.state();
			});
		const revokeLease = (custodianHostId: string, notice: LeaseRevocationNotice) =>
			Effect.gen(function* () {
				const revoked: string[] = [];
				for (const [profileId, leased] of [...leases]) {
					const applied = yield* leased.lessee
						.revoke(custodianHostId as typeof identity.hostId, notice)
						.pipe(Effect.result);
					if (applied._tag === "Failure") {
						leases.delete(profileId);
						return yield* new HostCallError({
							code: "unavailable",
							message: `Credential lease ${leased.leaseId} stopped serving but its revocation was not persisted: ${applied.failure.message}`,
						});
					}
					if (applied.success) {
						leases.delete(profileId);
						revoked.push(leased.leaseId);
						yield* setProfileConnection(
							Schema.decodeUnknownSync(InferenceProfileId)(profileId),
							"disconnected",
						);
					}
				}
				return revoked;
			});
		const leaseStates = () =>
			Effect.forEach([...leases], ([profileId, leased]) =>
				leased.lessee
					.state()
					.pipe(Effect.map((state) => ({ profileId, leaseId: leased.leaseId, ...state }))),
			);
		const admittedSessionRef = (id: typeof InferenceProfileId.Type) =>
			Effect.gen(function* () {
				if (options.baseURL || options.credentials) return;
				const p = yield* lookupProfile(id);
				if (
					p?.role === "authority" &&
					p.admission === "ok" &&
					p.planUsage === "enabled" &&
					p.connection === "connected"
				)
					return p.sessionRef;
			}).pipe(Effect.orElseSucceed(() => undefined));
		const subscriptionSession = (id: typeof InferenceProfileId.Type, minValidityMs = 30_000) =>
			Effect.gen(function* () {
				const ref = yield* admittedSessionRef(id);
				if (!ref) return;
				yield* custody.custody.assertActive();
				let session = yield* sessionStore.readRedacted(ref);
				const usable = (record: typeof session) =>
					planSession(record, id) &&
					(!record.accessToken || isSubscriptionToken(Redacted.value(record.accessToken))) &&
					(!record.refreshToken || isSubscriptionToken(Redacted.value(record.refreshToken)));
				if (!session || !usable(session)) return;
				const now = yield* Clock.currentTimeMillis;
				if (!session.accessToken || session.expiresAtMs <= now + Math.max(30_000, minValidityMs)) {
					yield* refresher
						.refresh(ref, { expectedGeneration: session.generation })
						.pipe(Effect.ignore);
					session = yield* sessionStore.readRedacted(ref);
				}
				if (
					!session ||
					!usable(session) ||
					!session.accessToken ||
					session.expiresAtMs <= (yield* Clock.currentTimeMillis) ||
					(yield* admittedSessionRef(id)) !== ref
				)
					return;
				return session;
			}).pipe(Effect.orElseSucceed(() => undefined));
		const lendToken = (input: {
			readonly profileId: typeof InferenceProfileId.Type;
			readonly minValidityMs: number;
			readonly threadId: typeof ThreadId.Type;
			readonly placementEpoch: number;
			readonly rejectedTokenId?: string;
		}) =>
			Effect.gen(function* () {
				if (options.credentials) {
					const grant = yield* options.credentials
						.token({
							binding: {
								hostId,
								threadId: input.threadId,
								profileId: input.profileId,
								placementEpoch: input.placementEpoch,
								role: "lessee",
							},
							minValidityMs: input.minValidityMs,
							...(input.rejectedTokenId !== undefined
								? { rejectedTokenId: input.rejectedTokenId }
								: {}),
							purpose: "turn",
						})
						.pipe(
							Effect.mapError(
								(error) => new LeaseError({ code: "unauthorized", message: error.message }),
							),
						);
					return {
						accessToken: grant.accessToken,
						tokenId: grant.tokenId,
						generation: grant.generation,
						expiresAtMs: grant.expiresAtMs,
					};
				}
				if (input.rejectedTokenId !== undefined)
					yield* unauthorized(input.profileId, input.rejectedTokenId).pipe(Effect.ignore);
				const session = yield* subscriptionSession(input.profileId, input.minValidityMs);
				if (!session?.accessToken)
					return yield* new LeaseError({
						code: "unauthorized",
						message: `Profile ${input.profileId} has no admitted subscription on this host to lend`,
					});
				return {
					accessToken: session.accessToken,
					tokenId: computeTokenId(Redacted.value(session.accessToken)),
					generation: session.generation,
					expiresAtMs: session.expiresAtMs,
				};
			});
		const authorizeQualification = (
			id: typeof InferenceProfileId.Type,
			ref: typeof SessionId.Type,
		) =>
			Effect.gen(function* () {
				const session = yield* subscriptionSession(id);
				if (session?.sessionRef !== ref)
					return yield* new HostCallError({
						code: "forbidden",
						message: "Cache qualification requires the admitted subscription session.",
					});
				return session;
			});
		const catalogue = yield* makeCatalogueService({
			db: store.sqlExecutor,
			http: webFetchToCatalogueHttp(fetch),
			userAgent: `hudson/${release}`,
			...(options.baseURL ? { baseUrl: options.baseURL } : {}),
			credential: (id) =>
				Effect.gen(function* () {
					if (options.baseURL && options.catalogueCredential)
						return yield* options.catalogueCredential(id);
					const leased = leases.get(id);
					if (leased) {
						const grant = yield* leased.lessee
							.token({
								binding: {
									hostId,
									threadId: CATALOGUE_THREAD_ID,
									profileId: id,
									placementEpoch: 0,
									role: "lessee",
								},
								purpose: "catalogue",
							})
							.pipe(Effect.option);
						if (grant._tag === "Some") {
							const endpoint = yield* borrowedEndpoint(id);
							return {
								accessToken: Redacted.value(grant.value.accessToken),
								...(endpoint !== undefined ? { baseUrl: endpoint } : {}),
							};
						}
					}
					const record = yield* subscriptionSession(id);
					return record?.accessToken
						? { accessToken: Redacted.value(record.accessToken) }
						: undefined;
				}).pipe(Effect.orElseSucceed(() => undefined)),
		});
		const token = (
			thread: string,
			instance: string,
			epoch: number,
			params: Record<string, unknown>,
		) =>
			Effect.gen(function* () {
				const threadId = Schema.decodeUnknownOption(ThreadId)(thread);
				const profileId = Schema.decodeUnknownOption(InferenceProfileId)(params.profileId);
				if (
					threadId._tag === "None" ||
					profileId._tag === "None" ||
					typeof params.challenge !== "string" ||
					!/^[0-9a-f-]{36}$/u.test(params.challenge)
				)
					return yield* new HostCallError({
						code: "invalid",
						message: "Malformed inference identity",
					});
				const current = () =>
					store
						.read((tx) =>
							tx.get<{ role: string }>(
								"SELECT t.role FROM threads t JOIN runners r ON r.thread_id=t.thread_id JOIN kv k ON k.key='runner_launch:'||t.thread_id WHERE t.thread_id=? AND t.host_id=? AND r.runner_instance_id=? AND r.mode='work' AND r.state='connected' AND r.writer_epoch=t.writer_epoch AND t.placement_epoch=? AND t.placement_state='here' AND json_extract(k.value_json,'$.profileId')=?",
								thread,
								hostId,
								instance,
								epoch,
								profileId.value,
							),
						)
						.pipe(Effect.mapError(() => unavailable("Cannot verify runner binding")));
				const row = yield* current();
				if (!row)
					return yield* new HostCallError({
						code: "forbidden",
						message: "Inference profile is outside this runner's binding",
					});
				if ((yield* tombstoneAt(profileId.value)) !== undefined)
					return yield* new HostCallError({
						code: "fenced",
						message: "Inference profile signed out",
					});
				const grant = yield* broker
					.token({
						binding: {
							hostId,
							threadId: threadId.value,
							profileId: profileId.value,
							placementEpoch: epoch,
							role: row.role,
						},
						purpose: "turn",
						...(typeof params.minValidityMs === "number"
							? { minValidityMs: params.minValidityMs }
							: {}),
					})
					.pipe(
						Effect.mapError((err) => unavailable(`Inference credential unavailable (${err.code})`)),
					);
				if (
					!(yield* current()) ||
					grant.profileId !== profileId.value ||
					!isSubscriptionToken(Redacted.value(grant.accessToken))
				)
					return yield* new HostCallError({ code: "fenced", message: "Inference binding changed" });
				const effectiveBaseURL = options.baseURL ?? (yield* borrowedEndpoint(profileId.value));
				const proof = {
					token: Redacted.value(grant.accessToken),
					expiresAt: grant.expiresAtMs,
					tokenId: grant.tokenId,
					generation: grant.generation,
					short: grant.shortGrant,
					route: effectiveBaseURL ? ("loopback" as const) : ("siwc" as const),
				};
				return {
					...proof,
					key: identity.signingPublicJwk,
					signature: base64UrlEncode(
						identity.signEs256(
							subscriptionGrantBytes(
								hostId,
								instance,
								threadId.value,
								profileId.value,
								params.challenge,
								proof,
							),
						),
					),
				};
			});
		const ledger = yield* makeUsageLedger({ db: store.sqlExecutor });
		yield* ledger.recoverUnfinished();
		const readProfiles = store
			.read((tx) =>
				tx.all<{ value_json: string }>(
					"SELECT value_json FROM kv WHERE key >= ? AND key < ? ORDER BY key",
					...kvPrefixBounds(PROFILE_PREFIX),
				),
			)
			.pipe(
				Effect.map((rows) =>
					rows.flatMap((row) => {
						const value = JSON.parse(row.value_json) as BrokerProfileSnapshot;
						return Schema.is(profileSchema)(value) ? [value] : [];
					}),
				),
				Effect.orElseSucceed(() => [] as BrokerProfileSnapshot[]),
			);
		const readSettings = store
			.read((tx) =>
				tx.all<{ key: string; value_json: string }>(
					"SELECT key, value_json FROM kv WHERE key >= ? AND key < ? ORDER BY key",
					...kvPrefixBounds(SETTINGS_PREFIX),
				),
			)
			.pipe(
				Effect.map(
					(rows) =>
						new Map(
							rows.map((row) => [
								row.key.slice(SETTINGS_PREFIX.length),
								JSON.parse(row.value_json) as ProfileSettings,
							]),
						),
				),
				Effect.orElseSucceed(() => new Map<string, ProfileSettings>()),
			);
		const settings = (id: typeof InferenceProfileId.Type) =>
			store.getKv(SETTINGS_PREFIX + id).pipe(
				Effect.map((value) => (value ?? {}) as ProfileSettings),
				Effect.mapError(mapStoreErr),
			);
		const updateProfile = (
			id: typeof InferenceProfileId.Type,
			patch: (current: BrokerProfileSnapshot) => BrokerProfileSnapshot,
		) =>
			store
				.write((tx, now) => {
					const row = tx.get<{ value_json: string }>(
						"SELECT value_json FROM kv WHERE key=?",
						PROFILE_PREFIX + id,
					);
					if (!row)
						throw new HostCallError({ code: "not_found", message: "Unknown inference profile." });
					const next = patch(JSON.parse(row.value_json));
					tx.run(
						"UPDATE kv SET value_json=?,revision=revision+1,updated_ms=? WHERE key=?",
						JSON.stringify(next),
						now,
						PROFILE_PREFIX + id,
					);
					return next;
				})
				.pipe(Effect.mapError(mapStoreErr));
		const tombstoneAt = (id: typeof InferenceProfileId.Type) =>
			store.getKv(TOMBSTONE_PREFIX + id).pipe(
				Effect.map((value) => {
					const at = (value as { atMs?: unknown } | undefined)?.atMs;
					return typeof at === "number" ? at : undefined;
				}),
				Effect.mapError(() => unavailable("Inference fence state unavailable.")),
			);
		const fenced = (id: typeof InferenceProfileId.Type) =>
			tombstoneAt(id).pipe(
				Effect.map((at) => at !== undefined),
				Effect.orElseSucceed(() => true),
			);
		const FAIL_CLOSED_BUDGET_CAP: BudgetCap = {
			id: "__budget_store_unavailable__",
			scope: { kind: "account" },
			window: "total",
			unit: "tokens",
			limit: 0,
			action: "pause",
		};
		const budgetCaps = store.getKv(BUDGET_CAPS_KEY).pipe(
			Effect.map((value) => (Array.isArray(value) ? (value as BudgetCap[]) : [])),
			Effect.mapError(() => unavailable("Inference budget store unavailable.")),
		);
		const failClosedBudgetCaps = budgetCaps.pipe(
			Effect.orElseSucceed((): readonly BudgetCap[] => [FAIL_CLOSED_BUDGET_CAP]),
		);
		const usageForCap = (cap: BudgetCap, _key: string, request: PlanLeaseRequest) =>
			Effect.gen(function* () {
				if (cap.id === FAIL_CLOSED_BUDGET_CAP.id) return { credits: 0, tokens: 0 };
				const now = yield* Clock.currentTimeMillis;
				if (cap.window === "run" && request.runId !== undefined) {
					const rows = yield* ledger.runTotals(request.runId, request.threadId);
					return {
						credits: rows.reduce((sum, row) => sum + (row.credits ?? 0), 0),
						tokens: rows.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0),
					};
				}
				const since = windowStartMs(cap.window, now);
				const totals = yield* ledger.queryTotals({
					...(cap.scope.kind === "thread" && request.threadId
						? { threadId: request.threadId }
						: {}),
					...(cap.scope.kind === "project" && request.projectId
						? { projectId: request.projectId }
						: {}),
					...(since !== undefined ? { sinceMs: since } : {}),
				});
				return {
					credits: totals.estimatedPlanCredits,
					tokens: totals.inputTokens + totals.outputTokens,
				};
			});
		const pacing = new Map<string, boolean>();
		const governor = yield* makePlanGovernor({
			db: store.sqlExecutor,
			policyCaps: () => failClosedBudgetCaps,
			usageForCap,
			pacingEnabled: (id) => pacing.get(id) ?? true,
		});
		const applySettings = (id: typeof InferenceProfileId.Type, value: ProfileSettings) =>
			Effect.gen(function* () {
				pacing.set(id, value.pacing ?? true);
				yield* governor.setProfileCapacity(id, value.maxConcurrentRuns ?? null);
			});
		for (const [id, value] of yield* readSettings) {
			const decoded = Schema.decodeUnknownOption(InferenceProfileId)(id);
			if (decoded._tag === "Some") yield* applySettings(decoded.value, value);
		}
		const updateSettings = (
			id: typeof InferenceProfileId.Type,
			patch: (current: ProfileSettings) => ProfileSettings,
		) =>
			Effect.gen(function* () {
				const next = yield* store
					.write((tx, now) => {
						const key = SETTINGS_PREFIX + id;
						const row = tx.get<{ value_json: string }>(
							"SELECT value_json FROM kv WHERE key = ?",
							key,
						);
						const current = row ? (JSON.parse(row.value_json) as ProfileSettings) : {};
						const updated = patch(current);
						tx.run(
							"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms",
							key,
							JSON.stringify(updated),
							now,
						);
						return updated;
					})
					.pipe(Effect.mapError(mapStoreErr));
				yield* applySettings(id, next);
				return next;
			});
		const capacity = makePlanCapacity({
			governor,
			fenced,
			budget: { caps: () => failClosedBudgetCaps, usage: usageForCap },
		});
		abortProfileStreams = (profileId) => capacity.abortProfile(profileId).pipe(Effect.asVoid);
		yield* capacity.reap.pipe(
			Effect.andThen(Effect.sleep(30_000)),
			Effect.forever,
			Effect.forkScoped,
		);
		const hostGrant = (id: typeof InferenceProfileId.Type) =>
			Effect.gen(function* () {
				if (yield* fenced(id))
					return yield* new CredentialError({ code: "revoked", message: "Profile signed out." });
				if (options.baseURL !== undefined) {
					const injected = options.catalogueCredential
						? yield* options.catalogueCredential(id)
						: undefined;
					if (!injected)
						return yield* new CredentialError({
							code: "unauthenticated",
							message: "No host credential for this profile.",
						});
					return {
						accessToken: Redacted.make(injected.accessToken),
						tokenId: computeTokenId(injected.accessToken),
						expiresAtMs: (yield* Clock.currentTimeMillis) + 600_000,
						generation: 1,
						shortGrant: false,
						profileId: id,
					};
				}
				const leased = leases.get(id);
				if (leased)
					return yield* leased.lessee.token({
						binding: {
							hostId,
							threadId: CATALOGUE_THREAD_ID,
							profileId: id,
							placementEpoch: 0,
							role: "lessee",
						},
						purpose: "utility",
					});
				const session = yield* subscriptionSession(id);
				if (!session?.accessToken || !session.tokenId)
					return yield* new CredentialError({
						code: "unauthenticated",
						message: "The profile has no admitted subscription session.",
					});
				return {
					accessToken: session.accessToken,
					tokenId: session.tokenId,
					expiresAtMs: session.expiresAtMs,
					generation: session.generation,
					shortGrant: false,
					profileId: id,
				};
			});
		const defaultProfile = Effect.gen(function* () {
			const live = (yield* readProfiles).filter((p) => p.connection === "connected");
			const chosen = yield* readSettings;
			return (live.find((p) => chosen.get(p.profileId)?.defaultProfile) ?? live[0])?.profileId;
		});
		const utilityFor = (
			id: typeof InferenceProfileId.Type,
			scope: {
				readonly threadId?: typeof ThreadId.Type;
				readonly projectId?: string;
				readonly family?: string;
			},
		) =>
			Effect.gen(function* () {
				const context = yield* catalogue.context(id);
				const model = utilityModel(context.models, scope.family);
				if (!model)
					return yield* new UtilityError({
						code: "provider_failed",
						message: "No utility model is available for this profile.",
					});
				const effectiveBaseURL = options.baseURL ?? (yield* borrowedEndpoint(id));
				const provider = meterProvider(
					makeHostResponsesProvider({
						...(effectiveBaseURL !== undefined ? { baseURL: effectiveBaseURL } : {}),
						catalogue,
						webSocket: {},
						getGrant: () => hostGrant(id),
					}),
					ledger,
					() => ({
						hostId,
						profileId: id,
						...(scope.threadId ? { threadId: scope.threadId } : {}),
						...(scope.projectId ? { projectId: scope.projectId as never } : {}),
						route: effectiveBaseURL ? "loopback" : "siwc",
						trigger: "utility",
						replay: false,
					}),
				);
				return yield* makeUtilityInferenceService({
					provider,
					defaultModel: model,
					defaultProfileId: id,
					capabilities: () => context.modelCapabilities[model.slug] ?? context.capabilities,
					governor,
				});
			}).pipe(
				Effect.mapError((e) =>
					e instanceof UtilityError
						? e
						: new UtilityError({ code: "provider_failed", message: "Catalogue unavailable." }),
				),
			);
		const resolveProfile = (requested: string | undefined) =>
			Effect.gen(function* () {
				const decoded = Schema.decodeUnknownOption(InferenceProfileId)(requested);
				const id = decoded._tag === "Some" ? decoded.value : yield* defaultProfile;
				if (!id)
					return yield* new UtilityError({
						code: "provider_failed",
						message: "No signed-in inference profile.",
					});
				return id;
			});
		const decide = (request: DecisionRequest) =>
			Effect.gen(function* () {
				const id = yield* resolveProfile(request.profileId);
				const threadId = Schema.decodeUnknownOption(ThreadId)(request.threadId);
				const utility = yield* utilityFor(
					id,
					threadId._tag === "Some" ? { threadId: threadId.value } : {},
				);
				const service = yield* makeDecisionService({ utility, defaultProfileId: id });
				return yield* service.decide(request);
			}).pipe(
				Effect.mapError((e) =>
					e instanceof DecisionError
						? e
						: new DecisionError({ code: "utility_failed", message: e.message }),
				),
			);
		const { picture, title } = makeHostUtilities({ resolveProfile, utilityFor });
		const receiptKey = (requestId: string) => SIGNOUT_PREFIX + requestId;
		const signOutCoordinator = yield* makeSignOutCoordinator({
			sessionStore,
			signingPrivateKey: identity.ed25519PrivateKeyPem,
			receiptStore: {
				reserve: (requestId, profileId, sessionRef) =>
					store
						.write((tx, now) => {
							const row = tx.get<{ value_json: string }>(
								"SELECT value_json FROM kv WHERE key=?",
								receiptKey(requestId),
							);
							if (row) {
								const receipt = JSON.parse(row.value_json) as SignOutReceipt;
								return receipt.profileId === profileId
									? { kind: "existing" as const, receipt }
									: { kind: "conflict" as const };
							}
							const receipt: SignOutReceipt = {
								requestId,
								profileId,
								status: "pending",
								sessionRef,
							};
							tx.run(
								"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?)",
								receiptKey(requestId),
								JSON.stringify(receipt),
								now,
							);
							return { kind: "acquired" as const, receipt };
						})
						.pipe(
							Effect.mapError(
								() =>
									new CredentialError({ code: "storage_failed", message: "Receipt store failed." }),
							),
						),
				settle: (receipt) =>
					store.setKv(receiptKey(receipt.requestId), receipt).pipe(
						Effect.asVoid,
						Effect.mapError(
							() =>
								new CredentialError({ code: "storage_failed", message: "Receipt store failed." }),
						),
					),
				listPending: () =>
					store
						.read((tx) =>
							tx.all<{ value_json: string }>(
								"SELECT value_json FROM kv WHERE key >= ? AND key < ? AND json_extract(value_json,'$.status')='pending'",
								...kvPrefixBounds(SIGNOUT_PREFIX),
							),
						)
						.pipe(
							Effect.map((rows) => rows.map((row) => JSON.parse(row.value_json) as SignOutReceipt)),
							Effect.mapError(
								() =>
									new CredentialError({ code: "storage_failed", message: "Receipt store failed." }),
							),
						),
			},
			fenceProfile: ({ profileId, atMs }) =>
				store
					.write((tx, now) => {
						tx.run(
							"INSERT INTO kv(key,value_json,revision,updated_ms) VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=revision+1,updated_ms=excluded.updated_ms",
							TOMBSTONE_PREFIX + profileId,
							JSON.stringify({ atMs }),
							now,
						);
						tx.run(
							"UPDATE kv SET value_json=json_set(value_json,'$.connection','disconnected','$.sessionRef',NULL,'$.role','none','$.planUsage','disabled'),revision=revision+1,updated_ms=? WHERE key=?",
							now,
							PROFILE_PREFIX + profileId,
						);
					})
					.pipe(
						Effect.mapError(
							() => new CredentialError({ code: "storage_failed", message: "Fence write failed." }),
						),
					),
			drainStreams: (profileId) =>
				capacity
					.liveStreams(profileId)
					.pipe(
						Effect.repeat({ until: (count) => count === 0, schedule: Schedule.spaced(50) }),
						Effect.asVoid,
					),
			abortStreams: (profileId) => capacity.abortProfile(profileId).pipe(Effect.asVoid),
		});
		const localAccount = Schema.decodeUnknownSync(AccountId)(
			options.accountId ??
				"acct_" +
					base32Encode(sha256(new TextEncoder().encode(`hudson/local-account/v1:${hostId}`)))
						.toLowerCase()
						.slice(0, 26),
		);
		const signOutListeners = new Set<
			(profileId: typeof InferenceProfileId.Type) => Effect.Effect<void>
		>();
		const signOut = (input: {
			readonly requestId: typeof RequestId.Type;
			readonly profileId: typeof InferenceProfileId.Type;
			readonly accountId?: typeof AccountId.Type;
		}) =>
			Effect.gen(function* () {
				const profile = yield* lookupProfile(input.profileId);
				const result = yield* signOutCoordinator.signOut({
					requestId: input.requestId,
					accountId: input.accountId ?? localAccount,
					profileId: input.profileId,
					by: identity.principalId,
					sessionRef: profile?.sessionRef ?? null,
				});
				yield* updateSettings(input.profileId, (current) => ({
					...current,
					lastRevocation: result.revocation,
				})).pipe(Effect.ignore);
				for (const listener of signOutListeners)
					yield* listener(input.profileId).pipe(Effect.ignore);
				return result;
			});
		const applyTombstone = (tombstone: SignedProfileTombstone, publicKeyPem: string) =>
			Effect.gen(function* () {
				if (!verifyProfileTombstone(tombstone, publicKeyPem))
					return yield* new HostCallError({
						code: "forbidden",
						message: "Invalid tombstone signature.",
					});
				const profile = yield* lookupProfile(tombstone.payload.profileId);
				if (!profile) return "nothing_to_revoke" as const;
				const result = yield* signOutCoordinator.signOut({
					requestId: Schema.decodeUnknownSync(RequestId)(yield* mintUuidv7),
					accountId: tombstone.payload.accountId,
					profileId: tombstone.payload.profileId,
					by: tombstone.payload.by,
					sessionRef: profile.sessionRef,
				});
				return result.revocation;
			});
		const unauthorized = (id: typeof InferenceProfileId.Type, tokenId: string) =>
			Effect.gen(function* () {
				if ((yield* tombstoneAt(id)) !== undefined)
					return yield* new HostCallError({
						code: "fenced",
						message: "Inference profile signed out",
					});
				const ref = yield* admittedSessionRef(id);
				if (!ref)
					return yield* new HostCallError({
						code: "unavailable",
						message: "No refreshable subscription session for this profile.",
					});
				const record = yield* sessionStore
					.readRedacted(ref)
					.pipe(Effect.mapError(() => unavailable("Session store unavailable.")));
				if (!record?.tokenId)
					return yield* new HostCallError({
						code: "unavailable",
						message: "Session has no token.",
					});
				if (record.tokenId !== tokenId)
					return { tokenId: record.tokenId, generation: record.generation, refreshed: false };
				const next = yield* refresher
					.refresh(ref, { expectedGeneration: record.generation, force: true })
					.pipe(Effect.mapError((e) => unavailable(`Refresh failed (${e.code})`)));
				if (!next.tokenId)
					return yield* new HostCallError({
						code: "unavailable",
						message: "Refresh returned no token.",
					});
				return { tokenId: next.tokenId, generation: next.generation, refreshed: true };
			});
		yield* signOutCoordinator
			.resumePending(() => ({ accountId: localAccount, by: identity.principalId }))
			.pipe(Effect.ignore);
		return {
			catalogue,
			token,
			localSubscription,
			transfer,
			admittedSessionRef,
			authorizeQualification,
			hasSubscription: (id: typeof InferenceProfileId.Type) =>
				subscriptionSession(id).pipe(Effect.map(Boolean)),
			ledger,
			governor,
			capacity,
			decide,
			title,
			picture,
			signOut,
			onSignOut: (listener: (profileId: typeof InferenceProfileId.Type) => Effect.Effect<void>) => {
				signOutListeners.add(listener);
			},
			applyTombstone,
			unauthorized,
			signInAttempt: (attemptId: typeof SignInAttemptId.Type) =>
				signIn.pipe(Effect.flatMap((svc) => svc.getAttempt(attemptId))),
			fenced,
			readProfiles,
			readSettings,
			settings,
			updateSettings,
			updateProfile,
			lookupProfile,
			sessionStore,
			broker,
			lendToken,
			loopbackEndpoint:
				options.baseURL !== undefined && isLoopbackInferenceEndpoint(options.baseURL)
					? options.baseURL
					: undefined,
			leases: { install: installLease, revoke: revokeLease, states: leaseStates },
			custody,
			pacing,
			budgetCaps,
			usageForCap,
			setBudgetCaps: (caps: readonly BudgetCap[]) =>
				store.setKv(BUDGET_CAPS_KEY, caps).pipe(Effect.asVoid),
		};
	});
}
export type HostInference = Effect.Success<ReturnType<typeof openHostInference>>;

import type { LeaseRevocationNotice, SealedLeaseGrant } from "@hudson/inference/lease";
import {
	BACKGROUND_CONSENT_TEXT_VERSION,
	isLoopbackInferenceEndpoint,
	type LeaseError,
} from "@hudson/inference/types";
import type { UsageGroupKey } from "@hudson/inference/usage";
import {
	AccountId,
	CredentialLeaseId,
	HostId,
	InferenceProfileId,
	PrincipalId,
	ProjectId,
	RequestId,
	SignInAttemptId,
	ThreadId,
} from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { GUEST_ENROLMENT_KEY, type SignedContainerEnrollment } from "../environments.ts";
import { HostCallError } from "../errors.ts";
import { makeLiveQualification } from "../live-qualification.ts";
import { INFERENCE_BORROW_PREFIX } from "../runners.ts";
import { ownerOnly, type SspDeps, type SspHandler, type SspHandlers } from "./context.ts";

const GROUPS = new Set<UsageGroupKey>(["thread", "project", "purpose", "model", "day"]);
const FORWARD_PURPOSE: Readonly<
	Record<string, "turn" | "compaction" | "utility" | "admission" | "wake">
> = {
	generation: "turn",
	compaction: "compaction",
	admission: "admission",
	probe: "admission",
};
const FORWARD_OUTCOME = {
	completed: "completed",
	incomplete: "incomplete",
	failed: "failed",
	aborted: "interrupted",
	stream_lost: "interrupted",
} as const;

const invalid = (message: string) => new HostCallError({ code: "invalid", message });

const decode =
	<S extends Schema.Top>(schema: S, message: string) =>
	(value: unknown) =>
		Schema.decodeUnknownEffect(schema)(value).pipe(
			Effect.mapError(() => invalid(message)),
		) as Effect.Effect<S["Type"], HostCallError>;

const profileOf = decode(InferenceProfileId, "Malformed inference profile id.");
const hostOf = decode(HostId, "Malformed host id.");

const leaseFailure = (error: LeaseError) =>
	new HostCallError({
		code:
			error.code === "revoked"
				? "fenced"
				: error.code === "generation_stale"
					? "conflict"
					: error.code === "expired" || error.code === "ttl_exceeded"
						? "invalid"
						: error.code === "storage_failed"
							? "unavailable"
							: "not_authorised",
		message: error.message,
		details: { lease: error.code },
	});

interface BorrowRecord {
	readonly profileId: string;
	readonly authorityHostId: string;
	readonly enrollmentId: string;
	readonly epoch: number;
	readonly endpoint?: string;
}

export const makeInferenceHandlers = (deps: SspDeps): SspHandlers => {
	const { cacheQualification, evaluate, inference, productionInference, store } = deps;
	const liveQualification = makeLiveQualification(inference, `hudson/${deps.version}`);
	const enrolledUnder = (authorityHostId: string, nowMs: number) =>
		Effect.gen(function* () {
			const grant = (yield* store
				.getKv(GUEST_ENROLMENT_KEY)
				.pipe(
					Effect.mapError(
						() => new HostCallError({ code: "unavailable", message: "Store unavailable" }),
					),
				)) as SignedContainerEnrollment | undefined;
			if (!grant || grant.parentHostId !== authorityHostId || grant.expiresAtMs <= nowMs)
				return yield* new HostCallError({
					code: "not_authorised",
					message: `This host holds no current enrolment from ${authorityHostId}`,
				});
			return grant;
		});
	const borrowed = (profileId: string) =>
		store.getKv(`${INFERENCE_BORROW_PREFIX}${profileId}`).pipe(
			Effect.mapError(
				() => new HostCallError({ code: "unavailable", message: "Store unavailable" }),
			),
			Effect.map((value) => value as BorrowRecord | undefined),
		);
	const borrow: SspHandler = ownerOnly(({ params, nowMs }) =>
		Effect.gen(function* () {
			const profileId = yield* profileOf(params.profileId);
			const authorityHostId = yield* hostOf(params.authorityHostId);
			const grant = yield* enrolledUnder(authorityHostId, nowMs);
			const endpoint = params.endpoint;
			if (
				endpoint !== undefined &&
				(typeof endpoint !== "string" || !isLoopbackInferenceEndpoint(endpoint))
			)
				return yield* invalid("A borrowed profile may only name a loopback inference endpoint.");
			const own = yield* inference.lookupProfile(profileId).pipe(Effect.orElseSucceed(() => null));
			if (own?.role === "authority")
				return yield* new HostCallError({
					code: "conflict",
					message: `This host signed in to ${profileId} itself, so it does not borrow it`,
				});
			const prior = yield* borrowed(profileId);
			const record: BorrowRecord = {
				profileId,
				authorityHostId,
				enrollmentId:
					prior?.authorityHostId === authorityHostId ? prior.enrollmentId : yield* mintUuidv7,
				epoch: grant.epoch,
				...(typeof endpoint === "string" ? { endpoint } : {}),
			};
			yield* store
				.setKv(`${INFERENCE_BORROW_PREFIX}${profileId}`, record)
				.pipe(
					Effect.mapError(
						() => new HostCallError({ code: "unavailable", message: "Store unavailable" }),
					),
				);
			yield* store
				.setKv(`inference_profile:${profileId}`, {
					profileId,
					sessionRef: null,
					role: "lessee",
					connection: "connected",
					planUsage: "enabled",
					admission: "ok",
					limitState: "ok",
				})
				.pipe(
					Effect.mapError(
						() => new HostCallError({ code: "unavailable", message: "Store unavailable" }),
					),
				);
			return { profileId, authorityHostId, enrollmentId: record.enrollmentId };
		}),
	);
	const leaseInstall: SspHandler = ownerOnly(({ params, nowMs }) =>
		Effect.gen(function* () {
			const custodianHostId = yield* hostOf(params.custodianHostId);
			yield* enrolledUnder(custodianHostId, nowMs);
			const grant = params.grant as SealedLeaseGrant;
			const profileId = yield* profileOf(grant?.aad?.profileId);
			const record = yield* borrowed(profileId);
			if (record?.authorityHostId !== custodianHostId)
				return yield* new HostCallError({
					code: "not_authorised",
					message: `This host has not borrowed ${profileId} from ${custodianHostId}`,
				});
			const state = yield* inference.leases
				.install(custodianHostId, grant, record.epoch)
				.pipe(Effect.mapError(leaseFailure));
			return { leaseId: grant.leaseId, profileId, ...state };
		}),
	);
	const leaseAcquire: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const lease = yield* decode(
				CredentialLeaseId,
				"Malformed credential lease id.",
			)(params.lease);
			const profileId = yield* profileOf(params.profileId);
			const reason = params.reason;
			if (reason !== "start" && reason !== "expiring" && reason !== "unauthorized")
				return yield* invalid("Malformed credential lease acquire reason.");
			const rawThreads = Array.isArray(params.threads) ? params.threads : [];
			const threads: (typeof ThreadId.Type)[] = [];
			for (const raw of rawThreads)
				threads.push(yield* decode(ThreadId, "Malformed thread id.")(raw));
			return yield* deps.environment.guests.acquireLease({
				lease,
				profileId,
				reason,
				threads,
				...(typeof params.rejectedTokenId === "string"
					? { rejectedTokenId: params.rejectedTokenId }
					: {}),
				...(typeof params.minValidityS === "number" ? { minValidityS: params.minValidityS } : {}),
			});
		});
	const leaseRevoke: SspHandler = ownerOnly(({ params }) =>
		Effect.gen(function* () {
			const custodianHostId = yield* hostOf(params.custodianHostId);
			const revoked = yield* inference.leases.revoke(
				custodianHostId,
				params.notice as LeaseRevocationNotice,
			);
			return { revoked };
		}),
	);
	const subscription: SspHandler = ownerOnly(({ req, params, reqId }) =>
		inference.localSubscription(req.method, params, reqId),
	);
	const evaluation: SspHandler = ownerOnly(({ req, params }) =>
		productionInference
			? evaluate(req.method, params)
			: Effect.fail(
					new HostCallError({
						code: "forbidden",
						message: "Evaluations require the production subscription daemon.",
					}),
				),
	);
	const qualification: SspHandler = ownerOnly(({ params, req }) =>
		cacheQualification[
			req.method.slice("inference.qualification.".length) as "start" | "step" | "cancel"
		](params),
	);

	const limitView = (profileId: typeof InferenceProfileId.Type) =>
		Effect.map(inference.governor.profileState(profileId), (state) => ({
			state: state.phase,
			...(state.retryAtMs !== undefined ? { nextProbeAt: state.retryAtMs } : {}),
		}));

	const profilesList: SspHandler = ownerOnly(({ params }) =>
		Effect.gen(function* () {
			const snapshots = yield* inference.readProfiles;
			const chosen = yield* inference.readSettings;
			const ids = new Set<string>([...snapshots.map((p) => p.profileId), ...chosen.keys()]);
			const profiles = [];
			for (const raw of ids) {
				const profileId = Schema.decodeUnknownSync(InferenceProfileId)(raw);
				const snapshot = snapshots.find((p) => p.profileId === profileId);
				const settings = chosen.get(profileId) ?? {};
				const fenced = yield* inference.fenced(profileId);
				const session = snapshot?.sessionRef
					? yield* inference.sessionStore
							.readRedacted(snapshot.sessionRef)
							.pipe(Effect.orElseSucceed(() => null))
					: null;
				profiles.push({
					v: 1,
					profileId,
					kind: "siwc",
					label: settings.label ?? session?.email ?? "ChatGPT",
					...(session?.email ? { email: session.email } : {}),
					...(session?.displayName ? { displayName: session.displayName } : {}),
					connection: fenced ? "disconnected" : (snapshot?.connection ?? "connected"),
					planUsage: snapshot?.planUsage ?? "enabled",
					role: snapshot?.role ?? "none",
					planTier: settings.planTier ?? "unknown",
					maxConcurrentRuns: settings.maxConcurrentRuns ?? null,
					...(settings.pacing !== undefined ? { pacing: settings.pacing } : {}),
					...(snapshot?.detail ? { detail: snapshot.detail } : {}),
					...(session?.updatedAtMs ? { lastRefreshAt: session.updatedAtMs } : {}),
					admission: snapshot?.admission ?? "unchecked",
					...(settings.backgroundConsentAt !== undefined
						? { backgroundConsentAt: settings.backgroundConsentAt }
						: {}),
					...(settings.defaultProfile !== undefined
						? { defaultProfile: settings.defaultProfile }
						: {}),
					...(settings.planNoticeAcknowledgedAt !== undefined
						? { planNoticeAcknowledgedAt: settings.planNoticeAcknowledgedAt }
						: {}),
					...(settings.lastRevocation ? { lastRevocation: settings.lastRevocation } : {}),
					limit: yield* limitView(profileId),
				});
			}
			const attemptId = Schema.decodeUnknownOption(SignInAttemptId)(params.attemptId);
			if (attemptId._tag === "None") return { profiles };
			const attempt = yield* inference.signInAttempt(attemptId.value).pipe(
				Effect.mapError(
					() =>
						new HostCallError({
							code: "unavailable",
							message: "Sign-in is unavailable on this host.",
						}),
				),
			);
			return {
				profiles,
				attempt: {
					attemptId: attempt.attemptId,
					phase: attempt.phase,
					...(attempt.expiresAtMs !== undefined ? { expiresAt: attempt.expiresAtMs } : {}),
					...(attempt.profileId ? { profileId: attempt.profileId } : {}),
				},
			};
		}),
	);

	const modelsList: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const profileId = yield* profileOf(params.profileId);
			const result = yield* inference.catalogue
				.models(profileId)
				.pipe(
					Effect.mapError(
						() => new HostCallError({ code: "unavailable", message: "Catalogue unavailable." }),
					),
				);
			return {
				catalogueRev: result.catalogueRev,
				status: result.status,
				fetchedAt: result.fetchedAtMs,
				models: result.models.map((model) => ({
					slug: model.slug,
					displayName: model.displayName,
					modelClass: model.modelClass,
					efforts: [...model.efforts],
					defaultEffort: model.defaultEffort,
					agentEligible: model.modelClass !== "utility",
					costMultiplier: null,
				})),
			};
		});

	const profileUpdate: SspHandler = ownerOnly(({ params }) =>
		Effect.gen(function* () {
			const profileId = yield* profileOf(params.profileId);
			if (params.defaultProfile === true)
				for (const other of (yield* inference.readSettings).keys())
					if (other !== profileId)
						yield* inference.updateSettings(
							Schema.decodeUnknownSync(InferenceProfileId)(other),
							(current) => ({ ...current, defaultProfile: false }),
						);
			yield* inference.updateSettings(profileId, (current) => ({
				...current,
				...(typeof params.label === "string" ? { label: params.label } : {}),
				...(typeof params.planTier === "string" ? { planTier: params.planTier } : {}),
				...(params.maxConcurrentRuns !== undefined
					? { maxConcurrentRuns: params.maxConcurrentRuns as number | null }
					: {}),
				...(typeof params.pacing === "boolean" ? { pacing: params.pacing } : {}),
				...(typeof params.defaultProfile === "boolean"
					? { defaultProfile: params.defaultProfile }
					: {}),
			}));
			return {};
		}),
	);

	const consentGrant: SspHandler = ownerOnly(({ params, nowMs }) =>
		Effect.gen(function* () {
			const profileId = yield* profileOf(params.profileId);
			if (params.textVersion !== BACKGROUND_CONSENT_TEXT_VERSION)
				return yield* new HostCallError({
					code: "conflict",
					message: `Background consent text version ${BACKGROUND_CONSENT_TEXT_VERSION} is current.`,
				});
			yield* inference.updateSettings(profileId, (current) => ({
				...current,
				backgroundConsentAt: nowMs,
				backgroundConsentVersion: BACKGROUND_CONSENT_TEXT_VERSION,
			}));
			return {};
		}),
	);

	const noticeAck: SspHandler = ownerOnly(({ params, nowMs }) =>
		Effect.gen(function* () {
			const profileId = yield* profileOf(params.profileId);
			yield* inference.updateSettings(profileId, (current) => ({
				...current,
				planNoticeAcknowledgedAt: nowMs,
			}));
			return {};
		}),
	);

	const signOut: SspHandler = ownerOnly(({ params, reqId }) =>
		Effect.gen(function* () {
			const profileId = yield* profileOf(params.profileId);
			const account = deps.options.edgeUplink?.accountId;
			if (params.scope === "account" && !account)
				return yield* new HostCallError({
					code: "forbidden",
					message: "Account-wide sign-out needs this host to be enrolled in an account.",
				});
			const requestId = yield* decode(RequestId, "Sign-out needs a UUIDv7 request id.")(reqId);
			const result = yield* inference
				.signOut({
					requestId,
					profileId,
					...(params.scope === "account" && account
						? { accountId: Schema.decodeUnknownSync(AccountId)(account) }
						: {}),
				})
				.pipe(
					Effect.mapError((e) =>
						e instanceof HostCallError
							? e
							: new HostCallError({ code: "unavailable", message: e.message }),
					),
				);
			return {
				revocation: result.revocation,
				...(result.pendingHosts.length ? { pendingHosts: [...result.pendingHosts] } : {}),
			};
		}),
	);

	const tombstone: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const body = params.tombstone as { profileId?: unknown; at?: unknown; by?: unknown };
			const signed = {
				domain: "hudson/profile-tombstone/v1" as const,
				algorithm: "ed25519" as const,
				payload: {
					accountId: yield* decode(AccountId, "Malformed account id.")(params.accountId),
					profileId: yield* profileOf(body?.profileId),
					by: yield* decode(PrincipalId, "Malformed principal id.")(body?.by),
					atMs: typeof body?.at === "number" ? body.at : -1,
				},
				signature: String(params.signature),
			};
			if (signed.payload.by !== deps.identity.principalId)
				return yield* new HostCallError({
					code: "forbidden",
					message: "Tombstones are accepted only from signers in this host's key directory.",
				});
			const revocation = yield* inference
				.applyTombstone(signed, deps.identity.ed25519PublicKeyPem)
				.pipe(
					Effect.mapError((e) =>
						e instanceof HostCallError
							? e
							: new HostCallError({ code: "unavailable", message: e.message }),
					),
				);
			return { revocation };
		});

	const registration: SspHandler = ownerOnly(({ params }) =>
		Effect.gen(function* () {
			const profileId = yield* profileOf(params.profileId);
			const snapshot = yield* inference
				.lookupProfile(profileId)
				.pipe(
					Effect.mapError(
						() => new HostCallError({ code: "unavailable", message: "Profile store unavailable." }),
					),
				);
			const session = snapshot?.sessionRef
				? yield* inference.sessionStore
						.readRedacted(snapshot.sessionRef)
						.pipe(Effect.orElseSucceed(() => null))
				: null;
			if (!session)
				return yield* new HostCallError({
					code: "not_found",
					message: "This profile has no signed-in session on this host.",
				});
			const settings = yield* inference.settings(profileId);
			return {
				profileId,
				issuer: session.issuer,
				clientId: session.clientId,
				subject: session.accountSubject,
				...(session.email ? { emailHint: session.email } : {}),
				label: settings.label ?? session.email ?? "ChatGPT",
			};
		}),
	);

	const preflight: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const profileId = yield* profileOf(params.profileId);
			const model = String(params.model);
			const reasons: string[] = [];
			if (yield* inference.fenced(profileId)) reasons.push("signed_out");
			const snapshot = yield* inference
				.lookupProfile(profileId)
				.pipe(Effect.orElseSucceed(() => undefined));
			if (snapshot && snapshot.connection !== "connected")
				reasons.push(`connection_${snapshot.connection}`);
			if (snapshot && snapshot.admission !== "ok" && snapshot.admission !== "unchecked")
				reasons.push(`admission_${snapshot.admission}`);
			const state = yield* inference.governor.profileState(profileId);
			if (state.phase !== "ok") reasons.push(`limit_${state.phase}`);
			const models = yield* inference.catalogue
				.models(profileId)
				.pipe(Effect.orElseSucceed(() => undefined));
			if (!models?.models.some((m) => m.slug === model)) reasons.push("model_unavailable");
			const sandbox = params.sandbox as
				| {
						keptBy: "host" | "self";
						inferenceCustody?: "own_session" | "lease" | "relay";
						sessionStore?: "disk" | "memory";
						lendingHostId?: string;
				  }
				| undefined;
			const mode = sandbox
				? (sandbox.inferenceCustody ?? (sandbox.keptBy === "host" ? "relay" : "lease"))
				: undefined;
			if (sandbox?.keptBy === "self" && mode === "lease")
				reasons.push("self_kept_lease_unavailable");
			return {
				ok: reasons.length === 0,
				reasons,
				...(sandbox && mode
					? {
							custody: {
								mode,
								keptBy: sandbox.keptBy,
								sessionStore: sandbox.sessionStore ?? "disk",
								...(sandbox.lendingHostId ? { lendingHostId: sandbox.lendingHostId } : {}),
							},
						}
					: {}),
			};
		});

	const usageQuery: SspHandler = ownerOnly(({ params }) =>
		Effect.gen(function* () {
			const scope = params.scope as { kind?: string; id?: string };
			const range = params.range as { from: number; to: number };
			if (scope?.kind === "job")
				return yield* new HostCallError({
					code: "not_found",
					message: "Sandbox jobs report usage through their own keeper, not this ledger.",
				});
			const requested = params.groupBy === undefined ? [] : [params.groupBy].flat();
			const groupBy: UsageGroupKey[] = [];
			for (const key of requested) {
				if (!GROUPS.has(key as UsageGroupKey))
					return yield* invalid(`Usage cannot be grouped by ${String(key)}.`);
				groupBy.push(key as UsageGroupKey);
			}
			const rows = yield* inference.ledger.rows({
				fromMs: range.from,
				toMs: range.to,
				bucket: params.bucket as "raw" | "hour" | "day",
				...(groupBy.length ? { groupBy } : {}),
				...(scope?.kind === "profile"
					? { profileId: yield* profileOf(scope.id) }
					: scope?.kind === "thread"
						? { threadId: yield* decode(ThreadId, "Malformed thread id.")(scope.id) }
						: scope?.kind === "project"
							? { projectId: yield* decode(ProjectId, "Malformed project id.")(scope.id) }
							: {}),
			});
			if (scope?.kind !== "project") return { rows };
			const totals = yield* inference.ledger.queryTotals({
				projectId: Schema.decodeUnknownSync(ProjectId)(scope.id),
				sinceMs: range.from,
			});
			return {
				rows,
				projectTotals: {
					projectId: scope.id,
					credits: totals.estimatedPlanCredits,
				},
			};
		}),
	);

	const usageForward: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const rows = params.rows as readonly Record<string, unknown>[];
			let acknowledged = 0;
			for (const row of rows) {
				const settlementKey = `forward:${String(row.host_id)}:${String(row.id)}`;
				const begin = {
					settlementKey,
					hostId: yield* decode(Schema.String, "Malformed host id.")(row.host_id),
					profileId: yield* profileOf(row.profile_id),
					provider: "openai" as const,
					modelSlug: String(row.served_model ?? row.model),
					prefixEpoch: typeof row.prefix_epoch === "number" ? row.prefix_epoch : 0,
					route: String(row.route),
					trigger: FORWARD_PURPOSE[String(row.purpose)] ?? "utility",
					replay: row.route === "replay",
					...(typeof row.thread_id === "string"
						? { threadId: Schema.decodeUnknownSync(ThreadId)(row.thread_id) }
						: {}),
					...(typeof row.project_id === "string"
						? { projectId: Schema.decodeUnknownSync(ProjectId)(row.project_id) }
						: {}),
					...(typeof row.run_id === "string" ? { runId: row.run_id } : {}),
				};
				const tokens = (key: string) =>
					typeof row[key] === "number" ? (row[key] as number) : null;
				const input = tokens("input_tokens");
				const output = tokens("output_tokens");
				yield* inference.ledger.beginAttempt(begin as never);
				yield* inference.ledger.finishAttempt({
					settlementKey,
					outcome: FORWARD_OUTCOME[row.status as keyof typeof FORWARD_OUTCOME] ?? "failed",
					usage: {
						inputTokens: input,
						outputTokens: output,
						cachedTokens: tokens("cached_input_tokens"),
						reasoningTokens: tokens("reasoning_tokens"),
						totalTokens: input === null || output === null ? null : input + output,
						estimatedPlanCredits: tokens("est_credits"),
						replay: row.route === "replay",
					},
				});
				acknowledged += 1;
			}
			return { acknowledged };
		});

	return {
		"inference.signin.start": subscription,
		"inference.signin.complete": subscription,
		"inference.signin.cancel": ownerOnly((call) =>
			Effect.gen(function* () {
				const attemptId = Schema.decodeUnknownOption(SignInAttemptId)(call.params.attemptId);
				if (attemptId._tag === "Some" && (yield* inference.transfer.cancel(attemptId.value)))
					return {};
				return yield* inference.localSubscription(call.req.method, call.params, call.reqId);
			}),
		),
		"inference.limit.probe": subscription,
		"inference.evaluation.start": evaluation,
		"inference.evaluation.step": evaluation,
		"inference.qualification.start": qualification,
		"inference.qualification.cancel": qualification,
		"inference.qualification.step": qualification,
		"inference.profiles.list": profilesList,
		"inference.models.list": modelsList,
		"inference.profile.update": profileUpdate,
		"inference.consent.grant": consentGrant,
		"inference.notice.ack": noticeAck,
		"inference.signout": signOut,
		"inference.profile.tombstone": tombstone,
		"inference.profile.registration": registration,
		"inference.preflight": preflight,
		"inference.usage.query": usageQuery,
		"usage.forward": usageForward,
		"credential.lease.acquire": leaseAcquire,
		"inference.transfer.start": ownerOnly(({ params, reqId }) =>
			inference.transfer.start(params, reqId),
		),
		"inference.transfer.seal": ownerOnly(({ params }) => inference.transfer.seal(params)),
		"inference.transfer.acknowledge": ownerOnly(({ params }) =>
			inference.transfer.acknowledge(params),
		),
		"inference.session.import": ownerOnly(({ params, reqId }) =>
			inference.transfer.import(params, reqId),
		),
		"inference.profile.borrow": borrow,
		"credential.lease.install": leaseInstall,
		"credential.lease.revoke": leaseRevoke,
		"credential.lease.list": ownerOnly(() =>
			inference.leases.states().pipe(Effect.map((leases) => ({ leases }))),
		),
		"inference.qualification.run": ownerOnly(({ params, reqId }) =>
			liveQualification(params, reqId),
		),
	};
};

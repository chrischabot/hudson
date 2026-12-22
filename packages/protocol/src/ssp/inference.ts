import * as Schema from "effect/Schema";
import {
	Base64Url64,
	Base64UrlString,
	EmailString,
	NonEmptyText,
	NonNegInt,
	ValidUrl,
} from "../fields.ts";
import { containsJwt } from "../hub.ts";
import {
	AccountIdString,
	CredentialLeaseIdString,
	HostIdString,
	InferenceProfileIdString,
	PlanLeaseIdString,
	PrincipalIdString,
	ProjectIdString,
	SandboxIdString,
	SessionId,
	SignInAttemptIdString,
	StaffIdString,
	ThreadIdString,
	UuidV7,
	WorkItemIdString,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	IntAboveZero,
	OptionalNonNegNum,
	PortNumber,
	ProbeState,
	UnitInterval,
} from "../shapes.ts";
import { ProjectTarget, ProjectTotals, SandboxSpec, TrimmedLabel } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

const threadUsageIdPattern = /^(thr_[0-7][0-9A-HJKMNP-TV-Z]{25}):([1-9]\d*)$/u;

const hostUsageIdPattern = /^host:[0-7][0-9A-HJKMNP-TV-Z]{25}$/iu;

const credentialMarkerPattern =
	/(?:^|[^A-Za-z0-9])(?:bearer(?:[-_.+:/\s]|$)|sk[-_][A-Za-z0-9]|(?:api[-_]?key|(?:access|refresh|session)[-_]?token)[-_.+:/][A-Za-z0-9]|ses_[0-7][0-9A-HJKMNP-TV-Z]{25}(?![A-Za-z0-9]))/iu;

function isAccountingIdentifier(value: string): boolean {
	return !containsJwt(value) && !credentialMarkerPattern.test(value) && !value.includes("://");
}

function isValidUsageId(value: string): boolean {
	if (hostUsageIdPattern.test(value)) return true;
	const match = threadUsageIdPattern.exec(value);
	return Boolean(match?.[1]) && Number.isSafeInteger(Number(match?.[2]));
}

const PaidProbeBudget = {
	profileId: NonEmptyText,
	sessionRef: SessionId,
	model: NonEmptyText,
	maxRequests: Schema.Int,
	maxSeconds: Schema.Int,
	confirmed: Schema.Literal(true),
};

const AccountingIdentifier = Schema.String.pipe(
	Schema.check(
		Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:.@+/_-]{0,199}$/u),
		Schema.makeFilter(isAccountingIdentifier),
	),
);

const InferenceRegistration = stored({
	profileId: InferenceProfileIdString,
	issuer: Schema.Literal("https://auth.openai.com"),
	clientId: Schema.String.pipe(
		Schema.check(
			Schema.isPattern(/^[A-Za-z0-9_-]{1,200}$/),
			Schema.makeFilter((value) => value !== "dynamic_agent_client"),
		),
	),
	subject: NonEmptyText,
	emailHint: Schema.optionalKey(EmailString),
	label: NonEmptyText,
});

export const inferenceContracts = {
	"usage.forward": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			rows: Schema.Array(
				args({
					id: Schema.String.pipe(
						Schema.check(
							Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:.@+/_-]{0,199}$/u),
							Schema.makeFilter(isAccountingIdentifier),
							Schema.makeFilter(isValidUsageId),
						),
					),
					started_at: NonNegInt,
					ended_at: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					profile_id: InferenceProfileIdString,
					host_id: HostIdString,
					project_id: Schema.optionalKey(Schema.NullOr(ProjectIdString)),
					thread_id: Schema.optionalKey(Schema.NullOr(ThreadIdString)),
					conversation_id: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					parent_thread_id: Schema.optionalKey(Schema.NullOr(ThreadIdString)),
					helper_name: Schema.optionalKey(
						Schema.NullOr(
							Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/u))),
						),
					),
					run_id: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					seat: Schema.optionalKey(Schema.NullOr(StaffIdString)),
					work_item_id: Schema.optionalKey(Schema.NullOr(WorkItemIdString)),
					agent_kind: Schema.Literals([
						"thread",
						"staff",
						"manager",
						"chief",
						"helper",
						"errand",
						"utility",
						"daemon",
					]),
					purpose: Schema.Literals([
						"generation",
						"compaction",
						"title",
						"summary",
						"triage",
						"memory",
						"guard",
						"probe",
						"admission",
					]),
					trigger: Schema.Literals([
						"owner_input",
						"interaction_answer",
						"event_batch",
						"timer",
						"duty",
						"agent_message",
						"continuation",
						"system",
						"retry",
						"recovery",
					]),
					lease_class: Schema.Literals([
						"interactive",
						"principal",
						"background",
						"utility",
						"compaction",
					]),
					plan_lease_id: Schema.optionalKey(Schema.NullOr(PlanLeaseIdString)),
					route: Schema.Literals(["siwc", "replay"]),
					model: AccountingIdentifier,
					served_model: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					effort: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					verbosity: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					context_window: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					attempt: Schema.optionalKey(Schema.NullOr(IntAboveZero)),
					retry_of: Schema.optionalKey(
						Schema.NullOr(
							Schema.String.pipe(
								Schema.check(
									Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:.@+/_-]{0,199}$/u),
									Schema.makeFilter(isAccountingIdentifier),
									Schema.makeFilter(isValidUsageId),
								),
							),
						),
					),
					input_tokens: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					cached_input_tokens: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					cache_write_tokens: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					output_tokens: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					reasoning_tokens: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					request_bytes: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					compressed_bytes: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					prefix_epoch: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					prefix_hash: Schema.optionalKey(
						Schema.NullOr(Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/)))),
					),
					gap_ms: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					cache_outcome: Schema.optionalKey(
						Schema.NullOr(
							Schema.Literals([
								"hit",
								"partial",
								"miss_epoch",
								"miss_expired",
								"miss_model",
								"miss_unexplained",
							]),
						),
					),
					reasoning_items_removed: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					removal_reason: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					tools_declared: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					status: Schema.Literals(["completed", "failed", "incomplete", "aborted", "stream_lost"]),
					error_class: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					error_code: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					http_status: Schema.optionalKey(
						Schema.NullOr(
							Schema.Int.pipe(
								Schema.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(599)),
							),
						),
					),
					request_id: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					response_id: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					est_credits: Schema.optionalKey(
						Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
					),
					rate_table_version: Schema.optionalKey(Schema.NullOr(AccountingIdentifier)),
					primary_used_percent: Schema.optionalKey(
						Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
					),
					primary_window_minutes: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					primary_resets_at: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					secondary_used_percent: Schema.optionalKey(
						Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
					),
					secondary_window_minutes: Schema.optionalKey(Schema.NullOr(NonNegInt)),
					secondary_resets_at: Schema.optionalKey(Schema.NullOr(NonNegInt)),
				}),
			).pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
		}),
		result: stored({ acknowledged: NonNegInt }),
	},
	"inference.profiles.list": {
		mutation: false,
		replay: "safe",
		params: args({ attemptId: Schema.optionalKey(SignInAttemptIdString) }),
		result: stored({
			profiles: Schema.Array(
				stored({
					hosts: Schema.optionalKey(
						Schema.Array(stored({ hostId: HostIdString, name: NonEmptyText })),
					),
					v: Schema.Literal(1),
					profileId: InferenceProfileIdString,
					kind: Schema.Literals(["siwc", "replay"]),
					replay: Schema.optionalKey(
						stored({
							world: NonEmptyText,
							route: Schema.Literal("replay"),
							mode: Schema.Literal("strict"),
							liveFallback: Schema.Literal(false),
							cassetteSha256: Schema.String.pipe(
								Schema.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u)),
							),
							toolsHash: Schema.optionalKey(
								Schema.String.pipe(Schema.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u))),
							),
							runnerPid: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThan(1)))),
							coreTools: Schema.optionalKey(
								Schema.Array(NonEmptyText).pipe(Schema.check(Schema.isMaxLength(256))),
							),
						}),
					),
					label: NonEmptyText,
					email: Schema.optionalKey(EmailString),
					displayName: Schema.optionalKey(NonEmptyText),
					connection: Schema.String,
					planUsage: Schema.String,
					role: Schema.String,
					custodianHostId: Schema.optionalKey(HostIdString),
					planTier: Schema.String,
					maxConcurrentRuns: Schema.NullOr(IntAboveZero),
					pacing: Schema.optionalKey(Schema.Boolean),
					detail: Schema.optionalKey(Schema.String),
					lastRefreshAt: Schema.optionalKey(NonNegInt),
					staleWarning: Schema.optionalKey(Schema.Literal(true)),
					suspectedAppLimit: Schema.optionalKey(Schema.Literal(true)),
					sessionCopyWarning: Schema.optionalKey(Schema.Literal(true)),
					credentialState: Schema.optionalKey(Schema.Literal("misconfigured")),
					admission: Schema.String,
					backgroundConsentAt: Schema.optionalKey(NonNegInt),
					defaultProfile: Schema.optionalKey(Schema.Boolean),
					planNoticeAcknowledgedAt: Schema.optionalKey(NonNegInt),
					lastRevocation: Schema.optionalKey(
						Schema.Literals(["confirmed", "unconfirmed", "nothing_to_revoke"]),
					),
					presentation: Schema.optionalKey(
						stored({
							manageUsageUrl: ValidUrl,
							disconnectUrl: Schema.optionalKey(ValidUrl),
							planNotice: Schema.Literals(["pending", "acknowledged", "not_applicable"]),
							enablePlanUsage: Schema.Boolean,
							reconnect: Schema.optionalKey(Schema.Literals(["available", "desktop_or_phone"])),
							planTierQuestion: Schema.Boolean,
							backgroundConsent: stored({ required: Schema.Boolean, textVersion: IntAboveZero }),
						}),
					),
					limit: ProbeState,
				}),
			),
			attempt: Schema.optionalKey(
				stored({
					attemptId: SignInAttemptIdString,
					phase: Schema.Literals([
						"pending",
						"exchanging",
						"completed",
						"failed",
						"cancelled",
						"expired",
						"interrupted",
					]),
					expiresAt: Schema.optionalKey(NonNegInt),
					profileId: Schema.optionalKey(InferenceProfileIdString),
				}),
			),
		}),
	},
	"inference.profile.borrow": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			profileId: InferenceProfileIdString,
			authorityHostId: HostIdString,
			endpoint: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({
			profileId: InferenceProfileIdString,
			authorityHostId: HostIdString,
			enrollmentId: UuidV7,
		}),
	},
	"inference.profile.registration": {
		mutation: false,
		replay: "safe",
		params: args({ profileId: InferenceProfileIdString }),
		result: InferenceRegistration,
	},
	"inference.profile.update": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			profileId: InferenceProfileIdString,
			label: Schema.optionalKey(TrimmedLabel),
			planTier: Schema.optionalKey(
				Schema.Literals(["unknown", "free", "go", "plus", "pro", "business", "enterprise"]),
			),
			maxConcurrentRuns: Schema.optionalKey(Schema.NullOr(IntAboveZero)),
			pacing: Schema.optionalKey(Schema.Boolean),
			defaultProfile: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({}),
	},
	"inference.evaluation.start": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args(PaidProbeBudget),
		result: stored({ run: NonEmptyText }),
	},
	"inference.evaluation.step": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			run: NonEmptyText,
			sequence: Schema.Int,
			caseId: Schema.optionalKey(NonEmptyText),
			repetition: Schema.optionalKey(Schema.Int),
		}),
		result: stored({ sample: Schema.Json }),
	},
	"inference.qualification.start": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			...PaidProbeBudget,
			sessionRef: Schema.optionalKey(SessionId),
			intervalSeconds: Schema.Int,
		}),
		result: stored({ probeId: NonEmptyText }),
	},
	"inference.qualification.cancel": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({ probeId: NonEmptyText }),
		result: stored({ cancelled: Schema.Literal(true) }),
	},
	"inference.qualification.step": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({ probeId: NonEmptyText, sequence: Schema.Int }),
		result: stored({
			sample: Schema.optionalKey(Schema.Json),
			waitUntil: Schema.optionalKey(Schema.Int),
			done: Schema.optionalKey(Schema.Boolean),
			reportDigest: Schema.optionalKey(NonEmptyText),
			capabilities: Schema.optionalKey(Schema.Array(Schema.Json)),
		}),
	},
	"inference.qualification.run": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			profileId: InferenceProfileIdString,
			confirmed: Schema.Literal(true),
			model: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({
			model: Schema.optionalKey(NonEmptyText),
			observations: Schema.Array(
				stored({
					question: Schema.Int,
					status: Schema.Int,
					terminal: Schema.optionalKey(NonEmptyText),
					headerNames: Schema.Array(NonEmptyText),
					code: Schema.optionalKey(NonEmptyText),
					capability: Schema.optionalKey(NonEmptyText),
					state: Schema.optionalKey(NonEmptyText),
				}),
			),
		}),
	},
	"inference.profile.tombstone": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			accountId: AccountIdString,
			tombstone: stored({
				profileId: InferenceProfileIdString,
				at: NonNegInt,
				by: PrincipalIdString,
			}),
			signature: Base64Url64,
		}),
		result: stored({
			revocation: Schema.Literals(["confirmed", "unconfirmed", "nothing_to_revoke"]),
		}),
	},
	"inference.consent.grant": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ profileId: InferenceProfileIdString, textVersion: IntAboveZero }),
		result: stored({}),
	},
	"inference.notice.ack": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ profileId: InferenceProfileIdString }),
		result: stored({}),
	},
	"inference.signout": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			profileId: InferenceProfileIdString,
			scope: Schema.Literals(["host", "account"]),
		}),
		result: stored({
			revocation: Schema.Literals(["confirmed", "unconfirmed", "nothing_to_revoke"]),
			pendingHosts: Schema.optionalKey(Schema.Array(NonEmptyText)),
		}),
	},
	"inference.models.list": {
		mutation: false,
		replay: "safe",
		params: args({ profileId: InferenceProfileIdString }),
		result: stored({
			catalogueRev: NonNegInt,
			status: Schema.String,
			fetchedAt: Schema.NullOr(NonNegInt),
			models: Schema.Array(
				stored({
					slug: NonEmptyText,
					displayName: NonEmptyText,
					modelClass: Schema.Literals(["standard", "deep", "utility"]),
					efforts: Schema.Array(NonEmptyText),
					defaultEffort: NonEmptyText,
					agentEligible: Schema.Boolean,
					costMultiplier: Schema.NullOr(
						Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
					),
				}),
			),
		}),
	},
	"inference.limit.probe": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ profileId: InferenceProfileIdString }),
		result: stored({}),
	},
	"inference.usage.query": {
		mutation: false,
		replay: "safe",
		params: args({
			scope: Schema.Union([
				args({ kind: Schema.Literal("host") }),
				args({ kind: Schema.Literal("job"), id: SandboxIdString }),
				args({ kind: Schema.Literal("profile"), id: InferenceProfileIdString }),
				ProjectTarget,
				args({ kind: Schema.Literal("thread"), id: ThreadIdString }),
			]),
			range: args({ from: NonNegInt, to: NonNegInt }),
			bucket: Schema.Literals(["raw", "hour", "day"]),
			groupBy: Schema.optionalKey(
				Schema.Union([
					Schema.Literals(["thread", "project", "agentKind", "purpose", "model", "day"]),
					Schema.Array(
						Schema.Literals(["thread", "project", "agentKind", "purpose", "model", "day"]),
					),
				]),
			),
		}),
		result: stored({
			rows: Schema.Array(Schema.Json),
			projectTotals: ProjectTotals,
			job: Schema.optionalKey(
				stored({
					sandboxId: SandboxIdString,
					estimatedCreditsPerDay: Schema.Array(
						stored({
							day: NonNegInt,
							estimatedCredits: Schema.NullOr(
								Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
							),
						}),
					),
					limitEpisodes: NonNegInt,
					workingFraction: Schema.NullOr(UnitInterval),
					waitingMs: NonNegInt,
					elapsedMs: NonNegInt,
					waitingForUsage: Schema.Boolean,
				}),
			),
		}),
	},
	"inference.preflight": {
		mutation: false,
		replay: "safe",
		params: args({
			profileId: InferenceProfileIdString,
			model: NonEmptyText,
			sandbox: Schema.optionalKey(
				args({
					keptBy: Schema.Literals(["host", "self"]),
					inferenceCustody: Schema.optionalKey(Schema.Literals(["own_session", "lease", "relay"])),
					sessionStore: Schema.optionalKey(Schema.Literals(["disk", "memory"])),
					lendingHostId: Schema.optionalKey(HostIdString),
					spec: Schema.optionalKey(SandboxSpec),
				}),
			),
		}),
		result: stored({
			ok: Schema.Boolean,
			reasons: Schema.Array(Schema.String),
			custody: Schema.optionalKey(
				stored({
					mode: Schema.Literals(["own_session", "lease", "relay"]),
					keptBy: Schema.Literals(["host", "self"]),
					sessionStore: Schema.Literals(["disk", "memory"]),
					lendingHostId: Schema.optionalKey(HostIdString),
				}),
			),
			startSheet: Schema.optionalKey(
				stored({
					provider: NonEmptyText,
					pricePerDay: OptionalNonNegNum,
					currency: Schema.optionalKey(NonEmptyText),
					custodyDetail: NonEmptyText,
					facts: Schema.Array(NonEmptyText),
					manageUsageUrl: ValidUrl,
					budget: stored({
						unit: Schema.Literal("credits"),
						window: Schema.Literal("total"),
						action: Schema.Literal("pause"),
						default: Schema.Null,
					}),
				}),
			),
		}),
	},
	"inference.signin.start": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			mode: Schema.Literals(["first", "returning", "reconsent"]),
			listen: Schema.Literals(["host", "client"]),
			profileId: Schema.optionalKey(InferenceProfileIdString),
			registration: Schema.optionalKey(InferenceRegistration),
			label: Schema.optionalKey(NonEmptyText),
			redirectPort: Schema.optionalKey(PortNumber),
			avoidPorts: Schema.optionalKey(Schema.Array(PortNumber)),
		}),
		result: stored({
			attemptId: SignInAttemptIdString,
			authUrl: ValidUrl,
			port: Schema.optionalKey(PortNumber),
			expiresAt: NonNegInt,
		}),
	},
	"inference.signin.complete": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ attemptId: SignInAttemptIdString, callbackUrl: NonEmptyText }),
		result: stored({}),
	},
	"inference.signin.cancel": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ attemptId: SignInAttemptIdString }),
		result: stored({}),
	},
	"inference.transfer.start": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			destination: HostIdString,
			mode: Schema.Literals(["first", "returning"]),
			profileId: Schema.optionalKey(InferenceProfileIdString),
			label: Schema.optionalKey(
				Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
			),
			avoidPorts: Schema.optionalKey(
				Schema.Array(PortNumber).pipe(Schema.check(Schema.isMaxLength(8))),
			),
		}).pipe(
			Schema.check(
				Schema.makeFilter(
					(value) => (value.mode === "returning") === (value.profileId !== undefined),
				),
			),
		),
		result: stored({
			attemptId: SignInAttemptIdString,
			transferId: UuidV7,
			authUrl: ValidUrl,
			port: PortNumber,
			expiresAt: NonNegInt,
		}),
	},
	"inference.transfer.seal": {
		mutation: false,
		replay: "safe",
		params: args({ attemptId: SignInAttemptIdString }),
		result: Schema.Union([
			stored({ state: Schema.Literal("pending") }),
			stored({
				state: Schema.Literal("sealed"),
				transferId: UuidV7,
				destination: HostIdString,
				profileId: InferenceProfileIdString,
				registration: InferenceRegistration,
				enc: Base64UrlString.pipe(Schema.check(Schema.isMinLength(87), Schema.isMaxLength(87))),
				sealed: Base64UrlString.pipe(Schema.check(Schema.isMinLength(1))),
			}),
		]),
	},
	"inference.transfer.acknowledge": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			attemptId: SignInAttemptIdString,
			acknowledgement: stored({
				profileId: InferenceProfileIdString,
				generation: Schema.Literal(1),
				sig: Base64UrlString.pipe(Schema.check(Schema.isMinLength(86), Schema.isMaxLength(86))),
			}),
		}),
		result: stored({ profileId: InferenceProfileIdString }),
	},
	"credential.lease.install": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			custodianHostId: HostIdString,
			grant: Schema.Record(Schema.String, Schema.Unknown),
		}),
		result: stored({
			leaseId: CredentialLeaseIdString,
			profileId: InferenceProfileIdString,
			admission: Schema.Literals(["unchecked", "ok", "denied", "revoked"]),
			availability: Schema.Literals(["available", "authority_unreachable", "revoked"]),
			generation: NonNegInt,
			tokenId: Schema.NullOr(Schema.String),
			remainingMonotonicMs: Schema.Number,
		}),
	},
	"credential.lease.revoke": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			custodianHostId: HostIdString,
			notice: Schema.Record(Schema.String, Schema.Unknown),
		}),
		result: stored({ revoked: Schema.Array(CredentialLeaseIdString) }),
	},
	"credential.lease.list": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			leases: Schema.Array(
				stored({
					profileId: InferenceProfileIdString,
					leaseId: CredentialLeaseIdString,
					admission: Schema.String,
					availability: Schema.String,
					generation: NonNegInt,
					tokenId: Schema.NullOr(Schema.String),
					remainingMonotonicMs: Schema.Number,
				}),
			),
		}),
	},
	"credential.lease.acquire": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			lease: CredentialLeaseIdString,
			profileId: InferenceProfileIdString,
			reason: Schema.Literals(["start", "expiring", "unauthorized"]),
			rejectedTokenId: Schema.optionalKey(
				Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{16}$/))),
			),
			minValidityS: Schema.optionalKey(NonNegInt),
			threads: Schema.Array(ThreadIdString),
		}).pipe(
			Schema.check(
				Schema.makeFilter(
					(value) => value.reason !== "unauthorized" || value.rejectedTokenId !== undefined,
				),
			),
		),
		result: Schema.Union([
			stored({
				type: Schema.Literal("grant"),
				lease: CredentialLeaseIdString,
				generation: IntAboveZero,
				enc: Base64UrlString.pipe(Schema.check(Schema.isMinLength(87), Schema.isMaxLength(87))),
				sealed: Base64UrlString.pipe(Schema.check(Schema.isMinLength(1))),
				aad: stored({
					lessee: PrincipalIdString,
					lease: CredentialLeaseIdString,
					profileId: InferenceProfileIdString,
					generation: IntAboveZero,
					expiresInS: IntAboveZero,
				}),
			}).pipe(
				Schema.check(
					Schema.makeFilter(
						(value) => value.aad.lease === value.lease && value.aad.generation === value.generation,
					),
				),
			),
			stored({
				type: Schema.Literal("denied"),
				lease: CredentialLeaseIdString,
				code: Schema.String,
				retryAfterS: Schema.optionalKey(NonNegInt),
			}),
		]),
	},
	"inference.session.import": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			enc: Base64UrlString.pipe(Schema.check(Schema.isMinLength(87), Schema.isMaxLength(87))),
			sealed: Base64UrlString.pipe(Schema.check(Schema.isMinLength(1))),
			registration: Schema.optionalKey(InferenceRegistration),
		}),
		result: stored({
			profileId: InferenceProfileIdString,
			generation: Schema.Literal(1),
			sig: Base64UrlString.pipe(Schema.check(Schema.isMinLength(86), Schema.isMaxLength(86))),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

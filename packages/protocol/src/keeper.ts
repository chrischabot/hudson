import * as Schema from "effect/Schema";
import { canonicalStringify } from "./canonical.ts";
import { CurrencyCode, Hex64 } from "./fields.ts";

export const SANDBOX_PROVIDERS = [
	"docker",
	"fly",
	"cloudflare",
	"e2b",
	"vercel",
	"modal",
	"daytona",
	"sprites",
] as const;
export type SandboxProvider = (typeof SANDBOX_PROVIDERS)[number];

const KEEPER_PROVIDERS = [
	"fly",
	"cloudflare",
	"e2b",
	"vercel",
	"modal",
	"daytona",
	"sprites",
] as const;
const KeeperProviderSchema = Schema.Literals(KEEPER_PROVIDERS);

const SANDBOX_STATES = [
	"requested",
	"provisioning",
	"bootstrapping",
	"running",
	"pausing",
	"paused",
	"resuming",
	"turning_over",
	"releasing",
	"released",
	"failed",
	"lost",
	"destroying",
	"destroyed",
] as const;
export type SandboxState = (typeof SANDBOX_STATES)[number];
const SandboxStateSchema = Schema.Literals(SANDBOX_STATES);

export const SANDBOX_SUBSTATES = ["busy", "waiting", "idle", "resume_after_pause"] as const;
export type SandboxSubstate = (typeof SANDBOX_SUBSTATES)[number];
const SandboxSubstateSchema = Schema.Literals(SANDBOX_SUBSTATES);

export const PROVIDER_OBSERVED_STATES = [
	"creating",
	"running",
	"pausing",
	"paused",
	"resuming",
	"destroyed",
	"failed",
	"unknown",
] as const;
export type ProviderObservedState = (typeof PROVIDER_OBSERVED_STATES)[number];
const ProviderObservedStateSchema = Schema.Literals(PROVIDER_OBSERVED_STATES);

export const KEEPER_ROUTES = [
	"arm",
	"beat",
	"checkpoint",
	"appoint",
	"mail",
	"status",
	"resume",
	"destroy",
	"disarm",
	"renew",
	"pause",
	"capture",
	"create",
] as const;

export const KEEPER_TURNOVER_START_RATIO = 0.7;
export const KEEPER_TURNOVER_NOTIFY_RATIO = 0.85;
export const KEEPER_TURNOVER_DEADLINE_RATIO = 0.9;
export const KEEPER_PAUSED_RETENTION_REFRESH_RATIO = 0.9;

export const KEEPER_BUDGET_ALERT_RATIO = 0.8;
export const KEEPER_BUDGET_PAUSE_RATIO = 1.0;

const KEEPER_USAGE_LIMIT_PROBE_MS = 10 * 60 * 1_000;
export const KEEPER_HEARTBEAT_MISSING_MS = 3 * 60 * 1_000;
export const KEEPER_SEALED_RELAY_EXPORT_CADENCE_MS = 5 * 60 * 1_000;
export const KEEPER_CLOUDFLARE_CHECKPOINT_MS = 15 * 60 * 1_000;
export const KEEPER_MODAL_CHECKPOINT_MS = 30 * 60 * 1_000;

const MAX_EPOCH = Number.MAX_SAFE_INTEGER;
const HOUR_MS = 3_600_000;

interface ProviderLifetimeCapabilities {
	readonly pause: "memory" | "filesystem";
	readonly maxSessionMs: number | null;
	readonly keepAlive: "none" | "keeper" | "renew" | "hold";
	readonly turnover: "none" | "pause_resume" | "stop_resume" | "snapshot_create";
	readonly diskSurvivesStop: boolean;
	readonly selfCredential: "none" | "scoped" | "account";
	readonly pausedRetentionMs?: number;
	readonly checkpointIntervalMs?: number;
}

export const PROVIDER_LIFETIMES: Readonly<Record<SandboxProvider, ProviderLifetimeCapabilities>> = {
	docker: {
		pause: "filesystem",
		maxSessionMs: null,
		keepAlive: "none",
		turnover: "none",
		diskSurvivesStop: true,
		selfCredential: "none",
	},
	fly: {
		pause: "memory",
		maxSessionMs: null,
		keepAlive: "none",
		turnover: "none",
		diskSurvivesStop: true,
		selfCredential: "scoped",
	},
	cloudflare: {
		pause: "filesystem",
		pausedRetentionMs: 30 * 24 * HOUR_MS,
		checkpointIntervalMs: KEEPER_CLOUDFLARE_CHECKPOINT_MS,
		maxSessionMs: null,
		keepAlive: "keeper",
		turnover: "none",
		diskSurvivesStop: false,
		selfCredential: "none",
	},
	e2b: {
		pause: "memory",
		maxSessionMs: HOUR_MS,
		keepAlive: "renew",
		turnover: "pause_resume",
		diskSurvivesStop: false,
		selfCredential: "account",
	},
	vercel: {
		pause: "filesystem",
		pausedRetentionMs: 30 * 24 * HOUR_MS,
		maxSessionMs: 45 * 60_000,
		keepAlive: "renew",
		turnover: "stop_resume",
		diskSurvivesStop: true,
		selfCredential: "account",
	},
	modal: {
		pause: "filesystem",
		pausedRetentionMs: 30 * 24 * HOUR_MS,
		checkpointIntervalMs: KEEPER_MODAL_CHECKPOINT_MS,
		maxSessionMs: 24 * HOUR_MS,
		keepAlive: "none",
		turnover: "snapshot_create",
		diskSurvivesStop: false,
		selfCredential: "account",
	},
	daytona: {
		pause: "filesystem",
		maxSessionMs: null,
		keepAlive: "none",
		turnover: "none",
		diskSurvivesStop: true,
		selfCredential: "account",
	},
	sprites: {
		pause: "filesystem",
		maxSessionMs: null,
		keepAlive: "hold",
		turnover: "none",
		diskSurvivesStop: true,
		selfCredential: "none",
	},
};

export function providerLifetimeFor(
	provider: SandboxProvider,
	plan?: "hobby" | "pro",
): ProviderLifetimeCapabilities {
	const base = PROVIDER_LIFETIMES[provider];
	if ((provider === "e2b" || provider === "vercel") && plan === "pro") {
		return { ...base, maxSessionMs: 24 * HOUR_MS };
	}
	return base;
}

const NonEmptyId = Schema.NonEmptyString;
const EpochSchema = Schema.Int.check(Schema.isGreaterThan(0));
const TimestampMsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const PositiveFinite = Schema.Finite.check(Schema.isGreaterThan(0));
const RegionSchema = Schema.String.check(
	Schema.isMaxLength(32),
	Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,3}$/u),
);
const HandleNameSchema = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{2,62}$/u));
const DnsNameSchema = Schema.String.check(
	Schema.isMaxLength(253),
	Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
);

const HandleMeta = {
	region: Schema.optionalKey(RegionSchema),
	name: Schema.optionalKey(HandleNameSchema),
};

const SandboxHandleSchema = Schema.Union([
	Schema.Struct({
		...HandleMeta,
		provider: Schema.Literal("docker"),
		id: Hex64,
	}),
	Schema.Struct({
		...HandleMeta,
		provider: Schema.Literal("fly"),
		id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{14,15}$/u)),
	}),
	Schema.Struct({ ...HandleMeta, provider: Schema.Literal("cloudflare"), id: NonEmptyId }),
	Schema.Struct({ ...HandleMeta, provider: Schema.Literal("e2b"), id: NonEmptyId }),
	Schema.Struct({
		...HandleMeta,
		provider: Schema.Literal("vercel"),
		id: Schema.String.check(Schema.isPattern(/^sbx_[a-zA-Z0-9]{8,64}$/u)),
	}),
	Schema.Struct({
		...HandleMeta,
		provider: Schema.Literal("modal"),
		id: Schema.String.check(Schema.isPattern(/^sb-[a-zA-Z0-9]{8,64}$/u)),
	}),
	Schema.Struct({ ...HandleMeta, provider: Schema.Literal("daytona"), id: NonEmptyId }),
	Schema.Struct({
		...HandleMeta,
		provider: Schema.Literal("sprites"),
		id: Schema.String.check(Schema.isPattern(/^(?:sprite-|spr_)[a-z0-9_-]{5,60}$/u)),
	}),
]);
export type SandboxHandle = typeof SandboxHandleSchema.Type;

const SandboxSpecSchema = Schema.Struct({
	image: Schema.Union([
		Schema.Struct({
			kind: Schema.Literal("oci"),
			ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
		}),
		Schema.Struct({ kind: Schema.Literal("template"), id: NonEmptyId }),
		Schema.Struct({ kind: Schema.Literal("snapshot"), id: NonEmptyId }),
	]),
	cpu: PositiveFinite,
	memoryMb: PositiveInt,
	diskGb: Schema.optionalKey(PositiveInt),
	region: Schema.optionalKey(RegionSchema),
	labels: Schema.Struct({
		accountId: NonEmptyId,
		sandboxId: NonEmptyId,
		epoch: EpochSchema,
		purpose: Schema.Literals(["thread", "project", "tools"]),
	}),
	egress: Schema.Union([
		Schema.Struct({ mode: Schema.Literal("none") }),
		Schema.Struct({ mode: Schema.Literal("full") }),
		Schema.Struct({
			mode: Schema.Literal("allowlist"),
			domains: Schema.Array(DnsNameSchema).check(Schema.isMaxLength(64)),
		}),
	]),
	lease: Schema.Struct({ ttlMs: PositiveInt, onExpiry: Schema.Literals(["pause", "destroy"]) }),
});

const SandboxRecipeSchema = Schema.Struct({
	stopped: Schema.Literals(["resume", "create"]),
	missing: Schema.Literals(["checkpoint", "image"]),
	spec: SandboxSpecSchema,
});

const SealedKeeperGrantSchema = Schema.Struct({ enc: NonEmptyId, sealed: NonEmptyId });

const KeeperProviderLastSchema = Schema.Struct({
	atMs: TimestampMsSchema,
	state: ProviderObservedStateSchema,
	reason: Schema.optionalKey(
		Schema.Literals([
			"unreachable",
			"refused",
			"rate_limited",
			"not_found",
			"quota_exceeded",
			"unavailable",
		]),
	),
	httpStatus: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
	),
});

const KeeperAppointmentSchema = Schema.Struct({
	turnoverId: Schema.optionalKey(
		Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	),
	atMs: TimestampMsSchema,
	action: Schema.Literals(["resume", "start_successor"]),
	reason: Schema.Literals(["turnover", "idle", "usage_limit", "provider_retry"]),
	deadlineMs: TimestampMsSchema,
}).check(Schema.makeFilter(({ atMs, deadlineMs }) => atMs <= deadlineMs));
type KeeperAppointment = typeof KeeperAppointmentSchema.Type;

const KeeperCheckpointSchema = Schema.Struct({
	snapshotId: NonEmptyId,
	atMs: TimestampMsSchema,
	bytes: NonNegativeInt,
});

const ProviderDeathProofSchema = Schema.Struct({
	provider: KeeperProviderSchema,
	sandboxId: NonEmptyId,
	deadHandle: SandboxHandleSchema,
	observedState: Schema.Literals(["destroyed", "failed", "not_found"]),
	observedAtMs: TimestampMsSchema,
	diskIntact: Schema.Boolean,
	latestCheckpointId: Schema.NullOr(NonEmptyId),
	providerEvidenceId: NonEmptyId,
}).check(Schema.makeFilter((value) => value.deadHandle.provider === value.provider));

const KeeperBudgetPolicySchema = Schema.Struct({
	currency: CurrencyCode,
	budgetMinor: Schema.NullOr(PositiveInt),
	spentMinor: NonNegativeInt,
	alerted80AtMs: Schema.NullOr(TimestampMsSchema),
	paused100AtMs: Schema.NullOr(TimestampMsSchema),
});
type KeeperBudgetPolicy = typeof KeeperBudgetPolicySchema.Type;

const KeeperOpReceiptSchema = Schema.Struct({
	key: NonEmptyId,
	fingerprint: NonEmptyId,
	appliedAtMs: TimestampMsSchema,
});
type KeeperOpReceipt = typeof KeeperOpReceiptSchema.Type;

const KeeperGapWindowSchema = Schema.Struct({
	lastVerifiedRelayExportAtMs: Schema.NullOr(TimestampMsSchema),
	lossObservedAtMs: TimestampMsSchema,
});
type KeeperGapWindow = typeof KeeperGapWindowSchema.Type;

const KeeperMachineStateSchema = Schema.Struct({
	accountId: NonEmptyId,
	sandboxId: NonEmptyId,
	hostId: NonEmptyId,
	keeperId: NonEmptyId,
	provider: KeeperProviderSchema,
	keptBy: Schema.Literal("self"),
	sessionStore: Schema.Literals(["disk", "memory"]),
	pauseWhileLimited: Schema.Boolean,
	handle: Schema.NullOr(SandboxHandleSchema),
	epoch: EpochSchema,
	generation: PositiveInt,
	state: SandboxStateSchema,
	substate: Schema.NullOr(SandboxSubstateSchema),
	recipe: SandboxRecipeSchema,
	grantSealed: SealedKeeperGrantSchema,
	sessionStartedAtMs: Schema.NullOr(TimestampMsSchema),
	maxSessionMs: Schema.NullOr(PositiveInt),
	lastBeatAtMs: Schema.NullOr(TimestampMsSchema),
	lastCheckpoint: Schema.NullOr(KeeperCheckpointSchema),
	lastRelayExportAtMs: Schema.NullOr(TimestampMsSchema),
	activeTurnoverId: Schema.optionalKey(Schema.NullOr(NonEmptyId)),
	turnoverNotified85ForEpoch: Schema.NullOr(EpochSchema),
	nextAppointment: Schema.NullOr(KeeperAppointmentSchema),
	providerLast: Schema.NullOr(KeeperProviderLastSchema),
	budget: KeeperBudgetPolicySchema,
	releaseAuthorizedAtMs: Schema.NullOr(TimestampMsSchema),
	lossGap: Schema.NullOr(KeeperGapWindowSchema),
	receipts: Schema.Record(Schema.String, KeeperOpReceiptSchema),
});
export type KeeperMachineState = typeof KeeperMachineStateSchema.Type;

const KEEPER_REJECT_CODES = [
	"invalid",
	"not_authorised",
	"unknown_keeper",
	"stale_epoch",
	"wrong_state",
	"conflict",
	"death_proof_required",
	"heartbeat_still_fresh",
	"recovery_source_available",
	"release_not_authorized",
	"budget_exhausted",
	"provider_unavailable",
	"fenced",
] as const;
type KeeperRejectCode = (typeof KEEPER_REJECT_CODES)[number];

const KeeperOpBase = {
	sandboxId: NonEmptyId,
	epoch: EpochSchema,
	opId: NonEmptyId,
	nowMs: TimestampMsSchema,
};

const KeeperOpSchema = Schema.Union([
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("Provision"),
		handle: SandboxHandleSchema,
	}),
	Schema.Struct({ ...KeeperOpBase, _tag: Schema.Literal("Bootstrap") }),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("MarkRunning"),
		substate: SandboxSubstateSchema,
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("Heartbeat"),
		handle: SandboxHandleSchema,
		substate: SandboxSubstateSchema,
		nextWakeAtMs: Schema.optionalKey(TimestampMsSchema),
		relayExportAtMs: Schema.optionalKey(TimestampMsSchema),
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("Checkpoint"),
		snapshotId: NonEmptyId,
		bytes: NonNegativeInt,
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("EvaluateTurnover"),
		turnoverId: NonEmptyId,
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("CompleteTurnover"),
		turnoverId: NonEmptyId,
		successorHandle: SandboxHandleSchema,
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("RecordSpend"),
		spentMinor: NonNegativeInt,
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("UpdateBudget"),
		budgetMinor: Schema.NullOr(PositiveInt),
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("HandleUsageLimit"),
		reportedResetAtMs: Schema.optionalKey(TimestampMsSchema),
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("BeginPause"),
		reason: Schema.Literals(["idle", "usage_limit", "budget", "turnover", "owner"]),
		resumeAtMs: Schema.optionalKey(TimestampMsSchema),
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("MarkPaused"),
		pauseKind: Schema.Literals(["memory", "filesystem"]),
	}),
	Schema.Struct({ ...KeeperOpBase, _tag: Schema.Literal("BeginResume") }),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("CompleteResume"),
		handle: SandboxHandleSchema,
		substate: SandboxSubstateSchema,
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("ReviveAfterDeath"),
		deathProof: ProviderDeathProofSchema,
		successorHandle: SandboxHandleSchema,
		restoredFrom: Schema.Literals(["checkpoint", "disk", "image"]),
	}),
	Schema.Struct({
		...KeeperOpBase,
		_tag: Schema.Literal("DeclareLost"),
		deathProof: ProviderDeathProofSchema,
	}),
	Schema.Struct({ ...KeeperOpBase, _tag: Schema.Literal("BeginRelease") }),
	Schema.Struct({ ...KeeperOpBase, _tag: Schema.Literal("MarkReleased") }),
	Schema.Struct({ ...KeeperOpBase, _tag: Schema.Literal("Destroy") }),
]);
export type KeeperOp = typeof KeeperOpSchema.Type;

const KeeperEffectSchema = Schema.Union([
	Schema.Struct({
		_tag: Schema.Literal("NotifyTurnover85"),
		sandboxId: NonEmptyId,
		epoch: EpochSchema,
		turnoverId: NonEmptyId,
		deadlineAtMs: TimestampMsSchema,
	}),
	Schema.Struct({
		_tag: Schema.Literal("ScheduleSuccessor"),
		sandboxId: NonEmptyId,
		epoch: EpochSchema,
		turnoverId: NonEmptyId,
		atMs: TimestampMsSchema,
		deadlineAtMs: TimestampMsSchema,
	}),
	Schema.Struct({
		_tag: Schema.Literal("NotifyBudget80"),
		sandboxId: NonEmptyId,
		epoch: EpochSchema,
		spentMinor: NonNegativeInt,
		budgetMinor: PositiveInt,
		currency: Schema.String,
	}),
	Schema.Struct({
		_tag: Schema.Literal("PauseForBudget100"),
		sandboxId: NonEmptyId,
		epoch: EpochSchema,
		spentMinor: NonNegativeInt,
		budgetMinor: PositiveInt,
		currency: Schema.String,
	}),
	Schema.Struct({
		_tag: Schema.Literal("ResumeEligibleAfterBudgetIncrease"),
		sandboxId: NonEmptyId,
		epoch: EpochSchema,
		spentMinor: NonNegativeInt,
		budgetMinor: Schema.NullOr(PositiveInt),
	}),
	Schema.Struct({
		_tag: Schema.Literal("ScheduleUsageLimitProbe"),
		sandboxId: NonEmptyId,
		epoch: EpochSchema,
		probeAtMs: TimestampMsSchema,
		parkBilling: Schema.Boolean,
	}),
	Schema.Struct({
		_tag: Schema.Literal("PublishEpochRevival"),
		sandboxId: NonEmptyId,
		hostId: NonEmptyId,
		previousEpoch: EpochSchema,
		epoch: EpochSchema,
		restoredFrom: Schema.Literals(["checkpoint", "disk", "image"]),
		requiresSignin: Schema.Boolean,
	}),
	Schema.Struct({
		_tag: Schema.Literal("PublishTerminalLoss"),
		sandboxId: NonEmptyId,
		hostId: NonEmptyId,
		epoch: EpochSchema,
		gap: KeeperGapWindowSchema,
	}),
	Schema.Struct({
		_tag: Schema.Literal("RevokeAndDestroyProvider"),
		sandboxId: NonEmptyId,
		epoch: EpochSchema,
		handle: Schema.NullOr(SandboxHandleSchema),
	}),
]);
type KeeperEffect = typeof KeeperEffectSchema.Type;

export type KeeperTransitionResult =
	| {
			readonly _tag: "Applied";
			readonly state: KeeperMachineState;
			readonly previous: KeeperMachineState;
			readonly effects: readonly KeeperEffect[];
			readonly receipt: KeeperOpReceipt;
	  }
	| {
			readonly _tag: "Replayed";
			readonly state: KeeperMachineState;
			readonly receipt: KeeperOpReceipt;
	  }
	| {
			readonly _tag: "Rejected";
			readonly state: KeeperMachineState;
			readonly code: KeeperRejectCode;
			readonly message: string;
	  };

type TurnoverStage = "none" | "start_70" | "notify_85" | "deadline_90";

interface TurnoverEvaluation {
	readonly stage: TurnoverStage;
	readonly elapsedRatio: number;
	readonly startAtMs: number | null;
	readonly notifyAtMs: number | null;
	readonly deadlineAtMs: number | null;
}

function evaluateTurnoverWindow(
	sessionStartedAtMs: number | null,
	maxSessionMs: number | null,
	nowMs: number,
): TurnoverEvaluation {
	if (sessionStartedAtMs === null || maxSessionMs === null || maxSessionMs <= 0) {
		return {
			stage: "none",
			elapsedRatio: 0,
			startAtMs: null,
			notifyAtMs: null,
			deadlineAtMs: null,
		};
	}
	const startAtMs = sessionStartedAtMs + Math.floor(maxSessionMs * KEEPER_TURNOVER_START_RATIO);
	const notifyAtMs = sessionStartedAtMs + Math.floor(maxSessionMs * KEEPER_TURNOVER_NOTIFY_RATIO);
	const deadlineAtMs =
		sessionStartedAtMs + Math.floor(maxSessionMs * KEEPER_TURNOVER_DEADLINE_RATIO);
	const elapsedMs = Math.max(0, nowMs - sessionStartedAtMs);
	const elapsedRatio = elapsedMs / maxSessionMs;
	const stage: TurnoverStage =
		elapsedRatio >= KEEPER_TURNOVER_DEADLINE_RATIO
			? "deadline_90"
			: elapsedRatio >= KEEPER_TURNOVER_NOTIFY_RATIO
				? "notify_85"
				: elapsedRatio >= KEEPER_TURNOVER_START_RATIO
					? "start_70"
					: "none";
	return { stage, elapsedRatio, startAtMs, notifyAtMs, deadlineAtMs };
}

type BudgetEvaluationStage = "unbudgeted" | "ok" | "alert_80" | "pause_100";

interface BudgetEvaluation {
	readonly stage: BudgetEvaluationStage;
	readonly ratio: number | null;
	readonly shouldNotify80: boolean;
	readonly shouldPause100: boolean;
}

function evaluateBudgetStatus(
	policy: KeeperBudgetPolicy,
	nextSpentMinor = policy.spentMinor,
): BudgetEvaluation {
	if (policy.budgetMinor === null) {
		return { stage: "unbudgeted", ratio: null, shouldNotify80: false, shouldPause100: false };
	}
	const ratio = nextSpentMinor / policy.budgetMinor;
	if (ratio >= KEEPER_BUDGET_PAUSE_RATIO) {
		return {
			stage: "pause_100",
			ratio,
			shouldNotify80: policy.alerted80AtMs === null,
			shouldPause100: policy.paused100AtMs === null,
		};
	}
	if (ratio >= KEEPER_BUDGET_ALERT_RATIO) {
		return {
			stage: "alert_80",
			ratio,
			shouldNotify80: policy.alerted80AtMs === null,
			shouldPause100: false,
		};
	}
	return { stage: "ok", ratio, shouldNotify80: false, shouldPause100: false };
}

function computeNextUsageLimitProbeMs(nowMs: number, reportedResetAtMs?: number): number {
	const tenMinuteProbe = nowMs + KEEPER_USAGE_LIMIT_PROBE_MS;
	if (reportedResetAtMs === undefined || reportedResetAtMs <= nowMs) {
		return tenMinuteProbe;
	}
	return Math.min(tenMinuteProbe, reportedResetAtMs + 5_000);
}

function canParkBillingWhileLimited(
	provider: SandboxProvider,
	pauseWhileLimited: boolean,
): boolean {
	return pauseWhileLimited && PROVIDER_LIFETIMES[provider].pause === "memory";
}

function keeperOpKey(sandboxId: string, epoch: number, opId: string): string {
	return canonicalStringify([sandboxId, epoch, opId]);
}

function keeperOpFingerprint(op: KeeperOp): string {
	const { nowMs: _, ...stable } = op;
	return canonicalStringify(stable);
}

type InternalDecision =
	| {
			readonly ok: true;
			readonly state: KeeperMachineState;
			readonly effects: readonly KeeperEffect[];
	  }
	| {
			readonly ok: false;
			readonly code: KeeperRejectCode;
			readonly message: string;
	  };

function ok(state: KeeperMachineState, effects: readonly KeeperEffect[] = []): InternalDecision {
	return { ok: true, state, effects };
}

function fail(code: KeeperRejectCode, message: string): InternalDecision {
	return { ok: false, code, message };
}

function isBudgetExhausted(budget: KeeperBudgetPolicy): boolean {
	return (
		budget.paused100AtMs !== null ||
		(budget.budgetMinor !== null && budget.spentMinor >= budget.budgetMinor)
	);
}

function isActiveComputeState(state: SandboxState): boolean {
	return (
		state === "running" ||
		state === "turning_over" ||
		state === "bootstrapping" ||
		state === "resuming"
	);
}

function evaluateKeeperTransition(state: KeeperMachineState, op: KeeperOp): InternalDecision {
	if (op.sandboxId !== state.sandboxId) {
		return fail("invalid", "Operation sandboxId does not match keeper state");
	}
	if (op.epoch !== state.epoch) {
		return fail(
			"stale_epoch",
			`Operation epoch ${op.epoch} does not match current keeper epoch ${state.epoch}`,
		);
	}

	switch (op._tag) {
		case "Provision": {
			if (state.state !== "requested") {
				return fail("wrong_state", "Provision requires requested state");
			}
			if (op.handle.provider !== state.provider) {
				return fail("invalid", "Handle provider does not match sandbox provider");
			}
			return ok({ ...state, state: "provisioning", handle: op.handle });
		}
		case "Bootstrap": {
			if (state.state !== "provisioning" || state.handle === null) {
				return fail("wrong_state", "Bootstrap requires provisioning state with handle");
			}
			return ok({ ...state, state: "bootstrapping" });
		}
		case "MarkRunning": {
			if (state.state !== "bootstrapping" || state.handle === null) {
				return fail("wrong_state", "MarkRunning requires bootstrapping state with handle");
			}
			if (isBudgetExhausted(state.budget)) {
				return fail(
					"budget_exhausted",
					"Cannot admit running sandbox while spend meets or exceeds budget; raise or remove budget first",
				);
			}
			return ok({
				...state,
				state: "running",
				substate: op.substate,
				sessionStartedAtMs: op.nowMs,
				lastBeatAtMs: op.nowMs,
				providerLast: { atMs: op.nowMs, state: "running" },
			});
		}
		case "Heartbeat": {
			if (
				state.state !== "running" &&
				state.state !== "turning_over" &&
				state.state !== "pausing"
			) {
				return fail(
					"wrong_state",
					"Heartbeat requires active running, turning_over, or pausing state",
				);
			}
			if (
				state.handle === null ||
				state.handle.id !== op.handle.id ||
				op.handle.provider !== state.provider
			) {
				return fail("invalid", "Heartbeat handle does not match active sandbox handle");
			}
			// invariant(AD-49): lastBeatAtMs is strictly monotonic so delayed out-of-order heartbeats never move liveness backwards.
			const isNewerBeat = state.lastBeatAtMs === null || op.nowMs > state.lastBeatAtMs;
			const nextLastBeatAtMs = isNewerBeat ? op.nowMs : state.lastBeatAtMs;
			const nextRelayExportAtMs =
				op.relayExportAtMs === undefined
					? state.lastRelayExportAtMs
					: state.lastRelayExportAtMs === null
						? op.relayExportAtMs
						: Math.max(state.lastRelayExportAtMs, op.relayExportAtMs);
			return ok({
				...state,
				substate: isNewerBeat ? op.substate : state.substate,
				lastBeatAtMs: nextLastBeatAtMs,
				lastRelayExportAtMs: nextRelayExportAtMs,
				providerLast: isNewerBeat ? { atMs: op.nowMs, state: "running" } : state.providerLast,
			});
		}
		case "Checkpoint": {
			if (
				state.state !== "running" &&
				state.state !== "turning_over" &&
				state.state !== "pausing"
			) {
				return fail("wrong_state", "Checkpoint requires active sandbox state");
			}
			return ok({
				...state,
				lastCheckpoint: { snapshotId: op.snapshotId, atMs: op.nowMs, bytes: op.bytes },
			});
		}
		case "EvaluateTurnover": {
			if (state.state !== "running" && state.state !== "turning_over") {
				return fail("wrong_state", "Turnover evaluation requires running or turning_over state");
			}
			const existingTurnoverId =
				state.activeTurnoverId ??
				(state.state === "turning_over" ? (state.nextAppointment?.turnoverId ?? null) : null);
			if (
				state.state === "turning_over" &&
				existingTurnoverId !== null &&
				existingTurnoverId !== op.turnoverId
			) {
				return fail("conflict", "A different turnover is already active for this epoch");
			}
			const evaluation = evaluateTurnoverWindow(
				state.sessionStartedAtMs,
				state.maxSessionMs,
				op.nowMs,
			);
			if (evaluation.stage === "none" || evaluation.deadlineAtMs === null) {
				return ok(state);
			}
			const effects: KeeperEffect[] = [];
			let notifiedEpoch = state.turnoverNotified85ForEpoch;
			if (
				(evaluation.stage === "notify_85" || evaluation.stage === "deadline_90") &&
				notifiedEpoch !== state.epoch
			) {
				notifiedEpoch = state.epoch;
				effects.push({
					_tag: "NotifyTurnover85",
					sandboxId: state.sandboxId,
					epoch: state.epoch,
					turnoverId: op.turnoverId,
					deadlineAtMs: evaluation.deadlineAtMs,
				});
			}
			const appointment: KeeperAppointment = {
				turnoverId: op.turnoverId,
				atMs: op.nowMs,
				action: "start_successor",
				reason: "turnover",
				deadlineMs: Math.max(op.nowMs, evaluation.deadlineAtMs),
			};
			if (state.state === "running" || evaluation.stage === "deadline_90") {
				effects.push({
					_tag: "ScheduleSuccessor",
					sandboxId: state.sandboxId,
					epoch: state.epoch,
					turnoverId: op.turnoverId,
					atMs: appointment.atMs,
					deadlineAtMs: appointment.deadlineMs,
				});
			}
			return ok(
				{
					...state,
					state: "turning_over",
					activeTurnoverId: op.turnoverId,
					turnoverNotified85ForEpoch: notifiedEpoch,
					nextAppointment: appointment,
				},
				effects,
			);
		}
		case "CompleteTurnover": {
			if (state.state !== "turning_over") {
				return fail("wrong_state", "CompleteTurnover requires turning_over state");
			}
			const expectedTurnoverId =
				state.activeTurnoverId ?? state.nextAppointment?.turnoverId ?? null;
			if (expectedTurnoverId === null || expectedTurnoverId !== op.turnoverId) {
				return fail(
					"conflict",
					"CompleteTurnover turnoverId does not match the active turnover for this epoch",
				);
			}
			if (op.successorHandle.provider !== state.provider) {
				return fail("invalid", "Successor handle provider mismatch");
			}
			if (state.epoch >= MAX_EPOCH) return fail("fenced", "Epoch ceiling reached");
			const nextEpoch = state.epoch + 1;
			return ok({
				...state,
				state: "running",
				substate: "busy",
				epoch: nextEpoch,
				generation: state.generation + 1,
				handle: op.successorHandle,
				sessionStartedAtMs: op.nowMs,
				lastBeatAtMs: op.nowMs,
				activeTurnoverId: null,
				nextAppointment: null,
				providerLast: { atMs: op.nowMs, state: "running" },
			});
		}
		case "RecordSpend": {
			if (state.state === "released" || state.state === "lost" || state.state === "destroyed") {
				return fail("wrong_state", "Cannot record spend on terminal sandbox");
			}
			// invariant(AD-49/UJ-18): cumulative spend is strictly monotonic so delayed spend reports cannot lower spentMinor or clear budget pauses.
			const nextSpentMinor = Math.max(state.budget.spentMinor, op.spentMinor);
			const evaluation = evaluateBudgetStatus(state.budget, nextSpentMinor);
			const effects: KeeperEffect[] = [];
			let alerted80AtMs = state.budget.alerted80AtMs;
			let paused100AtMs = state.budget.paused100AtMs;
			let nextStateValue: SandboxState = state.state;
			if (evaluation.shouldNotify80 && state.budget.budgetMinor !== null) {
				alerted80AtMs = op.nowMs;
				effects.push({
					_tag: "NotifyBudget80",
					sandboxId: state.sandboxId,
					epoch: state.epoch,
					spentMinor: nextSpentMinor,
					budgetMinor: state.budget.budgetMinor,
					currency: state.budget.currency,
				});
			}
			if (
				(evaluation.shouldPause100 ||
					(evaluation.stage === "pause_100" && isActiveComputeState(state.state))) &&
				state.budget.budgetMinor !== null
			) {
				paused100AtMs = paused100AtMs ?? op.nowMs;
				if (isActiveComputeState(state.state)) {
					nextStateValue = "pausing";
				}
				effects.push({
					_tag: "PauseForBudget100",
					sandboxId: state.sandboxId,
					epoch: state.epoch,
					spentMinor: nextSpentMinor,
					budgetMinor: state.budget.budgetMinor,
					currency: state.budget.currency,
				});
			}
			return ok(
				{
					...state,
					state: nextStateValue,
					budget: { ...state.budget, spentMinor: nextSpentMinor, alerted80AtMs, paused100AtMs },
				},
				effects,
			);
		}
		case "UpdateBudget": {
			if (state.state === "released" || state.state === "lost" || state.state === "destroyed") {
				return fail("wrong_state", "Cannot update budget on terminal sandbox");
			}
			const wasPausedByBudget =
				state.budget.paused100AtMs !== null ||
				(state.budget.budgetMinor !== null && state.budget.spentMinor >= state.budget.budgetMinor);
			const candidateBudget: KeeperBudgetPolicy = {
				...state.budget,
				budgetMinor: op.budgetMinor,
				alerted80AtMs:
					op.budgetMinor === null ||
					state.budget.spentMinor / op.budgetMinor < KEEPER_BUDGET_ALERT_RATIO
						? null
						: state.budget.alerted80AtMs,
				paused100AtMs:
					op.budgetMinor === null ||
					state.budget.spentMinor / op.budgetMinor < KEEPER_BUDGET_PAUSE_RATIO
						? null
						: state.budget.paused100AtMs,
			};
			const evaluation = evaluateBudgetStatus(candidateBudget, candidateBudget.spentMinor);
			const effects: KeeperEffect[] = [];
			let alerted80AtMs = candidateBudget.alerted80AtMs;
			let paused100AtMs = candidateBudget.paused100AtMs;
			let nextStateValue: SandboxState = state.state;
			if (evaluation.shouldNotify80 && op.budgetMinor !== null) {
				alerted80AtMs = op.nowMs;
				effects.push({
					_tag: "NotifyBudget80",
					sandboxId: state.sandboxId,
					epoch: state.epoch,
					spentMinor: candidateBudget.spentMinor,
					budgetMinor: op.budgetMinor,
					currency: candidateBudget.currency,
				});
			}
			if (
				(evaluation.shouldPause100 ||
					(evaluation.stage === "pause_100" && isActiveComputeState(state.state))) &&
				op.budgetMinor !== null
			) {
				paused100AtMs = paused100AtMs ?? op.nowMs;
				if (isActiveComputeState(state.state)) {
					nextStateValue = "pausing";
				}
				effects.push({
					_tag: "PauseForBudget100",
					sandboxId: state.sandboxId,
					epoch: state.epoch,
					spentMinor: candidateBudget.spentMinor,
					budgetMinor: op.budgetMinor,
					currency: candidateBudget.currency,
				});
			}
			const nowEligible = paused100AtMs === null;
			if (wasPausedByBudget && nowEligible) {
				effects.push({
					_tag: "ResumeEligibleAfterBudgetIncrease",
					sandboxId: state.sandboxId,
					epoch: state.epoch,
					spentMinor: candidateBudget.spentMinor,
					budgetMinor: candidateBudget.budgetMinor,
				});
			}
			return ok(
				{
					...state,
					state: nextStateValue,
					budget: { ...candidateBudget, alerted80AtMs, paused100AtMs },
				},
				effects,
			);
		}
		case "HandleUsageLimit": {
			if (state.state !== "running" && state.state !== "paused" && state.state !== "pausing") {
				return fail(
					"wrong_state",
					"Usage limit handling requires running, pausing, or paused state",
				);
			}
			const probeAtMs = computeNextUsageLimitProbeMs(op.nowMs, op.reportedResetAtMs);
			const parkBilling = canParkBillingWhileLimited(state.provider, state.pauseWhileLimited);
			const nextStateValue: SandboxState =
				parkBilling && state.state === "running" ? "pausing" : state.state;
			const appointment: KeeperAppointment = {
				atMs: probeAtMs,
				action: "resume",
				reason: "usage_limit",
				deadlineMs: probeAtMs + KEEPER_USAGE_LIMIT_PROBE_MS,
			};
			return ok(
				{ ...state, state: nextStateValue, substate: "waiting", nextAppointment: appointment },
				[
					{
						_tag: "ScheduleUsageLimitProbe",
						sandboxId: state.sandboxId,
						epoch: state.epoch,
						probeAtMs,
						parkBilling,
					},
				],
			);
		}
		case "BeginPause": {
			if (state.state !== "running" && state.state !== "turning_over") {
				return fail("wrong_state", "BeginPause requires running or turning_over state");
			}
			const nextAppointment: KeeperAppointment | null =
				op.resumeAtMs !== undefined
					? {
							atMs: op.resumeAtMs,
							action: "resume",
							reason:
								op.reason === "usage_limit"
									? "usage_limit"
									: op.reason === "turnover"
										? "turnover"
										: "idle",
							deadlineMs: op.resumeAtMs + KEEPER_USAGE_LIMIT_PROBE_MS,
						}
					: state.nextAppointment;
			return ok({
				...state,
				state: "pausing",
				substate: null,
				activeTurnoverId: null,
				nextAppointment,
			});
		}
		case "MarkPaused": {
			if (state.state !== "pausing") {
				return fail("wrong_state", "MarkPaused requires pausing state");
			}
			return ok({
				...state,
				state: "paused",
				substate: null,
				providerLast: { atMs: op.nowMs, state: "paused" },
			});
		}
		case "BeginResume": {
			if (state.state !== "paused") {
				return fail("wrong_state", "BeginResume requires paused state");
			}
			// invariant(AD-49/UJ-18): a sandbox paused at 100% budget cannot resume until budget is raised above recorded spend or removed.
			if (
				state.budget.paused100AtMs !== null ||
				(state.budget.budgetMinor !== null && state.budget.spentMinor >= state.budget.budgetMinor)
			) {
				return fail(
					"budget_exhausted",
					"Cannot resume while spend meets or exceeds budget; raise or remove budget first",
				);
			}
			return ok({
				...state,
				state: "resuming",
				providerLast: { atMs: op.nowMs, state: "resuming" },
			});
		}
		case "CompleteResume": {
			if (state.state !== "resuming") {
				return fail("wrong_state", "CompleteResume requires resuming state");
			}
			if (
				state.budget.paused100AtMs !== null ||
				(state.budget.budgetMinor !== null && state.budget.spentMinor >= state.budget.budgetMinor)
			) {
				return fail(
					"budget_exhausted",
					"Cannot complete resume while spend meets or exceeds budget",
				);
			}
			if (op.handle.provider !== state.provider) {
				return fail("invalid", "Resumed handle provider mismatch");
			}
			if (state.epoch >= MAX_EPOCH) return fail("fenced", "Epoch ceiling reached");
			return ok({
				...state,
				state: "running",
				substate: op.substate,
				epoch: state.epoch + 1,
				generation: state.generation + 1,
				handle: op.handle,
				sessionStartedAtMs: op.nowMs,
				lastBeatAtMs: op.nowMs,
				activeTurnoverId: null,
				nextAppointment: null,
				providerLast: { atMs: op.nowMs, state: "running" },
			});
		}
		case "ReviveAfterDeath": {
			if (
				state.state !== "running" &&
				state.state !== "turning_over" &&
				state.state !== "pausing" &&
				state.state !== "paused" &&
				state.state !== "resuming" &&
				state.state !== "failed"
			) {
				return fail("wrong_state", "Cannot revive sandbox from current state");
			}
			if (isBudgetExhausted(state.budget)) {
				return fail(
					"budget_exhausted",
					"Cannot revive sandbox while spend meets or exceeds budget; raise or remove budget first",
				);
			}
			// invariant(AD-19/AD-49): revival requires missing heartbeat (>=3 min) and positive provider death proof observed at or after the last heartbeat before advancing epoch+1 so two epochs never race.
			if (
				state.lastBeatAtMs !== null &&
				op.nowMs - state.lastBeatAtMs < KEEPER_HEARTBEAT_MISSING_MS
			) {
				return fail(
					"heartbeat_still_fresh",
					"Heartbeat is within 3-minute liveness window; refusal prevents racing two epochs",
				);
			}
			if (op.deathProof.observedAtMs > op.nowMs) {
				return fail("invalid", "Provider death proof observation timestamp is in the future");
			}
			if (state.lastBeatAtMs !== null && op.deathProof.observedAtMs < state.lastBeatAtMs) {
				return fail(
					"death_proof_required",
					"Stale provider death proof observed before a newer heartbeat cannot trigger revival",
				);
			}
			if (
				state.handle === null ||
				op.deathProof.sandboxId !== state.sandboxId ||
				op.deathProof.provider !== state.provider ||
				op.deathProof.deadHandle.id !== state.handle.id
			) {
				return fail(
					"death_proof_required",
					"Provider death proof must match the active sandbox handle and provider",
				);
			}
			if (op.successorHandle.provider !== state.provider) {
				return fail("invalid", "Successor handle provider mismatch");
			}
			if (op.restoredFrom === "checkpoint" && op.deathProof.latestCheckpointId === null) {
				return fail("invalid", "Checkpoint restore requires a verified checkpoint ID");
			}
			if (op.restoredFrom === "disk" && !op.deathProof.diskIntact) {
				return fail("invalid", "Disk restore requires intact disk evidence");
			}
			if (state.epoch >= MAX_EPOCH) return fail("fenced", "Epoch ceiling reached");
			const previousEpoch = state.epoch;
			const nextEpoch = previousEpoch + 1;
			const requiresSignin = state.sessionStore === "memory";
			return ok(
				{
					...state,
					state: "bootstrapping",
					substate: null,
					epoch: nextEpoch,
					generation: state.generation + 1,
					handle: op.successorHandle,
					sessionStartedAtMs: op.nowMs,
					lastBeatAtMs: null,
					activeTurnoverId: null,
					nextAppointment: null,
					providerLast: { atMs: op.nowMs, state: "creating" },
				},
				[
					{
						_tag: "PublishEpochRevival",
						sandboxId: state.sandboxId,
						hostId: state.hostId,
						previousEpoch,
						epoch: nextEpoch,
						restoredFrom: op.restoredFrom,
						requiresSignin,
					},
				],
			);
		}
		case "DeclareLost": {
			if (state.state === "released" || state.state === "destroyed" || state.state === "lost") {
				return fail("wrong_state", "Sandbox is already in a terminal state");
			}
			if (
				state.lastBeatAtMs !== null &&
				op.nowMs - state.lastBeatAtMs < KEEPER_HEARTBEAT_MISSING_MS
			) {
				return fail(
					"heartbeat_still_fresh",
					"Heartbeat is within 3-minute liveness window; cannot declare live sandbox lost",
				);
			}
			if (op.deathProof.observedAtMs > op.nowMs) {
				return fail("invalid", "Provider death proof observation timestamp is in the future");
			}
			if (state.lastBeatAtMs !== null && op.deathProof.observedAtMs < state.lastBeatAtMs) {
				return fail(
					"death_proof_required",
					"Stale provider death proof observed before a newer heartbeat cannot declare terminal loss",
				);
			}
			if (
				state.handle === null ||
				op.deathProof.sandboxId !== state.sandboxId ||
				op.deathProof.provider !== state.provider ||
				op.deathProof.deadHandle.id !== state.handle.id
			) {
				return fail(
					"death_proof_required",
					"Terminal loss requires verified provider death proof for active handle",
				);
			}
			// invariant(AD-49): terminal loss requires negative evidence for machine, disk, and checkpoints.
			if (op.deathProof.diskIntact || op.deathProof.latestCheckpointId !== null) {
				return fail(
					"recovery_source_available",
					"Disk or checkpoint survives; revive at epoch+1 instead of declaring terminal loss",
				);
			}
			const gap: KeeperGapWindow = {
				lastVerifiedRelayExportAtMs: state.lastRelayExportAtMs,
				lossObservedAtMs: op.nowMs,
			};
			return ok(
				{
					...state,
					state: "lost",
					substate: null,
					activeTurnoverId: null,
					nextAppointment: null,
					lossGap: gap,
					providerLast: {
						atMs: op.deathProof.observedAtMs,
						state:
							op.deathProof.observedState === "not_found"
								? "destroyed"
								: op.deathProof.observedState,
					},
				},
				[
					{
						_tag: "PublishTerminalLoss",
						sandboxId: state.sandboxId,
						hostId: state.hostId,
						epoch: state.epoch,
						gap,
					},
				],
			);
		}
		case "BeginRelease": {
			if (
				state.state === "releasing" ||
				state.state === "released" ||
				state.state === "destroying" ||
				state.state === "destroyed"
			) {
				return fail("wrong_state", "Release is already in progress or complete");
			}
			return ok({
				...state,
				state: "releasing",
				substate: null,
				nextAppointment: null,
				releaseAuthorizedAtMs: op.nowMs,
			});
		}
		case "MarkReleased": {
			if (state.state !== "releasing" || state.releaseAuthorizedAtMs === null) {
				return fail("release_not_authorized", "MarkReleased requires authorized releasing state");
			}
			return ok({ ...state, state: "released" });
		}
		case "Destroy": {
			if (state.state !== "released" && state.state !== "lost" && state.state !== "failed") {
				return fail(
					"release_not_authorized",
					"Destroy requires released, lost, or failed state after export and revocation",
				);
			}
			return ok(
				{
					...state,
					state: "destroyed",
					substate: null,
					nextAppointment: null,
					providerLast: { atMs: op.nowMs, state: "destroyed" },
				},
				[
					{
						_tag: "RevokeAndDestroyProvider",
						sandboxId: state.sandboxId,
						epoch: state.epoch,
						handle: state.handle,
					},
				],
			);
		}
	}
}

export function applyKeeperOp(state: KeeperMachineState, op: KeeperOp): KeeperTransitionResult {
	const key = keeperOpKey(op.sandboxId, op.epoch, op.opId);
	const fingerprint = keeperOpFingerprint(op);
	const existing = state.receipts[key];
	if (existing !== undefined) {
		if (existing.fingerprint === fingerprint) {
			return { _tag: "Replayed", state, receipt: existing };
		}
		return {
			_tag: "Rejected",
			state,
			code: "conflict",
			message: "Keeper operation key already applied with a different fingerprint",
		};
	}

	const decision = evaluateKeeperTransition(state, op);
	if (!decision.ok) {
		return { _tag: "Rejected", state, code: decision.code, message: decision.message };
	}

	const receipt: KeeperOpReceipt = { key, fingerprint, appliedAtMs: op.nowMs };
	const nextState: KeeperMachineState = {
		...decision.state,
		receipts: { ...decision.state.receipts, [key]: receipt },
	};
	return { _tag: "Applied", state: nextState, previous: state, effects: decision.effects, receipt };
}

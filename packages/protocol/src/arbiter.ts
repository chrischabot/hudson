import * as Schema from "effect/Schema";
import { canonicalStringify } from "./canonical.ts";

export const ARBITER_FOLLOWUP_DEADLINE_MS = 24 * 60 * 60 * 1_000;
const ARBITER_SOURCE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

const MAX_EPOCH = Number.MAX_SAFE_INTEGER;

const NonEmptyId = Schema.NonEmptyString;
const EpochSchema = Schema.Int.check(Schema.isGreaterThan(0));
const TimestampMsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Sha256HexSchema = Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{64}$/u));
const Base64UrlKeySchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));

const TransferRouteSchema = Schema.Literals(["client_bridge", "direct_daemon", "r2_resumable"]);

const CommandMovePolicySchema = Schema.Literals(["wait", "stop"]);

const StorageHolderSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("custodian"),
		hostId: NonEmptyId,
		blobKey: Schema.optionalKey(NonEmptyId),
	}),
	Schema.Struct({ kind: Schema.Literal("relay"), blobKey: NonEmptyId }),
]);

const VerifiedStorageSchema = Schema.Struct({
	resourceId: NonEmptyId,
	sourceHostId: NonEmptyId,
	epoch: EpochSchema,
	snapshotEpoch: Schema.optionalKey(EpochSchema),
	manifestSha256: Sha256HexSchema,
	holder: StorageHolderSchema,
}).check(
	Schema.makeFilter(
		(value) => value.snapshotEpoch === undefined || value.snapshotEpoch <= value.epoch,
	),
);
type VerifiedStorage = typeof VerifiedStorageSchema.Type;

const DependentRowSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("self-kept"),
		hostId: NonEmptyId,
		hostKey: Base64UrlKeySchema,
		keeperId: NonEmptyId,
		epoch: EpochSchema,
	}),
	Schema.Struct({
		kind: Schema.Literals(["host-kept", "container"]),
		hostId: NonEmptyId,
		hostKey: Base64UrlKeySchema,
		custodianHostId: NonEmptyId,
		epoch: EpochSchema,
	}),
]);
type DependentRow = typeof DependentRowSchema.Type;

const ArbiterCallerSchema = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("device"), principalId: NonEmptyId }),
	Schema.Struct({ kind: Schema.Literal("host"), hostId: NonEmptyId }),
	Schema.Struct({
		kind: Schema.Literal("dependent"),
		hostId: NonEmptyId,
		hostKey: Base64UrlKeySchema,
		generationId: NonEmptyId,
		certificate: Schema.Literals(["fresh", "standing"]),
		authenticatedEpoch: EpochSchema,
	}),
	Schema.Struct({ kind: Schema.Literal("keeper"), keeperId: NonEmptyId }),
	Schema.Struct({ kind: Schema.Literal("timer") }),
]);
export type ArbiterCaller = typeof ArbiterCallerSchema.Type;

const ActivationObligationSchema = Schema.Struct({
	migId: NonEmptyId,
	previousHostId: Schema.optionalKey(NonEmptyId),
	blobKey: Schema.optionalKey(NonEmptyId),
	snapshotDigest: Schema.optionalKey(Sha256HexSchema),
	activatedAtMs: Schema.optionalKey(TimestampMsSchema),
});
type ActivationObligation = typeof ActivationObligationSchema.Type;

const SourceRetentionSchema = Schema.Struct({
	migId: NonEmptyId,
	sourceHostId: NonEmptyId,
	sourceEpoch: EpochSchema,
	tombstonedAtMs: TimestampMsSchema,
	retainUntilMs: TimestampMsSchema,
	drainedRows: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
type SourceRetention = typeof SourceRetentionSchema.Type;

const MigrationProgressSchema = Schema.Union([
	Schema.Struct({
		phase: Schema.Literal("intent"),
		teleportPhase: Schema.Literals(["M1_Intent", "M2_QuiesceCarry", "M3_Snapshot", "M4_Transfer"]),
		migId: NonEmptyId,
		destinationHostId: Schema.NullOr(NonEmptyId),
		deadlineMs: TimestampMsSchema,
		commandPolicy: CommandMovePolicySchema,
		quiescedWatermark: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
		carryDigest: Schema.optionalKey(Sha256HexSchema),
		snapshotDigest: Schema.optionalKey(Sha256HexSchema),
		transferRoute: Schema.optionalKey(TransferRouteSchema),
		transferBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
		blobKey: Schema.optionalKey(NonEmptyId),
	}),
	Schema.Struct({
		phase: Schema.Literal("verified"),
		teleportPhase: Schema.Literal("M5_Verify"),
		migId: NonEmptyId,
		destinationHostId: NonEmptyId,
		deadlineMs: TimestampMsSchema,
		commandPolicy: CommandMovePolicySchema,
		quiescedWatermark: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
		carryDigest: Schema.optionalKey(Sha256HexSchema),
		snapshotDigest: Sha256HexSchema,
		transferRoute: Schema.optionalKey(TransferRouteSchema),
		transferBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
		blobKey: Schema.optionalKey(NonEmptyId),
		verifiedByHostId: NonEmptyId,
		verifiedAtMs: TimestampMsSchema,
		secondDeadlineMs: Schema.optionalKey(TimestampMsSchema),
		overdue: Schema.optionalKey(Schema.Literal(true)),
	}),
	Schema.Struct({
		phase: Schema.Literal("releasing"),
		teleportPhase: Schema.Literal("M6_HandOver"),
		migId: NonEmptyId,
		destinationHostId: Schema.NullOr(NonEmptyId),
		deadlineMs: TimestampMsSchema,
		commandPolicy: CommandMovePolicySchema,
		quiescedWatermark: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
		carryDigest: Schema.optionalKey(Sha256HexSchema),
		snapshotDigest: Sha256HexSchema,
		transferRoute: Schema.optionalKey(TransferRouteSchema),
		transferBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
		blobKey: Schema.optionalKey(NonEmptyId),
		verifiedByHostId: Schema.optionalKey(NonEmptyId),
		releasedAtMs: TimestampMsSchema,
	}),
]);
type MigrationProgress = typeof MigrationProgressSchema.Type;

const PreflightReservationSchema = Schema.Struct({
	migId: NonEmptyId,
	sourceHostId: NonEmptyId,
	destinationHostId: Schema.NullOr(NonEmptyId),
	expectedEpoch: EpochSchema,
	deadlineMs: TimestampMsSchema,
	commandPolicy: CommandMovePolicySchema,
	reservedAtMs: TimestampMsSchema,
	beginSent: Schema.Boolean,
});
type PreflightReservation = typeof PreflightReservationSchema.Type;

const CompletedMigrationSchema = Schema.Struct({
	migId: NonEmptyId,
	sourceHostId: Schema.optionalKey(NonEmptyId),
	sourceEpoch: EpochSchema,
});

const CompletedMigrationRecordSchema = Schema.Struct({
	migId: NonEmptyId,
	sourceHostId: NonEmptyId,
	destinationHostId: NonEmptyId,
	sourceEpoch: EpochSchema,
	destinationEpoch: EpochSchema,
	retention: Schema.optionalKey(SourceRetentionSchema),
	cleanupReceiptKey: Schema.optionalKey(NonEmptyId),
	observedAtMs: Schema.optionalKey(TimestampMsSchema),
});
type CompletedMigrationRecord = typeof CompletedMigrationRecordSchema.Type;

const PlacementRowSchema = Schema.Union([
	Schema.Struct({
		state: Schema.Literal("settled"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		hostId: NonEmptyId,
		epoch: EpochSchema,
		teleportPhase: Schema.Literals([
			"M0_Preflight",
			"M6_HandOver",
			"M7_Activate",
			"M8_CleanUp",
			"M9_Observed",
		]),
		preflight: Schema.optionalKey(PreflightReservationSchema),
		activation: Schema.optionalKey(ActivationObligationSchema),
		completedMigration: Schema.optionalKey(CompletedMigrationSchema),
		sourceRetention: Schema.optionalKey(SourceRetentionSchema),
		observedAtMs: Schema.optionalKey(TimestampMsSchema),
	}),
	Schema.Struct({
		state: Schema.Literal("migrating"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		hostId: NonEmptyId,
		epoch: EpochSchema,
		migration: MigrationProgressSchema,
	}),
	Schema.Struct({
		state: Schema.Literal("stored"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		epoch: EpochSchema,
		holder: StorageHolderSchema,
		snapshotDigest: Sha256HexSchema,
		storedAtMs: TimestampMsSchema,
	}),
]);
export type PlacementRow = typeof PlacementRowSchema.Type;

const ArbiterReceiptSchema = Schema.Struct({
	key: NonEmptyId,
	fingerprint: NonEmptyId,
	appliedAtMs: TimestampMsSchema,
});
type ArbiterReceipt = typeof ArbiterReceiptSchema.Type;

export const ArbiterStateSchema = Schema.Struct({
	accountId: NonEmptyId,
	threadId: NonEmptyId,
	row: Schema.NullOr(PlacementRowSchema),
	dependent: Schema.optionalKey(DependentRowSchema),
	targetDependent: Schema.optionalKey(DependentRowSchema),
	storage: Schema.optionalKey(VerifiedStorageSchema),
	cancelledMigIds: Schema.optionalKey(Schema.Record(Schema.String, TimestampMsSchema)),
	completedMigrations: Schema.optionalKey(
		Schema.Record(Schema.String, CompletedMigrationRecordSchema),
	),
	receipts: Schema.Record(Schema.String, ArbiterReceiptSchema),
});
export type ArbiterState = typeof ArbiterStateSchema.Type;

const OpBase = {
	accountId: NonEmptyId,
	threadId: NonEmptyId,
	requestId: NonEmptyId,
	caller: ArbiterCallerSchema,
	nowMs: TimestampMsSchema,
};

export const ArbiterOpSchema = Schema.Union([
	Schema.Struct({ ...OpBase, _tag: Schema.Literal("Register"), hostId: NonEmptyId }),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Preflight"),
		migId: NonEmptyId,
		sourceHostId: NonEmptyId,
		destinationHostId: Schema.NullOr(NonEmptyId),
		expectedEpoch: EpochSchema,
		deadlineMs: TimestampMsSchema,
		commandPolicy: Schema.optionalKey(CommandMovePolicySchema),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Begin"),
		migId: NonEmptyId,
		sourceHostId: NonEmptyId,
		destinationHostId: Schema.NullOr(NonEmptyId),
		expectedEpoch: EpochSchema,
		deadlineMs: TimestampMsSchema,
		commandPolicy: Schema.optionalKey(CommandMovePolicySchema),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("QuiesceCarry"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		watermarkSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
		carryDigest: Sha256HexSchema,
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Snapshot"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		snapshotDigest: Sha256HexSchema,
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Transfer"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		snapshotDigest: Sha256HexSchema,
		route: TransferRouteSchema,
		bytesTransferred: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
		blobKey: Schema.optionalKey(NonEmptyId),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Verify"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		snapshotDigest: Sha256HexSchema,
		blobKey: Schema.optionalKey(NonEmptyId),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("MarkReleasing"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		snapshotDigest: Sha256HexSchema,
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Commit"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		snapshotDigest: Sha256HexSchema,
		verifiedByHostId: Schema.optionalKey(NonEmptyId),
		blobKey: Schema.optionalKey(NonEmptyId),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Activate"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		activationHeadSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("CleanUp"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		sourceHostId: NonEmptyId,
		drainedRows: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Observe"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Cancel"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		reason: Schema.optionalKey(NonEmptyId),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Deadline"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		stage: Schema.Literals(["first", "second"]),
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("SourceStatus"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		released: Schema.Boolean,
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Adopt"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		destinationHostId: NonEmptyId,
	}),
	Schema.Struct({
		...OpBase,
		_tag: Schema.Literal("Reclaim"),
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		destinationHostId: NonEmptyId,
		confirmedLoss: NonEmptyId,
	}),
]);
export type ArbiterOp = typeof ArbiterOpSchema.Type;

const ArbiterEffectSchema = Schema.Union([
	Schema.Struct({
		_tag: Schema.Literal("ScheduleDeadline"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		stage: Schema.Literals(["first", "second"]),
		dueAtMs: TimestampMsSchema,
	}),
	Schema.Struct({
		_tag: Schema.Literal("ClearDeadlines"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		migId: NonEmptyId,
	}),
	Schema.Struct({
		_tag: Schema.Literal("AskSourceStatus"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		migId: NonEmptyId,
		expectedEpoch: EpochSchema,
		sourceHostId: NonEmptyId,
	}),
	Schema.Struct({
		_tag: Schema.Literal("NotifyOwner"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		migId: NonEmptyId,
		reason: Schema.Literal("verified_deadline"),
	}),
	Schema.Struct({
		_tag: Schema.Literal("Retarget"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		hostId: Schema.NullOr(NonEmptyId),
		previousHostId: Schema.optionalKey(NonEmptyId),
	}),
	Schema.Struct({
		_tag: Schema.Literal("ActivateDestination"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		migId: NonEmptyId,
		hostId: NonEmptyId,
		epoch: EpochSchema,
		previousHostId: Schema.optionalKey(NonEmptyId),
		storage: Schema.optionalKey(StorageHolderSchema),
	}),
	Schema.Struct({
		_tag: Schema.Literal("Moved"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		migId: NonEmptyId,
		hostId: NonEmptyId,
		previousHostId: NonEmptyId,
		epoch: EpochSchema,
	}),
	Schema.Struct({
		_tag: Schema.Literal("ReleaseHeld"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		hostId: NonEmptyId,
	}),
	Schema.Struct({
		_tag: Schema.Literal("DeleteExport"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		migId: NonEmptyId,
		blobKey: NonEmptyId,
	}),
	Schema.Struct({
		_tag: Schema.Literal("ScheduleSourcePurge"),
		accountId: NonEmptyId,
		threadId: NonEmptyId,
		migId: NonEmptyId,
		sourceHostId: NonEmptyId,
		purgeAtMs: TimestampMsSchema,
	}),
]);
type ArbiterEffect = typeof ArbiterEffectSchema.Type;

const ARBITER_REJECT_CODES = [
	"invalid",
	"wrong_state",
	"not_authorised",
	"stale_owner",
	"fenced",
	"conflict",
	"missing_export",
	"manifest_mismatch",
	"early_deadline",
	"release_committed",
] as const;

type ArbiterRejectCode = (typeof ARBITER_REJECT_CODES)[number];

export type ArbiterTransitionResult =
	| {
			readonly _tag: "Applied";
			readonly state: ArbiterState;
			readonly previous: ArbiterState;
			readonly effects: readonly ArbiterEffect[];
			readonly receipt: ArbiterReceipt;
	  }
	| {
			readonly _tag: "Replayed";
			readonly state: ArbiterState;
			readonly receipt: ArbiterReceipt;
	  }
	| {
			readonly _tag: "Rejected";
			readonly state: ArbiterState;
			readonly code: ArbiterRejectCode;
			readonly message: string;
	  };

export function arbiterCasKey(params: {
	readonly migId: string;
	readonly accountId: string;
	readonly threadId: string;
	readonly expectedEpoch: number;
	readonly snapshotDigest: string;
}): string {
	return canonicalStringify([
		params.migId,
		params.accountId,
		params.threadId,
		params.expectedEpoch,
		params.snapshotDigest,
	]);
}

function callerActorKey(caller: ArbiterCaller): readonly unknown[] {
	switch (caller.kind) {
		case "host":
			return [caller.kind, caller.hostId];
		case "dependent":
			return [caller.kind, caller.hostId, caller.hostKey, caller.generationId];
		case "device":
			return [caller.kind, caller.principalId];
		case "keeper":
			return [caller.kind, caller.keeperId];
		case "timer":
			return [caller.kind];
	}
}

export function arbiterOpReceiptKey(op: ArbiterOp): string {
	// invariant(AD-21 M6): commit CAS idempotency is keyed strictly by the 5-field handover tuple, independent of transport requestId.
	if (op._tag === "Commit") {
		return arbiterCasKey({
			migId: op.migId,
			accountId: op.accountId,
			threadId: op.threadId,
			expectedEpoch: op.expectedEpoch,
			snapshotDigest: op.snapshotDigest,
		});
	}
	const migId = "migId" in op ? op.migId : op.requestId;
	const expectedEpoch = "expectedEpoch" in op ? op.expectedEpoch : null;
	const stage = op._tag === "Deadline" ? op.stage : null;
	const digest = "snapshotDigest" in op ? op.snapshotDigest : null;
	if (op._tag === "Transfer") {
		return canonicalStringify([
			callerActorKey(op.caller),
			op._tag,
			op.accountId,
			op.threadId,
			migId,
			expectedEpoch,
			digest,
			op.requestId,
		]);
	}
	return canonicalStringify([
		callerActorKey(op.caller),
		op._tag,
		op.accountId,
		op.threadId,
		migId,
		expectedEpoch,
		stage,
		digest,
	]);
}

export function arbiterOpFingerprint(op: ArbiterOp): string {
	if (op._tag === "Commit") {
		const { nowMs: _n, requestId: _r, ...stable } = op;
		return canonicalStringify(stable);
	}
	const { nowMs: _, ...stable } = op;
	return canonicalStringify(stable);
}

function isHostCaller(caller: ArbiterCaller, hostId: string): boolean {
	return (caller.kind === "host" || caller.kind === "dependent") && caller.hostId === hostId;
}

function hasHostAuthority(
	caller: ArbiterCaller,
	hostId: string,
	dependent?: DependentRow,
): boolean {
	if (!isHostCaller(caller, hostId)) return false;
	if (!dependent) return caller.kind === "host";
	return (
		caller.kind === "dependent" &&
		dependent.hostId === hostId &&
		caller.hostKey === dependent.hostKey &&
		caller.authenticatedEpoch === dependent.epoch &&
		caller.certificate === (dependent.kind === "self-kept" ? "standing" : "fresh")
	);
}

function retargetState(state: ArbiterState, nextHostId: string | null): ArbiterState {
	const { dependent: _d, targetDependent, storage: _s, ...base } = state;
	return targetDependent?.hostId === nextHostId ? { ...base, dependent: targetDependent } : base;
}

function matchesVerifiedStorage(
	storage: VerifiedStorage | undefined,
	threadId: string,
	sourceHostId: string,
	epoch: number,
): storage is VerifiedStorage {
	return (
		storage !== undefined &&
		storage.resourceId === threadId &&
		storage.sourceHostId === sourceHostId &&
		storage.epoch === epoch
	);
}

type InternalDecision =
	| {
			readonly ok: true;
			readonly replayed?: false;
			readonly state: ArbiterState;
			readonly effects: readonly ArbiterEffect[];
	  }
	| {
			readonly ok: true;
			readonly replayed: true;
			readonly receipt: ArbiterReceipt;
	  }
	| {
			readonly ok: false;
			readonly code: ArbiterRejectCode;
			readonly message: string;
	  };

function reject(code: ArbiterRejectCode, message: string): InternalDecision {
	return { ok: false, code, message };
}

function accept(state: ArbiterState, effects: readonly ArbiterEffect[]): InternalDecision {
	return { ok: true, state, effects };
}

function replayExisting(receipt: ArbiterReceipt): InternalDecision {
	return { ok: true, replayed: true, receipt };
}

function isExpiredReservation(preflight: PreflightReservation, nowMs: number): boolean {
	return !preflight.beginSent && preflight.deadlineMs <= nowMs;
}

function releasePreflight(
	state: ArbiterState,
	row: Extract<PlacementRow, { state: "settled" }>,
	nowMs: number,
): { readonly state: ArbiterState; readonly row: Extract<PlacementRow, { state: "settled" }> } {
	const { preflight, ...withoutPreflight } = row;
	if (preflight === undefined) return { state, row };
	const teleportPhase =
		withoutPreflight.observedAtMs !== undefined && withoutPreflight.sourceRetention !== undefined
			? "M9_Observed"
			: withoutPreflight.sourceRetention !== undefined
				? "M8_CleanUp"
				: withoutPreflight.completedMigration !== undefined
					? "M7_Activate"
					: withoutPreflight.teleportPhase;
	const nextRow = { ...withoutPreflight, teleportPhase };
	return {
		row: nextRow,
		state: {
			...state,
			row: nextRow,
			cancelledMigIds: { ...(state.cancelledMigIds ?? {}), [preflight.migId]: nowMs },
		},
	};
}

function cancelMigratingToSource(
	state: ArbiterState,
	row: Extract<PlacementRow, { state: "migrating" }>,
	nowMs: number,
): InternalDecision {
	// invariant(AD-21 M6): once the source durable release barrier is committed, cancellation is permanently closed and recovery can only go forward to the destination at E+1.
	if (row.migration.phase === "releasing") {
		return reject(
			"release_committed",
			"Source release is already committed; migration must recover forward to destination at E+1",
		);
	}
	if (row.epoch >= MAX_EPOCH) return reject("fenced", "Epoch ceiling reached");
	const nextRow: PlacementRow = {
		state: "settled",
		accountId: row.accountId,
		threadId: row.threadId,
		hostId: row.hostId,
		epoch: row.epoch + 1,
		teleportPhase: "M0_Preflight",
	};
	return accept(
		{
			...state,
			row: nextRow,
			cancelledMigIds: { ...(state.cancelledMigIds ?? {}), [row.migration.migId]: nowMs },
		},
		[
			{
				_tag: "ClearDeadlines",
				accountId: row.accountId,
				threadId: row.threadId,
				migId: row.migration.migId,
			},
			{ _tag: "ReleaseHeld", accountId: row.accountId, threadId: row.threadId, hostId: row.hostId },
		],
	);
}

function commitToDestination(
	state: ArbiterState,
	row: Extract<PlacementRow, { state: "migrating" }> | Extract<PlacementRow, { state: "stored" }>,
	destinationHostId: string,
	migId: string,
	snapshotDigest: string | undefined,
	blobKey: string | undefined,
): InternalDecision {
	if (row.epoch >= MAX_EPOCH) return reject("fenced", "Epoch ceiling reached");
	const previousHostId = row.state === "migrating" ? row.hostId : undefined;
	const nextEpoch = row.epoch + 1;
	const activation: ActivationObligation = {
		migId,
		...(previousHostId !== undefined ? { previousHostId } : {}),
		...(blobKey !== undefined ? { blobKey } : {}),
		...(snapshotDigest !== undefined ? { snapshotDigest } : {}),
	};
	const nextRow: PlacementRow = {
		state: "settled",
		accountId: row.accountId,
		threadId: row.threadId,
		hostId: destinationHostId,
		epoch: nextEpoch,
		teleportPhase: "M6_HandOver",
		activation,
	};
	const effects: ArbiterEffect[] = [];
	if (row.state === "migrating") {
		effects.push({
			_tag: "ClearDeadlines",
			accountId: row.accountId,
			threadId: row.threadId,
			migId: row.migration.migId,
		});
	}
	effects.push({
		_tag: "Retarget",
		accountId: row.accountId,
		threadId: row.threadId,
		hostId: destinationHostId,
		...(previousHostId !== undefined ? { previousHostId } : {}),
	});
	effects.push({
		_tag: "ActivateDestination",
		accountId: row.accountId,
		threadId: row.threadId,
		migId,
		hostId: destinationHostId,
		epoch: nextEpoch,
		...(previousHostId !== undefined ? { previousHostId } : {}),
		...(row.state === "stored" ? { storage: row.holder } : {}),
	});
	if (previousHostId !== undefined) {
		effects.push({
			_tag: "Moved",
			accountId: row.accountId,
			threadId: row.threadId,
			migId,
			hostId: destinationHostId,
			previousHostId,
			epoch: nextEpoch,
		});
	}
	return accept({ ...retargetState(state, destinationHostId), row: nextRow }, effects);
}

function commitToStored(
	state: ArbiterState,
	row: Extract<PlacementRow, { state: "migrating" }>,
	op: Extract<ArbiterOp, { _tag: "Commit" }>,
): InternalDecision {
	if (row.epoch >= MAX_EPOCH) return reject("fenced", "Epoch ceiling reached");
	const storage = state.storage;
	if (!matchesVerifiedStorage(storage, row.threadId, row.hostId, row.epoch)) {
		return reject("missing_export", "Verified storage proof is missing for store handover");
	}
	if (storage.manifestSha256 !== op.snapshotDigest) {
		return reject("manifest_mismatch", "Snapshot digest does not match verified storage proof");
	}
	const holder = storage.holder;
	const dependent = state.dependent;
	if (holder.kind === "custodian") {
		if (
			op.verifiedByHostId !== holder.hostId ||
			op.blobKey !== holder.blobKey ||
			dependent?.kind === "self-kept" ||
			(dependent !== undefined && dependent.custodianHostId !== holder.hostId)
		) {
			return reject("missing_export", "Custodian holder proof mismatch");
		}
	} else if (
		dependent?.kind !== "self-kept" ||
		op.verifiedByHostId !== undefined ||
		op.blobKey !== holder.blobKey
	) {
		return reject("missing_export", "Relay holder proof mismatch");
	}
	const nextRow: PlacementRow = {
		state: "stored",
		accountId: row.accountId,
		threadId: row.threadId,
		epoch: row.epoch + 1,
		holder,
		snapshotDigest: op.snapshotDigest,
		storedAtMs: op.nowMs,
	};
	return accept({ ...retargetState(state, null), row: nextRow }, [
		{
			_tag: "ClearDeadlines",
			accountId: row.accountId,
			threadId: row.threadId,
			migId: row.migration.migId,
		},
		{
			_tag: "Retarget",
			accountId: row.accountId,
			threadId: row.threadId,
			hostId: null,
			previousHostId: row.hostId,
		},
	]);
}

function evaluateCleanUp(
	state: ArbiterState,
	row: PlacementRow,
	op: Extract<ArbiterOp, { _tag: "CleanUp" }>,
	receiptKey: string,
): InternalDecision {
	if (
		row.state === "settled" &&
		row.activation !== undefined &&
		row.activation.migId === op.migId
	) {
		return reject("wrong_state", "Destination activation must complete before clean up");
	}
	const recorded = state.completedMigrations?.[op.migId];
	const fallback =
		row.state === "settled" &&
		row.completedMigration !== undefined &&
		row.completedMigration.migId === op.migId &&
		row.completedMigration.sourceHostId !== undefined
			? {
					migId: row.completedMigration.migId,
					sourceHostId: row.completedMigration.sourceHostId,
					destinationHostId: row.hostId,
					sourceEpoch: row.completedMigration.sourceEpoch,
					destinationEpoch: row.epoch,
					...(row.sourceRetention?.migId === op.migId ? { retention: row.sourceRetention } : {}),
				}
			: undefined;
	const target = recorded ?? fallback;
	if (target === undefined) {
		return reject(
			"wrong_state",
			"Clean up requires a matching completed migration with recorded source host",
		);
	}
	if (op.expectedEpoch < target.destinationEpoch || op.expectedEpoch > row.epoch) {
		return reject(
			"stale_owner",
			`Expected epoch ${op.expectedEpoch} is outside valid cleanup range ${target.destinationEpoch}..${row.epoch}`,
		);
	}
	if (op.sourceHostId !== target.sourceHostId) {
		return reject(
			"not_authorised",
			"Clean up source host does not match recorded migration source host",
		);
	}
	const isDestinationCaller = hasHostAuthority(
		op.caller,
		target.destinationHostId,
		row.state !== "stored" && row.hostId === target.destinationHostId ? state.dependent : undefined,
	);
	const isRecordedSourceCaller =
		(op.caller.kind === "host" || op.caller.kind === "dependent") &&
		op.caller.hostId === target.sourceHostId;
	if (!isDestinationCaller && !isRecordedSourceCaller) {
		return reject(
			"not_authorised",
			"Only destination host or recorded source host may record clean up",
		);
	}
	// invariant(AD-21 M8/M9): once M8 cleanup is recorded for migId, duplicate CleanUp from either endpoint replays idempotently without scheduling a second purge or rewinding M9_Observed.
	if (target.retention !== undefined) {
		const priorReceipt = (recorded?.cleanupReceiptKey !== undefined
			? state.receipts[recorded.cleanupReceiptKey]
			: undefined) ?? {
			key: recorded?.cleanupReceiptKey ?? receiptKey,
			fingerprint: arbiterOpFingerprint(op),
			appliedAtMs: target.retention.tombstonedAtMs,
		};
		return replayExisting(priorReceipt);
	}
	const retainUntilMs = op.nowMs + ARBITER_SOURCE_RETENTION_MS;
	const sourceRetention: SourceRetention = {
		migId: target.migId,
		sourceHostId: target.sourceHostId,
		sourceEpoch: target.sourceEpoch,
		tombstonedAtMs: op.nowMs,
		retainUntilMs,
		drainedRows: op.drainedRows,
	};
	const updatedRecord: CompletedMigrationRecord = {
		migId: target.migId,
		sourceHostId: target.sourceHostId,
		destinationHostId: target.destinationHostId,
		sourceEpoch: target.sourceEpoch,
		destinationEpoch: target.destinationEpoch,
		retention: sourceRetention,
		cleanupReceiptKey: receiptKey,
		...(recorded?.observedAtMs !== undefined ? { observedAtMs: recorded.observedAtMs } : {}),
	};
	const nextRow: PlacementRow =
		row.state === "settled" && row.completedMigration?.migId === target.migId
			? {
					...row,
					teleportPhase:
						row.teleportPhase === "M9_Observed"
							? "M9_Observed"
							: row.preflight !== undefined
								? row.teleportPhase
								: "M8_CleanUp",
					sourceRetention,
				}
			: row;
	return accept(
		{
			...state,
			row: nextRow,
			completedMigrations: { ...(state.completedMigrations ?? {}), [target.migId]: updatedRecord },
		},
		[
			{
				_tag: "ScheduleSourcePurge",
				accountId: row.accountId,
				threadId: row.threadId,
				migId: target.migId,
				sourceHostId: target.sourceHostId,
				purgeAtMs: retainUntilMs,
			},
		],
	);
}

function evaluateTransition(
	state: ArbiterState,
	op: ArbiterOp,
	receiptKey: string,
): InternalDecision {
	if (op.accountId !== state.accountId || op.threadId !== state.threadId) {
		return reject("invalid", "Operation accountId or threadId does not match arbiter state");
	}
	const row = state.row;
	if (row && (row.accountId !== state.accountId || row.threadId !== state.threadId)) {
		return reject("invalid", "Persisted placement row identity mismatch");
	}

	if (row === null) {
		if (op._tag !== "Register") {
			return reject("wrong_state", "Thread placement is not registered");
		}
		if (!hasHostAuthority(op.caller, op.hostId, state.dependent)) {
			return reject("not_authorised", "Caller is not authorized to register placement");
		}
		const initialEpoch = state.dependent?.epoch ?? 1;
		return accept(
			{
				...state,
				row: {
					state: "settled",
					accountId: state.accountId,
					threadId: state.threadId,
					hostId: op.hostId,
					epoch: initialEpoch,
					teleportPhase: "M0_Preflight",
				},
			},
			[],
		);
	}

	if (op._tag === "Register") {
		return reject("wrong_state", "Thread placement is already registered");
	}

	if (op._tag === "CleanUp") {
		return evaluateCleanUp(state, row, op, receiptKey);
	}

	if (op.expectedEpoch !== row.epoch) {
		return reject(
			"stale_owner",
			`Expected epoch ${op.expectedEpoch} does not match authoritative epoch ${row.epoch}`,
		);
	}

	if (row.state === "settled") {
		// invariant(AD-21 M0, specs/tla/teleport MissionMove.tla deadlineRecovery): a reservation whose move deadline passed before Begin is released, and its migration recorded as cancelled, the moment another migration needs the placement, so an abandoned M0 never blocks later moves.
		if (
			(op._tag === "Preflight" || op._tag === "Begin") &&
			row.preflight !== undefined &&
			row.preflight.migId !== op.migId &&
			isExpiredReservation(row.preflight, op.nowMs)
		) {
			return evaluateTransition(releasePreflight(state, row, op.nowMs).state, op, receiptKey);
		}
		switch (op._tag) {
			case "Preflight": {
				if (row.activation !== undefined) {
					return reject("wrong_state", "Cannot preflight while activation is pending");
				}
				if (state.cancelledMigIds?.[op.migId] !== undefined) {
					return reject("conflict", `Migration ${op.migId} was already cancelled`);
				}
				if (row.preflight !== undefined && row.preflight.migId !== op.migId) {
					return reject("conflict", "Another preflight reservation is already active");
				}
				if (
					!hasHostAuthority(op.caller, row.hostId, state.dependent) ||
					op.sourceHostId !== row.hostId
				) {
					return reject("not_authorised", "Only authoritative source host may preflight");
				}
				if (op.deadlineMs <= op.nowMs || op.destinationHostId === row.hostId) {
					return reject("invalid", "Invalid preflight deadline or destination host");
				}
				const preflight: PreflightReservation = {
					migId: op.migId,
					sourceHostId: row.hostId,
					destinationHostId: op.destinationHostId,
					expectedEpoch: row.epoch,
					deadlineMs: op.deadlineMs,
					commandPolicy: op.commandPolicy ?? "wait",
					reservedAtMs: op.nowMs,
					beginSent: false,
				};
				const hasPendingCleanup =
					row.completedMigration !== undefined &&
					row.sourceRetention?.migId !== row.completedMigration.migId;
				return accept(
					{
						...state,
						row: {
							...row,
							teleportPhase: hasPendingCleanup ? row.teleportPhase : "M0_Preflight",
							preflight,
						},
					},
					[],
				);
			}
			case "Cancel": {
				if (
					row.preflight !== undefined &&
					row.preflight.migId === op.migId &&
					!row.preflight.beginSent
				) {
					if (
						op.caller.kind !== "device" &&
						!hasHostAuthority(op.caller, row.hostId, state.dependent)
					) {
						return reject("not_authorised", "Caller cannot cancel preflight reservation");
					}
					return accept(releasePreflight(state, row, op.nowMs).state, []);
				}
				if (row.activation !== undefined && row.activation.migId === op.migId) {
					return reject(
						"release_committed",
						"Migration has already committed to destination at E+1",
					);
				}
				return reject("wrong_state", "No cancellable migration or preflight reservation");
			}
			case "Begin": {
				if (row.activation !== undefined) {
					return reject("wrong_state", "Cannot begin migration while activation is pending");
				}
				if (state.cancelledMigIds?.[op.migId] !== undefined) {
					return reject(
						"conflict",
						`Migration ${op.migId} was already cancelled and cannot be resurrected`,
					);
				}
				if (
					row.preflight !== undefined &&
					(row.preflight.migId !== op.migId ||
						row.preflight.destinationHostId !== op.destinationHostId)
				) {
					return reject(
						"conflict",
						"Active preflight reservation does not match Begin migId or destinationHostId",
					);
				}
				if (
					!hasHostAuthority(op.caller, row.hostId, state.dependent) ||
					op.sourceHostId !== row.hostId
				) {
					return reject("not_authorised", "Caller is not authorized to begin migration");
				}
				if (op.deadlineMs <= op.nowMs || op.destinationHostId === row.hostId) {
					return reject("invalid", "Invalid migration deadline or destination host");
				}
				if (row.epoch >= MAX_EPOCH) return reject("fenced", "Epoch ceiling reached");
				const commandPolicy = op.commandPolicy ?? row.preflight?.commandPolicy ?? "wait";
				const nextRow: PlacementRow = {
					state: "migrating",
					accountId: row.accountId,
					threadId: row.threadId,
					hostId: row.hostId,
					epoch: row.epoch,
					migration: {
						phase: "intent",
						teleportPhase: "M1_Intent",
						migId: op.migId,
						destinationHostId: op.destinationHostId,
						deadlineMs: op.deadlineMs,
						commandPolicy,
					},
				};
				return accept({ ...state, row: nextRow }, [
					{
						_tag: "ScheduleDeadline",
						accountId: row.accountId,
						threadId: row.threadId,
						migId: op.migId,
						expectedEpoch: row.epoch,
						stage: "first",
						dueAtMs: op.deadlineMs,
					},
				]);
			}
			case "Activate": {
				if (row.activation === undefined || row.activation.migId !== op.migId) {
					return reject("wrong_state", "No matching activation obligation on settled placement");
				}
				if (!hasHostAuthority(op.caller, row.hostId, state.dependent)) {
					return reject("not_authorised", "Only destination host may confirm activation");
				}
				const { activation, ...settledBase } = row;
				const sourceEpoch = row.epoch > 1 ? row.epoch - 1 : 1;
				const nextRow: PlacementRow = {
					...settledBase,
					teleportPhase: "M7_Activate",
					completedMigration: {
						migId: activation.migId,
						...(activation.previousHostId !== undefined
							? { sourceHostId: activation.previousHostId }
							: {}),
						sourceEpoch,
					},
				};
				const completedMigrations =
					activation.previousHostId !== undefined
						? {
								...(state.completedMigrations ?? {}),
								[activation.migId]: {
									migId: activation.migId,
									sourceHostId: activation.previousHostId,
									destinationHostId: row.hostId,
									sourceEpoch,
									destinationEpoch: row.epoch,
								},
							}
						: state.completedMigrations;
				const effects: ArbiterEffect[] =
					activation.blobKey !== undefined
						? [
								{
									_tag: "DeleteExport",
									accountId: row.accountId,
									threadId: row.threadId,
									migId: activation.migId,
									blobKey: activation.blobKey,
								},
							]
						: [];
				return accept(
					{
						...state,
						row: nextRow,
						...(completedMigrations !== undefined ? { completedMigrations } : {}),
					},
					effects,
				);
			}
			case "Observe": {
				if (row.activation !== undefined) {
					return reject("wrong_state", "Cannot observe M9 before activation completes");
				}
				const recorded = state.completedMigrations?.[op.migId];
				const retention =
					recorded?.retention ??
					(row.sourceRetention?.migId === op.migId ? row.sourceRetention : undefined);
				if (retention === undefined) {
					return reject(
						"wrong_state",
						"M9 observation requires completed M8 clean up and matching retention receipt",
					);
				}
				const nextCompletedMigrations =
					recorded !== undefined
						? {
								...(state.completedMigrations ?? {}),
								[op.migId]: { ...recorded, observedAtMs: op.nowMs },
							}
						: state.completedMigrations;
				return accept(
					{
						...state,
						row: {
							...row,
							teleportPhase: row.preflight !== undefined ? row.teleportPhase : "M9_Observed",
							sourceRetention: retention,
							observedAtMs: op.nowMs,
						},
						...(nextCompletedMigrations !== undefined
							? { completedMigrations: nextCompletedMigrations }
							: {}),
					},
					[],
				);
			}
			case "Reclaim": {
				if (op.caller.kind !== "device") {
					return reject("not_authorised", "Only an owner device may reclaim a lost placement");
				}
				if (op.confirmedLoss.trim().length === 0 || op.destinationHostId === row.hostId) {
					return reject("invalid", "Reclaim requires confirmed loss reason and distinct host");
				}
				if (row.epoch >= MAX_EPOCH) return reject("fenced", "Epoch ceiling reached");
				const { activation: _a, preflight: _p, ...settledBase } = row;
				const nextEpoch = row.epoch + 1;
				const nextRow: PlacementRow = {
					...settledBase,
					hostId: op.destinationHostId,
					epoch: nextEpoch,
					teleportPhase: "M7_Activate",
				};
				return accept({ ...retargetState(state, op.destinationHostId), row: nextRow }, [
					{
						_tag: "Retarget",
						accountId: row.accountId,
						threadId: row.threadId,
						hostId: op.destinationHostId,
						previousHostId: row.hostId,
					},
					{
						_tag: "Moved",
						accountId: row.accountId,
						threadId: row.threadId,
						migId: op.migId,
						hostId: op.destinationHostId,
						previousHostId: row.hostId,
						epoch: nextEpoch,
					},
				]);
			}
			case "Deadline": {
				if (op.caller.kind !== "timer") {
					return reject("not_authorised", "Only timer authority may deliver deadlines");
				}
				if (op.stage !== "first" || row.preflight?.migId !== op.migId) {
					return reject("wrong_state", "No preflight reservation for this migration");
				}
				if (!isExpiredReservation(row.preflight, op.nowMs)) {
					return reject("early_deadline", "Preflight reservation deadline has not elapsed");
				}
				return accept(releasePreflight(state, row, op.nowMs).state, []);
			}
			default:
				return reject("wrong_state", `Operation ${op._tag} is not valid in settled state`);
		}
	}

	if (row.state === "stored") {
		if (op._tag !== "Adopt") {
			return reject("wrong_state", `Operation ${op._tag} is not valid in stored state`);
		}
		if (
			op.caller.kind !== "device" &&
			!hasHostAuthority(op.caller, op.destinationHostId, state.targetDependent)
		) {
			return reject("not_authorised", "Caller is not authorized to adopt stored thread");
		}
		return commitToDestination(
			state,
			row,
			op.destinationHostId,
			op.migId,
			row.snapshotDigest,
			row.holder.blobKey,
		);
	}

	if (
		op._tag === "Preflight" ||
		op._tag === "Begin" ||
		op._tag === "Activate" ||
		op._tag === "Observe" ||
		op._tag === "Adopt" ||
		op._tag === "Reclaim"
	) {
		return reject("wrong_state", `Operation ${op._tag} is not valid while migrating`);
	}

	const migration = row.migration;
	if (op.migId !== migration.migId) {
		return reject("wrong_state", "Migration ID does not match active migration");
	}

	switch (op._tag) {
		case "QuiesceCarry": {
			if (
				migration.phase !== "intent" ||
				(migration.teleportPhase !== "M1_Intent" && migration.teleportPhase !== "M2_QuiesceCarry")
			) {
				return reject(
					"wrong_state",
					"QuiesceCarry requires active M1_Intent or M2_QuiesceCarry phase",
				);
			}
			if (!hasHostAuthority(op.caller, row.hostId, state.dependent)) {
				return reject("not_authorised", "Only source host may record quiesce and carry");
			}
			return accept(
				{
					...state,
					row: {
						...row,
						migration: {
							...migration,
							teleportPhase: "M2_QuiesceCarry",
							quiescedWatermark: op.watermarkSeq,
							carryDigest: op.carryDigest,
						},
					},
				},
				[],
			);
		}
		case "Snapshot": {
			if (
				migration.phase !== "intent" ||
				(migration.teleportPhase !== "M2_QuiesceCarry" && migration.teleportPhase !== "M3_Snapshot")
			) {
				return reject("wrong_state", "Snapshot requires completed M2_QuiesceCarry phase");
			}
			if (!hasHostAuthority(op.caller, row.hostId, state.dependent)) {
				return reject("not_authorised", "Only source host may record snapshot");
			}
			return accept(
				{
					...state,
					row: {
						...row,
						migration: {
							...migration,
							teleportPhase: "M3_Snapshot",
							snapshotDigest: op.snapshotDigest,
						},
					},
				},
				[],
			);
		}
		case "Transfer": {
			if (
				migration.phase !== "intent" ||
				(migration.teleportPhase !== "M3_Snapshot" && migration.teleportPhase !== "M4_Transfer") ||
				migration.snapshotDigest === undefined
			) {
				return reject("wrong_state", "Transfer requires recorded M3_Snapshot digest");
			}
			const isSource = hasHostAuthority(op.caller, row.hostId, state.dependent);
			const isDest =
				migration.destinationHostId !== null &&
				hasHostAuthority(op.caller, migration.destinationHostId, state.targetDependent);
			if (!isSource && !isDest && op.caller.kind !== "device") {
				return reject("not_authorised", "Caller is not authorized to record transfer progress");
			}
			if (migration.snapshotDigest !== op.snapshotDigest) {
				return reject("manifest_mismatch", "Transfer digest diverges from snapshot digest");
			}
			if (migration.transferBytes !== undefined && op.bytesTransferred < migration.transferBytes) {
				return reject("invalid", "Transfer progress must be monotonically non-decreasing");
			}
			return accept(
				{
					...state,
					row: {
						...row,
						migration: {
							...migration,
							teleportPhase: "M4_Transfer",
							snapshotDigest: op.snapshotDigest,
							transferRoute: op.route,
							transferBytes: op.bytesTransferred,
							...(op.blobKey !== undefined ? { blobKey: op.blobKey } : {}),
						},
					},
				},
				[],
			);
		}
		case "Verify": {
			if (
				migration.phase !== "intent" ||
				migration.destinationHostId === null ||
				migration.teleportPhase !== "M4_Transfer" ||
				migration.snapshotDigest === undefined ||
				migration.transferRoute === undefined
			) {
				return reject(
					"wrong_state",
					"Verify requires recorded M3_Snapshot and M4_Transfer prior to M5_Verify",
				);
			}
			if (!hasHostAuthority(op.caller, migration.destinationHostId, state.targetDependent)) {
				return reject("not_authorised", "Only destination host may submit verification proof");
			}
			if (migration.snapshotDigest !== op.snapshotDigest) {
				return reject("manifest_mismatch", "Verified digest does not match source snapshot");
			}
			const verified: MigrationProgress = {
				phase: "verified",
				teleportPhase: "M5_Verify",
				migId: migration.migId,
				destinationHostId: migration.destinationHostId,
				deadlineMs: migration.deadlineMs,
				commandPolicy: migration.commandPolicy,
				...(migration.quiescedWatermark !== undefined
					? { quiescedWatermark: migration.quiescedWatermark }
					: {}),
				...(migration.carryDigest !== undefined ? { carryDigest: migration.carryDigest } : {}),
				snapshotDigest: op.snapshotDigest,
				transferRoute: migration.transferRoute,
				...(migration.transferBytes !== undefined
					? { transferBytes: migration.transferBytes }
					: {}),
				...(op.blobKey !== undefined
					? { blobKey: op.blobKey }
					: migration.blobKey !== undefined
						? { blobKey: migration.blobKey }
						: {}),
				verifiedByHostId: migration.destinationHostId,
				verifiedAtMs: op.nowMs,
			};
			return accept({ ...state, row: { ...row, migration: verified } }, []);
		}
		case "MarkReleasing": {
			if (!hasHostAuthority(op.caller, row.hostId, state.dependent)) {
				return reject("not_authorised", "Only source host may commit release barrier");
			}
			if (migration.phase === "releasing") {
				if (migration.snapshotDigest !== op.snapshotDigest) {
					return reject("manifest_mismatch", "Release digest does not match active release");
				}
				return accept(state, []);
			}
			if (migration.destinationHostId !== null) {
				if (migration.phase !== "verified") {
					return reject(
						"wrong_state",
						"Source release barrier requires verified destination proof",
					);
				}
				if (migration.snapshotDigest !== op.snapshotDigest) {
					return reject(
						"manifest_mismatch",
						"Release snapshot digest does not match verified digest",
					);
				}
			} else if (
				migration.snapshotDigest === undefined ||
				migration.snapshotDigest !== op.snapshotDigest
			) {
				return reject("manifest_mismatch", "Release snapshot digest does not match snapshot");
			}
			const releasing: MigrationProgress = {
				phase: "releasing",
				teleportPhase: "M6_HandOver",
				migId: migration.migId,
				destinationHostId: migration.destinationHostId,
				deadlineMs: migration.deadlineMs,
				commandPolicy: migration.commandPolicy,
				...(migration.quiescedWatermark !== undefined
					? { quiescedWatermark: migration.quiescedWatermark }
					: {}),
				...(migration.carryDigest !== undefined ? { carryDigest: migration.carryDigest } : {}),
				snapshotDigest: op.snapshotDigest,
				...(migration.transferRoute !== undefined
					? { transferRoute: migration.transferRoute }
					: {}),
				...(migration.transferBytes !== undefined
					? { transferBytes: migration.transferBytes }
					: {}),
				...(migration.blobKey !== undefined ? { blobKey: migration.blobKey } : {}),
				...(migration.phase === "verified" ? { verifiedByHostId: migration.verifiedByHostId } : {}),
				releasedAtMs: op.nowMs,
			};
			return accept({ ...state, row: { ...row, migration: releasing } }, []);
		}
		case "Commit": {
			if (!hasHostAuthority(op.caller, row.hostId, state.dependent)) {
				return reject("not_authorised", "Only authoritative source host may commit handover");
			}
			if (row.epoch >= MAX_EPOCH) return reject("fenced", "Epoch ceiling reached");
			// invariant(AD-21 M6): durable source release barrier must precede handover so source cannot remain writable when destination receives authority.
			if (migration.phase !== "releasing") {
				return reject(
					"wrong_state",
					"Commit requires durable source release barrier before transferring ownership",
				);
			}
			if (op.snapshotDigest !== migration.snapshotDigest) {
				return reject("manifest_mismatch", "Commit snapshot digest does not match released digest");
			}
			if (migration.destinationHostId === null) {
				return commitToStored(state, row, op);
			}
			if (op.verifiedByHostId !== migration.destinationHostId) {
				return reject("not_authorised", "Verifier host does not match destination host");
			}
			return commitToDestination(
				state,
				row,
				migration.destinationHostId,
				migration.migId,
				op.snapshotDigest,
				op.blobKey ?? migration.blobKey,
			);
		}
		case "Cancel": {
			if (
				op.caller.kind !== "device" &&
				!hasHostAuthority(op.caller, row.hostId, state.dependent)
			) {
				return reject("not_authorised", "Caller is not authorized to cancel migration");
			}
			return cancelMigratingToSource(state, row, op.nowMs);
		}
		case "Deadline": {
			if (op.caller.kind !== "timer") {
				return reject("not_authorised", "Only timer authority may deliver deadlines");
			}
			if (op.stage === "second") {
				if (migration.phase !== "verified" || migration.secondDeadlineMs === undefined) {
					return reject("wrong_state", "Second deadline requires verified migration with followup");
				}
				if (op.nowMs < migration.secondDeadlineMs) {
					return reject("early_deadline", "Second deadline has not elapsed");
				}
				if (migration.overdue) {
					return accept(state, []);
				}
				return accept({ ...state, row: { ...row, migration: { ...migration, overdue: true } } }, [
					{
						_tag: "NotifyOwner",
						accountId: row.accountId,
						threadId: row.threadId,
						migId: migration.migId,
						reason: "verified_deadline",
					},
				]);
			}
			if (op.nowMs < migration.deadlineMs) {
				return reject("early_deadline", "First deadline has not elapsed");
			}
			if (migration.phase === "intent") {
				return cancelMigratingToSource(state, row, op.nowMs);
			}
			if (migration.phase === "releasing") {
				return accept(state, []);
			}
			if (migration.secondDeadlineMs !== undefined) {
				return reject("wrong_state", "First deadline already processed for verified migration");
			}
			const secondDeadlineMs = op.nowMs + ARBITER_FOLLOWUP_DEADLINE_MS;
			if (!Number.isSafeInteger(secondDeadlineMs)) {
				return reject("invalid", "Second deadline overflow");
			}
			// invariant(AD-21 M6): silence after verification never transfers ownership; query source and schedule the 24-hour followup.
			return accept({ ...state, row: { ...row, migration: { ...migration, secondDeadlineMs } } }, [
				{
					_tag: "AskSourceStatus",
					accountId: row.accountId,
					threadId: row.threadId,
					migId: migration.migId,
					expectedEpoch: row.epoch,
					sourceHostId: row.hostId,
				},
				{
					_tag: "ScheduleDeadline",
					accountId: row.accountId,
					threadId: row.threadId,
					migId: migration.migId,
					expectedEpoch: row.epoch,
					stage: "second",
					dueAtMs: secondDeadlineMs,
				},
			]);
		}
		case "SourceStatus": {
			if (!hasHostAuthority(op.caller, row.hostId, state.dependent)) {
				return reject("not_authorised", "Only source host may attest release status");
			}
			if (migration.phase === "releasing") {
				return op.released
					? accept(state, [])
					: reject("release_committed", "Cannot retract already committed release");
			}
			if (migration.phase !== "verified" || migration.secondDeadlineMs === undefined) {
				return reject("wrong_state", "Source status probe is not active");
			}
			if (!op.released) {
				return cancelMigratingToSource(state, row, op.nowMs);
			}
			const releasing: MigrationProgress = {
				phase: "releasing",
				teleportPhase: "M6_HandOver",
				migId: migration.migId,
				destinationHostId: migration.destinationHostId,
				deadlineMs: migration.deadlineMs,
				commandPolicy: migration.commandPolicy,
				...(migration.quiescedWatermark !== undefined
					? { quiescedWatermark: migration.quiescedWatermark }
					: {}),
				...(migration.carryDigest !== undefined ? { carryDigest: migration.carryDigest } : {}),
				snapshotDigest: migration.snapshotDigest,
				...(migration.transferRoute !== undefined
					? { transferRoute: migration.transferRoute }
					: {}),
				...(migration.transferBytes !== undefined
					? { transferBytes: migration.transferBytes }
					: {}),
				...(migration.blobKey !== undefined ? { blobKey: migration.blobKey } : {}),
				verifiedByHostId: migration.verifiedByHostId,
				releasedAtMs: op.nowMs,
			};
			return accept({ ...state, row: { ...row, migration: releasing } }, []);
		}
	}
}

export function applyArbiterOp(state: ArbiterState, op: ArbiterOp): ArbiterTransitionResult {
	const key = arbiterOpReceiptKey(op);
	const fingerprint = arbiterOpFingerprint(op);
	const existing = state.receipts[key];
	if (existing !== undefined) {
		if (existing.fingerprint === fingerprint) {
			return { _tag: "Replayed", state, receipt: existing };
		}
		return {
			_tag: "Rejected",
			state,
			code: "conflict",
			message: "Receipt key already applied with a different operation fingerprint",
		};
	}

	const decision = evaluateTransition(state, op, key);
	if (!decision.ok) {
		return { _tag: "Rejected", state, code: decision.code, message: decision.message };
	}
	if (decision.replayed === true) {
		return { _tag: "Replayed", state, receipt: decision.receipt };
	}

	const receipt: ArbiterReceipt = { key, fingerprint, appliedAtMs: op.nowMs };
	const nextState: ArbiterState = {
		...decision.state,
		receipts: { ...decision.state.receipts, [key]: receipt },
	};
	return { _tag: "Applied", state: nextState, previous: state, effects: decision.effects, receipt };
}

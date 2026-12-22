import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import { Base64Url64, Sha256Hex } from "./fields.ts";

export const RELEASE_MANIFEST_DOMAIN = "hudson/release-manifest/v1";
export const UPDATE_FEED_DOMAIN = "hudson/update-feed/v1";
export const RELEASE_ADVISORY_DOMAIN = "hudson/release-advisory/v1";

export const RELEASE_TARGETS = [
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
	"windows-x64",
] as const;
export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];
const ReleaseTargetSchema = Schema.Literals(RELEASE_TARGETS);

export const RELEASE_CHANNELS = ["stable", "beta", "nightly"] as const;
export type StandardReleaseChannel = (typeof RELEASE_CHANNELS)[number];

export const TRIAL_PHASES = [
	"staged",
	"stopping",
	"trial",
	"prepared",
	"committed",
	"rolled_back",
] as const;
export type TrialPhase = (typeof TRIAL_PHASES)[number];
const TrialPhaseSchema = Schema.Literals(TRIAL_PHASES);

export const UPDATE_OUTCOMES = [
	"applied",
	"rolled_back",
	"verify_failed",
	"download_failed",
	"unknown",
] as const;
const UpdateOutcomeSchema = Schema.Literals(UPDATE_OUTCOMES);

export const SERVICE_MANAGERS = [
	"launchd",
	"systemd",
	"detached",
	"foreground",
	"container",
] as const;
const ServiceManagerSchema = Schema.Literals(SERVICE_MANAGERS);

export const MAC_MODES = ["gui", "background", "system"] as const;
export type MacMode = (typeof MAC_MODES)[number];
const MacModeSchema = Schema.Literals(MAC_MODES);

export const DESKTOP_FEED_PLATFORMS = ["mac", "linux", "linux-arm64", "win"] as const;
export type DesktopFeedPlatform = (typeof DESKTOP_FEED_PLATFORMS)[number];

interface ParsedSemVer {
	readonly major: number;
	readonly minor: number;
	readonly patch: number;
	readonly prerelease: readonly (string | number)[];
	readonly build: string | undefined;
}

const SEMVER_RE =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

export function parseSemVer(raw: string): ParsedSemVer | undefined {
	const match = SEMVER_RE.exec(raw);
	if (!match) return undefined;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	if (
		!Number.isSafeInteger(major) ||
		!Number.isSafeInteger(minor) ||
		!Number.isSafeInteger(patch)
	) {
		return undefined;
	}
	const prerelease: (string | number)[] = [];
	if (match[4] !== undefined) {
		for (const part of match[4].split(".")) {
			if (/^\d+$/u.test(part)) {
				if (part.length > 1 && part.startsWith("0")) return undefined;
				const numeric = Number(part);
				if (!Number.isSafeInteger(numeric)) return undefined;
				prerelease.push(numeric);
			} else {
				prerelease.push(part);
			}
		}
	}
	return { major, minor, patch, prerelease, build: match[5] };
}

export function compareSemVer(a: string, b: string): number {
	const pa = parseSemVer(a);
	const pb = parseSemVer(b);
	if (!pa || !pb) throw new RangeError(`Invalid semantic version comparison: ${a} vs ${b}`);
	if (pa.major !== pb.major) return pa.major - pb.major;
	if (pa.minor !== pb.minor) return pa.minor - pb.minor;
	if (pa.patch !== pb.patch) return pa.patch - pb.patch;
	if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
	if (pa.prerelease.length === 0) return 1;
	if (pb.prerelease.length === 0) return -1;
	const len = Math.max(pa.prerelease.length, pb.prerelease.length);
	for (let i = 0; i < len; i++) {
		const left = pa.prerelease[i];
		const right = pb.prerelease[i];
		if (left === undefined) return -1;
		if (right === undefined) return 1;
		if (left === right) continue;
		if (typeof left === "number" && typeof right === "number") return left - right;
		if (typeof left === "number") return -1;
		if (typeof right === "number") return 1;
		return left < right ? -1 : 1;
	}
	return 0;
}

function precedesSemVer(a: string, b: string): boolean {
	return compareSemVer(a, b) < 0;
}

export const SemVerSchema = Schema.String.check(
	Schema.makeFilter((value) => parseSemVer(value) !== undefined),
);
const Sha256HexSchema = Sha256Hex;
export const Ed25519Base64SignatureSchema = Schema.String.check(
	Schema.isPattern(/^[A-Za-z0-9+/]{85}[AQgw]==$/u),
);
const Ed25519Base64UrlSignatureSchema = Base64Url64;
export const ChannelNameSchema = Schema.String.check(
	Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u),
);
const UrlStringSchema = Schema.String.check(
	Schema.makeFilter((value) => {
		try {
			const parsed = new URL(value);
			return parsed.protocol === "https:" || parsed.protocol === "http:";
		} catch {
			return false;
		}
	}),
);
const InstantSchema = Schema.Union([
	Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	Schema.String.check(
		Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)) && value.includes("T")),
	),
]);
const TimestampMsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const ReleaseArtifactSchema = Schema.Struct({
	target: ReleaseTargetSchema,
	url: UrlStringSchema,
	sha256: Sha256HexSchema,
	bytes: PositiveInt,
});
export type ReleaseArtifact = typeof ReleaseArtifactSchema.Type;

const ReleaseImageDigestSchema = Schema.Struct({
	arch: Schema.NonEmptyString,
	digest: Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u)),
});

export const ReleaseManifestSchema = Schema.StructWithRest(
	Schema.Struct({
		version: SemVerSchema,
		channel: ChannelNameSchema,
		minFrom: SemVerSchema,
		securityFix: Schema.optionalKey(Schema.Boolean),
		releasedAt: InstantSchema,
		baseDigest: Schema.optionalKey(Sha256HexSchema),
		artefacts: Schema.NonEmptyArray(ReleaseArtifactSchema).check(
			Schema.makeFilter((items) => new Set(items.map((item) => item.target)).size === items.length),
		),
		images: Schema.optionalKey(Schema.Array(ReleaseImageDigestSchema)),
		notes: Schema.String,
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
export type ReleaseManifest = typeof ReleaseManifestSchema.Type;

export const SignedReleaseManifestEnvelopeSchema = Schema.Struct({
	domain: Schema.Literal(RELEASE_MANIFEST_DOMAIN),
	manifest: ReleaseManifestSchema,
	signature: Schema.Union([Ed25519Base64SignatureSchema, Ed25519Base64UrlSignatureSchema]),
	keyId: Schema.optionalKey(Schema.NonEmptyString),
});
export type SignedReleaseManifestEnvelope = typeof SignedReleaseManifestEnvelopeSchema.Type;

const CohortRolloutSchema = Schema.Struct({
	percent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
	startedAt: InstantSchema,
});

export const ReleaseFeedSchema = Schema.StructWithRest(
	Schema.Struct({
		channel: ChannelNameSchema,
		current: UrlStringSchema,
		previous: Schema.NullOr(UrlStringSchema),
		minimumVersion: Schema.optionalKey(SemVerSchema),
		rollout: CohortRolloutSchema,
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
export type ReleaseFeed = typeof ReleaseFeedSchema.Type;

export const AppsUpdateHostFeedEnvelopeSchema = Schema.Struct({
	feed: ReleaseFeedSchema,
	signature: Ed25519Base64SignatureSchema,
});

const ReleaseAdvisorySchema = Schema.Struct({
	kind: Schema.Literals(["package", "skill", "mcp"]),
	name: Schema.String.check(Schema.isPattern(/^[^\p{C}\p{Zl}\p{Zp}]{1,256}$/u)),
	version: Schema.optionalKey(
		Schema.String.check(Schema.isPattern(/^[A-Za-z0-9@._/+:-]{1,256}$/u)),
	),
}).check(Schema.makeFilter(({ kind, version }) => kind !== "package" || version !== undefined));
export type ReleaseAdvisory = typeof ReleaseAdvisorySchema.Type;

export const ReleaseAdvisoryFeedSchema = Schema.Struct({
	advisories: Schema.Array(ReleaseAdvisorySchema),
	issuedAt: Schema.optionalKey(InstantSchema),
	expiresAt: Schema.optionalKey(InstantSchema),
	sequence: Schema.optionalKey(TimestampMsSchema),
});
export type ReleaseAdvisoryFeed = typeof ReleaseAdvisoryFeedSchema.Type;

export const AuditUpdateAttemptSchema = Schema.Struct({
	id: Schema.NonEmptyString,
	targetVersion: SemVerSchema,
	fromVersion: Schema.optionalKey(SemVerSchema),
	outcome: Schema.optionalKey(UpdateOutcomeSchema),
});
export type AuditUpdateAttempt = typeof AuditUpdateAttemptSchema.Type;

const TrialResultSchema = Schema.StructWithRest(
	Schema.Struct({
		status: Schema.NonEmptyString.check(Schema.makeFilter((value) => value.trim().length > 0)),
		reason: Schema.optionalKey(Schema.String),
		stderrTail: Schema.String,
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);

export const TrialJournalEntrySchema = Schema.StructWithRest(
	Schema.Struct({
		trialId: Schema.NonEmptyString,
		fromVersion: SemVerSchema,
		toVersion: SemVerSchema,
		phase: TrialPhaseSchema,
		requestedBy: Schema.Literals(["client", "cli", "hub", "offline"]),
		startedAtMs: TimestampMsSchema,
		deadlineAtMs: TimestampMsSchema,
		preparedAtMs: Schema.optionalKey(TimestampMsSchema),
		committedAtMs: Schema.optionalKey(TimestampMsSchema),
		rolledBackAtMs: Schema.optionalKey(TimestampMsSchema),
		snapshotName: Schema.NonEmptyString,
		snapshotSha256: Schema.optionalKey(Sha256HexSchema),
		manifestSha256: Sha256HexSchema,
		startOnNextLaunch: Schema.optionalKey(Schema.Literal(true)),
		launcherPid: Schema.optionalKey(Schema.Number),
		launcherBootId: Schema.optionalKey(Schema.String),
		launcherProcessStart: Schema.optionalKey(Schema.String),
		result: Schema.NullOr(TrialResultSchema),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
).check(
	Schema.makeFilter((entry) => {
		if (entry.deadlineAtMs < entry.startedAtMs) return false;
		if (entry.snapshotName !== `host.sqlite.pre-${entry.toVersion}`) return false;
		if (entry.phase === "trial") return entry.snapshotSha256 !== undefined;
		if (entry.phase === "prepared") {
			return entry.snapshotSha256 !== undefined && entry.preparedAtMs !== undefined;
		}
		if (entry.phase === "committed") {
			return (
				entry.snapshotSha256 !== undefined &&
				entry.preparedAtMs !== undefined &&
				entry.committedAtMs !== undefined
			);
		}
		return true;
	}),
);
export type TrialJournalEntry = typeof TrialJournalEntrySchema.Type;

export const LauncherServiceStateSchema = Schema.StructWithRest(
	Schema.Struct({
		schemaVersion: Schema.Literal(1),
		launcherProtocol: Schema.Literal(1),
		channel: ChannelNameSchema,
		activeVersion: SemVerSchema,
		previousVersion: Schema.NullOr(SemVerSchema),
		serviceManager: ServiceManagerSchema,
		macosMode: Schema.NullOr(MacModeSchema),
		unitPath: Schema.NullOr(Schema.String),
		installedBy: Schema.String,
		lingerEnabledByHudson: Schema.Boolean,
		pending: Schema.NullOr(TrialJournalEntrySchema),
		activeCommit: Schema.optionalKey(Schema.NullOr(TrialJournalEntrySchema)),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
export type LauncherServiceState = typeof LauncherServiceStateSchema.Type;

const RELEASE_ERROR_CODES = [
	"invalid_manifest",
	"invalid_signature",
	"channel_mismatch",
	"target_missing",
	"min_from_violation",
	"illegal_trial_transition",
	"trial_id_mismatch",
	"trial_expired",
	"snapshot_missing",
	"invalid_key",
] as const;
type ReleaseErrorCode = (typeof RELEASE_ERROR_CODES)[number];

export class ReleaseError extends Data.TaggedError("ReleaseError")<{
	readonly code: ReleaseErrorCode;
	readonly message: string;
}> {}

type TrialEvent =
	| { readonly _tag: "BeginStopping"; readonly trialId: string; readonly nowMs: number }
	| {
			readonly _tag: "StartTrial";
			readonly trialId: string;
			readonly snapshotSha256: string;
			readonly nowMs: number;
	  }
	| { readonly _tag: "MarkPrepared"; readonly trialId: string; readonly nowMs: number }
	| { readonly _tag: "Commit"; readonly trialId: string; readonly nowMs: number }
	| {
			readonly _tag: "Rollback";
			readonly trialId: string;
			readonly status: string;
			readonly reason?: string;
			readonly stderrTail: string;
			readonly nowMs: number;
	  };

type TrialTransitionResult =
	| { readonly _tag: "Applied"; readonly entry: TrialJournalEntry }
	| { readonly _tag: "Rejected"; readonly code: ReleaseErrorCode; readonly message: string };

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

function isValidSha256Hex(value: string | undefined): value is string {
	return typeof value === "string" && SHA256_HEX_RE.test(value);
}

export function transitionTrialJournal(
	entry: TrialJournalEntry,
	event: TrialEvent,
): TrialTransitionResult {
	if (event.trialId !== entry.trialId) {
		return {
			_tag: "Rejected",
			code: "trial_id_mismatch",
			message: `Expected trial ${entry.trialId}, received ${event.trialId}`,
		};
	}
	if (!Number.isSafeInteger(event.nowMs) || event.nowMs < 0) {
		return {
			_tag: "Rejected",
			code: "illegal_trial_transition",
			message: `Invalid trial timestamp ${String(event.nowMs)}`,
		};
	}

	switch (event._tag) {
		case "BeginStopping": {
			if (entry.phase !== "staged") {
				return {
					_tag: "Rejected",
					code: "illegal_trial_transition",
					message: `Cannot transition from ${entry.phase} to stopping`,
				};
			}
			return { _tag: "Applied", entry: { ...entry, phase: "stopping" } };
		}
		case "StartTrial": {
			if (entry.phase !== "stopping") {
				return {
					_tag: "Rejected",
					code: "illegal_trial_transition",
					message: `Cannot transition from ${entry.phase} to trial`,
				};
			}
			if (!isValidSha256Hex(event.snapshotSha256)) {
				return {
					_tag: "Rejected",
					code: "snapshot_missing",
					message:
						"StartTrial requires a valid 64-character lowercase hex pretrial snapshot SHA-256",
				};
			}
			return {
				_tag: "Applied",
				entry: { ...entry, phase: "trial", snapshotSha256: event.snapshotSha256 },
			};
		}
		case "MarkPrepared": {
			if (entry.phase !== "trial") {
				return {
					_tag: "Rejected",
					code: "illegal_trial_transition",
					message: `Cannot transition from ${entry.phase} to prepared`,
				};
			}
			if (!isValidSha256Hex(entry.snapshotSha256)) {
				return {
					_tag: "Rejected",
					code: "snapshot_missing",
					message: "Trial preparation requires a recorded pretrial host.sqlite snapshot digest",
				};
			}
			if (event.nowMs > entry.deadlineAtMs) {
				return {
					_tag: "Rejected",
					code: "trial_expired",
					message: "Trial deadline elapsed before candidate reported prepared",
				};
			}
			return { _tag: "Applied", entry: { ...entry, phase: "prepared", preparedAtMs: event.nowMs } };
		}
		case "Commit": {
			// invariant(R20/UJ-21): launcher commits a trial only after the candidate reports prepared with admission still closed and a durable pretrial snapshot digest recorded.
			if (entry.phase !== "prepared" || entry.preparedAtMs === undefined) {
				return {
					_tag: "Rejected",
					code: "illegal_trial_transition",
					message: `Cannot commit trial from phase ${entry.phase}; candidate must report prepared first`,
				};
			}
			if (!isValidSha256Hex(entry.snapshotSha256)) {
				return {
					_tag: "Rejected",
					code: "snapshot_missing",
					message: "Trial commit requires a recorded pretrial host.sqlite snapshot digest",
				};
			}
			if (event.nowMs > entry.deadlineAtMs) {
				return {
					_tag: "Rejected",
					code: "trial_expired",
					message: "Trial deadline elapsed before launcher commit",
				};
			}
			return {
				_tag: "Applied",
				entry: {
					...entry,
					phase: "committed",
					committedAtMs: event.nowMs,
					result: { status: "committed", stderrTail: "" },
				},
			};
		}
		case "Rollback": {
			if (
				entry.phase !== "staged" &&
				entry.phase !== "stopping" &&
				entry.phase !== "trial" &&
				entry.phase !== "prepared"
			) {
				return {
					_tag: "Rejected",
					code: "illegal_trial_transition",
					message: `Cannot roll back trial from terminal phase ${entry.phase}`,
				};
			}
			if (event.status.trim().length === 0) {
				return {
					_tag: "Rejected",
					code: "illegal_trial_transition",
					message: "Trial rollback requires a non-empty status string",
				};
			}
			if (
				(entry.phase === "trial" || entry.phase === "prepared") &&
				!isValidSha256Hex(entry.snapshotSha256)
			) {
				return {
					_tag: "Rejected",
					code: "snapshot_missing",
					message: "Trial rollback requires a recorded pretrial host.sqlite snapshot digest",
				};
			}
			return {
				_tag: "Applied",
				entry: {
					...entry,
					phase: "rolled_back",
					rolledBackAtMs: event.nowMs,
					result: {
						status: event.status,
						...(event.reason !== undefined ? { reason: event.reason } : {}),
						stderrTail: event.stderrTail,
					},
				},
			};
		}
	}
}

export function resolveInstantMs(instant: string | number): number {
	return typeof instant === "number" ? instant : Date.parse(instant);
}

export function selectArtifactForTarget(
	manifest: ReleaseManifest,
	target: ReleaseTarget,
): ReleaseArtifact | undefined {
	return manifest.artefacts.find((artifact) => artifact.target === target);
}

export function isUpgradeAllowedFrom(manifest: ReleaseManifest, fromVersion: string): boolean {
	return !precedesSemVer(fromVersion, manifest.minFrom);
}

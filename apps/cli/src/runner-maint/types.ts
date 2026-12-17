import type { ToolExecutionError } from "@hudson/agent/types";
import { CAPABILITY_NAMES, isLoopbackInferenceEndpoint } from "@hudson/inference/types";
import { StandingMissionSeat } from "@hudson/protocol/executive";
import { ThinkingLevelSchema } from "@hudson/protocol/harness-models";
import {
	HostId,
	InferenceProfileId,
	MigrationId,
	RunnerInstanceId,
	ThreadId,
} from "@hudson/protocol/ids";
import type { DaemonSessionService, RpFaultError } from "@hudson/runner/rp";
import type { PlacementState } from "@hudson/store/errors";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export interface RunnerMaintIo {
	readonly stdin: ReadableStream<Uint8Array> | Uint8Array | string;
	readonly stdout: (line: string) => void;
	readonly stderr: (line: string) => void;
	readonly env?: NodeJS.ProcessEnv;
}

export interface RunnerMaintOptions {
	readonly signal?: AbortSignal;
	readonly version?: string;
}

export const isThreadId = Schema.is(ThreadId);
export const isHostId = Schema.is(HostId);
export const isMigrationId = Schema.is(MigrationId);
export const isRunnerInstanceId = Schema.is(RunnerInstanceId);
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;

const PlacementPatchSchema = Schema.Struct({
	from: Schema.optionalKey(
		Schema.Literals([
			"here",
			"migrating_out",
			"released",
			"moved",
			"active",
			"quiescing",
			"migrating",
			"forked",
		]),
	),
	to: Schema.Literals([
		"here",
		"migrating_out",
		"released",
		"moved",
		"active",
		"quiescing",
		"migrating",
		"forked",
	]),
	migrationId: Schema.optionalKey(Schema.String),
	peerHostId: Schema.optionalKey(Schema.String),
	sha256: Schema.optionalKey(Schema.String),
	deadlineMs: Schema.optionalKey(Schema.Number),
});

const ThreadPatchSchema = Schema.Struct({
	title: Schema.optionalKey(Schema.NullOr(Schema.String)),
	titleSource: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(["user", "generated", "owner", "auto", "project"])),
	),
	pinned: Schema.optionalKey(Schema.Boolean),
	pinOrderKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
	lastVisitedMs: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	unread: Schema.optionalKey(Schema.Boolean),
	lifecycle: Schema.optionalKey(
		Schema.Literals(["live", "active", "parked", "archived", "deleted", "erasing", "erased"]),
	),
	accessJson: Schema.optionalKey(Schema.String),
	placement: Schema.optionalKey(PlacementPatchSchema),
});

export const MaintSpawnRecordSchema = Schema.Struct({
	runnerInstanceId: Schema.String,
	hostId: Schema.String,
	threadDir: Schema.String,
	placementEpoch: Schema.Int,
	mode: Schema.optionalKey(Schema.Literals(["maint", "work", "view"])),
	reason: Schema.optionalKey(Schema.String),
	requestId: Schema.optionalKey(Schema.String),
	patch: Schema.optionalKey(ThreadPatchSchema),
	forkCopy: Schema.optionalKey(
		Schema.Struct({
			destDir: Schema.String,
			targetThreadId: Schema.String,
			title: Schema.optionalKey(Schema.String),
		}),
	),
	export: Schema.optionalKey(
		Schema.Struct({
			outputPath: Schema.optionalKey(Schema.String),
			spoolDir: Schema.optionalKey(Schema.String),
			migrationId: Schema.optionalKey(Schema.String),
			peerHostId: Schema.optionalKey(Schema.String),
			streamKeyHex: Schema.optionalKey(Schema.String),
		}),
	),
	importVerify: Schema.optionalKey(
		Schema.Struct({
			containerPath: Schema.optionalKey(Schema.String),
			databasePath: Schema.optionalKey(Schema.String),
			expectedSourceHostId: Schema.optionalKey(Schema.String),
			expectedSourcePlacementEpoch: Schema.optionalKey(Schema.Int),
			expectedSnapshotDigest: Schema.optionalKey(Schema.String),
			streamKeyHex: Schema.optionalKey(Schema.String),
		}),
	),
	inspectCustody: Schema.optionalKey(
		Schema.Struct({
			path: Schema.String,
			sha256: Schema.optionalKey(Schema.String),
			streamKeyHex: Schema.optionalKey(Schema.String),
		}),
	),
	salvage: Schema.optionalKey(
		Schema.Struct({
			spoolParent: Schema.String,
		}),
	),
	ownerExport: Schema.optionalKey(
		Schema.Struct({
			spoolParent: Schema.String,
			exportId: Schema.String,
			format: Schema.Literals(["archive", "jsonl"]),
		}),
	),
	activation: Schema.optionalKey(
		Schema.Struct({
			sourceHostId: Schema.String,
			migrationId: Schema.String,
			activationIntent: Schema.String,
			expectedSnapshotDigest: Schema.String,
			restoredHeadEntryId: Schema.optionalKey(Schema.NullOr(Schema.Int)),
		}),
	),
	setEpoch: Schema.optionalKey(
		Schema.Struct({
			targetEpoch: Schema.optionalKey(Schema.Int),
			reason: Schema.optionalKey(Schema.String),
		}),
	),
});

export type MaintSpawnRecord = Schema.Schema.Type<typeof MaintSpawnRecordSchema>;

export const WorkSpawnFields = Schema.Struct({
	privacyScope: Schema.optionalKey(Schema.String),
	executiveRole: Schema.optionalKey(
		Schema.Literals([
			"ops",
			"mission",
			"staff",
			"assigned_staff",
			"leaf",
			"reviewer",
			"chief",
			"manager",
			"dream",
			"quarantined_reader",
		]),
	),
	remainingDepth: Schema.optionalKey(Schema.Literals([0, 1, 2])),
	standingSeat: Schema.optionalKey(StandingMissionSeat),
	assignmentWritePaths: Schema.optionalKey(Schema.Array(Schema.String)),
	helperShape: Schema.optionalKey(
		Schema.Literals(["explorer", "worker", "reviewer", "verifier", "specialist", "browser"]),
	),
	companion: Schema.optionalKey(Schema.Boolean),
	ownerCopy: Schema.optionalKey(Schema.Boolean),
	writerEpoch: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	inferenceBaseURL: Schema.optionalKey(
		Schema.String.check(Schema.makeFilter(isLoopbackInferenceEndpoint)),
	),
	initialize: Schema.optionalKey(
		Schema.Struct({
			kind: Schema.Literals(["direct", "project", "chief", "errand", "helper"]),
			role: Schema.NonEmptyString,
			title: Schema.String,
			projectId: Schema.NullOr(Schema.String),
			accountId: Schema.NullOr(Schema.String),
			staffId: Schema.NullOr(Schema.String),
		}),
	),
	spawnSecret: Schema.optionalKey(Schema.NonEmptyString),
	socketPath: Schema.optionalKey(Schema.NonEmptyString),
	cwd: Schema.optionalKey(Schema.NonEmptyString),
	model: Schema.optionalKey(Schema.NonEmptyString),
	profileId: Schema.optionalKey(InferenceProfileId),
	replayCassettePath: Schema.optionalKey(Schema.NonEmptyString),
	thinkingLevel: Schema.optionalKey(ThinkingLevelSchema),
	externalBinary: Schema.optionalKey(Schema.NonEmptyString),
	harnessProfileId: Schema.optionalKey(Schema.NonEmptyString),
	agent: Schema.optionalKey(
		Schema.Struct({
			model: Schema.NonEmptyString,
			effort: Schema.optionalKey(ThinkingLevelSchema),
			directory: Schema.NullOr(Schema.NonEmptyString),
			imported: Schema.Boolean,
			scratch: Schema.optionalKey(Schema.NonEmptyString),
		}),
	),
	harness: Schema.optionalKey(Schema.Literals(["native", "codex", "claude", "antigravity"])),
	codemodeEnabled: Schema.optionalKey(Schema.Boolean),
	maxTurns: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	toolsRoute: Schema.optionalKey(
		Schema.Struct({
			socket: Schema.NonEmptyString,
			threadId: Schema.NonEmptyString,
			sandboxId: Schema.NonEmptyString,
			hostRoot: Schema.NonEmptyString,
			guestRoot: Schema.NonEmptyString,
			token: Schema.optionalKey(Schema.NonEmptyString),
		}),
	),
});

export const isAllowed = Schema.is(Schema.Struct({ allowed: Schema.Literal(true) }));
export const Strings = Schema.Array(Schema.String);
export const decodeMount = Schema.decodeUnknownOption(
	Schema.Struct({
		role: Schema.String,
		names: Strings,
		generation: Schema.Int,
		watermark: Schema.Int,
		turnHeld: Schema.Boolean,
	}),
);
export const decodeCatalogue = Schema.decodeUnknownOption(
	Schema.Struct({
		capabilities: Schema.Record(
			Schema.Literals(CAPABILITY_NAMES),
			Schema.Literals(["yes", "no", "try", "hold"]),
		),
	}),
);
export const ConnectorRecords = Schema.Array(
	Schema.Struct({ title: Schema.String, attributes: Schema.Record(Schema.String, Schema.Unknown) }),
);
export const DENIED_MOUNT = {
	names: [] as readonly string[],
	generation: 0,
	watermark: Number.MAX_SAFE_INTEGER,
	turnHeld: true,
};
export const ASSIGNED_ROLES = ["mission", "assigned_staff", "leaf", "reviewer"];
export const MOUNTED_ROLES = ["chief", "manager", "ops", "dream", "staff", ...ASSIGNED_ROLES];
export const KEYED_EFFECT_TOOLS = [
	"spawn_agent",
	"await",
	"send_input",
	"close_agent",
	"mission_settle",
	"work_review",
	"mission_artifact_publish",
];
export const SENDER_KINDS: Partial<Record<string, "channel" | "timer" | "agent">> = {
	channel: "channel",
	scheduler: "timer",
	thread: "agent",
};

export type MountValue = typeof DENIED_MOUNT;

export interface MountFence {
	readonly turnId: number;
	readonly phase: string;
	readonly taskUpdatedMs: number;
	readonly abortRequested: number;
	readonly writerEpoch: number;
	readonly placementEpoch: number;
	readonly placementState: PlacementState;
	readonly prefixEpoch: number;
	readonly submissionId: number;
	readonly latestSubmissionId: number;
	readonly submissionGeneration: number | null;
}

export interface MountCacheState {
	readonly entry?: {
		readonly mount: MountValue;
		readonly invalidationEpoch: number;
		readonly fence: MountFence;
	};
}

export interface WorkRuntimeState {
	hostedConversation?: string | undefined;
	session: DaemonSessionService | undefined;
	unloading: boolean;
	running: boolean;
}

export interface WorkErrorHelpers {
	readonly deny: (
		toolName: string,
		message: string,
		code?: "denied" | "failed",
	) => ToolExecutionError;
	readonly forbidden: (message: string) => RpFaultError;
	readonly invalidParams: (message: string) => RpFaultError;
}

export type WorkAllowedFn = (
	method: string,
	params: Record<string, unknown>,
) => Effect.Effect<boolean>;

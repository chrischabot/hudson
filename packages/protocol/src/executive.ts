import * as Schema from "effect/Schema";
import { AgentHold, AgentRef, AssignmentStage, MissionReview, TeamRequest } from "./agents.ts";
import { Domain, Field, Sha256Digest } from "./executive-connectors.ts";
import { ModelSelectionRequestSchema } from "./harness-models.ts";
import {
	AccountId,
	DecisionId,
	EntryId,
	HostId,
	NonNegativeInt,
	PositiveInt,
	ProjectId,
	RequestId,
	StaffId,
	ThreadId,
	Ulid,
} from "./ids.ts";

export const WORK_PROOF_OPERATIONS: ReadonlySet<string> = new Set([
	"work_create",
	"work_assign",
	"work_usage",
	"work_evidence",
	"work_review_assign",
	"work_review",
	"work_close",
	"work_owner_accept",
]);
export const MISSION_PEER_MAX_BYTES = 131072;
export const ARTIFACT_PART_BYTES = 60 * 1024;
export const ARTIFACT_PARTS = 18;
export const MISSION_SETTLEMENT_MAX_BYTES = MISSION_PEER_MAX_BYTES / 2;
const Audience = Schema.Array(Field).check(Schema.isMinLength(1), Schema.isMaxLength(64));
const Lines = Schema.Array(Field).check(Schema.isMaxLength(12));
export const OwnerSubmissionRef = Schema.Struct({
	threadId: ThreadId,
	entryId: EntryId,
	submissionDigest: Sha256Digest,
});
export const ExecutiveDispatchTerms = Schema.Struct({
	brief: Field,
	targetHostId: HostId,
	audience: Audience,
	team: Schema.optionalKey(TeamRequest),
	when: Schema.optionalKey(
		Schema.Struct({
			missionId: Ulid,
			projectId: Schema.optionalKey(Schema.Union([ProjectId, AccountId])),
			question: Field,
		}),
	),
	...ModelSelectionRequestSchema.fields,
});
export const SourceSpan = Schema.Struct({
	sourceHome: Field,
	threadId: ThreadId,
	entryId: EntryId,
	entryDigest: Sha256Digest,
	start: NonNegativeInt,
	end: PositiveInt,
});
export const PromptSourceBatch = Schema.Array(SourceSpan).check(Schema.isMaxLength(64));
export const PromptSourceMask = Schema.Struct({
	epoch: NonNegativeInt,
	activatedMs: NonNegativeInt,
	blocked: Schema.Array(NonNegativeInt).check(Schema.isMaxLength(64)),
});
const MissionMemberReceipt = Schema.Struct({
	requestId: RequestId,
	missionId: Ulid,
	generation: PositiveInt,
	barrierId: Ulid,
	childThreadId: ThreadId,
	childRunId: Field,
	childEpoch: NonNegativeInt,
	outcome: Schema.Literals(["succeeded", "failed", "cancelled", "timed_out"]),
	evidenceDigest: Sha256Digest,
	summary: Schema.optionalKey(Field),
	refusal: Schema.optionalKey(Schema.Literal("model_not_found")),
});
export const MissionOutcomeEvidence = Schema.Struct({
	generation: PositiveInt,
	run: Field,
	outcome: Schema.Literals(["succeeded", "failed", "cancelled", "timed_out", "superseded"]),
	evidenceDigest: Schema.NullOr(Sha256Digest),
	refusal: Schema.optionalKey(Schema.Literal("model_not_found")),
});
const ChangeResult = Schema.Struct({
	number: PositiveInt,
	outcome: Schema.Literals(["applied", "skipped", "blocked", "failed"]),
	detail: Field,
});
export const MissionSettlementFields = Schema.Struct({
	outcome: Schema.Literals(["succeeded", "failed", "cancelled", "partial"]),
	outcome_summary: Field,
	member_outcomes: Schema.optionalKey(
		Schema.Array(MissionOutcomeEvidence).check(Schema.isMaxLength(64)),
	),
	changes: Schema.optionalKey(Schema.Array(ChangeResult).check(Schema.isMaxLength(24))),
	metrics_delta: Lines,
	goal_progress: Lines,
	risks_and_stalls: Lines,
	decisions_needed: Schema.Array(DecisionId).check(Schema.isMaxLength(8)),
	strategic_fact_candidates: Schema.Array(
		Schema.Struct({
			candidateId: Ulid,
			source_spans: Schema.Array(SourceSpan).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
			audience: Audience,
		}),
	).check(Schema.isMaxLength(12)),
	artifact_refs: Schema.Array(Sha256Digest).check(Schema.isMaxLength(16)),
});
export const MissionBriefingPacket = Schema.Struct({
	missionId: Ulid,
	generation: PositiveInt,
	audience: Audience,
	...MissionSettlementFields.fields,
});
const BrandedMissionBriefingPacket = MissionBriefingPacket.pipe(
	Schema.brand("MissionBriefingPacket"),
);

export const decodeMissionBriefingPacketStrict = Schema.decodeUnknownSync(
	BrandedMissionBriefingPacket,
	{ onExcessProperty: "error" },
);
const MissionRef = {
	missionId: Ulid,
	generation: PositiveInt,
	actorRunId: Schema.optionalKey(Field),
};
const BarrierRef = { ...MissionRef, barrierId: Ulid };
export const StandingMissionSeat = Schema.Struct({
	id: StaffId,
	generation: PositiveInt,
	threadId: ThreadId,
	hostId: HostId,
	epoch: PositiveInt,
});
export const WorkerContract = Schema.Struct({
	targetHostId: HostId,
	childThreadId: ThreadId,
	childRunId: Field,
	epoch: NonNegativeInt,
	role: Schema.Literals(["staff", "leaf", "reviewer"]),
	message: Field,
	read_domains: Schema.optionalKey(Schema.Array(Domain).check(Schema.isMaxLength(15))),
	write_paths: Schema.Array(Field).check(Schema.isMaxLength(64)),
	standingSeat: Schema.optionalKey(StandingMissionSeat),
	stage: Schema.optionalKey(AssignmentStage),
	slot: Schema.optionalKey(PositiveInt),
	inputs: Schema.optionalKey(Schema.Array(Sha256Digest).check(Schema.isMaxLength(16))),
	agent: Schema.optionalKey(AgentRef),
	waiting: Schema.optionalKey(AgentHold),
	remainingDepth: NonNegativeInt.check(Schema.isLessThanOrEqualTo(1)),
	...ModelSelectionRequestSchema.fields,
});
export type WorkerContract = typeof WorkerContract.Type;
export const MissionCommand = Schema.Union([
	Schema.Struct({
		op: Schema.Literal("mission_dispatch"),
		missionId: Ulid,
		opsThreadId: ThreadId,
		missionThreadId: ThreadId,
		causeKey: Field,
		...ExecutiveDispatchTerms.fields,
	}),
	Schema.Struct({
		op: Schema.Literal("spawn_agent"),
		...BarrierRef,
		parentTaskId: PositiveInt,
		deadlineMs: NonNegativeInt,
		contract: WorkerContract,
	}),
	Schema.Struct({
		op: Schema.Literal("await"),
		...BarrierRef,
		parentTaskId: PositiveInt,
		deadlineMs: NonNegativeInt,
		mode: Schema.Literals(["wait_all", "wait_any", "wait_n", "sleep"]),
		members: Schema.Array(ThreadId).check(Schema.isMaxLength(64)),
		adoptOutstanding: Schema.optionalKey(Schema.Boolean),
		n: Schema.optionalKey(PositiveInt),
	}),
	Schema.Struct({
		op: Schema.Literal("mission_prepare_settlement"),
		...MissionRef,
		packet: MissionSettlementFields,
	}),
	Schema.Struct({
		op: Schema.Literal("mission_artifact_publish"),
		...MissionRef,
		name: Field,
		bytes: Schema.String.check(Schema.isMaxLength(Math.ceil(ARTIFACT_PART_BYTES / 3) * 4)),
		part: Schema.optionalKey(
			Schema.Struct({
				digest: Sha256Digest,
				index: NonNegativeInt,
				count: PositiveInt.check(Schema.isLessThanOrEqualTo(ARTIFACT_PARTS)),
			}),
		),
	}),
	Schema.Struct({
		op: Schema.Literal("mission_artifact_read"),
		...MissionRef,
		digest: Sha256Digest,
		part: Schema.optionalKey(NonNegativeInt),
	}),
	Schema.Struct({
		op: Schema.Literal("mission_review"),
		...MissionRef,
		review: MissionReview,
	}),
	Schema.Struct({ op: Schema.Literal("mission_member_result"), ...MissionMemberReceipt.fields }),
	Schema.Struct({
		op: Schema.Literal("mission_timeout"),
		childRunId: Schema.optionalKey(Field),
		...BarrierRef,
	}),
	Schema.Struct({
		op: Schema.Literal("mission_steer"),
		...MissionRef,
		revision: PositiveInt,
		brief: Field,
	}),
	Schema.Struct({ op: Schema.Literal("mission_cancel"), ...MissionRef, revision: PositiveInt }),
	Schema.Struct({
		op: Schema.Literal("send_input"),
		taskId: Schema.optionalKey(PositiveInt),
		...BarrierRef,
		childRunId: Field,
		childThreadId: ThreadId,
		message: Field,
	}),
	Schema.Struct({
		op: Schema.Literal("close_agent"),
		...BarrierRef,
		childRunId: Field,
		childThreadId: ThreadId,
	}),
	Schema.Struct({
		op: Schema.Literal("mission_settle"),
		...MissionRef,
		revision: PositiveInt,
		packet: MissionBriefingPacket,
	}),
]);
export type MissionCommand = typeof MissionCommand.Type;
export const MISSION_OPERATIONS = new Set<string>(
	MissionCommand.members.map((member) => member.fields.op.literal),
);

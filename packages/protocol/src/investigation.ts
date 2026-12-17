import * as Schema from "effect/Schema";
import { Field, Sha256Digest } from "./executive-connectors.ts";
import { HostIdString, ProjectIdString, ThreadIdString, Ulid } from "./ids.ts";

const source = Schema.Literals(["project", "folder"]);
const assignment = Schema.Struct({ source, task: Field });
const team = <S extends Schema.Top>(member: S) =>
	Schema.Array(member).check(Schema.isMinLength(1), Schema.isMaxLength(2));
export const InvestigationStart = Schema.Struct({
	question: Field,
	sources: team(source),
	project: Schema.optionalKey(
		Schema.Struct({
			projectId: ProjectIdString,
			hostId: HostIdString,
			opsThreadId: Schema.optionalKey(ThreadIdString),
		}),
	),
});
export type InvestigationStart = typeof InvestigationStart.Type;
export const InvestigationPlan = Schema.Struct({ assignments: team(assignment) });
const worker = Schema.Struct({ ...assignment.fields, threadId: ThreadIdString });
const finding = Schema.Struct({
	threadId: ThreadIdString,
	summary: Field,
	outcome: Schema.Literals(["succeeded", "failed"]),
});
export const InvestigationReports = Schema.Struct({
	reports: team(Schema.Struct({ ...finding.fields, evidenceDigest: Sha256Digest })),
});
export const InvestigationAnswer = Schema.Struct({ summary: Field });
export const InvestigationDispatch = Schema.Struct({
	phase: Schema.Literal("dispatch"),
	missionId: Ulid,
	threadId: ThreadIdString,
	brief: Field,
});
export const InvestigationLaunch = Schema.Struct({
	phase: Schema.Literal("launch"),
	workers: team(worker),
});
export const InvestigationWake = Schema.Struct({
	phase: Schema.Literal("wake"),
	outcomes: team(finding),
});
export const InvestigationSettlement = Schema.Struct({
	phase: Schema.Literal("settled"),
	missionId: Ulid,
	outcome: Schema.Literals(["succeeded", "partial", "failed"]),
	summary: Field,
	receipts: team(Schema.Struct({ threadId: ThreadIdString, digest: Sha256Digest })),
});
export type InvestigationSettlement = typeof InvestigationSettlement.Type;

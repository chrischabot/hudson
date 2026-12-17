import * as Schema from "effect/Schema";
import { CurrencyCode, Domain } from "./executive-connectors.ts";
import { HostId, InferenceProfileId, PositiveInt, ProjectId, ThreadId } from "./ids.ts";

export const DailyWatchTimes = Schema.Array(
	Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1439 })),
).check(Schema.isMinLength(1), Schema.isMaxLength(24));
export function nextDailyWatchTime(after: number, minutes: readonly number[]) {
	const midnight = Math.floor(after / 86400000) * 86400000;
	return Math.min(
		...minutes.map((minute) => {
			const today = midnight + minute * 60000;
			return today > after ? today : today + 86400000;
		}),
	);
}
export const SetupProposal = Schema.Struct({
	name: Schema.NonEmptyString.check(Schema.isMaxLength(80)),
	watches: Schema.Array(
		Schema.Struct({
			domain: Domain,
			source: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
			intervalMinutes: Schema.NullOr(PositiveInt),
		}),
	).check(Schema.isMaxLength(24)),
});
const ConsentTerm = Schema.NonEmptyString.check(Schema.isMaxLength(160));
const ConsentList = Schema.Array(ConsentTerm).check(Schema.isMinLength(1), Schema.isMaxLength(8));
export const SetupLectureConsent = Schema.Struct({
	merchant: ConsentTerm,
	recipients: ConsentList,
	fields: ConsentList,
	body: ConsentTerm,
	terms: ConsentTerm,
	currency: CurrencyCode,
	limit: PositiveInt.check(Schema.isLessThanOrEqualTo(32)),
	expiresMs: PositiveInt,
});
export const SetupCard = Schema.Struct({
	id: Schema.String,
	projectId: ProjectId,
	accountId: Schema.String,
	issuerScope: Schema.optionalKey(Schema.String),
	watches: Schema.Array(
		Schema.Struct({
			domain: Domain,
			limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })),
			intervalMinutes: PositiveInt,
			timesUtc: Schema.optionalKey(DailyWatchTimes),
			filters: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						attribute: Schema.NonEmptyString,
						test: Schema.Literals(["eq", "gte", "lte"]),
						value: Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
					}),
				).check(Schema.isMaxLength(8)),
			),
		}),
	),
	inspections: Schema.Array(
		Schema.Literals([
			"mission_progress",
			"review_evidence",
			"backup_proof",
			"support_queue",
			"research_sources",
			"account_reconciliation",
		]),
	),
	name: Schema.String,
	goal: Schema.String,
	host: HostId,
	profile: InferenceProfileId,
	roles: Schema.Array(
		Schema.Struct({
			role: Schema.Literals([
				"manager",
				"ops",
				"researcher",
				"support-lead",
				"reviewer",
				"accountant",
				"backend-engineer",
				"designer",
			]),
			thread: ThreadId,
			family: Schema.String,
		}),
	),
	clarifications: Schema.optionalKey(Schema.Array(Schema.String)),
	lectureConsent: Schema.optionalKey(SetupLectureConsent),
	omittedAuthority: Schema.optionalKey(Schema.Array(Schema.String)),
	sweepMinutes: PositiveInt,
	idleMinutes: PositiveInt,
	spendMinor: Schema.Literal(0),
	externalActions: Schema.Literal("owner_approval"),
});
export type SetupCard = typeof SetupCard.Type;
export const Backstage = Schema.Struct({
	page: Schema.optionalKey(Schema.Int),
	hasMore: Schema.optionalKey(Schema.Boolean),
	missions: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			generation: PositiveInt,
			state: Schema.String,
			brief: Schema.String,
			thread: ThreadId,
		}),
	),
	roster: Schema.Array(
		Schema.Struct({
			thread: ThreadId,
			role: Schema.String,
			state: Schema.String,
			title: Schema.optionalKey(Schema.NullOr(Schema.String)),
			charter: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	),
	memory: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			subject: Schema.String,
			text: Schema.String,
			revision: PositiveInt,
			page: Schema.NullOr(Schema.String),
			canUndo: Schema.Int,
		}),
	),
	documents: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				version: Schema.Int,
				text: Schema.String,
				truncated: Schema.Boolean,
				updatedMs: Schema.Int,
			}),
		),
	),
	redactions: Schema.Int,
	pendingMirrors: Schema.Int,
	evidence: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			title: Schema.String,
			thread: Schema.String,
			digest: Schema.String,
		}),
	),
});
export type Backstage = typeof Backstage.Type;
export const InspectorPage = Schema.Struct({
	subjectId: Schema.optionalKey(Schema.String),
	diff: Schema.optionalKey(
		Schema.Struct({ id: Schema.String, before: Schema.String, after: Schema.String }),
	),
	title: Schema.String,
	text: Schema.String,
	next: Schema.NullOr(Schema.Int),
	charOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type InspectorPage = typeof InspectorPage.Type;
export const SetupState = Schema.Struct({
	createdMs: Schema.Int,
	card: SetupCard,
	digest: Schema.String,
	state: Schema.Literals(["preview", "confirmed", "active"]),
});
export type SetupState = typeof SetupState.Type;
export const LogPlacement = Schema.Struct({
	scope: Schema.String,
	thread: ThreadId,
	host: HostId,
	epoch: PositiveInt,
	charOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type LogPlacement = typeof LogPlacement.Type;

export function hostedRoomOrigin(binding: string, zone: string) {
	const url = new URL(zone);
	if (
		!/^[0-9a-f]{64}$/u.test(binding) ||
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		throw new Error("Invalid room zone or binding.");
	url.hostname = `r-${binding.slice(0, 48)}.${url.hostname}`;
	return url.origin;
}

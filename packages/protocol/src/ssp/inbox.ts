import * as Schema from "effect/Schema";
import { AgentHold } from "../agents.ts";
import { DecisionView } from "../decision-view.ts";
import { DisplayedDecision, RoomSeat } from "../decisions-executive.ts";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import {
	AccountIdString,
	HostIdString,
	InteractionIdString,
	ProjectIdString,
	RuleIdString,
	ThreadIdString,
} from "../ids.ts";
import { DevelopmentBody, Picture, PlaceBody } from "../leading.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero, OptionalLimit100 } from "../shapes.ts";
import { SharedReviewId, SharedView } from "../shared-ops.ts";
import { TeamPlan } from "./agents.ts";
import type { SspMethodContract } from "./primitives.ts";
import { ArtifactRef, ReviewJob } from "./review.ts";

const ItemId = NonEmptyText.check(Schema.isMaxLength(256));
const Scope = Schema.Union([AccountIdString, ProjectIdString]);
const RequestId = NonEmptyText.check(Schema.isMaxLength(256));
const LocalDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));

export const InboxTab = Schema.Literals(["needs_you", "in_progress", "closed"]);
export type InboxTab = typeof InboxTab.Type;
export const InboxOrder = Schema.Literals(["ranked", "newest", "oldest"]);
export type InboxOrder = typeof InboxOrder.Type;
export const InboxLevel = Schema.Literals([1, 2, 3, 4]);
export type InboxLevel = typeof InboxLevel.Type;

export const InboxKind = Schema.Literals([
	"question",
	"approval",
	"payment",
	"plan_review",
	"secret",
	"form",
	"decision",
	"failure",
	"mission",
	"work",
	"thread",
	"review",
]);
export type InboxKind = typeof InboxKind.Type;

export const InboxActor = stored({
	kind: Schema.Literals(["agent", "manager", "chief", "orchestrator", "person"]),
	name: NonEmptyText,
	harness: NonEmptyText,
	threadId: Schema.NullOr(ThreadIdString),
});
export type InboxActor = typeof InboxActor.Type;

export const InboxPriority = stored({ level: InboxLevel, reason: NonEmptyText });
export type InboxPriority = typeof InboxPriority.Type;

export const InboxItem = stored({
	itemId: ItemId,
	revision: NonNegInt,
	tab: InboxTab,
	kind: InboxKind,
	actor: InboxActor,
	sources: Schema.Array(NonEmptyText),
	subject: NonEmptyText,
	ask: Schema.String,
	status: Schema.String,
	priority: InboxPriority,
	scope: Schema.NullOr(Scope),
	projectId: Schema.NullOr(ProjectIdString),
	projectName: Schema.NullOr(Schema.String),
	hostId: HostIdString,
	readyAt: NonNegInt,
	updatedAt: NonNegInt,
	deadlineAt: Schema.NullOr(NonNegInt),
	blocks: NonNegInt,
	unseen: Schema.Boolean,
	snoozedUntil: Schema.NullOr(NonNegInt),
	disposition: Schema.NullOr(Schema.String),
});
export type InboxItem = typeof InboxItem.Type;

export const InboxUpdate = stored({
	updateId: ItemId,
	revision: NonNegInt,
	subject: NonEmptyText,
	consequence: Schema.String,
	reason: Schema.Literals(["watch", "exception", "escalation", "requested", "changed"]),
	scope: Schema.NullOr(Scope),
	projectName: Schema.NullOr(Schema.String),
	itemId: Schema.NullOr(ItemId),
	threadId: Schema.NullOr(ThreadIdString),
	source: NonEmptyText,
	occurredAt: Schema.NullOr(NonNegInt),
	receivedAt: NonNegInt,
	unseen: Schema.Boolean,
	muted: Schema.optionalKey(RuleIdString),
});
export type InboxUpdate = typeof InboxUpdate.Type;

export const InboxCoverage = stored({
	complete: Schema.Boolean,
	sources: Schema.Array(
		stored({
			sourceId: NonEmptyText,
			label: NonEmptyText,
			state: Schema.Literals(["current", "unavailable"]),
			asOf: Schema.NullOr(NonNegInt),
			detail: Schema.optionalKey(Schema.String),
		}),
	),
});
export type InboxCoverage = typeof InboxCoverage.Type;

export const InboxFilters = args({
	projects: Schema.optionalKey(
		Schema.Array(Schema.Union([ProjectIdString, Schema.Literal("personal")])).check(
			Schema.isMaxLength(64),
		),
	),
	actors: Schema.optionalKey(Schema.Array(NonEmptyText).check(Schema.isMaxLength(64))),
	harnesses: Schema.optionalKey(Schema.Array(NonEmptyText).check(Schema.isMaxLength(16))),
	kinds: Schema.optionalKey(Schema.Array(InboxKind).check(Schema.isMaxLength(16))),
	levels: Schema.optionalKey(Schema.Array(InboxLevel).check(Schema.isMaxLength(4))),
	unseen: Schema.optionalKey(Schema.Boolean),
	snoozed: Schema.optionalKey(Schema.Boolean),
});
export type InboxFilters = typeof InboxFilters.Type;

const Counts = stored({ needsYou: NonNegInt, inProgress: NonNegInt, closed: NonNegInt });

export const InboxEvidence = stored({
	kind: Schema.Literals(["agreement", "result", "review", "exception", "artifact", "source"]),
	label: NonEmptyText,
	detail: Schema.String,
	state: Schema.Literals(["reported", "observed", "stale", "missing", "failed"]),
	at: Schema.NullOr(NonNegInt),
	source: Schema.NullOr(NonEmptyText),
	digest: Schema.optionalKey(NonEmptyText),
	threadId: Schema.optionalKey(ThreadIdString),
});
export type InboxEvidence = typeof InboxEvidence.Type;

export const InboxProposal = stored({
	why: Schema.NullOr(Schema.String),
	doubt: Schema.NullOr(Schema.String),
	waiting: Schema.NullOr(Schema.String),
	outcomes: Schema.Array(
		stored({
			option: NonNegInt,
			result: Schema.String,
			risk: Schema.NullOr(Schema.String),
			blocked: Schema.NullOr(Schema.String),
		}),
	),
	view: Schema.NullOr(DecisionView),
	related: Schema.Array(
		stored({
			itemId: ItemId,
			title: Schema.String,
			reason: Schema.String,
			first: Schema.Boolean,
			state: Schema.Literals(["open", "confirming", "settled", "gone"]),
			answer: Schema.NullOr(Schema.String),
		}),
	),
});
export type InboxProposal = typeof InboxProposal.Type;

export const InboxInstruction = stored({
	instructionId: NonEmptyText,
	words: NonEmptyText,
	because: Schema.String,
	refused: Schema.Boolean,
	active: Schema.Boolean,
});
export type InboxInstruction = typeof InboxInstruction.Type;

// invariant(mission-control-05): an action names the original interaction or executive decision it settles; the Inbox never carries an executable string.
export const InboxAction = Schema.Union([
	stored({
		kind: Schema.Literal("decision"),
		scope: Scope,
		seat: RoomSeat,
		card: DisplayedDecision,
		digest: NonEmptyText,
		recommended: Schema.NullOr(NonNegInt),
		consequential: Schema.Boolean,
	}),
	stored({
		kind: Schema.Literal("interaction"),
		threadId: ThreadIdString,
		interactionId: InteractionIdString,
		revision: NonNegInt,
		form: Schema.Literals(["question", "approval", "payment", "plan_review", "secret", "form"]),
		payload: Schema.Record(Schema.String, Schema.Json),
		consequential: Schema.Boolean,
	}),
	stored({
		kind: Schema.Literal("review"),
		source: ReviewJob.fields.source,
		jobId: NonEmptyText,
		output: ReviewJob.fields.output,
	}),
	stored({
		kind: Schema.Literal("shared"),
		scope: Scope,
		review: SharedReviewId,
		digest: SharedView.fields.digest,
		comments: Schema.Array(stored({ id: NonEmptyText, revision: IntAboveZero })),
	}),
	stored({
		kind: Schema.Literal("open"),
		href: NonEmptyText,
		label: NonEmptyText,
	}),
]);
export type InboxAction = typeof InboxAction.Type;

export const InboxMember = stored({
	threadId: ThreadIdString,
	hostId: HostIdString,
	name: NonEmptyText,
	harness: NonEmptyText,
	role: Schema.Literals(["orchestrator", "builder", "integrator", "reviewer", "specialist"]),
	state: Schema.Literals(["waiting", "working", "asking", "finished", "failed", "stopped"]),
	task: Schema.String,
	result: Schema.String,
	lastAt: Schema.NullOr(NonNegInt),
	here: Schema.Boolean,
	slot: Schema.NullOr(IntAboveZero),
	hold: Schema.NullOr(AgentHold),
	verdict: Schema.NullOr(
		Schema.Literals(["approved", "changes_requested", "approved_with_caveats"]),
	),
});
export type InboxMember = typeof InboxMember.Type;

const InboxDraft = stored({
	text: Schema.String,
	scenario: Schema.optionalKey(Schema.String),
	updatedAt: NonNegInt,
});

export const InboxWatch = stored({
	watchId: ItemId,
	revision: IntAboveZero,
	itemId: ItemId,
	subject: NonEmptyText,
	condition: Schema.Literals(["finishes", "fails", "changes"]),
	words: Schema.String,
	state: Schema.Literals(["watching", "matched", "ended"]),
	fromRevision: NonNegInt,
	createdAt: NonNegInt,
	matchedAt: Schema.NullOr(NonNegInt),
});
export type InboxWatch = typeof InboxWatch.Type;

export const PreferenceLevel = Schema.Literals(["less", "balanced", "more"]);
export type PreferenceLevel = typeof PreferenceLevel.Type;
export const PreferenceDimension = Schema.Literals(["detail", "guidance"]);
export type PreferenceDimension = typeof PreferenceDimension.Type;
const PreferenceScope = Schema.String.check(
	Schema.isPattern(
		/^(?:all|project:proj_[0-9A-Z]{26}(?:\/[a-z_]{1,32})?|personal(?:\/[a-z_]{1,32})?)$/u,
	),
);
const EffectivePreference = stored({
	level: PreferenceLevel,
	mode: Schema.Literals(["auto", "fixed", "paused"]),
	source: NonEmptyText,
	explanation: Schema.String,
	canUndo: Schema.Boolean,
});

export const InboxPreferences = stored({
	revision: NonNegInt,
	detail: EffectivePreference,
	guidance: EffectivePreference,
});
export type InboxPreferences = typeof InboxPreferences.Type;

const PlaceRef = stored({ placeId: ItemId, path: Schema.Array(NonEmptyText) });
export const ShownPicture = stored({ ...Picture.fields, artifact: Schema.NullOr(ArtifactRef) });
export type ShownPicture = typeof ShownPicture.Type;

const { show: _show, sources: _sources, ...said } = DevelopmentBody.fields;
export const Development = stored({
	...said,
	developmentId: ItemId,
	revision: NonNegInt,
	scope: Scope,
	projectName: NonEmptyText,
	place: Schema.NullOr(PlaceRef),
	show: Schema.NullOr(ShownPicture),
	evidence: Schema.Array(InboxEvidence),
	asks: Schema.Array(ItemId),
	corrects: Schema.NullOr(Schema.String),
	occurredAt: NonNegInt,
	unseen: Schema.Boolean,
});
export type Development = typeof Development.Type;

const { by: _by, mission: _mission, pictures: _pictures, ...purpose } = PlaceBody.fields;
const Direction = stored({
	directionId: NonEmptyText,
	before: Schema.NullOr(Schema.String),
	goal: NonEmptyText,
	evidence: Schema.String,
	state: Schema.Literals(["sent", "delivered", "taken", "refused", "unanswered"]),
	detail: Schema.String,
	at: NonNegInt,
});
const Follow = stored({
	followId: NonEmptyText,
	asked: NonEmptyText,
	question: NonEmptyText,
	answer: Schema.NullOr(Schema.String),
	state: Schema.Literals([
		"waiting",
		"overdue",
		"answered",
		"passed",
		"late",
		"unanswered",
		"dropped",
	]),
	dueAt: Schema.NullOr(NonNegInt),
	at: NonNegInt,
});
const OtherTeam = stored({ missionId: NonEmptyText, title: NonEmptyText });

export const Place = stored({
	...purpose,
	...PlaceRef.fields,
	scope: Scope,
	projectName: NonEmptyText,
	revision: NonNegInt,
	pictures: Schema.Array(ShownPicture),
	contributor: Schema.NullOr(InboxMember),
	orchestrator: Schema.NullOr(InboxMember),
	missionId: Schema.NullOr(NonEmptyText),
	above: Schema.Array(PlaceRef),
	inside: Schema.Array(PlaceRef),
	directions: Schema.Array(Direction),
	follows: Schema.Array(Follow),
	others: Schema.Array(OtherTeam),
	developments: Schema.Array(Development),
});
export type Place = typeof Place.Type;

export const RecapEntry = stored({
	entryId: ItemId,
	kind: Schema.Literals(["decision", "mission", "work", "notice", "answer"]),
	subject: NonEmptyText,
	outcome: Schema.String,
	occurredAt: Schema.NullOr(NonNegInt),
	receivedAt: NonNegInt,
	late: Schema.Boolean,
	scope: Schema.NullOr(Scope),
	projectName: Schema.NullOr(Schema.String),
	author: Schema.NullOr(Schema.String),
	itemId: Schema.NullOr(ItemId),
	threadId: Schema.NullOr(ThreadIdString),
});
export type RecapEntry = typeof RecapEntry.Type;

export const inboxContracts = {
	"inbox.list": {
		mutation: false,
		replay: "safe",
		params: args({
			tab: Schema.optionalKey(InboxTab),
			order: Schema.optionalKey(InboxOrder),
			filters: Schema.optionalKey(InboxFilters),
			cursor: Schema.optionalKey(NonEmptyText),
			limit: OptionalLimit100,
		}),
		result: stored({
			snapshotId: NonEmptyText,
			asOf: NonNegInt,
			tab: InboxTab,
			items: Schema.Array(InboxItem),
			counts: Counts,
			accountNeedsYou: NonNegInt,
			snoozed: NonNegInt,
			nextSnoozeAt: Schema.NullOr(NonNegInt),
			coverage: InboxCoverage,
			leadingUpdate: Schema.NullOr(InboxUpdate),
			unseenUpdates: NonNegInt,
			leading: Schema.NullOr(Development),
			developments: NonNegInt,
			nextCursor: Schema.optionalKey(NonEmptyText),
		}),
	},
	"inbox.updates": {
		mutation: false,
		replay: "safe",
		params: args({
			itemId: Schema.optionalKey(ItemId),
			unseen: Schema.optionalKey(Schema.Boolean),
			cursor: Schema.optionalKey(NonEmptyText),
			limit: OptionalLimit100,
		}),
		result: stored({
			asOf: NonNegInt,
			updates: Schema.Array(InboxUpdate),
			unseen: NonNegInt,
			coverage: InboxCoverage,
			nextCursor: Schema.optionalKey(NonEmptyText),
		}),
	},
	"inbox.get": {
		mutation: false,
		replay: "safe",
		params: args({ itemId: ItemId, knownRevision: Schema.optionalKey(NonNegInt) }),
		result: stored({
			state: Schema.Literals(["current", "unavailable"]),
			changed: Schema.Boolean,
			item: Schema.NullOr(InboxItem),
			body: Schema.Array(Schema.String),
			evidence: Schema.Array(InboxEvidence),
			proposal: Schema.NullOr(InboxProposal),
			instruction: Schema.NullOr(InboxInstruction),
			action: Schema.NullOr(InboxAction),
			sourceHref: Schema.NullOr(NonEmptyText),
			managerHref: Schema.NullOr(NonEmptyText),
			watch: Schema.NullOr(InboxWatch),
			draft: Schema.NullOr(InboxDraft),
			artifacts: Schema.Array(ArtifactRef),
			change: Schema.NullOr(ReviewJob),
			shared: Schema.NullOr(SharedView),
			team: Schema.Array(InboxMember),
			plan: Schema.NullOr(TeamPlan),
		}),
	},
	"inbox.draft": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			itemId: ItemId,
			text: Schema.String.check(Schema.isMaxLength(32_000)),
			scenario: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8_000))),
		}),
		result: stored({ itemId: ItemId, draft: Schema.NullOr(InboxDraft) }),
	},
	"inbox.mark": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			itemId: ItemId,
			revision: NonNegInt,
			mark: Schema.Literals(["seen", "snooze", "wake", "dismiss", "restore"]),
			until: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			itemId: ItemId,
			seenThrough: NonNegInt,
			snoozedUntil: Schema.NullOr(NonNegInt),
			dismissed: Schema.Boolean,
		}),
	},
	"inbox.watch": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			action: Schema.Literals(["create", "edit", "end"]),
			watchId: Schema.optionalKey(ItemId),
			expectedRevision: Schema.optionalKey(IntAboveZero),
			itemId: Schema.optionalKey(ItemId),
			condition: Schema.optionalKey(Schema.Literals(["finishes", "fails", "changes"])),
			words: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
		}),
		result: stored({ watch: InboxWatch, coverage: InboxCoverage }),
	},
	"inbox.watches": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({ watches: Schema.Array(InboxWatch) }),
	},
	"inbox.receipt": {
		mutation: false,
		replay: "safe",
		params: args({ itemId: ItemId, requestId: Schema.optionalKey(RequestId) }),
		result: stored({
			state: Schema.Literals([
				"none",
				"accepted",
				"running",
				"verified",
				"declined",
				"failed",
				"unknown",
			]),
			summary: Schema.String,
			answer: Schema.NullOr(Schema.String),
			by: Schema.NullOr(Schema.String),
			at: Schema.NullOr(NonNegInt),
			threadId: Schema.NullOr(ThreadIdString),
		}),
	},
	"inbox.preferences.get": {
		mutation: false,
		replay: "safe",
		params: args({ scope: Schema.optionalKey(PreferenceScope) }),
		result: InboxPreferences,
	},
	"inbox.preferences.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: PreferenceScope,
			action: Schema.Literals([
				"fix",
				"auto",
				"observe",
				"undo",
				"resume",
				"reset",
				"reset_everywhere",
			]),
			dimension: PreferenceDimension,
			level: Schema.optionalKey(PreferenceLevel),
			direction: Schema.optionalKey(Schema.Literals(["less", "more"])),
			itemId: Schema.optionalKey(ItemId),
			category: Schema.optionalKey(NonEmptyText.check(Schema.isMaxLength(32))),
			observedAt: Schema.optionalKey(NonNegInt),
		}),
		result: InboxPreferences,
	},
	"inbox.place": {
		mutation: false,
		replay: "safe",
		params: args({ scope: Scope, placeId: ItemId }),
		result: stored({ place: Schema.NullOr(Place), draft: Schema.NullOr(InboxDraft) }),
	},
	"inbox.read": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scope: Schema.optionalKey(Scope), through: NonNegInt }),
		result: stored({ through: NonNegInt }),
	},
	"inbox.recap": {
		mutation: false,
		replay: "safe",
		params: args({
			scope: Schema.optionalKey(Scope),
			since: Schema.optionalKey(
				Schema.Union([
					args({ date: LocalDate }),
					args({ at: NonNegInt }),
					args({ weekday: Schema.Literals([0, 1, 2, 3, 4, 5, 6]), weeksAgo: NonNegInt }),
				]),
			),
			until: Schema.optionalKey(Schema.Union([args({ date: LocalDate }), args({ at: NonNegInt })])),
			zone: Schema.optionalKey(NonEmptyText),
			cursor: Schema.optionalKey(NonEmptyText),
			limit: OptionalLimit100,
		}),
		result: stored({
			basis: Schema.Literals(["interval", "since_last_read", "first_use"]),
			sinceMs: NonNegInt,
			untilMs: NonNegInt,
			zone: NonEmptyText,
			zoneSource: Schema.Literals(["request", "account", "host"]),
			label: NonEmptyText,
			developments: Schema.Array(Development),
			entries: Schema.Array(RecapEntry),
			coverage: InboxCoverage,
			nextCursor: Schema.optionalKey(NonEmptyText),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

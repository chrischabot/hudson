import * as Schema from "effect/Schema";
import { OptionNumber, words } from "../decision-view.ts";
import { Hex64, NonEmptyText, NonNegInt } from "../fields.ts";
import { AccountIdString, ProjectIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import {
	LivePacket,
	PEOPLE_PER_REVIEW,
	Pointing,
	SharedAct,
	SharedDraft,
	SharedOptions,
	SharedPage,
	SharedReviewId,
	SharedView,
} from "../shared-ops.ts";
import { ContactKey } from "../shared-review.ts";
import type { SspMethodContract } from "./primitives.ts";
import { ReviewJob } from "./review.ts";

const Scope = Schema.Union([ProjectIdString, AccountIdString]);
const Names = Schema.Array(ContactKey).check(Schema.isMaxLength(PEOPLE_PER_REVIEW));

const Me = stored({
	enabled: Schema.Boolean,
	invites: Schema.Boolean,
	name: Schema.String,
	address: Schema.String,
	card: Schema.NullOr(NonEmptyText),
	people: Schema.Array(stored({ key: ContactKey, name: NonEmptyText, address: NonEmptyText })),
});
export type SharedMe = typeof Me.Type;

const SavedDraft = stored({
	composing: SharedDraft,
	staged: Schema.Array(stored({ ...SharedDraft.fields, digest: Hex64 })).check(
		Schema.isMaxLength(25),
	),
});
export type SavedDraft = typeof SavedDraft.Type;

const LiveDraft = stored({
	author: ContactKey,
	name: NonEmptyText,
	mine: Schema.Boolean,
	draft: NonEmptyText,
	state: Schema.Literals(["writing", "staged"]),
	text: Schema.String,
	caret: NonNegInt,
	anchor: LivePacket.fields.anchor,
	answers: LivePacket.fields.answers,
	digest: Hex64,
});
export type LiveDraft = typeof LiveDraft.Type;

const Pointer = stored({
	author: ContactKey,
	name: NonEmptyText,
	digest: Hex64,
	at: LivePacket.fields.anchor,
});
export type Pointer = typeof Pointer.Type;

const Following = stored({
	role: Schema.Literals(["owner", "guest"]),
	me: ContactKey,
	tick: NonNegInt,
	state: Schema.Literals(["ready", "offline", "gone"]),
	view: Schema.NullOr(SharedView),
	leaseMs: NonNegInt,
	live: Schema.Array(LiveDraft),
	pointers: Schema.Array(Pointer),
	sending: Schema.Boolean,
	problem: Schema.NullOr(Schema.String),
	unsent: Schema.Array(ContactKey),
	draft: Schema.NullOr(SavedDraft),
});
export type Following = typeof Following.Type;

const On = { review: SharedReviewId };
const At = { scope: Schema.optionalKey(Scope) };
const Owned = { ...On, scope: Scope };
const Either = { ...On, ...At };
const Done = stored({ done: Schema.Literal(true) });
const Version = { digest: Hex64, options: SharedOptions };

export const sharedContracts = {
	"shared.me": { mutation: false, replay: "safe", params: args(At), result: Me },
	"shared.introduce": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ ...At, name: words(80), address: words(200) }),
		result: Me,
	},
	"shared.meet": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ ...At, card: NonEmptyText.check(Schema.isMaxLength(4_096)) }),
		result: Me,
	},
	"shared.forget": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ ...At, key: ContactKey }),
		result: Me,
	},
	"shared.list": {
		mutation: false,
		replay: "safe",
		params: args({ scope: Scope }),
		result: stored({ reviews: Schema.Array(SharedView) }),
	},
	"shared.start": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			scope: Scope,
			...Version,
			title: Schema.optionalKey(words(200)),
			question: words(4_000),
			people: Names,
		}),
		result: stored({ review: SharedReviewId }),
	},
	"shared.people": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ ...Owned, add: Names, remove: Names }),
		result: Done,
	},
	"shared.move": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ ...Owned, ...Version }),
		result: Done,
	},
	"shared.close": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args(Owned),
		result: Done,
	},
	"shared.choose": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			...Owned,
			option: OptionNumber,
			why: Schema.String.check(Schema.isMaxLength(4_000)),
			terms: Hex64,
		}),
		result: Done,
	},
	"shared.apply": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			...Owned,
			digest: Hex64,
			comments: Schema.Array(args({ id: NonEmptyText, revision: IntAboveZero })).check(
				Schema.isMinLength(1),
				Schema.isMaxLength(24),
			),
			notes: Schema.Array(args({ noteId: NonEmptyText, revision: IntAboveZero })).check(
				Schema.isMaxLength(24),
			),
		}),
		result: stored({ job: ReviewJob }),
	},
	"shared.follow": {
		mutation: false,
		replay: "safe",
		params: args({ ...Either, after: Schema.optionalKey(NonNegInt) }),
		result: Following,
	},
	"shared.page": {
		mutation: false,
		replay: "safe",
		params: args({ ...Either, digest: Hex64 }),
		result: stored({ page: SharedPage }),
	},
	"shared.act": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ ...Either, request: SharedAct }),
		result: stored({ state: Schema.Literals(["sent", "waiting"]) }),
	},
	"shared.draft": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ ...Either, draft: Schema.NullOr(SavedDraft) }),
		result: Done,
	},
	"shared.point": {
		mutation: false,
		replay: "safe",
		params: args({ ...Either, point: Pointing }),
		result: Done,
	},
	"shared.live": {
		mutation: false,
		replay: "safe",
		params: args({ ...Either, packet: LivePacket }),
		result: Done,
	},
} as const satisfies Record<string, SspMethodContract>;

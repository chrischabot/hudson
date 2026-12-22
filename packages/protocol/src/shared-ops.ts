import * as Schema from "effect/Schema";
import { OptionNumber, words } from "./decision-view.ts";
import { Hex64, NonEmptyText, NonNegInt } from "./fields.ts";
import { ContactKey } from "./shared-review.ts";
import { ArtifactKind, NoteAnchor } from "./ssp/review.ts";
import { P256PublicJwkSchema } from "./trust.ts";

export const LEASE_MS = 60_000;
export const LIVE_FADES_MS = 15_000;
export const PEOPLE_PER_REVIEW = 8;
const COMMENTS_PER_REPLY = 24;

export const SharedReviewId = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/u));
const Id = NonEmptyText.check(Schema.isMaxLength(64));
const DraftId = NonEmptyText.check(Schema.isMaxLength(40));
const Words = Schema.String.check(Schema.isMaxLength(4_000));

export const SharedOption = Schema.Struct({ name: words(120), digest: Schema.NullOr(Hex64) });
export type SharedOption = typeof SharedOption.Type;
export const SharedOptions = Schema.Array(SharedOption).check(Schema.isMaxLength(6));

const SharedPerson = Schema.Struct({
	key: ContactKey,
	name: words(80),
	state: Schema.Literals(["invited", "opened", "answered", "removed"]),
	here: Schema.Boolean,
});
export type SharedPerson = typeof SharedPerson.Type;

const SharedComment = Schema.Struct({
	id: Id,
	revision: NonNegInt,
	author: ContactKey,
	name: words(80),
	body: Words,
	anchor: Schema.NullOr(NoteAnchor),
	answers: Schema.NullOr(Id),
	digest: Hex64,
	state: Schema.Literals(["submitted", "withdrawn", "resolved", "applied"]),
	settledBy: Schema.NullOr(words(80)),
	at: NonNegInt,
});
export type SharedComment = typeof SharedComment.Type;

const SharedPosition = Schema.Struct({
	author: ContactKey,
	name: words(80),
	option: Schema.NullOr(OptionNumber),
	words: Words,
	at: NonNegInt,
	current: Schema.Boolean,
});
export type SharedPosition = typeof SharedPosition.Type;

export const SharedView = Schema.Struct({
	review: SharedReviewId,
	generation: NonNegInt,
	title: words(200),
	question: Words,
	owner: Schema.Struct({ key: ContactKey, name: words(80) }),
	digest: Hex64,
	terms: Hex64,
	open: Schema.Boolean,
	people: Schema.Array(SharedPerson),
	comments: Schema.Array(SharedComment),
	options: SharedOptions,
	positions: Schema.Array(SharedPosition),
	choice: Schema.NullOr(
		Schema.Struct({ option: OptionNumber, why: Words, current: Schema.Boolean, at: NonNegInt }),
	),
});
export type SharedView = typeof SharedView.Type;

export const SharedDraft = Schema.Struct({
	id: DraftId,
	body: Words,
	anchor: Schema.NullOr(NoteAnchor),
	answers: Schema.NullOr(Id),
});
export type SharedDraft = typeof SharedDraft.Type;

const On = { review: SharedReviewId };
export const SharedAct = Schema.Union([
	Schema.Struct({
		op: Schema.Literal("submit"),
		...On,
		requestId: DraftId,
		digest: Hex64,
		words: Words,
		comments: Schema.Array(SharedDraft).check(Schema.isMaxLength(COMMENTS_PER_REPLY)),
	}),
	Schema.Struct({ op: Schema.Literal("withdraw"), ...On, comment: Id }),
	Schema.Struct({
		op: Schema.Literal("settle"),
		...On,
		comment: Id,
		state: Schema.Literals(["resolved", "submitted"]),
	}),
	Schema.Struct({
		op: Schema.Literal("position"),
		...On,
		terms: Hex64,
		option: Schema.NullOr(OptionNumber),
		words: Words,
	}),
]);
export type SharedAct = typeof SharedAct.Type;

const SharedRequest = Schema.Union([
	Schema.Struct({ op: Schema.Literal("open"), ...On, code: Id }),
	Schema.Struct({ op: Schema.Literal("read"), ...On }),
	Schema.Struct({ op: Schema.Literal("page"), ...On, digest: Hex64 }),
	SharedAct,
]);
export type SharedRequest = typeof SharedRequest.Type;

export const SharedPageMediaType = Schema.Literals([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"text/plain",
	"text/html",
	"application/pdf",
]);
export type SharedPageMediaType = typeof SharedPageMediaType.Type;

export const SharedPage = Schema.Struct({
	digest: Hex64,
	name: NonEmptyText,
	title: NonEmptyText,
	kind: ArtifactKind,
	mediaType: SharedPageMediaType,
	bytes: NonNegInt,
	data: Schema.NullOr(Schema.String),
});
export type SharedPage = typeof SharedPage.Type;

export const LivePacket = Schema.Struct({
	generation: NonNegInt,
	draft: DraftId,
	writer: NonNegInt,
	seq: NonNegInt,
	state: Schema.Literals(["writing", "staged", "gone"]),
	text: Words,
	caret: NonNegInt,
	anchor: Schema.NullOr(NoteAnchor),
	answers: Schema.NullOr(Id),
	digest: Hex64,
});
export type LivePacket = typeof LivePacket.Type;

export const Pointing = Schema.Struct({
	generation: NonNegInt,
	digest: Hex64,
	at: Schema.NullOr(NoteAnchor),
});
export type Pointing = typeof Pointing.Type;

export const SharedMessage = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("invite"),
		...On,
		card: NonEmptyText,
		code: Id,
		title: words(200),
		question: Words,
		people: Schema.Array(words(80)).check(Schema.isMaxLength(PEOPLE_PER_REVIEW)),
		expiresMs: NonNegInt,
	}),
	Schema.Struct({
		kind: Schema.Literal("ask"),
		re: Id,
		kx: P256PublicJwkSchema,
		request: SharedRequest,
	}),
	Schema.Struct({ kind: Schema.Literal("view"), re: Id, view: SharedView }),
	Schema.Struct({ kind: Schema.Literal("page"), re: Id, page: SharedPage }),
	Schema.Struct({
		kind: Schema.Literal("refused"),
		re: Id,
		...On,
		code: Schema.Literals(["closed", "changed", "invalid"]),
		words: Words,
	}),
	Schema.Struct({
		kind: Schema.Literal("changed"),
		...On,
		digest: Hex64,
		open: Schema.Boolean,
	}),
	Schema.Struct({ kind: Schema.Literal("removed"), ...On }),
	Schema.Struct({ kind: Schema.Literal("live"), ...On, author: ContactKey, packet: LivePacket }),
	Schema.Struct({ kind: Schema.Literal("point"), ...On, author: ContactKey, point: Pointing }),
]);
export type SharedMessage = typeof SharedMessage.Type;

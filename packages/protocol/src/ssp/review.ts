import * as Schema from "effect/Schema";
import { Base64UrlString, Hex64, NonEmptyText, NonNegInt } from "../fields.ts";
import { AccountIdString, ProjectIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const NOTE_MAX_CHARS = 4_000;
const NOTES_PER_REQUEST = 24;

const Source = Schema.Union([ProjectIdString, AccountIdString, ThreadIdString]);
const short = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Share = NonNegInt.check(Schema.isLessThanOrEqualTo(10_000));
const NoteId = NonEmptyText.check(Schema.isMaxLength(64));

export const ArtifactKind = Schema.Literals(["page", "image", "text", "file"]);
export type ArtifactKind = typeof ArtifactKind.Type;

export const ArtifactRef = stored({
	source: Source,
	digest: Hex64,
	name: NonEmptyText,
	title: NonEmptyText,
	kind: ArtifactKind,
});
export type ArtifactRef = typeof ArtifactRef.Type;

const ArtifactFields = {
	...ArtifactRef.fields,
	mediaType: NonEmptyText,
	bytes: NonNegInt,
	readyAt: Schema.NullOr(NonNegInt),
};
export const Artifact = stored(ArtifactFields);
export type Artifact = typeof Artifact.Type;

// invariant(mission-control-04): an anchor is stored relative to the object it names, in ten-thousandths of that object's own size, so it survives resizing, zoom and reflow.
export const NoteAnchor = stored({
	label: NonEmptyText.check(Schema.isMaxLength(200)),
	target: short(600),
	quote: short(400),
	x: Share,
	y: Share,
	route: short(200),
	viewport: Schema.Literals(["desktop", "tablet", "phone"]),
});
export type NoteAnchor = typeof NoteAnchor.Type;

export const ReviewNote = stored({
	noteId: NoteId,
	revision: IntAboveZero,
	digest: Hex64,
	state: Schema.Literals(["draft", "staged", "sent"]),
	text: Schema.String,
	anchor: Schema.NullOr(NoteAnchor),
	jobId: Schema.NullOr(NonEmptyText),
	createdAt: NonNegInt,
	updatedAt: NonNegInt,
});
export type ReviewNote = typeof ReviewNote.Type;

const ReviewChange = stored({
	number: IntAboveZero,
	noteId: NoteId,
	text: NonEmptyText,
	anchor: Schema.NullOr(NoteAnchor),
	by: Schema.optionalKey(Schema.String),
	outcome: Schema.Literals(["pending", "applied", "skipped", "blocked", "failed", "unreported"]),
	detail: Schema.String,
});
export type ReviewChange = typeof ReviewChange.Type;

export const ReviewJob = stored({
	jobId: NonEmptyText,
	source: Source,
	base: Hex64,
	title: NonEmptyText,
	state: Schema.Literals([
		"waiting",
		"working",
		"returned",
		"stopped",
		"accepted",
		"revised",
		"set_aside",
	]),
	sentAt: NonNegInt,
	settledAt: Schema.NullOr(NonNegInt),
	threadId: Schema.NullOr(ThreadIdString),
	changes: Schema.Array(ReviewChange),
	output: Schema.NullOr(Hex64),
	summary: Schema.String,
	checks: Schema.Array(stored({ finished: Schema.Boolean, summary: Schema.String })),
});
export type ReviewJob = typeof ReviewJob.Type;

const Subject = { source: Source, digest: Hex64 };

export const reviewContracts = {
	"artifact.list": {
		mutation: false,
		replay: "safe",
		params: args({ source: ThreadIdString }),
		result: stored({ artifacts: Schema.Array(ArtifactRef) }),
	},
	"artifact.open": {
		mutation: false,
		replay: "safe",
		params: args(Subject),
		result: stored({ artifact: Artifact, data: Schema.NullOr(Base64UrlString) }),
	},
	"review.get": {
		mutation: false,
		replay: "safe",
		params: args(Subject),
		result: stored({
			artifact: Artifact,
			versions: Schema.Array(Artifact),
			notes: Schema.Array(ReviewNote),
			jobs: Schema.Array(ReviewJob),
			team: NonEmptyText,
			held: Schema.NullOr(NonEmptyText),
		}),
	},
	"review.note": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			...Subject,
			noteId: NoteId,
			expectedRevision: NonNegInt,
			state: Schema.Literals(["draft", "staged", "removed"]),
			text: short(NOTE_MAX_CHARS),
			anchor: Schema.NullOr(NoteAnchor),
		}),
		result: stored({ note: Schema.NullOr(ReviewNote) }),
	},
	"review.apply": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			...Subject,
			notes: Schema.Array(args({ noteId: NoteId, revision: IntAboveZero })).check(
				Schema.isMinLength(1),
				Schema.isMaxLength(NOTES_PER_REQUEST),
			),
		}),
		result: stored({ job: ReviewJob }),
	},
	"review.resolve": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			source: Source,
			jobId: NonEmptyText,
			output: Schema.NullOr(Hex64),
			verdict: Schema.Literals(["accepted", "set_aside"]),
		}),
		result: stored({ job: ReviewJob }),
	},
} as const satisfies Record<string, SspMethodContract>;

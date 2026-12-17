import { SharedView } from "@hudson/protocol/shared-ops";
import {
	InboxAction,
	InboxEvidence,
	InboxInstruction,
	InboxItem,
	InboxProposal,
	InboxUpdate,
} from "@hudson/protocol/ssp/inbox";
import { ReviewJob } from "@hudson/protocol/ssp/review";
import * as Schema from "effect/Schema";
import { DraftDevelopment } from "./leading.ts";
import type { DraftItem, DraftUpdate } from "./projection.ts";

const { priority: _priority, snoozedUntil: _snoozed, unseen: _unseen, ...item } = InboxItem.fields;
const { unseen: _new, ...update } = InboxUpdate.fields;
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const PeerDraft = Schema.Struct({
	...item,
	rank: Schema.Struct({
		actionable: Schema.Boolean,
		optional: Schema.Boolean,
		harm: Schema.Boolean,
		reviewAssigned: Schema.Boolean,
		blocks: Count,
		deadlineAt: Schema.NullOr(Count),
		waitingSince: Count,
	}),
	legacyId: Schema.NullOr(Schema.String),
	body: Schema.Array(Schema.String),
	evidence: Schema.Array(InboxEvidence),
	action: Schema.NullOr(InboxAction),
	sourceHref: Schema.NullOr(Schema.String),
	threadId: Schema.NullOr(Schema.String),
	artifacts: Schema.optionalKey(Schema.Array(Schema.String)),
	aliases: Schema.optionalKey(Schema.Array(Schema.String)),
	missionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
	change: Schema.optionalKey(ReviewJob),
	shared: Schema.optionalKey(SharedView),
	proposal: Schema.optionalKey(InboxProposal),
	instruction: Schema.optionalKey(InboxInstruction),
	settled: Schema.optionalKey(
		Schema.Struct({
			answer: Schema.NullOr(Schema.String),
			by: Schema.NullOr(Schema.String),
		}),
	),
});
const PeerUpdate = Schema.Struct(update);
const Seat = Schema.Struct({
	thread: Schema.String,
	binding: Schema.String,
	scope: Schema.String,
	account: Schema.NullOr(Schema.String),
	name: Schema.String,
});

export const PeerInbox = Schema.Struct({
	hostId: Schema.String,
	label: Schema.String,
	directory: Schema.NullOr(
		Schema.Struct({
			timezone: Schema.NullOr(Schema.String),
			projects: Schema.Array(
				Schema.Struct({ projectId: Schema.String, name: Schema.String, hostId: Schema.String }),
			),
		}),
	),
	sources: Schema.Array(
		Schema.Struct({
			sourceId: Schema.NonEmptyString,
			label: Schema.NonEmptyString,
			state: Schema.Literals(["current", "unavailable"]),
			asOf: Schema.NullOr(Count),
			detail: Schema.optionalKey(Schema.String),
		}),
	),
	drafts: Schema.Array(Schema.Unknown),
	updates: Schema.Array(Schema.Unknown),
	developments: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	owned: Schema.Array(Schema.String),
	threads: Schema.Array(Schema.String),
	scopes: Schema.Array(Schema.String),
	seats: Schema.Array(Seat),
});
export type PeerInbox = typeof PeerInbox.Type;

const known = <S extends Schema.Decoder<unknown>>(schema: S, rows: readonly unknown[]) => {
	const decode = Schema.decodeUnknownOption(schema);
	return rows.flatMap((row): S["Type"][] => {
		const value = decode(row);
		return value._tag === "Some" ? [value.value] : [];
	});
};

// invariant(mission-control-13): another computer may run a different version, so a row this one cannot read is left out and reported, and never hides the rows it can.
export function readPeerRows(peer: PeerInbox): {
	readonly drafts: readonly DraftItem[];
	readonly updates: readonly DraftUpdate[];
	readonly developments: readonly DraftDevelopment[];
	readonly unread: number;
} {
	const drafts = known(PeerDraft, peer.drafts);
	const updates = known(PeerUpdate, peer.updates);
	const sent = peer.developments ?? [];
	const developments = known(DraftDevelopment, sent);
	return {
		drafts,
		updates,
		developments,
		unread:
			peer.drafts.length +
			peer.updates.length +
			sent.length -
			drafts.length -
			updates.length -
			developments.length,
	};
}

import { OwnerSubmissionRef, SourceSpan } from "@hudson/protocol/executive";
import * as Schema from "effect/Schema";

const snippet = Schema.String.check(Schema.isMaxLength(512));

export const HistoryHit = Schema.Union([
	Schema.Struct({
		eventId: Schema.NonEmptyString,
		groupId: Schema.NonEmptyString,
		receivedMs: Schema.Int,
		sequence: Schema.Int,
		snippet,
	}),
	Schema.Struct({
		writtenMs: Schema.optionalKey(Schema.Int),
		submission: Schema.optionalKey(OwnerSubmissionRef),
		evidenceClass: Schema.optionalKey(Schema.String),
		span: SourceSpan,
		snippet,
		snippetStart: Schema.optionalKey(Schema.Int),
		audience: Schema.Array(Schema.NonEmptyString),
	}),
]);

export function historyCitation(hit: typeof HistoryHit.Type) {
	if ("eventId" in hit) {
		return {
			evidenceClass: "event",
			eventId: hit.eventId,
			groupId: hit.groupId,
			receivedMs: hit.receivedMs,
			beforeEntryId: hit.sequence,
		};
	}
	const start = hit.snippetStart ?? hit.span.start;
	return {
		span: { ...hit.span, start, end: start + Buffer.byteLength(hit.snippet) },
		...(hit.submission ? { owner_submission_ref: hit.submission } : {}),
		evidenceClass: hit.evidenceClass ?? "owner",
		beforeEntryId: hit.span.entryId,
		...(hit.writtenMs !== undefined ? { writtenMs: hit.writtenMs } : {}),
		audience: hit.audience,
	};
}

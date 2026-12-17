import * as Schema from "effect/Schema";
import { PosInt } from "../fields.ts";
import { stored } from "../schema.ts";
import { SspProtocolError, sspCloseCodes, sspThreadPageLimits, utf8Encoder } from "./primitives.ts";

export const TranscriptMessagePart = stored({
	type: Schema.String,
	id: Schema.optionalKey(Schema.String),
});

export const TranscriptModelMessage = stored({
	role: Schema.String,
	content: Schema.optionalKey(Schema.Unknown),
	toolCallId: Schema.optionalKey(Schema.String),
});

export const TranscriptPageEntry = stored({
	id: PosInt,
	model: Schema.optionalKey(Schema.Array(TranscriptModelMessage)),
});

export type TranscriptPageEntry = typeof TranscriptPageEntry.Type;

export interface TranscriptPageRestored {
	readonly headEntryId: number;
}

export interface PackTranscriptPageOptions {
	readonly direction?: "before" | "after";
	readonly limit?: number;
	readonly maxBytes?: number;
	readonly maxEntries?: number;
	readonly hasMore?: boolean;
	readonly restored?: TranscriptPageRestored;
}

export type PackedTranscriptPage<Entry extends TranscriptPageEntry = TranscriptPageEntry> =
	| {
			readonly kind: "page";
			readonly value: {
				readonly entries: readonly Entry[];
				readonly before: number | null;
				readonly more: boolean;
				readonly restored?: TranscriptPageRestored;
			};
			readonly body: Uint8Array;
	  }
	| {
			readonly kind: "too_large";
			readonly limit: "entries" | "bytes";
	  };

const PAGE_PREFIX = utf8Encoder.encode('{"entries":[');

const PAGE_COMMA = utf8Encoder.encode(",");

function encodePageSuffix(
	before: number | null,
	more: boolean,
	restored?: TranscriptPageRestored,
): Uint8Array {
	const restoredPart = restored ? `,"restored":${JSON.stringify(restored)}` : "";
	return utf8Encoder.encode(`],"before":${before},"more":${more}${restoredPart}}`);
}

function trackToolCalls(
	entry: TranscriptPageEntry,
	backwards: boolean,
	pending: Set<string>,
): void {
	const model = entry.model;
	if (!model || model.length === 0) return;
	const start = backwards ? model.length - 1 : 0;
	const end = backwards ? -1 : model.length;
	const step = backwards ? -1 : 1;
	for (let i = start; i !== end; i += step) {
		const message = model[i];
		if (!message) continue;
		if (
			message.role === "toolResult" &&
			typeof message.toolCallId === "string" &&
			message.toolCallId
		) {
			if (backwards) pending.add(message.toolCallId);
			else pending.delete(message.toolCallId);
		}
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (
				typeof part !== "object" ||
				part === null ||
				(part as { type?: unknown }).type !== "toolCall" ||
				typeof (part as { id?: unknown }).id !== "string"
			) {
				continue;
			}
			const callId = (part as { id: string }).id;
			if (backwards) pending.delete(callId);
			else pending.add(callId);
		}
	}
}

function assemblePageBody<Entry>(
	entries: readonly { readonly value: Entry; readonly encoded: Uint8Array }[],
	suffixBytes: Uint8Array,
): Uint8Array {
	let payloadBytes = 0;
	for (const entry of entries) payloadBytes += entry.encoded.byteLength;
	const separatorBytes = Math.max(0, entries.length - 1);
	const totalBytes =
		PAGE_PREFIX.byteLength + payloadBytes + separatorBytes + suffixBytes.byteLength;
	const page = new Uint8Array(totalBytes);
	page.set(PAGE_PREFIX, 0);
	let offset = PAGE_PREFIX.byteLength;
	for (let i = 0; i < entries.length; i++) {
		if (i > 0) {
			page.set(PAGE_COMMA, offset);
			offset += 1;
		}
		const encoded = entries[i]?.encoded;
		if (encoded) {
			page.set(encoded, offset);
			offset += encoded.byteLength;
		}
	}
	page.set(suffixBytes, offset);
	return page;
}

export function packTranscriptPage<Entry extends TranscriptPageEntry>(
	entries: readonly Entry[],
	options: PackTranscriptPageOptions = {},
): PackedTranscriptPage<Entry> {
	const direction = options.direction ?? "before";
	const backwards = direction === "before";
	const maxEntries = options.maxEntries ?? sspThreadPageLimits.maxEntries;
	const maxBytes = options.maxBytes ?? sspThreadPageLimits.maxBytes;
	const limit = options.limit ?? sspThreadPageLimits.defaultEntries;
	if (
		!Number.isSafeInteger(maxEntries) ||
		maxEntries < 1 ||
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 1 ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > maxEntries
	) {
		throw new SspProtocolError({
			code: sspCloseCodes.protocol,
			reason: "Invalid transcript page limits",
		});
	}

	const restored = options.restored;
	const hasMoreInput = Boolean(options.hasMore);
	const minSuffixLen = encodePageSuffix(0, true, restored).byteLength;
	const acceptedGroups: { readonly value: Entry; readonly encoded: Uint8Array }[][] = [];
	const pending = new Set<string>();
	let currentGroup: { readonly value: Entry; readonly encoded: Uint8Array }[] = [];
	let currentGroupBytes = 0;
	let count = 0;
	let bodyBytes = 0;
	let before: number | null = null;
	let more = false;
	let stoppedEarly = false;

	const commitGroup = (
		moreIfFinal: boolean,
	): "ok" | "stop" | { readonly kind: "too_large"; readonly limit: "entries" | "bytes" } => {
		if (currentGroup.length === 0) return "ok";
		const orderedGroup = backwards ? currentGroup.reverse() : currentGroup;
		const groupLen = orderedGroup.length;
		const groupBytes = currentGroupBytes;
		currentGroup = [];
		currentGroupBytes = 0;

		if (count >= limit) {
			more = true;
			stoppedEarly = true;
			return "stop";
		}
		if (count + groupLen > maxEntries) {
			if (count === 0) return { kind: "too_large", limit: "entries" };
			more = true;
			stoppedEarly = true;
			return "stop";
		}
		const firstEntry = orderedGroup[0];
		if (!firstEntry) return "ok";
		const firstId = firstEntry.value.id;
		if (!Number.isSafeInteger(firstId) || firstId < 0) {
			throw new SspProtocolError({
				code: sspCloseCodes.protocol,
				reason: "Invalid thread entry identity",
			});
		}
		const nextBefore = backwards ? firstId : (before ?? firstId);
		const nextCount = count + groupLen;
		const exactSuffixLen = encodePageSuffix(nextBefore, moreIfFinal, restored).byteLength;
		const overhead = PAGE_PREFIX.byteLength + Math.max(0, nextCount - 1) + exactSuffixLen;
		if (overhead + bodyBytes + groupBytes > maxBytes) {
			if (count === 0) return { kind: "too_large", limit: "bytes" };
			more = true;
			stoppedEarly = true;
			return "stop";
		}
		acceptedGroups.push(orderedGroup);
		count = nextCount;
		bodyBytes += groupBytes;
		before = nextBefore;
		return "ok";
	};

	const startIndex = backwards ? entries.length - 1 : 0;
	const endIndex = backwards ? -1 : entries.length;
	const step = backwards ? -1 : 1;

	for (let i = startIndex; i !== endIndex; i += step) {
		if (count >= limit) {
			more = true;
			stoppedEarly = true;
			currentGroup = [];
			currentGroupBytes = 0;
			break;
		}
		if (count + currentGroup.length + 1 > maxEntries) {
			if (count === 0) return { kind: "too_large", limit: "entries" };
			more = true;
			stoppedEarly = true;
			currentGroup = [];
			currentGroupBytes = 0;
			break;
		}
		const row = entries[i];
		if (!row) continue;
		const serialized = JSON.stringify(row);
		if (serialized === undefined) {
			throw new SspProtocolError({
				code: sspCloseCodes.protocol,
				reason: "Unserializable transcript entry",
			});
		}
		const encoded = utf8Encoder.encode(serialized);
		trackToolCalls(row, backwards, pending);
		currentGroup.push({ value: row, encoded });
		currentGroupBytes += encoded.byteLength;

		const tentativeCount = count + currentGroup.length;
		const minOverhead = PAGE_PREFIX.byteLength + Math.max(0, tentativeCount - 1) + minSuffixLen;
		if (minOverhead + bodyBytes + currentGroupBytes > maxBytes) {
			if (count === 0) return { kind: "too_large", limit: "bytes" };
			more = true;
			stoppedEarly = true;
			currentGroup = [];
			currentGroupBytes = 0;
			break;
		}

		if (pending.size === 0) {
			const remainingAfterGroup = hasMoreInput || (backwards ? i > 0 : i < entries.length - 1);
			const status = commitGroup(remainingAfterGroup);
			if (status === "stop") break;
			if (status !== "ok") return status;
		}
	}

	if (!stoppedEarly && currentGroup.length > 0) {
		if (pending.size > 0 && hasMoreInput) {
			currentGroup = [];
			currentGroupBytes = 0;
			more = true;
		} else {
			const status = commitGroup(hasMoreInput);
			if (status !== "ok" && status !== "stop") return status;
		}
	}

	if (!stoppedEarly && hasMoreInput) {
		more = true;
	}

	if (backwards) {
		acceptedGroups.reverse();
	}
	const selected = acceptedGroups.flat();
	const suffixBytes = encodePageSuffix(before, more, restored);
	const body = assemblePageBody(selected, suffixBytes);
	if (body.byteLength > maxBytes) {
		return { kind: "too_large", limit: "bytes" };
	}
	return {
		kind: "page",
		value: {
			entries: selected.map((item) => item.value),
			before,
			more,
			...(restored !== undefined ? { restored } : {}),
		},
		body,
	};
}

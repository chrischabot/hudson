import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, Sha256Hex } from "../fields.ts";
import { HostIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

export const FORK_OFFER_TTL_MS = 5 * 60 * 1000;

export const ThreadForkToHostParams = args({
	threadId: ThreadIdString,
	targetHostId: HostIdString,
	atEntryId: Schema.optionalKey(NonNegInt),
	title: Schema.optionalKey(NonEmptyText),
	workspace: Schema.optionalKey(Schema.Literals(["shared", "worktree"])),
	ttlMs: Schema.optionalKey(IntAboveZero),
});
export type ThreadForkToHostParams = typeof ThreadForkToHostParams.Type;

export const ThreadForkToHostResult = stored({
	offerId: NonEmptyText,
	sourceThreadId: ThreadIdString,
	targetThreadId: ThreadIdString,
	sourceHostId: HostIdString,
	targetHostId: HostIdString,
	snapshotDigest: Sha256Hex,
	bytes: NonNegInt,
	expiresAtMs: NonNegInt,
	nonDestructive: Schema.Literal(true),
});
export type ThreadForkToHostResult = typeof ThreadForkToHostResult.Type;

export const ThreadForkPullParams = args({
	offerId: NonEmptyText,
	offset: Schema.optionalKey(NonNegInt),
	maxBytes: Schema.optionalKey(IntAboveZero),
});
export type ThreadForkPullParams = typeof ThreadForkPullParams.Type;

export const ThreadForkPullResult = stored({
	offerId: NonEmptyText,
	snapshotDigest: Sha256Hex,
	offset: NonNegInt,
	totalBytes: NonNegInt,
	eof: Schema.Boolean,
	chunkBase64: Schema.String,
});
export type ThreadForkPullResult = typeof ThreadForkPullResult.Type;

export const threadForkContracts = {
	"thread.forkToHost": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ThreadForkToHostParams,
		result: ThreadForkToHostResult,
	},
	"thread.forkToHost.pull": {
		mutation: false,
		replay: "safe",
		params: ThreadForkPullParams,
		result: ThreadForkPullResult,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

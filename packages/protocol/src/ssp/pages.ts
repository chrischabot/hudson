import * as Schema from "effect/Schema";
import { NonEmptyText, Sha256Hex } from "../fields.ts";
import { HostIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

export const PageReplyParams = args({
	threadId: ThreadIdString,
	pagePath: NonEmptyText.check(Schema.isMaxLength(1024)),
	pageSha256: Sha256Hex,
	nonce: NonEmptyText.check(Schema.isMaxLength(128)),
	text: Schema.String.check(Schema.isMaxLength(8_192)),
	data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	hostId: Schema.optionalKey(HostIdString),
});
export type PageReplyParams = typeof PageReplyParams.Type;

export const PageReplyResult = stored({
	ok: Schema.Literal(true),
	deliveryId: NonEmptyText,
	requestId: NonEmptyText,
	pageSha256: Sha256Hex,
	framedText: Schema.String,
});
export type PageReplyResult = typeof PageReplyResult.Type;

export const pagesContracts = {
	"page.reply": {
		mutation: true,
		replay: "idempotent_receipt",
		sinceMinor: 2,
		params: PageReplyParams,
		result: PageReplyResult,
	},
} as const satisfies Record<string, SspMethodContract>;

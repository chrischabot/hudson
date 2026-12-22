import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

export const MEDIA_STREAM_MAX_CHUNK_BYTES = 1_048_576 as const;
export const MEDIA_STREAM_LRU_CAP = 256 as const;

export const MediaOpenStreamParams = args({
	threadId: ThreadIdString,
	captureId: NonEmptyText.check(Schema.isMaxLength(256)),
	offset: Schema.optionalKey(NonNegInt),
	length: Schema.optionalKey(IntAboveZero),
});
export type MediaOpenStreamParams = typeof MediaOpenStreamParams.Type;

export const MediaOpenStreamResult = stored({
	streamId: NonEmptyText,
	threadId: ThreadIdString,
	captureId: NonEmptyText,
	mediaType: NonEmptyText,
	totalBytes: NonNegInt,
	offset: NonNegInt,
	endOffset: NonNegInt,
	statusCode: Schema.Literals([200, 206]),
	contentRange: Schema.String,
	chunkBase64: Schema.String,
	eof: Schema.Boolean,
});
export type MediaOpenStreamResult = typeof MediaOpenStreamResult.Type;

export const mediaContracts = {
	"media.openStream": {
		mutation: false,
		replay: "safe",
		sinceMinor: 2,
		params: MediaOpenStreamParams,
		result: MediaOpenStreamResult,
	},
} as const satisfies Record<string, SspMethodContract>;

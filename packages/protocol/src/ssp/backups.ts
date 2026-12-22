import * as Schema from "effect/Schema";
import {
	Base64String,
	Base64Url16,
	Base64Url32,
	Hex64,
	NonEmptyText,
	NonNegInt,
	Sha256Hex,
	UuidString,
} from "../fields.ts";
import { AccountIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero, TrimmedText } from "../shapes.ts";
import { OptionalRelay } from "./common.ts";
import { blobPartCount, type SspMethodContract } from "./primitives.ts";

export const backupsContracts = {
	"blob.get": {
		mutation: false,
		replay: "safe",
		params: args({
			hash: Sha256Hex,
			offset: Schema.optionalKey(NonNegInt),
			length: Schema.optionalKey(NonNegInt),
			variant: Schema.optionalKey(Schema.Literals(["preview", "full"])),
			acceptRelay: Schema.optionalKey(Schema.Literal(true)),
		}),
		result: stored({
			relay: Schema.optionalKey(
				stored({
					v: Schema.Literal(1),
					id: Base64Url16,
					key: Base64Url32,
					manifest: stored({
						bytes: Schema.Int.pipe(
							Schema.check(
								Schema.isGreaterThanOrEqualTo(0),
								Schema.isLessThanOrEqualTo(8589934592),
							),
						),
						partHashes: Schema.Array(Hex64).pipe(Schema.check(Schema.isMaxLength(512))),
					}).pipe(
						Schema.check(
							Schema.makeFilter(
								(manifest) => manifest.partHashes.length === blobPartCount(manifest.bytes),
							),
						),
					),
				}),
			),
		}),
	},
	"blob.put.begin": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			hash: Sha256Hex,
			size: NonNegInt,
			mime: Schema.String,
			relay: OptionalRelay,
		}).pipe(
			Schema.check(Schema.makeFilter(({ size, relay }) => !relay || relay.manifest.bytes === size)),
		),
		result: stored({ have: Schema.Boolean, offset: NonNegInt }),
	},
	"blob.put.part": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ hash: Sha256Hex, offset: NonNegInt }),
		result: stored({}),
	},
	"blob.put.end": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ hash: Sha256Hex }),
		result: stored({}),
	},
	"thread.export": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			threadId: ThreadIdString,
			stage: UuidString,
			format: Schema.Literals(["archive", "jsonl"]),
		}),
		result: stored({
			directory: Schema.String.pipe(
				Schema.check(Schema.isPattern(/^\.owner-thread-[0-9A-Za-z]+$/u)),
			),
		}),
	},
	"thread.import": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: Schema.Union([
			args({
				stage: UuidString,
				directory: Schema.String.pipe(
					Schema.check(Schema.isPattern(/^\.hudson-import-[0-9A-Za-z]+$/u)),
				),
				manifestSha256: Hex64,
				title: TrimmedText,
			}),
			args({ blob: Hex64, title: TrimmedText }),
		]),
		result: stored({ task: NonEmptyText, thread: ThreadIdString }),
	},
	"account.erase": {
		mutation: true,
		replay: "unsafe_no_retry",
		directLocalOnly: true,
		params: args({ accountId: AccountIdString, confirm: Schema.Literal(true) }),
		result: stored({
			erasureId: NonEmptyText,
			accountId: AccountIdString,
			erasedThreads: Schema.Array(ThreadIdString),
			purgedThreads: Schema.Array(ThreadIdString),
			signature: NonEmptyText,
		}),
	},
	"host.trash.purge": {
		mutation: true,
		replay: "unsafe_no_retry",
		directLocalOnly: true,
		params: args({}),
		result: stored({
			purged: Schema.Array(
				stored({ threadId: ThreadIdString, purgedAtMs: NonNegInt, purgeAfterMs: NonNegInt }),
			),
			pending: Schema.Array(
				stored({ threadId: ThreadIdString, trashedAtMs: NonNegInt, purgeAfterMs: NonNegInt }),
			),
		}),
	},
	"recovery.snapshot.read": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: ThreadIdString,
			epoch: IntAboveZero,
			manifestSha256: Schema.optionalKey(Hex64),
			fileSha256: Schema.optionalKey(Hex64),
			offset: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			manifestSha256: Hex64,
			size: NonNegInt,
			offset: NonNegInt,
			data: Base64String.pipe(Schema.check(Schema.isMaxLength(65536))),
		}),
	},
	"thread.export.file": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ threadId: ThreadIdString, format: Schema.Literals(["archive", "jsonl"]) }),
		result: stored({
			hash: Sha256Hex,
			bytes: NonNegInt,
			name: NonEmptyText,
			mediaType: NonEmptyText,
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

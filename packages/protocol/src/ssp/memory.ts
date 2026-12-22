import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import { AccountIdString, ProjectIdString, StaffIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	IntAboveZero,
	OperationReceipt,
	OptionalMemorySources,
	OptionalWindow200,
	TrimmedText,
	ViewRowsPage,
} from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

export const memoryContracts = {
	"account.memory.read": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			account: AccountIdString,
			project: ProjectIdString,
			homeEpoch: IntAboveZero,
			thread: ThreadIdString,
			seat: Schema.Union([Schema.Literals(["manager", "chief"]), StaffIdString]),
			id: Schema.optionalKey(NonEmptyText),
			query: Schema.String,
			standingForManager: Schema.optionalKey(Schema.Array(Schema.String)),
			cursor: Schema.optionalKey(Schema.String),
			limit: OptionalWindow200,
		}),
		result: ViewRowsPage,
	},
	"account.memory.apply": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			account: AccountIdString,
			project: ProjectIdString,
			homeEpoch: IntAboveZero,
			thread: ThreadIdString,
			seat: Schema.Literals(["manager", "chief"]),
			operations: Schema.Array(
				args({
					op: Schema.Literals([
						"add",
						"edit",
						"retire",
						"expire",
						"pin",
						"unpin",
						"forget",
						"promote",
						"restore",
					]),
					subject: Schema.String,
					category: Schema.optionalKey(
						Schema.Literals([
							"profile",
							"preference",
							"decision",
							"knowledge",
							"lesson",
							"owner",
							"informing",
							"personal",
							"direction",
							"decisions",
							"operations",
							"lessons",
							"references",
							"people",
							"recent",
						]),
					),
					tags: Schema.optionalKey(
						Schema.Array(
							Schema.String.pipe(
								Schema.check(
									Schema.makeFilter((value) => {
										const trimmed = value.trim();
										return trimmed.length >= 1 && trimmed.length <= 48;
									}),
								),
							),
						).pipe(Schema.check(Schema.isMaxLength(16))),
					),
					slug: Schema.optionalKey(
						Schema.String.pipe(
							Schema.check(
								Schema.makeFilter((value) => {
									const trimmed = value.trim();
									return trimmed.length >= 1 && trimmed.length <= 96;
								}),
							),
						),
					),
					conflictNote: Schema.optionalKey(
						Schema.NullOr(Schema.String.pipe(Schema.check(Schema.isMaxLength(400)))),
					),
					text: Schema.optionalKey(Schema.String),
					why: Schema.optionalKey(Schema.String),
					howToApply: Schema.optionalKey(Schema.String),
					appliesWhen: Schema.optionalKey(Schema.String),
					avoid: Schema.optionalKey(Schema.String),
					area: Schema.optionalKey(Schema.String),
					validUntil: Schema.optionalKey(Schema.String),
					privacy: Schema.optionalKey(Schema.Literals(["normal", "owner_private"])),
					reason: Schema.String,
					sourceRef: Schema.optionalKey(Schema.String),
					quote: Schema.optionalKey(
						Schema.String.pipe(
							Schema.check(Schema.makeFilter((value) => [...value].length <= 400)),
						),
					),
					expectedRevision: Schema.optionalKey(NonNegInt),
				}),
			).pipe(Schema.check(Schema.isMinLength(1))),
			sources: OptionalMemorySources,
		}),
		result: OperationReceipt,
	},
	"account.memory.citation": {
		mutation: true,
		replay: "idempotent_receipt",
		params: stored({
			account: AccountIdString,
			project: ProjectIdString,
			homeEpoch: IntAboveZero,
			at: NonNegInt,
			ids: Schema.Array(NonEmptyText).pipe(Schema.check(Schema.isMinLength(1))),
		}),
		result: stored({ accepted: Schema.Literal(true) }),
	},
	"account.memory.preference": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			account: AccountIdString,
			project: ProjectIdString,
			homeEpoch: IntAboveZero,
			entry: NonEmptyText,
			version: IntAboveZero,
			claim: Schema.NullOr(
				stored({
					category: Schema.Literals(["owner", "informing"]),
					subject: TrimmedText,
					text: TrimmedText,
				}),
			),
		}),
		result: stored({ accepted: Schema.Literal(true) }),
	},
	"account.memory.forget.register": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			account: AccountIdString,
			project: ProjectIdString,
			job: stored({
				jobId: NonEmptyText,
				entryId: NonEmptyText,
				scope: NonEmptyText,
				subjectHash: NonEmptyText,
				sourceHashes: Schema.Array(Schema.String),
				at: NonNegInt,
			}),
		}),
		result: stored({ jobId: NonEmptyText, state: Schema.String }),
	},
	"project.memory.v2.read": {
		mutation: false,
		replay: "safe",
		params: args({
			account: AccountIdString,
			scope: NonEmptyText,
			scopeKind: Schema.Literals(["account", "project"]),
			threadId: ThreadIdString,
			seat: Schema.Literals(["chief", "manager", "staff", "errand", "standalone"]),
			input: Schema.Record(Schema.String, Schema.Unknown),
		}),
		result: stored({ value: Schema.Record(Schema.String, Schema.Unknown) }),
	},
	"project.memory.v2.write": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			account: AccountIdString,
			scope: NonEmptyText,
			scopeKind: Schema.Literals(["account", "project"]),
			threadId: ThreadIdString,
			seat: Schema.Literals(["chief", "manager", "staff", "errand", "standalone"]),
			input: Schema.Record(Schema.String, Schema.Unknown),
			sourceRef: Schema.optionalKey(NonEmptyText),
			ownerCorroborated: Schema.optionalKey(Schema.Boolean),
			ownerSourceIntent: Schema.optionalKey(Schema.String),
		}),
		result: stored({ value: Schema.Record(Schema.String, Schema.Unknown) }),
	},
	"project.memory.v2.standing": {
		mutation: false,
		replay: "safe",
		params: args({
			account: AccountIdString,
			scope: NonEmptyText,
			scopeKind: Schema.Literals(["account", "project"]),
			threadId: ThreadIdString,
			seat: Schema.Literals(["chief", "manager", "staff", "errand", "standalone"]),
			includePrivate: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({
			privateStanding: Schema.optionalKey(Schema.Boolean),
			markdown: Schema.String,
			entryIds: Schema.optionalKey(Schema.Array(NonEmptyText)),
			versions: Schema.Record(Schema.String, NonNegInt),
		}),
	},
	"project.memory.v2.salience": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			account: AccountIdString,
			scope: NonEmptyText,
			scopeKind: Schema.Literals(["account", "project"]),
			threadId: ThreadIdString,
			seat: Schema.Literals(["chief", "manager", "staff", "errand", "standalone"]),
			spanRef: NonEmptyText,
			transcript: NonEmptyText,
			harness: Schema.optionalKey(Schema.String),
			ownerVerified: Schema.optionalKey(Schema.Boolean),
			ownerInputText: Schema.optionalKey(Schema.String),
		}),
		result: stored({
			recorded: Schema.Boolean,
			state: Schema.optionalKey(Schema.String),
			score: Schema.optionalKey(Schema.Finite),
		}),
	},
	"project.memory.forget.erase": {
		mutation: true,
		replay: "unsafe_no_retry",
		params: args({
			account: AccountIdString,
			scope: NonEmptyText,
			scopeKind: Schema.Literals(["account", "project"]),
			job: stored({
				jobId: NonEmptyText,
				entryId: NonEmptyText,
				scope: NonEmptyText,
				subjectHash: NonEmptyText,
				sourceHashes: Schema.Array(Schema.String),
				at: NonNegInt,
			}),
		}),
		result: stored({
			exclusions: Schema.Array(stored({ subjectHash: Schema.String, sourceHash: Schema.String })),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

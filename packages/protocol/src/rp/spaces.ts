import * as Schema from "effect/Schema";
import { DecimalCounter, EmailString, NonEmptyText, SingleLine, UuidString } from "../fields.ts";
import { SecretHandleIdString, ThreadIdString, UuidV7 } from "../ids.ts";
import { stored } from "../schema.ts";
import {
	MailServer,
	OptionalLimit100,
	OptionalLimit200,
	PersonalCollection,
	TrimmedName,
} from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

const MailSendInput = stored({
	name: TrimmedName,
	to: Schema.Array(EmailString),
	cc: Schema.optionalKey(Schema.Array(EmailString)),
	bcc: Schema.optionalKey(Schema.Array(EmailString)),
	subject: SingleLine,
	text: Schema.String,
});

export const spacesContracts = {
	"personal.mail.agent": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			taskId: NonEmptyText,
			toolCallId: NonEmptyText,
			command: Schema.Union([
				stored({ method: Schema.Literal("personal.mail.google.setup"), input: stored({}) }),
				stored({
					method: Schema.Literal("personal.mail.google.connect"),
					input: stored({
						name: TrimmedName,
						mailbox: EmailString,
						clientId: Schema.String.pipe(
							Schema.check(Schema.isPattern(/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/u)),
						),
						secret: stored({ thread: ThreadIdString, handle: SecretHandleIdString }),
						testing: Schema.optionalKey(Schema.Boolean),
					}),
					requestId: UuidV7,
				}),
				stored({
					method: Schema.Literal("personal.mail.google.read"),
					input: stored({
						name: TrimmedName,
						collection: Schema.Literals(["mail", "calendar", "contacts"]),
						page: Schema.optionalKey(NonEmptyText),
						limit: OptionalLimit100,
						id: Schema.optionalKey(NonEmptyText),
					}),
				}),
				stored({
					method: Schema.Literal("personal.mail.google.send"),
					input: MailSendInput,
					requestId: UuidV7,
				}),
				stored({
					method: Schema.Literal("personal.mail.imap.register"),
					input: stored({
						name: TrimmedName,
						mailbox: EmailString,
						username: NonEmptyText,
						imap: MailServer,
						smtp: MailServer,
						secret: stored({ thread: ThreadIdString, handle: SecretHandleIdString }),
						authservId: Schema.optionalKey(NonEmptyText),
					}),
					requestId: UuidV7,
				}),
				stored({
					method: Schema.Literal("personal.mail.imap.read"),
					input: stored({
						name: TrimmedName,
						folder: Schema.optionalKey(NonEmptyText),
						cursor: Schema.optionalKey(
							stored({
								validity: DecimalCounter,
								uid: Schema.Int.pipe(
									Schema.check(
										Schema.isGreaterThanOrEqualTo(0),
										Schema.isLessThanOrEqualTo(4294967295),
									),
								),
							}),
						),
						wait: Schema.optionalKey(Schema.Boolean),
						limit: OptionalLimit200,
					}),
				}),
				stored({
					method: Schema.Literal("personal.mail.smtp.send"),
					input: MailSendInput,
					requestId: UuidV7,
				}),
				stored({
					method: Schema.Literal("personal.mail.connect"),
					input: stored({
						name: TrimmedName,
						provider: Schema.Literal("microsoft"),
						clientId: UuidString,
						tenant: Schema.optionalKey(UuidString),
						mailbox: EmailString,
					}),
					requestId: UuidV7,
				}),
				stored({ method: Schema.Literal("personal.mail.list"), input: stored({}) }),
				stored({
					method: Schema.Literal("personal.mail.sync"),
					input: stored({ name: TrimmedName, collection: PersonalCollection }),
					requestId: UuidV7,
				}),
				stored({
					method: Schema.Literal("personal.mail.read"),
					input: stored({
						name: TrimmedName,
						collection: PersonalCollection,
						after: Schema.optionalKey(Schema.String),
						limit: OptionalLimit200,
					}),
				}),
				stored({
					method: Schema.Literal("personal.mail.microsoft.send"),
					input: MailSendInput,
					requestId: UuidV7,
				}),
			]),
		}),
		result: stored({ value: Schema.Record(Schema.String, Schema.Json) }),
	},
	"apple.personal.agent": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			threadId: ThreadIdString,
			taskId: NonEmptyText,
			toolCallId: NonEmptyText,
			method: Schema.Literals([
				"apple.status",
				"apple.calendar.list",
				"apple.calendar.create",
				"apple.reminders.list",
				"apple.reminders.write",
				"apple.contacts.search",
				"apple.notes.search",
			]),
			input: Schema.Unknown,
		}),
		result: Schema.Unknown,
	},
	"spaces.agent": {
		kind: "request",
		mutation: true,
		params: stored({
			threadId: ThreadIdString,
			taskId: NonEmptyText,
			toolCallId: NonEmptyText,
			method: Schema.Literals([
				"spaces.list",
				"spaces.get",
				"spaces.create",
				"spaces.update",
				"spaces.query",
				"spaces.mutate",
				"spaces.delete",
			]),
			input: Schema.Record(Schema.String, Schema.Unknown),
			requestId: UuidV7,
		}),
		result: Schema.Unknown,
	},
} satisfies Readonly<Record<string, RpMethodContract>>;

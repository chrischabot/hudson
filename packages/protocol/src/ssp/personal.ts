import * as Schema from "effect/Schema";
import {
	DecimalCounter,
	EmailString,
	IsoDateTime,
	NonEmptyText,
	NonNegInt,
	SingleLine,
	UuidString,
	ValidUrl,
} from "../fields.ts";
import { SecretHandleIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	MailServer,
	OptionalLimit50,
	OptionalLimit100,
	OptionalLimit200,
	PersonalCollection,
	TrimmedName,
} from "../shapes.ts";
import { TrimmedLabel, TrimmedTitle } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

const MailSendContract = {
	mutation: true,
	replay: "unsafe_no_retry",
	params: args({
		name: TrimmedName,
		to: Schema.Array(EmailString),
		cc: Schema.optionalKey(Schema.Array(EmailString)),
		bcc: Schema.optionalKey(Schema.Array(EmailString)),
		subject: SingleLine,
		text: Schema.String,
	}),
	result: stored({ state: Schema.Literals(["submitted", "unknown"]), messageId: Schema.String }),
} satisfies SspMethodContract;

const MailConnection = stored({
	name: TrimmedName,
	provider: Schema.Literals(["microsoft", "imap", "google"]),
	mailbox: EmailString,
	state: Schema.Literals(["needs_sign_in", "connected", "identity_mismatch"]),
});

export const personalContracts = {
	"personal.mail.google.setup": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({ steps: Schema.Array(Schema.String) }),
	},
	"personal.mail.google.connect": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: TrimmedName,
			mailbox: EmailString,
			clientId: Schema.String.pipe(
				Schema.check(Schema.isPattern(/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/u)),
			),
			secret: stored({ thread: ThreadIdString, handle: SecretHandleIdString }),
			testing: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({
			connection: MailConnection,
			url: Schema.optionalKey(ValidUrl),
			setup: Schema.Array(Schema.String),
		}),
	},
	"personal.mail.google.read": {
		mutation: false,
		replay: "safe",
		params: args({
			name: TrimmedName,
			collection: Schema.Literals(["mail", "calendar", "contacts"]),
			page: Schema.optionalKey(NonEmptyText),
			limit: OptionalLimit100,
			id: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({
			records: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
			next: Schema.optionalKey(Schema.String),
		}),
	},
	"personal.mail.google.send": MailSendContract,
	"personal.mail.imap.register": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: TrimmedName,
			mailbox: EmailString,
			username: NonEmptyText,
			imap: MailServer,
			smtp: MailServer,
			secret: stored({ thread: ThreadIdString, handle: SecretHandleIdString }),
			authservId: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({ connection: MailConnection }),
	},
	"personal.mail.imap.read": {
		mutation: false,
		replay: "safe",
		params: args({
			name: TrimmedName,
			folder: Schema.optionalKey(NonEmptyText),
			cursor: Schema.optionalKey(
				stored({
					validity: DecimalCounter,
					uid: Schema.Int.pipe(
						Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(4294967295)),
					),
				}),
			),
			wait: Schema.optionalKey(Schema.Boolean),
			limit: OptionalLimit200,
		}),
		result: stored({
			messages: Schema.Array(
				stored({ validity: Schema.String, uid: Schema.Int, text: Schema.String }),
			),
		}),
	},
	"personal.mail.smtp.send": MailSendContract,
	"personal.mail.connect": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: TrimmedName,
			provider: Schema.Literal("microsoft"),
			clientId: UuidString,
			tenant: Schema.optionalKey(UuidString),
			mailbox: EmailString,
		}),
		result: stored({ connection: MailConnection, url: Schema.optionalKey(ValidUrl) }),
	},
	"personal.mail.list": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({ connections: Schema.Array(MailConnection) }),
	},
	"personal.mail.sync": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ name: TrimmedName, collection: PersonalCollection }),
		result: stored({ received: NonNegInt, removed: NonNegInt }),
	},
	"personal.mail.read": {
		mutation: false,
		replay: "safe",
		params: args({
			name: TrimmedName,
			collection: PersonalCollection,
			after: Schema.optionalKey(Schema.String),
			limit: OptionalLimit200,
		}),
		result: stored({
			records: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
			after: Schema.optionalKey(Schema.String),
		}),
	},
	"personal.mail.microsoft.send": MailSendContract,
	"apple.status": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			available: Schema.Boolean,
			platform: Schema.String,
			reason: Schema.optionalKey(Schema.Literals(["macos_only", "osascript_missing"])),
			apps: Schema.Array(Schema.String),
		}),
	},
	"apple.calendar.list": {
		mutation: false,
		replay: "safe",
		params: args({
			fromIso: Schema.optionalKey(IsoDateTime),
			toIso: Schema.optionalKey(IsoDateTime),
			calendar: Schema.optionalKey(TrimmedTitle),
			limit: OptionalLimit100,
		}),
		result: stored({
			unavailable: Schema.optionalKey(Schema.Boolean),
			reason: Schema.optionalKey(Schema.String),
			guidance: Schema.optionalKey(Schema.String),
			events: Schema.Array(
				stored({
					id: Schema.String,
					calendar: Schema.String,
					title: Schema.String,
					startIso: Schema.String,
					endIso: Schema.String,
					allDay: Schema.optionalKey(Schema.Boolean),
					location: Schema.optionalKey(Schema.String),
					notes: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	},
	"apple.calendar.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			title: TrimmedLabel,
			startIso: IsoDateTime,
			endIso: IsoDateTime,
			calendar: Schema.optionalKey(TrimmedTitle),
			location: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(300)))),
			notes: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(2000)))),
			allDay: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({
			unavailable: Schema.optionalKey(Schema.Boolean),
			state: Schema.optionalKey(Schema.Literals(["completed", "unknown"])),
			reason: Schema.optionalKey(Schema.String),
			guidance: Schema.optionalKey(Schema.String),
			event: Schema.optionalKey(
				stored({
					id: Schema.String,
					calendar: Schema.String,
					title: Schema.String,
					startIso: Schema.String,
					endIso: Schema.String,
				}),
			),
		}),
	},
	"apple.reminders.list": {
		mutation: false,
		replay: "safe",
		params: args({
			list: Schema.optionalKey(TrimmedTitle),
			includeCompleted: Schema.optionalKey(Schema.Boolean),
			limit: OptionalLimit100,
		}),
		result: stored({
			unavailable: Schema.optionalKey(Schema.Boolean),
			reason: Schema.optionalKey(Schema.String),
			guidance: Schema.optionalKey(Schema.String),
			reminders: Schema.Array(
				stored({
					id: Schema.String,
					list: Schema.String,
					title: Schema.String,
					completed: Schema.Boolean,
					dueIso: Schema.optionalKey(Schema.String),
					notes: Schema.optionalKey(Schema.String),
					priority: Schema.optionalKey(Schema.Finite),
				}),
			),
		}),
	},
	"apple.reminders.write": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			action: Schema.Literals(["create", "complete"]),
			title: Schema.optionalKey(TrimmedLabel),
			reminderId: Schema.optionalKey(TrimmedLabel),
			list: Schema.optionalKey(TrimmedTitle),
			dueIso: Schema.optionalKey(IsoDateTime),
			notes: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(2000)))),
		}).pipe(
			Schema.check(
				Schema.makeFilter(
					(value) =>
						(value.action !== "create" || Boolean(value.title)) &&
						(value.action !== "complete" || Boolean(value.reminderId || value.title)),
				),
			),
		),
		result: stored({
			unavailable: Schema.optionalKey(Schema.Boolean),
			state: Schema.optionalKey(Schema.Literals(["completed", "unknown"])),
			reason: Schema.optionalKey(Schema.String),
			guidance: Schema.optionalKey(Schema.String),
			reminder: Schema.optionalKey(
				stored({
					id: Schema.String,
					list: Schema.String,
					title: Schema.String,
					completed: Schema.Boolean,
					dueIso: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	},
	"apple.contacts.search": {
		mutation: false,
		replay: "safe",
		params: args({ query: TrimmedTitle, limit: OptionalLimit50 }),
		result: stored({
			unavailable: Schema.optionalKey(Schema.Boolean),
			reason: Schema.optionalKey(Schema.String),
			guidance: Schema.optionalKey(Schema.String),
			contacts: Schema.Array(
				stored({
					id: Schema.String,
					name: Schema.String,
					organization: Schema.optionalKey(Schema.String),
					emails: Schema.Array(Schema.String),
					phones: Schema.Array(Schema.String),
				}),
			),
		}),
	},
	"apple.notes.search": {
		mutation: false,
		replay: "safe",
		params: args({
			query: TrimmedTitle,
			folder: Schema.optionalKey(TrimmedTitle),
			limit: Schema.optionalKey(
				Schema.Int.pipe(
					Schema.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(30)),
				),
			),
		}),
		result: stored({
			unavailable: Schema.optionalKey(Schema.Boolean),
			reason: Schema.optionalKey(Schema.String),
			guidance: Schema.optionalKey(Schema.String),
			notes: Schema.Array(
				stored({
					id: Schema.String,
					folder: Schema.String,
					title: Schema.String,
					modifiedIso: Schema.optionalKey(Schema.String),
					snippet: Schema.String,
				}),
			),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

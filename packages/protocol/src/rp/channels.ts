import * as Schema from "effect/Schema";
import { Hex64, NonEmptyText, NonNegInt, ValidUrl } from "../fields.ts";
import {
	BindingIdString,
	ChannelAttachmentIdString,
	OutboundMessageIdString,
	ProjectIdString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero, OperationReceipt, OptionalLimit50, StaffBinding } from "../shapes.ts";
import type { RpMethodContract } from "./internal.ts";

const OptionalPlan = Schema.optionalKey(
	stored({
		title: Schema.String,
		tasks: Schema.Array(
			stored({
				id: Schema.String,
				title: Schema.String,
				status: Schema.Literals(["pending", "in_progress", "complete", "error"]),
			}),
		),
	}),
);

const OptionalChannelFiles = Schema.optionalKey(
	Schema.Array(
		stored({
			attachmentId: ChannelAttachmentIdString,
			kind: Schema.Literals(["image", "file", "audio", "voice", "video"]),
			mimeType: Schema.String,
			bytes: NonNegInt,
			r2Key: Schema.String,
			sha256: Hex64,
			name: Schema.optionalKey(Schema.String),
		}),
	),
);

export const channelsContracts = {
	"channel.file.stage": {
		kind: "request",
		mutation: true,
		params: stored({
			attachmentId: ChannelAttachmentIdString,
			kind: Schema.Literals(["image", "file", "audio", "voice", "video"]),
			mimeType: NonEmptyText,
			bytes: Schema.Int.pipe(
				Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(26214400)),
			),
			sha256: Hex64,
			name: Schema.optionalKey(Schema.String),
			requestId: UuidV7,
		}),
		result: stored({
			attachmentId: ChannelAttachmentIdString,
			kind: Schema.Literals(["image", "file", "audio", "voice", "video"]),
			mimeType: NonEmptyText,
			bytes: Schema.Int.pipe(
				Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(26214400)),
			),
			sha256: Hex64,
			name: Schema.optionalKey(Schema.String),
			r2Key: NonEmptyText,
		}),
	},
	"channel.mirror.origin": {
		kind: "request",
		mutation: false,
		params: stored({}),
		result: stored({ origin: Schema.NullOr(ValidUrl) }),
	},
	"channel.output": {
		kind: "request",
		mutation: true,
		params: stored({
			bindingId: BindingIdString,
			receipt: Schema.optionalKey(Schema.Literal(true)),
			frame: Schema.Union([
				stored({
					outboundId: OutboundMessageIdString,
					conversationId: NonEmptyText,
					replyTo: Schema.optionalKey(Schema.String),
					t: Schema.Literal("stream.open"),
					recipientUserId: Schema.optionalKey(Schema.String),
					plan: OptionalPlan,
				}),
				stored({
					outboundId: OutboundMessageIdString,
					t: Schema.Literal("stream.delta"),
					seq: IntAboveZero,
					text: Schema.optionalKey(Schema.String),
					step: Schema.optionalKey(
						stored({
							id: Schema.String,
							title: Schema.String,
							status: Schema.Literals(["pending", "in_progress", "complete", "error"]),
						}),
					),
					plan: OptionalPlan,
				}),
				stored({
					outboundId: OutboundMessageIdString,
					t: Schema.Literal("stream.close"),
					finalMarkdown: Schema.String,
					plan: OptionalPlan,
					files: OptionalChannelFiles,
				}),
				stored({
					outboundId: OutboundMessageIdString,
					conversationId: NonEmptyText,
					replyTo: Schema.optionalKey(Schema.String),
					t: Schema.Literal("post"),
					markdown: Schema.String,
					files: OptionalChannelFiles,
				}),
			]),
			requestId: UuidV7,
		}),
		result: stored({
			t: Schema.Literal("ch.out.ack"),
			outboundId: OutboundMessageIdString,
			state: Schema.String,
			platformMessageIds: Schema.optionalKey(Schema.Array(Schema.String)),
			errorKind: Schema.optionalKey(Schema.String),
			requestId: NonEmptyText,
		}),
	},
	"channel.tool": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			call: Schema.Union([
				args({
					tool: Schema.Literal("read"),
					args: args({
						bindingId: BindingIdString,
						conversationId: NonEmptyText,
						scope: Schema.optionalKey(Schema.Literals(["room", "conversation"])),
						direction: Schema.optionalKey(Schema.Literals(["backward", "forward"])),
						limit: OptionalLimit50,
						cursor: Schema.optionalKey(NonEmptyText),
					}),
				}),
				args({
					tool: Schema.Literal("status"),
					args: args({
						bindingId: Schema.optionalKey(BindingIdString),
						conversationId: Schema.optionalKey(NonEmptyText),
					}).pipe(
						Schema.check(
							Schema.makeFilter(
								(value) => value.conversationId === undefined || value.bindingId !== undefined,
							),
						),
					),
				}),
				args({
					tool: Schema.Literal("contact"),
					args: args({ bindingId: BindingIdString, recipient: NonEmptyText }),
				}),
				args({
					tool: Schema.Literal("handoff"),
					args: args({
						bindingId: BindingIdString,
						conversationId: NonEmptyText,
						projectId: ProjectIdString,
					}),
				}),
				args({ tool: Schema.Literal("owner"), args: args({}) }),
			]),
		}),
		result: stored({ result: Schema.Json }),
	},
	"agent.notify": {
		kind: "request",
		mutation: true,
		params: stored({
			requestId: UuidV7,
			taskId: NonEmptyText,
			toolCallId: NonEmptyText,
			input: args({
				urgency: Schema.Literals(["routine", "important", "urgent"]),
				markdown: NonEmptyText,
				fold_key: Schema.optionalKey(NonEmptyText),
				link: Schema.optionalKey(NonEmptyText),
			}),
			binding: Schema.optionalKey(StaffBinding),
		}),
		result: OperationReceipt,
	},
} satisfies Readonly<Record<string, RpMethodContract>>;

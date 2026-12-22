import * as Schema from "effect/Schema";
import { CompactJws, Hex64, NonEmptyText, NonNegInt, TraceParent } from "../fields.ts";
import {
	BindingIdString,
	DecisionIdString,
	HostIdString,
	MessageIdString,
	ProjectIdString,
	ThreadIdString,
	ThreadRefString,
	WorkItemIdString,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero, OptionalLimit100 } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const ChannelPostParams = args({
	bindingId: NonEmptyText,
	conversationId: NonEmptyText,
	markdown: NonEmptyText,
	threadId: Schema.optionalKey(ThreadRefString),
	replyTo: Schema.optionalKey(NonEmptyText),
});

const ChannelOutputAck = stored({
	t: Schema.Literal("ch.out.ack"),
	outboundId: NonEmptyText,
	state: NonEmptyText,
	platformMessageIds: Schema.optionalKey(Schema.Array(Schema.String)),
	errorKind: Schema.optionalKey(Schema.String),
	requestId: NonEmptyText,
});

const ChannelBinding = stored({
	bindingId: BindingIdString,
	platform: Schema.String,
	label: Schema.String,
	runtime: Schema.String,
	listenerHost: Schema.optionalKey(HostIdString),
	listenerLive: Schema.optionalKey(Schema.Boolean),
	status: Schema.String,
	statusReason: Schema.optionalKey(Schema.String),
	strangerPolicy: Schema.String,
	profile: Schema.optionalKey(stored({ selfIdentify: Schema.optionalKey(Schema.Boolean) })),
	lastInboundAt: Schema.optionalKey(NonNegInt),
	whatsapp: Schema.optionalKey(
		stored({
			month: Schema.String,
			serviceReplyCount: Schema.optionalKey(NonNegInt),
			openConversations: NonNegInt,
			conversation: Schema.optionalKey(
				stored({ mode: Schema.String, endsAt: Schema.optionalKey(NonNegInt) }),
			),
		}),
	),
	lastOutboundAt: Schema.optionalKey(NonNegInt),
	createdAt: NonNegInt,
	updatedAt: NonNegInt,
});

export const channelsContracts = {
	"channel.bindings.list": {
		mutation: false,
		replay: "safe",
		params: args({
			status: Schema.optionalKey(
				args({
					bindingId: Schema.optionalKey(BindingIdString),
					conversationId: Schema.optionalKey(NonEmptyText),
				}).pipe(
					Schema.check(
						Schema.makeFilter(
							(value) => value.conversationId === undefined || value.bindingId !== undefined,
						),
					),
				),
			),
		}),
		result: stored({ bindings: Schema.Array(ChannelBinding) }),
	},
	"channel.binding.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			platform: Schema.String,
			label: Schema.String,
			runtime: Schema.Literals(["gateway", "listener", "local"]),
			listenerHost: Schema.optionalKey(HostIdString),
			secrets: Schema.Record(Schema.String, Schema.String),
			profile: Schema.optionalKey(args({ selfIdentify: Schema.Boolean })),
			strangerPolicy: Schema.optionalKey(Schema.Literals(["silent", "pairing"])),
		}),
		result: stored({
			binding: ChannelBinding,
			webhookUrl: Schema.optionalKey(Schema.String),
			setup: Schema.optionalKey(
				stored({
					steps: Schema.Array(Schema.String),
					manifest: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
				}),
			),
		}),
	},
	"channel.binding.update": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			bindingId: BindingIdString,
			label: Schema.optionalKey(Schema.String),
			runtime: Schema.optionalKey(Schema.Literals(["gateway", "listener", "local"])),
			listenerHost: Schema.optionalKey(HostIdString),
			secrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
			profile: Schema.optionalKey(args({ selfIdentify: Schema.Boolean })),
			strangerPolicy: Schema.optionalKey(Schema.Literals(["silent", "pairing"])),
			status: Schema.optionalKey(Schema.Literals(["active", "paused"])),
		}),
		result: stored({ binding: ChannelBinding }),
	},
	"channel.binding.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ bindingId: BindingIdString }),
		result: stored({}),
	},
	"channel.binding.check": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ bindingId: BindingIdString, send: Schema.optionalKey(Schema.Boolean) }),
		result: stored({
			checks: stored({
				credential: Schema.String,
				inbound: Schema.String,
				outbound: Schema.String,
			}),
			detail: Schema.optionalKey(Schema.String),
		}),
	},
	"channel.link.begin": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ bindingId: BindingIdString }),
		result: stored({ code: Schema.String, expiresAt: NonNegInt, instructions: Schema.String }),
	},
	"channel.identities.list": {
		mutation: false,
		replay: "safe",
		params: args({ bindingId: BindingIdString }),
		result: stored({
			identities: Schema.Array(
				stored({
					platformUserId: Schema.String,
					principalKind: Schema.String,
					principalId: Schema.String,
					display: Schema.optionalKey(Schema.String),
					linkedAt: NonNegInt,
					linkedBy: Schema.String,
				}),
			),
			strangers: Schema.Array(
				stored({
					platformUserId: Schema.String,
					firstSeen: NonNegInt,
					lastSeen: NonNegInt,
					count: NonNegInt,
				}),
			),
		}),
	},
	"channel.identity.approve": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			bindingId: BindingIdString,
			platformUserId: Schema.String,
			principalKind: Schema.Literal("known_contact"),
			display: Schema.optionalKey(Schema.String),
		}),
		result: stored({ principalId: Schema.String }),
	},
	"channel.identity.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ bindingId: BindingIdString, platformUserId: Schema.String }),
		result: stored({}),
	},
	"channel.routes.list": {
		mutation: false,
		replay: "safe",
		params: args({ bindingId: Schema.optionalKey(BindingIdString) }),
		result: stored({
			routes: Schema.Array(
				stored({
					bindingId: BindingIdString,
					matchValue: Schema.String,
					targetId: Schema.optionalKey(Schema.String),
					observeAmbient: Schema.Boolean,
					matchKind: Schema.String,
					targetKind: Schema.String,
					busyMode: Schema.String,
				}),
			),
		}),
	},
	"channel.route.put": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			route: args({
				bindingId: BindingIdString,
				matchValue: Schema.String,
				targetId: Schema.optionalKey(Schema.String),
				observeAmbient: Schema.Boolean,
				matchKind: Schema.Literals(["conversation", "channel", "binding"]),
				targetKind: Schema.Literals(["chief", "manager", "events_only"]),
				busyMode: Schema.Literals(["followUp", "steer"]),
			}),
		}),
		result: stored({}),
	},
	"channel.route.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			bindingId: BindingIdString,
			matchKind: Schema.Literals(["conversation", "channel", "binding"]),
			matchValue: Schema.String,
		}),
		result: stored({}),
	},
	"channel.notices.list": {
		mutation: false,
		replay: "safe",
		params: args({ limit: OptionalLimit100, cursor: Schema.optionalKey(Schema.String) }),
		result: stored({
			notices: Schema.Array(
				stored({
					noticeId: Schema.String,
					at: NonNegInt,
					urgency: Schema.String,
					markdown: Schema.String,
					foldKey: Schema.optionalKey(Schema.String),
					link: Schema.optionalKey(Schema.String),
					fromThreadId: ThreadIdString,
					disposition: Schema.String,
					bindingId: Schema.optionalKey(BindingIdString),
				}),
			),
			nextCursor: Schema.optionalKey(Schema.String),
		}),
	},
	"channel.notify.preferences.get": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			timezone: Schema.String,
			quietHours: Schema.NullOr(
				stored({
					start: Schema.String,
					end: Schema.String,
				}),
			),
			focus: Schema.NullOr(
				stored({
					threads: Schema.Array(Schema.String),
					until: Schema.Int,
				}),
			),
			revision: NonNegInt,
		}),
	},
	"channel.notify.preferences": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			quietHours: Schema.NullOr(
				args({
					start: Schema.String.pipe(Schema.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/u))),
					end: Schema.String.pipe(Schema.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/u))),
				}),
			),
			timezone: Schema.optionalKey(Schema.String),
			order: Schema.optionalKey(Schema.Array(Schema.String)),
			focus: Schema.optionalKey(
				Schema.NullOr(
					args({
						threads: Schema.Array(Schema.String).pipe(Schema.check(Schema.isMaxLength(64))),
						until: Schema.Int,
					}),
				),
			),
		}),
		result: stored({ rev: NonNegInt, applied: Schema.Boolean }),
	},
	"channel.send": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ChannelPostParams,
		result: ChannelOutputAck,
	},
	"channel.reply": {
		mutation: true,
		replay: "idempotent_receipt",
		params: ChannelPostParams,
		result: ChannelOutputAck,
	},
	"channel.sync": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({}),
		result: stored({ syncedBindingIds: Schema.Array(NonEmptyText) }),
	},
	"channel.card.answer": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			interactionId: NonEmptyText,
			choice: NonEmptyText,
			expectedRevision: IntAboveZero,
			threadId: Schema.optionalKey(ThreadRefString),
			bindingId: Schema.optionalKey(NonEmptyText),
			platformMessageId: Schema.optionalKey(NonEmptyText),
			actor: Schema.optionalKey(NonEmptyText),
			answerId: Schema.optionalKey(NonEmptyText),
			resolution: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
		}),
		result: stored({
			accepted: Schema.Boolean,
			reason: Schema.optionalKey(
				Schema.Literals(["not_found", "already_resolved", "revision_conflict"]),
			),
			answerId: NonEmptyText,
			state: Schema.NullOr(
				stored({
					interactionId: NonEmptyText,
					threadId: NonEmptyText,
					revision: IntAboveZero,
					resolved: Schema.Boolean,
					winnerAnswerId: Schema.NullOr(Schema.String),
					winnerChoice: Schema.NullOr(Schema.String),
					winnerActor: Schema.NullOr(Schema.String),
				}),
			),
		}),
	},
	"chief.briefing": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ dispatch: Schema.optionalKey(Schema.Boolean) }),
		result: stored({
			briefing: Schema.NullOr(
				stored({
					occurrenceKey: NonEmptyText,
					localDate: NonEmptyText,
					body: Schema.String,
					digest: NonEmptyText,
					replayed: Schema.Boolean,
					deliveredTo: Schema.NullOr(Schema.String),
				}),
			),
		}),
	},
	"message.deliver": {
		mutation: true,
		replay: "idempotent_receipt",
		params: Schema.Union([
			args({
				sourceThreadId: ThreadIdString,
				targetThreadId: ThreadIdString,
				evidence: Schema.Union([
					args({
						kind: Schema.Literal("project"),
						projectId: ProjectIdString,
						grantToken: CompactJws,
					}),
					args({ kind: Schema.Literal("delegation"), token: CompactJws }),
				]),
				input: args({
					content: Schema.Array(
						Schema.Union([
							args({ type: Schema.Literal("text"), text: Schema.String }),
							args({ type: Schema.Literal("image"), sha256: Hex64, mediaType: NonEmptyText }),
						]),
					),
					data: Schema.Union([
						stored({
							causeTrace: Schema.optionalKey(TraceParent),
							messageId: MessageIdString,
							projectId: ProjectIdString,
							type: Schema.String,
							from: Schema.String,
							to: Schema.String,
							authority: Schema.String,
							sentAt: NonNegInt,
							inReplyTo: Schema.optionalKey(MessageIdString),
							workItemId: Schema.optionalKey(WorkItemIdString),
							commandId: Schema.optionalKey(Schema.String),
							decisionId: Schema.optionalKey(DecisionIdString),
							contextRev: Schema.optionalKey(Schema.String),
							channel: Schema.optionalKey(Schema.String),
							derivedFrom: Schema.optionalKey(Schema.Array(Schema.String)),
							cascadeDepth: Schema.Union([Schema.Literal(0), Schema.Literal(1)]),
							body: Schema.String.pipe(
								Schema.check(Schema.makeFilter((value) => [...value].length <= 16000)),
							),
						}),
						Schema.Record(Schema.String, Schema.Json).pipe(
							Schema.check(Schema.makeFilter((record) => !("messageId" in record))),
						),
					]),
					whenBusy: Schema.Literals(["steer", "followUp"]),
				}),
			}),
			args({
				sourceThreadId: ThreadIdString,
				targetThreadId: ThreadIdString,
				evidence: Schema.Union([
					args({
						kind: Schema.Literal("project"),
						projectId: ProjectIdString,
						grantToken: CompactJws,
					}),
					args({ kind: Schema.Literal("delegation"), token: CompactJws }),
				]),
				signal: args({ signal: NonEmptyText, key: NonEmptyText, value: Schema.Json }),
			}),
		]),
		result: stored({ status: Schema.String }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

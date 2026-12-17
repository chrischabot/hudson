import * as Schema from "effect/Schema";
import { BpMcpPromptsListResult } from "../bp.ts";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import {
	InferenceProfileIdString,
	InteractionIdString,
	SecretHandleIdString,
	ThreadIdString,
	UuidV7,
} from "../ids.ts";
import { stored } from "../schema.ts";
import { IntAboveZero, McpPromptMessages } from "../shapes.ts";
import { InferencePin, type RpMethodContract } from "./internal.ts";

export const threadRuntimeContracts = {
	"thread.pin.read": {
		kind: "request",
		mutation: false,
		params: stored({
			threadId: ThreadIdString,
			requestId: UuidV7,
			commandDigest: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z2-7]{26}$/u))),
		}),
		result: Schema.Union([
			stored({
				kind: Schema.Literal("current"),
				snapshot: stored({ pin: InferencePin, running: Schema.Boolean }),
			}),
			stored({ kind: Schema.Literal("committed"), pin: InferencePin }),
		]),
	},
	"thread.pin.commit": {
		kind: "request",
		mutation: true,
		params: stored({
			threadId: ThreadIdString,
			requestId: UuidV7,
			commandDigest: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z2-7]{26}$/u))),
			expected: stored({ pin: InferencePin, running: Schema.Boolean }),
			change: stored({
				pin: InferencePin,
				beginsEpoch: Schema.Boolean,
				omitEncryptedReasoning: Schema.Boolean,
				notice: Schema.optionalKey(
					Schema.Union([
						stored({
							kind: Schema.Literal("inference.profile_changed"),
							from: InferenceProfileIdString,
							to: InferenceProfileIdString,
						}),
						stored({
							kind: Schema.Literal("inference.model_changed"),
							from: NonEmptyText,
							to: NonEmptyText,
						}),
						stored({ kind: Schema.Literal("inference.reasoning_rejected"), model: NonEmptyText }),
					]),
				),
			}),
		}),
		result: stored({ pin: InferencePin }),
	},
	"thread.mcpSecrets": {
		kind: "request",
		mutation: true,
		params: stored({
			threadId: ThreadIdString,
			interactionId: InteractionIdString,
			remember: Schema.Boolean,
			requestId: UuidV7,
		}),
		result: stored({ handles: Schema.Record(NonEmptyText, SecretHandleIdString) }),
	},
	"thread.mcpPrompt": {
		kind: "request",
		mutation: false,
		params: Schema.Union([
			stored({
				method: Schema.Literal("mcp.prompts.list"),
				params: stored({ threadId: ThreadIdString }),
			}),
			stored({
				method: Schema.Literal("mcp.prompts.get"),
				params: stored({
					threadId: ThreadIdString,
					server: Schema.String,
					name: Schema.String,
					arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
				}),
			}),
			stored({
				method: Schema.Literal("mcp.complete"),
				params: stored({
					threadId: ThreadIdString,
					server: Schema.String,
					ref: Schema.Json,
					argument: stored({ name: Schema.String, value: Schema.String }),
				}),
			}),
		]),
		result: Schema.Union([
			BpMcpPromptsListResult,
			McpPromptMessages,
			stored({ values: Schema.Array(Schema.String), hasMore: Schema.Boolean }),
		]),
	},
	"command.started": {
		kind: "notification",
		mutation: false,
		params: stored({
			cmdId: Schema.String,
			taskId: NonNegInt,
			pid: IntAboveZero,
			ttlAt: NonNegInt,
		}),
	},
} satisfies Readonly<Record<string, RpMethodContract>>;

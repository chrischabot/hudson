import { type RegisteredTool, ToolExecutionError } from "@hudson/agent/types";
import { deriveUuidv7ForCause } from "@hudson/shared/identity";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";

const text = (description: string) => ({ type: "string", minLength: 1, description });
const groupIds = {
	type: "array",
	items: { type: "string" },
	description: "Event group IDs.",
};
const alternatives = {
	anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
};
const match = {
	type: "object",
	description: "Event fields that select the events.",
	properties: {
		provider: { type: "string" },
		type: { type: "string" },
		entity: { type: "string" },
		sourceId: { type: "string" },
		fingerprint: { type: "string" },
		severity_min: { type: "integer", minimum: 1, maximum: 5 },
		sender: { type: "string" },
		labels: alternatives,
		repository: alternatives,
		branch: alternatives,
		channel: alternatives,
		environment: alternatives,
	},
	additionalProperties: false,
};
const hours = {
	type: ["object", "null"],
	properties: {
		start: { type: "string", pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$" },
		end: { type: "string", pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$" },
	},
	required: ["start", "end"],
	additionalProperties: false,
};
const interval = { type: "integer", minimum: 0 };
const severity = { type: "integer", minimum: 1, maximum: 5, description: "Severity from 1 to 5." };

const object = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});

const TOOLS = {
	events_ack: {
		method: "events.disposition.tool",
		description: "Resolve event groups (handled/no_action) or mark tracking to silence repeats.",
		parameters: object(
			{
				group_ids: { ...groupIds, minItems: 1 },
				outcome: { type: "string", enum: ["handled", "no_action", "tracking"] },
				note: { type: "string", description: "Resolution note." },
			},
			["group_ids", "outcome"],
		),
		tags: ["event", "acknowledge", "inbox", "handled"],
		signature:
			"events_ack(args: { group_ids: string[]; outcome: 'handled' | 'no_action' | 'tracking'; note?: string }): Promise<AckResult>;",
	},
	events_snooze: {
		method: "events.disposition.tool",
		description: "Defer groups/matching events until deadline or for_minutes; optional wake_if.",
		parameters: object({
			group_ids: groupIds,
			match,
			until: {
				type: ["integer", "string"],
				description: "Epoch ms or ISO time.",
			},
			for_minutes: { type: "integer", minimum: 1, description: "Minutes." },
			wake_if: {
				description: "Early-wake condition.",
				anyOf: [
					{ type: "string", enum: ["severity_rises", "never"] },
					object({ count_exceeds: { type: "integer", minimum: 0 } }, ["count_exceeds"]),
				],
			},
		}),
		tags: ["event", "snooze", "defer", "later", "remind"],
		signature:
			"events_snooze(args: { group_ids?: string[]; match?: object; until?: number | string; for_minutes?: number; wake_if?: 'severity_rises' | 'never' | { count_exceeds: number } }): Promise<SnoozeResult>;",
	},
	events_mute: {
		method: "events.disposition.tool",
		description: "Mute a source or match with reason (default 168h; null=indefinite).",
		parameters: object(
			{
				source_id: { type: "string", description: "Source ID." },
				match,
				for_hours: {
					type: ["number", "null"],
					exclusiveMinimum: 0,
					description: "Hours, or null.",
				},
				reason: text("Mute reason."),
			},
			["reason"],
		),
		tags: ["event", "mute", "silence", "noisy", "notifications"],
		signature:
			"events_mute(args: { source_id?: string; match?: object; for_hours?: number | null; reason: string }): Promise<MuteRule>;",
	},
	events_subscribe: {
		method: "events.source.tool",
		description: "Subscribe to a webhook provider (owner completes external setup).",
		parameters: object(
			{
				provider: text("Provider (e.g. github, sentry, stripe)."),
				config: {
					type: "object",
					description: "Provider configuration as a JSON object. Use {} for the default settings.",
					additionalProperties: false,
					patternProperties: { "^.*$": {} },
				},
			},
			["provider", "config"],
		),
		tags: ["event", "subscribe", "follow", "webhook", "source"],
		signature:
			"events_subscribe(args: { provider: string; config: Record<string, unknown> }): Promise<{ status: string; source_id: string }>;",
	},
	events_unsubscribe: {
		method: "events.source.tool",
		description: "Remove an event source subscription by source_id.",
		parameters: object({ source_id: text("Source ID.") }, ["source_id"]),
		tags: ["event", "unsubscribe", "unfollow", "source"],
		signature: "events_unsubscribe(args: { source_id: string }): Promise<Receipt>;",
	},
	events_policy: {
		method: "events.source.tool",
		description: "Read wake policy (omit set) or update within owner bounds.",
		parameters: object({
			set: {
				...object({
					timezone: { type: "string", minLength: 1 },
					baseIntervalMs: { type: "integer", minimum: 30000, maximum: 86400000 },
					coalesceWindowMs: interval,
					expediteMs: interval,
					repeatIntervalMs: interval,
					maxIntervalMs: interval,
					offHoursMaxIntervalMs: interval,
					digestMaxWaitMs: interval,
					quietHours: hours,
					activeHours: hours,
				}),
				description: "Fields to update.",
			},
		}),
		tags: ["event", "policy", "wake", "routing", "quiet hours"],
		signature: "events_policy(args: { set?: object }): Promise<WakePolicy>;",
	},
	events_record: {
		method: "events.source.tool",
		description:
			"Record typed observation (or report to chief via to:'chief'); external_id dedups.",
		parameters: object(
			{
				external_id: text("Stable dedup ID."),
				title: text("Short title."),
				severity,
				url: text("Evidence link."),
				to: { type: "string", enum: ["self", "chief"] },
				kind: {
					type: "string",
					enum: [
						"observation",
						"project.blocked",
						"project.decision_needed",
						"project.incident",
						"project.milestone",
					],
				},
			},
			["external_id", "title"],
		),
		tags: ["event", "record", "report", "observation", "chief"],
		signature:
			"events_record(args: { external_id: string; title: string; severity?: 1 | 2 | 3 | 4 | 5; url?: string; to?: 'self' | 'chief'; kind?: string }): Promise<RecordedEvent>;",
	},
} as const;

export const makeEventTools = (input: {
	readonly threadId: string;
	readonly journal: ThreadJournalService;
	readonly call: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<unknown, { readonly message: string }>;
}): readonly RegisteredTool[] =>
	Object.entries(TOOLS).map(
		([name, spec]): RegisteredTool => ({
			name,
			description: spec.description,
			parameters: spec.parameters,
			policy: {
				namespace: "events",
				replay: "idempotent",
				readOnly: false,
				untrusted: false,
				deferred: true,
				tags: [...spec.tags],
				signature: spec.signature,
			},
			execute: (args, ctx) =>
				Effect.gen(function* () {
					const fail = (code: "unavailable" | "failed", message: string) =>
						new ToolExecutionError({ code, toolName: name, message });
					const createdMs = yield* input.journal
						.read((tx) => tx.getTask(ctx.taskId)?.created_ms)
						.pipe(Effect.mapError((error) => fail("failed", error.message)));
					const requestId = yield* deriveUuidv7ForCause(
						createdMs ?? 0,
						"hudson/event-tool/v1",
						input.threadId,
						String(ctx.taskId),
						ctx.callId,
					).pipe(Effect.mapError((error) => fail("failed", error.message)));
					const reply = yield* input
						.call(spec.method, {
							taskId: String(ctx.taskId),
							toolCallId: ctx.callId,
							call: { name, input: args },
							requestId,
						})
						.pipe(Effect.mapError((error) => fail("failed", error.message)));
					const value = (reply as { value?: unknown } | undefined)?.value;
					if (value === undefined)
						return yield* fail("unavailable", "The host returned no result.");
					return {
						content: [{ type: "text" as const, text: JSON.stringify(value) }],
						structured: value as Record<string, unknown>,
					};
				}),
		}),
	);

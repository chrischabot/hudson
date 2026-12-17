import { PositiveInt } from "@hudson/protocol/ids";
import { args, toToolJsonSchema } from "@hudson/protocol/schema";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import { isValidIanaZone } from "./calendar.ts";
import { deriveThreadTimerId, type ThreadTimerId } from "./ids.ts";
import { next, type ScheduleSpec, ScheduleSpecSchema } from "./schedule.ts";

const NonEmptyText = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));
const PositiveFinite = Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)));

const MAX_DATE_MS = 8_640_000_000_000_000;
const HOUR_MS = 3_600_000;

const TimerCreateArgsSchema = args({
	schedule: ScheduleSpecSchema,
	text: NonEmptyText,
	run_limit: Schema.optionalKey(PositiveInt),
	ends_in_hours: Schema.optionalKey(PositiveFinite),
});

const TimerListArgsSchema = args({});

const TimerCancelArgsSchema = args({
	id: NonEmptyText,
});

const TimeToolErrorCodeSchema = Schema.Literals([
	"invalid_args",
	"no_future_occurrence",
	"invalid_expiry",
	"unsupported_writer",
	"execution_failed",
]);

class TimeToolError extends Schema.TaggedError<TimeToolError>()("TimeToolError", {
	code: TimeToolErrorCodeSchema,
	message: Schema.String,
}) {}

type ThreadTimerOneShot = {
	readonly id: ThreadTimerId;
	readonly kind: "once";
	readonly at: number;
	readonly payload: string;
};

type ThreadTimerRepeating = {
	readonly id: ThreadTimerId;
	readonly kind: "cron";
	readonly cron: string;
	readonly timezone: string;
	readonly payload: string;
};

export interface BoundedThreadTimer {
	readonly id: ThreadTimerId;
	readonly schedule: ScheduleSpec;
	readonly payload: string;
	readonly timezone: string;
	readonly runLimit?: number;
	readonly endsAt?: number;
}

interface ThreadTimerCreateResult {
	readonly id: string;
	readonly created: boolean;
}

interface TimeToolApi<Tx, Conversation extends number, Context> {
	readonly callId: string;
	readonly conversationId: Conversation;
	now(): number;
	memo(name: string, candidate: number, context: Context): Promise<number>;
	commit<T>(action: (tx: Tx) => Promise<T>, context: Context): Promise<T>;
}

interface ThreadTimerBindings<Tx, Conversation extends number, Context> {
	readonly timezone: string;
	create(
		tx: Tx,
		conversation: Conversation,
		definition: ThreadTimerOneShot | ThreadTimerRepeating,
		createdAt: number,
	): Promise<ThreadTimerCreateResult>;
	createScheduled?(
		tx: Tx,
		conversation: Conversation,
		definition: BoundedThreadTimer,
		createdAt: number,
	): Promise<ThreadTimerCreateResult>;
	list(conversation: Conversation, context: Context): Promise<readonly { readonly id: string }[]>;
	cancel(id: string, context: Context): Promise<string>;
}

interface TimeToolResult {
	readonly header: string;
	readonly body: string;
}

const decodeTimerCreate = Schema.decodeUnknownSync(TimerCreateArgsSchema);
const decodeTimerList = Schema.decodeUnknownSync(TimerListArgsSchema);
const decodeTimerCancel = Schema.decodeUnknownSync(TimerCancelArgsSchema);

function decodeOrInvalidArgs<A>(decoder: (input: unknown) => A, raw: unknown): A {
	try {
		return decoder(raw);
	} catch (error) {
		throw new TimeToolError({
			code: "invalid_args",
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildTimerCreateJsonSchema(): JsonSchema.JsonSchema {
	const raw = structuredClone(toToolJsonSchema(TimerCreateArgsSchema)) as Record<string, unknown>;
	const properties = raw.properties;
	if (isRecord(properties) && isRecord(properties.schedule)) {
		const variants = properties.schedule.anyOf;
		if (Array.isArray(variants)) {
			for (const variant of variants) {
				if (!isRecord(variant) || !isRecord(variant.properties)) continue;
				for (const key of ["in", "every"] as const) {
					const field = variant.properties[key];
					if (isRecord(field)) {
						delete field.minimum;
						field.description = "Duration in minutes. The scheduler resolution is one minute.";
					}
				}
			}
		}
	}
	return raw as JsonSchema.JsonSchema;
}

const baseToolMeta = {
	namespace: "time",
	exposure: "deferred",
	declaration: "function",
	concurrency: "sequential",
	untrusted: false,
	effect: () => "internal" as const,
	bound: { inlineTokens: 8000, shape: "head" },
} as const;

export const TIME_TOOL_NAMES = {
	create: "time.timer_create",
	list: "time.timer_list",
	cancel: "time.timer_cancel",
} as const;

export function threadTimerNamespace<Tx, Conversation extends number, Context>(
	host: ThreadTimerBindings<Tx, Conversation, Context>,
) {
	type Api = TimeToolApi<Tx, Conversation, Context>;

	const executeCreate = async (
		raw: unknown,
		api: Api,
		context: Context,
	): Promise<TimeToolResult> => {
		const input = decodeOrInvalidArgs(decodeTimerCreate, raw);
		const id = deriveThreadTimerId(api.conversationId, api.callId);
		const createdAt = await api.memo("hudson.timer.createdAt", api.now(), context);
		const schedule = input.schedule;
		const timezone = host.timezone;
		if (!isValidIanaZone(timezone)) {
			throw new TimeToolError({
				code: "execution_failed",
				message: `Invalid host timezone: ${timezone}`,
			});
		}
		let at: number | null;
		try {
			at = next(schedule, createdAt, timezone, { createdAt, id });
		} catch (error) {
			throw new TimeToolError({
				code: "invalid_args",
				message: error instanceof Error ? error.message : String(error),
			});
		}
		if (at === null) {
			throw new TimeToolError({
				code: "no_future_occurrence",
				message: "The timer schedule has no future occurrence",
			});
		}
		const endsAt =
			input.ends_in_hours === undefined ? undefined : createdAt + input.ends_in_hours * HOUR_MS;
		if (endsAt !== undefined && (!Number.isSafeInteger(endsAt) || endsAt > MAX_DATE_MS)) {
			throw new TimeToolError({
				code: "invalid_expiry",
				message: "Timer expiry must resolve to a valid instant",
			});
		}
		const full: BoundedThreadTimer = {
			id,
			schedule,
			timezone,
			payload: input.text,
			...(input.run_limit === undefined ? {} : { runLimit: input.run_limit }),
			...(endsAt === undefined ? {} : { endsAt }),
		};
		const result = await api.commit(async (tx) => {
			if (host.createScheduled) {
				return host.createScheduled(tx, api.conversationId, full, createdAt);
			}
			if (
				(input.run_limit === undefined && endsAt === undefined) ||
				(("in" in schedule || "at" in schedule) && (endsAt === undefined || at <= endsAt))
			) {
				if ("in" in schedule || "at" in schedule) {
					return host.create(
						tx,
						api.conversationId,
						{ id, kind: "once", at, payload: input.text },
						createdAt,
					);
				}
				if ("cron" in schedule) {
					return host.create(
						tx,
						api.conversationId,
						{ id, kind: "cron", cron: schedule.cron, timezone, payload: input.text },
						createdAt,
					);
				}
			}
			throw new TimeToolError({
				code: "unsupported_writer",
				message:
					"This thread runner cannot persist this recurrence or its end condition. Upgrade its timer writer to schedule it.",
			});
		}, context);
		return {
			header: "Timer scheduled.",
			body: JSON.stringify({ id: result.id }),
		};
	};

	const executeList = async (raw: unknown, api: Api, context: Context): Promise<TimeToolResult> => {
		decodeOrInvalidArgs(decodeTimerList, raw);
		return {
			header: "Active conversation timers.",
			body: JSON.stringify(await host.list(api.conversationId, context)),
		};
	};

	const executeCancel = async (
		raw: unknown,
		api: Api,
		context: Context,
	): Promise<TimeToolResult> => {
		const { id } = decodeOrInvalidArgs(decodeTimerCancel, raw);
		const active = await host.list(api.conversationId, context);
		if (!active.some((timer) => timer.id === id)) {
			return { header: "Timer is inactive or absent from this conversation.", body: id };
		}
		return { header: `Timer ${await host.cancel(id, context)}.`, body: id };
	};

	const wrapEffect = (
		fn: (raw: unknown, api: Api, context: Context) => Promise<TimeToolResult>,
	): ((
		raw: unknown,
		api: Api,
		context: Context,
	) => Effect.Effect<TimeToolResult, TimeToolError>) => {
		return (raw, api, context) =>
			Effect.tryPromise({
				try: () => fn(raw, api, context),
				catch: (error) => {
					if (error instanceof TimeToolError) return error;
					return new TimeToolError({
						code: "execution_failed",
						message: error instanceof Error ? error.message : String(error),
					});
				},
			});
	};

	return {
		name: "time" as const,
		summary: "Thread wake reminders.",
		tools: [
			{
				...baseToolMeta,
				name: "timer_create" as const,
				qualifiedName: TIME_TOOL_NAMES.create,
				description:
					"Schedule a wake-up (use only when time triggers action; set run_limit or ends_in_hours if bounded).",
				schema: TimerCreateArgsSchema,
				parameters: buildTimerCreateJsonSchema(),
				replay: "keyed" as const,
				execute: executeCreate,
				executeEffect: wrapEffect(executeCreate),
			},
			{
				...baseToolMeta,
				name: "timer_list" as const,
				qualifiedName: TIME_TOOL_NAMES.list,
				description: "List active timers and next wake times.",
				schema: TimerListArgsSchema,
				parameters: toToolJsonSchema(TimerListArgsSchema),
				replay: "read" as const,
				concurrency: "parallel" as const,
				execute: executeList,
				executeEffect: wrapEffect(executeList),
			},
			{
				...baseToolMeta,
				name: "timer_cancel" as const,
				qualifiedName: TIME_TOOL_NAMES.cancel,
				description: "Cancel an active timer by id (idempotent).",
				schema: TimerCancelArgsSchema,
				parameters: toToolJsonSchema(TimerCancelArgsSchema),
				replay: "idempotent" as const,
				execute: executeCancel,
				executeEffect: wrapEffect(executeCancel),
			},
		],
	};
}

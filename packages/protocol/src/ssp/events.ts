import * as Schema from "effect/Schema";
import { ClockTime, isValidIanaTimeZone, NonEmptyText, NonNegInt } from "../fields.ts";
import {
	AccountIdString,
	BatchIdString,
	EventGroupIdString,
	EventIdString,
	EventSourceIdString,
	HookIdString,
	HostIdString,
	ProjectIdString,
	RuleIdString,
	ThreadIdString,
	ThreadRefString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import {
	EventPolicySettings,
	EventScheduleRows,
	IntAboveZero,
	OperationReceipt,
	OptionalDelayMs,
	OptionalEventFilter,
	OptionalLimit100,
} from "../shapes.ts";
import { ProjectTarget } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

const AccountOrProjectTarget = Schema.Union([
	args({ kind: Schema.Literal("account"), id: AccountIdString }),
	ProjectTarget,
]);

const EventGroup = stored({
	groupId: EventGroupIdString,
	sourceId: EventSourceIdString,
	typeFamily: Schema.String,
	title: Schema.String.pipe(Schema.check(Schema.isPattern(/^[^\p{Cc}\u2028\u2029]{0,120}$/u))),
	severity: Schema.Literals([1, 2, 3, 4, 5]),
	urgency: Schema.String,
	state: Schema.String,
	count: NonNegInt,
	firstAt: NonNegInt,
	lastAt: NonNegInt,
	entity: Schema.optionalKey(Schema.String),
});

const OptionalHours = Schema.NullOr(stored({ start: ClockTime, end: ClockTime }));

const ReceiptResult = stored({ receipt: OperationReceipt });

const HostScheduleRef = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^sch_[A-Za-z0-9][A-Za-z0-9_-]{0,124}$/u)),
);

const ScheduleMinutes = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)));

const HostScheduleSpec = Schema.Union([
	args({ in: ScheduleMinutes }),
	args({ at: NonEmptyText }),
	args({ every: ScheduleMinutes }),
	args({ cron: NonEmptyText }),
	args({ rrule: NonEmptyText }),
]);

const HostScheduleRow = stored({
	schedule_id: HostScheduleRef,
	owner_kind: NonEmptyText,
	owner_id: NonEmptyText,
	job_name: NonEmptyText,
	spec_json: NonEmptyText,
	timezone: NonEmptyText,
	jitter_ms: NonNegInt,
	enabled: Schema.Literals([0, 1]),
	disabled_reason: Schema.NullOr(Schema.String),
	next_due_ms: Schema.NullOr(NonNegInt),
	last_slot_ms: Schema.NullOr(NonNegInt),
	payload_json: NonEmptyText,
	created_ms: NonNegInt,
	updated_ms: NonNegInt,
});

const HostScheduleFields = {
	ownerKind: Schema.optionalKey(NonEmptyText),
	ownerId: Schema.optionalKey(NonEmptyText),
	threadId: Schema.optionalKey(ThreadRefString),
	jobName: Schema.optionalKey(NonEmptyText),
	spec: HostScheduleSpec,
	timezone: Schema.optionalKey(
		Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.makeFilter(isValidIanaTimeZone))),
	),
	exact: Schema.optionalKey(Schema.Boolean),
	payload: Schema.optionalKey(Schema.Json),
};

const HostScheduleResult = stored({ scheduleId: HostScheduleRef, schedule: HostScheduleRow });

const DeliveryState = Schema.Literals([
	"received",
	"held",
	"pending",
	"handed",
	"settled",
	"withdrawn",
]);

const DeliveryRow = stored({
	seq: NonNegInt,
	delivery_id: NonEmptyText,
	thread_id: NonEmptyText,
	request_id: NonEmptyText,
	request_digest: NonEmptyText,
	kind: Schema.Literals(["input", "wake", "message", "write", "signal", "answer", "abort"]),
	state: DeliveryState,
	hold_reason: Schema.NullOr(Schema.String),
	priority: Schema.Int,
	interactive: Schema.Literals([0, 1]),
	sender_json: NonEmptyText,
	payload_json: NonEmptyText,
	runner_instance_id: Schema.NullOr(Schema.String),
	placement_epoch: NonNegInt,
	result_json: Schema.NullOr(Schema.String),
	received_ms: NonNegInt,
	handed_ms: Schema.NullOr(NonNegInt),
	settled_ms: Schema.NullOr(NonNegInt),
	updated_ms: NonNegInt,
});

const EventsPollReport = stored({
	polled: NonNegInt,
	opened: NonNegInt,
	admitted: NonNegInt,
	acked: NonNegInt,
	nacked: Schema.optionalKey(NonNegInt),
	rejected: Schema.optionalKey(NonNegInt),
	folded: Schema.optionalKey(NonNegInt),
	failed: Schema.Array(stored({ eventId: Schema.String, reason: Schema.String })),
});

export const eventsContracts = {
	"events.report.submit": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			projectId: ProjectIdString,
			originEpoch: IntAboveZero,
			destinationEpoch: IntAboveZero,
			threadId: ThreadIdString,
			taskId: NonEmptyText,
			toolCallId: NonEmptyText,
			report: args({
				external_id: NonEmptyText,
				title: NonEmptyText,
				severity: Schema.optionalKey(Schema.Literals([1, 2, 3, 4, 5])),
				url: Schema.optionalKey(NonEmptyText),
				to: Schema.Literal("chief"),
				kind: Schema.optionalKey(
					Schema.Literals([
						"observation",
						"project.blocked",
						"project.decision_needed",
						"project.incident",
						"project.milestone",
					]),
				),
			}),
		}),
		result: stored({ value: Schema.Json }),
	},
	"events.routes.declare": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			declaration: args({
				hookId: HookIdString,
				projectId: Schema.Union([Schema.Literal("account"), ProjectIdString]),
				revision: NonNegInt,
				rules: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
			}),
			owner: Schema.Union([Schema.Literal("account"), ProjectIdString]),
			originEpoch: IntAboveZero,
			ownerEpoch: IntAboveZero,
			effectId: NonEmptyText,
		}),
		result: ReceiptResult,
	},
	"events.schedules.list": {
		mutation: false,
		replay: "safe",
		params: args({ target: AccountOrProjectTarget, after: Schema.optionalKey(NonEmptyText) }),
		result: EventScheduleRows,
	},
	"events.batch.get": {
		mutation: false,
		replay: "safe",
		params: args({ target: AccountOrProjectTarget, batchId: BatchIdString }),
		result: stored({
			batch: stored({
				batchId: BatchIdString,
				class: Schema.String,
				createdAt: NonNegInt,
				groupIds: Schema.Array(EventGroupIdString),
				itemIds: Schema.Array(Schema.String),
				eventCount: NonNegInt,
				attempt: IntAboveZero,
				deliveries: NonNegInt,
				deliveredAt: Schema.NullOr(NonNegInt),
				submissionId: Schema.NullOr(Schema.String),
				settledAt: Schema.NullOr(NonNegInt),
				settledStatus: Schema.NullOr(Schema.String),
				acted: Schema.NullOr(Schema.Boolean),
			}),
		}),
	},
	"events.sources.list": {
		mutation: false,
		replay: "safe",
		params: args({ target: AccountOrProjectTarget }),
		result: stored({
			sources: Schema.Array(
				stored({
					sourceId: EventSourceIdString,
					provider: Schema.String,
					sourceKind: Schema.String,
					config: Schema.Json,
					state: Schema.String,
					health: stored({
						lastOkAt: Schema.optionalKey(NonNegInt),
						lastEventAt: Schema.optionalKey(NonNegInt),
						received24h: Schema.optionalKey(NonNegInt),
						lastError: Schema.optionalKey(Schema.String),
						coverage: Schema.String,
						heldGroups: NonNegInt,
						heldEvents: NonNegInt,
					}),
					stormUntil: Schema.optionalKey(NonNegInt),
					createdBy: Schema.String,
					createdAt: NonNegInt,
					expiresAt: Schema.optionalKey(NonNegInt),
					hook: Schema.optionalKey(
						stored({ hookId: HookIdString, verifyAt: Schema.String, highVolume: Schema.Boolean }),
					),
				}),
			),
			receivedToday: Schema.optionalKey(NonNegInt),
		}),
	},
	"events.source.rotate": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ target: AccountOrProjectTarget, sourceId: EventSourceIdString }),
		result: stored({
			setup: stored({
				hookUrl: Schema.optionalKey(Schema.String),
				secret: Schema.optionalKey(Schema.String),
				snippet: Schema.optionalKey(Schema.String),
				manifestUrl: Schema.optionalKey(Schema.String),
				githubSetupRequestId: Schema.optionalKey(UuidV7),
				steps: Schema.Array(Schema.String),
			}),
			previousValidUntil: NonNegInt,
		}),
	},
	"events.source.test": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			target: AccountOrProjectTarget,
			sourceId: EventSourceIdString,
			send: Schema.optionalKey(Schema.Boolean),
			renderedBatchId: Schema.optionalKey(BatchIdString),
		}),
		result: stored({
			checks: stored({ delivery: Schema.String, stored: Schema.String, card: Schema.String }),
			detail: Schema.optionalKey(Schema.String),
		}),
	},
	"events.groups.list": {
		mutation: false,
		replay: "safe",
		params: args({
			target: AccountOrProjectTarget,
			cursor: Schema.optionalKey(Schema.String),
			limit: OptionalLimit100,
			filter: OptionalEventFilter,
		}),
		result: stored({
			groups: Schema.Array(EventGroup),
			nextCursor: Schema.optionalKey(Schema.String),
		}),
	},
	"events.group.get": {
		mutation: false,
		replay: "safe",
		params: args({
			target: AccountOrProjectTarget,
			groupId: EventGroupIdString,
			cursor: Schema.optionalKey(Schema.String),
			limit: Schema.optionalKey(IntAboveZero),
			detail: Schema.optionalKey(Schema.Literals(["typed", "raw"])),
		}),
		result: stored({
			group: EventGroup,
			events: Schema.Array(
				stored({
					investigations: Schema.optionalKey(
						Schema.Array(
							stored({
								ruleId: RuleIdString,
								revision: IntAboveZero,
								transition: Schema.String,
								state: Schema.String,
								targetHostId: HostIdString,
								errandId: Schema.optionalKey(
									Schema.String.pipe(
										Schema.check(Schema.isPattern(/^er_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u)),
									),
								),
								threadId: Schema.optionalKey(ThreadIdString),
							}),
						),
					),
					eventId: EventIdString,
					groupId: EventGroupIdString,
					title: Schema.String,
					occurredAt: NonNegInt,
					receivedAt: NonNegInt,
					typed: Schema.optionalKey(
						Schema.Record(
							Schema.String,
							Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
						),
					),
					url: Schema.optionalKey(Schema.String),
					entity: Schema.optionalKey(Schema.String),
				}),
			),
			nextCursor: Schema.optionalKey(Schema.String),
		}),
	},
	"events.rules.list": {
		mutation: false,
		replay: "safe",
		params: args({ target: AccountOrProjectTarget }),
		result: stored({
			rules: Schema.Array(
				stored({
					priority: Schema.Int,
					match: Schema.Json,
					action: Schema.Json,
					expiresAt: Schema.optionalKey(NonNegInt),
					reason: Schema.optionalKey(Schema.String),
					ruleId: RuleIdString,
					kind: Schema.String,
					revision: Schema.optionalKey(IntAboveZero),
					createdBy: Schema.String,
					createdAt: NonNegInt,
				}),
			),
		}),
	},
	"events.policy.get": {
		mutation: false,
		replay: "safe",
		params: args({ target: AccountOrProjectTarget }),
		result: stored({
			policy: stored({
				timezone: Schema.String.pipe(
					Schema.check(Schema.isMinLength(1), Schema.makeFilter(isValidIanaTimeZone)),
				),
				baseIntervalMs: Schema.Int.pipe(
					Schema.check(Schema.isGreaterThanOrEqualTo(30000), Schema.isLessThanOrEqualTo(86400000)),
				),
				coalesceWindowMs: NonNegInt,
				expediteMs: NonNegInt,
				repeatIntervalMs: NonNegInt,
				maxIntervalMs: NonNegInt,
				offHoursMaxIntervalMs: NonNegInt,
				fullBatchItems: IntAboveZero,
				digestMaxWaitMs: NonNegInt,
				maxDeliveries: IntAboveZero,
				adaptive: stored({
					backoffFactor: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
					idleBatchesBeforeBackoff: IntAboveZero,
				}),
				quietHours: OptionalHours,
				activeHours: OptionalHours,
				digestBudgetTokens: Schema.optionalKey(
					stored({
						routine: Schema.Int.pipe(
							Schema.check(Schema.isGreaterThanOrEqualTo(300), Schema.isLessThanOrEqualTo(8000)),
						),
						immediate: Schema.Int.pipe(
							Schema.check(Schema.isGreaterThanOrEqualTo(300), Schema.isLessThanOrEqualTo(8000)),
						),
					}),
				),
			}),
			bounds: Schema.optionalKey(
				stored({
					timezone: Schema.optionalKey(
						Schema.String.pipe(
							Schema.check(Schema.isMinLength(1), Schema.makeFilter(isValidIanaTimeZone)),
						),
					),
					baseIntervalMs: Schema.optionalKey(
						Schema.Int.pipe(
							Schema.check(
								Schema.isGreaterThanOrEqualTo(30000),
								Schema.isLessThanOrEqualTo(86400000),
							),
						),
					),
					coalesceWindowMs: Schema.optionalKey(NonNegInt),
					expediteMs: Schema.optionalKey(NonNegInt),
					repeatIntervalMs: Schema.optionalKey(NonNegInt),
					maxIntervalMs: Schema.optionalKey(NonNegInt),
					offHoursMaxIntervalMs: Schema.optionalKey(NonNegInt),
					fullBatchItems: Schema.optionalKey(IntAboveZero),
					digestMaxWaitMs: Schema.optionalKey(NonNegInt),
					maxDeliveries: Schema.optionalKey(IntAboveZero),
					adaptive: Schema.optionalKey(
						stored({
							backoffFactor: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
							idleBatchesBeforeBackoff: IntAboveZero,
						}),
					),
					quietHours: Schema.optionalKey(OptionalHours),
					activeHours: Schema.optionalKey(OptionalHours),
					digestBudgetTokens: Schema.optionalKey(
						stored({ routine: OptionalDelayMs, immediate: OptionalDelayMs }),
					),
				}),
			),
		}),
	},
	"events.schedules.control": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			target: AccountOrProjectTarget,
			scheduleId: Schema.String.pipe(
				Schema.check(Schema.isPattern(/^sch_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u)),
			),
			control: Schema.Literals(["pause", "resume", "remove"]),
		}),
		result: ReceiptResult,
	},
	"events.source.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			target: AccountOrProjectTarget,
			provider: Schema.String,
			config: Schema.Json,
			secret: Schema.optionalKey(Schema.String),
			consent: Schema.Literal(true),
		}),
		result: Schema.Union([
			stored({
				sourceId: EventSourceIdString,
				receipt: OperationReceipt,
				setup: stored({
					hookUrl: Schema.optionalKey(Schema.String),
					secret: Schema.optionalKey(Schema.String),
					snippet: Schema.optionalKey(Schema.String),
					manifestUrl: Schema.optionalKey(Schema.String),
					githubSetupRequestId: Schema.optionalKey(UuidV7),
					steps: Schema.Array(Schema.String),
				}),
			}),
			stored({
				receipt: OperationReceipt.pipe(
					Schema.check(
						Schema.makeFilter(
							(value) =>
								typeof value === "object" &&
								value !== null &&
								"status" in value &&
								value.status === "needs_owner",
						),
					),
				),
			}),
		]),
	},
	"events.source.update": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			target: AccountOrProjectTarget,
			sourceId: EventSourceIdString,
			config: Schema.optionalKey(Schema.Json),
			secret: Schema.optionalKey(Schema.String),
			state: Schema.optionalKey(Schema.Literals(["active", "paused"])),
		}),
		result: ReceiptResult,
	},
	"events.source.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ target: AccountOrProjectTarget, sourceId: EventSourceIdString }),
		result: ReceiptResult,
	},
	"events.group.ack": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			target: AccountOrProjectTarget,
			groupIds: Schema.Array(EventGroupIdString),
			outcome: Schema.Literals(["handled", "no_action", "tracking"]),
			note: Schema.optionalKey(Schema.String),
		}),
		result: ReceiptResult,
	},
	"events.rule.put": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			target: AccountOrProjectTarget,
			expectedRevision: Schema.optionalKey(NonNegInt),
			rule: args({
				priority: Schema.Int,
				match: Schema.Json,
				action: Schema.Json,
				expiresAt: Schema.optionalKey(NonNegInt),
				reason: Schema.optionalKey(Schema.String),
				kind: Schema.Literals([
					"route",
					"severity",
					"mute",
					"inhibit",
					"assign",
					"fold",
					"spawn_errand",
					"spawn_thread",
				]),
				ruleId: Schema.optionalKey(RuleIdString),
			}),
		}),
		result: stored({
			ruleId: RuleIdString,
			revision: Schema.optionalKey(IntAboveZero),
			receipt: OperationReceipt,
		}),
	},
	"events.rule.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			target: AccountOrProjectTarget,
			ruleId: RuleIdString,
			expectedRevision: Schema.optionalKey(NonNegInt),
		}),
		result: stored({ receipt: OperationReceipt, revision: Schema.optionalKey(IntAboveZero) }),
	},
	"events.policy.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			target: AccountOrProjectTarget,
			set: Schema.optionalKey(EventPolicySettings),
			bounds: Schema.optionalKey(Schema.NullOr(EventPolicySettings)),
		}),
		result: ReceiptResult,
	},
	"events.poll": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ limit: Schema.optionalKey(IntAboveZero) }),
		result: EventsPollReport,
	},
	"events.retry": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ limit: Schema.optionalKey(IntAboveZero) }),
		result: EventsPollReport,
	},
	"schedule.list": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({ schedules: Schema.Array(HostScheduleRow) }),
	},
	"schedule.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scheduleId: Schema.optionalKey(HostScheduleRef), ...HostScheduleFields }),
		result: HostScheduleResult,
	},
	"schedule.update": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scheduleId: HostScheduleRef, ...HostScheduleFields }),
		result: HostScheduleResult,
	},
	"schedule.pause": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scheduleId: HostScheduleRef, reason: Schema.optionalKey(NonEmptyText) }),
		result: stored({ scheduleId: HostScheduleRef, enabled: Schema.Literal(false) }),
	},
	"schedule.resume": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scheduleId: HostScheduleRef }),
		result: stored({
			scheduleId: HostScheduleRef,
			enabled: Schema.Boolean,
			schedule: HostScheduleRow,
		}),
	},
	"schedule.delete": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ scheduleId: HostScheduleRef }),
		result: stored({ scheduleId: HostScheduleRef, deleted: Schema.Boolean }),
	},
	"delivery.list": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: ThreadRefString,
			states: Schema.optionalKey(Schema.Array(DeliveryState)),
			afterSeq: Schema.optionalKey(NonNegInt),
			limit: Schema.optionalKey(IntAboveZero),
		}),
		result: stored({ threadId: ThreadRefString, deliveries: Schema.Array(DeliveryRow) }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

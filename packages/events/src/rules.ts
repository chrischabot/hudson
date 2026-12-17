import { canonicalBytes, canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, sha256 } from "@hudson/protocol/crypto";
import { HarnessKindSchema } from "@hudson/protocol/harness-models";
import {
	type BatchId,
	type EventGroupId,
	type EventId,
	type EventSourceId,
	HostId,
	NonNegativeInt,
	PositiveInt,
	StaffId,
} from "@hudson/protocol/ids";
import { args } from "@hudson/protocol/schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { deriveGroupId, type EventTargetId, EventTargetIdSchema } from "./ids.ts";
import { type InboundEventTriage, resolveTriagedEventUrgency } from "./triage.ts";
import {
	createWakeSequenceAllocator,
	type GroupState,
	type ReceivedEventDraft,
	type Severity,
	SeveritySchema,
	type SourceKind,
	type Urgency,
	UrgencySchema,
	type WakeSequenceAllocator,
} from "./wire.ts";

export { createWakeSequenceAllocator };

const QUIET_GROUP_EXPIRY_MS = 86_400_000;
const STORM_WINDOW_MS = 60_000;
export const STORM_OPENING_THRESHOLD = 50;
const STORM_SUSTAIN_THRESHOLD = 25;
const STORM_MIN_DURATION_MS = 900_000;
const STORM_QUIET_EXIT_MS = 300_000;
export const MAX_ACTIVE_NON_OVERFLOW_GROUPS = 5_000;
const STAFF_ASSIGN_FLUSH_DELAY_MS = 3_000;
const MAX_HUB_OFFER_RANGE = 500;
const DEFAULT_EVENT_RETENTION_DAYS = 90;
const DEFAULT_RESOLVED_GROUP_RETENTION_DAYS = 180;
const DEFAULT_MAX_ADMISSIONS_RETAINED = 1_000;
const DEFAULT_REPEAT_INTERVAL_MS = 4 * 3_600_000;

export const EVENT_RULE_KINDS = [
	"route",
	"severity",
	"mute",
	"inhibit",
	"fold",
	"assign",
	"spawn_errand",
	"spawn_thread",
] as const;
const EventRuleKindSchema = Schema.Literals(EVENT_RULE_KINDS);
type EventRuleKind = Schema.Schema.Type<typeof EventRuleKindSchema>;

const TRIGGER_EVENT_FIELDS = [
	"title",
	"type",
	"entity",
	"provider",
	"actor",
	"sourceId",
	"severity",
	"fingerprint",
	"repository",
	"branch",
	"channel",
	"environment",
	"labels",
	"sender",
] as const;
const TriggerEventFieldSchema = Schema.Literals(TRIGGER_EVENT_FIELDS);

const TextAlternativesSchema = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

function trimmedNonEmpty(maxLength?: number) {
	const target =
		maxLength !== undefined
			? Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength)))
			: Schema.String.pipe(Schema.check(Schema.isMinLength(1)));
	return Schema.String.pipe(
		Schema.decodeTo(target, {
			decode: SchemaGetter.transform((value: string) => value.trim()),
			encode: SchemaGetter.passthrough(),
		}),
	);
}

const EventRuleMatchSchema = args({
	severity_min: Schema.optionalKey(SeveritySchema),
	type: Schema.optionalKey(Schema.String),
	entity: Schema.optionalKey(Schema.String),
	provider: Schema.optionalKey(Schema.String),
	source: Schema.optionalKey(Schema.String),
	sourceId: Schema.optionalKey(Schema.String),
	fingerprint: Schema.optionalKey(Schema.String),
	sender: Schema.optionalKey(Schema.String),
	labels: Schema.optionalKey(TextAlternativesSchema),
	repository: Schema.optionalKey(TextAlternativesSchema),
	branch: Schema.optionalKey(TextAlternativesSchema),
	channel: Schema.optionalKey(TextAlternativesSchema),
	environment: Schema.optionalKey(TextAlternativesSchema),
});

const ErrandAccessRootSchema = args({
	path: Schema.String,
	access: Schema.Literals(["read", "write"]),
});

const ErrandAccessAddSchema = args({
	roots: Schema.optionalKey(Schema.Array(ErrandAccessRootSchema)),
	domains: Schema.optionalKey(Schema.Array(Schema.String)),
	desktop: Schema.optionalKey(
		Schema.Array(Schema.Literals(["browser_signed_in", "computer", "personal_stores"])),
	),
});

const ErrandAccessSchema = args({
	level: Schema.Literals(["sealed", "workspace", "desktop", "full"]),
	add: Schema.optionalKey(ErrandAccessAddSchema),
});

function isStrictlyValidJsonValue(
	value: unknown,
	seen: Set<object> = new Set(),
	depth = 0,
): boolean {
	if (depth > 64) return false;
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		return true;
	}
	if (typeof value === "number") {
		return Number.isFinite(value);
	}
	if (typeof value !== "object") {
		return false;
	}
	if (seen.has(value)) return false;
	seen.add(value);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (!(i in value) || !isStrictlyValidJsonValue(value[i], seen, depth + 1)) {
				seen.delete(value);
				return false;
			}
		}
		seen.delete(value);
		return true;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		seen.delete(value);
		return false;
	}
	for (const key of Object.keys(value)) {
		if (!isStrictlyValidJsonValue((value as Record<string, unknown>)[key], seen, depth + 1)) {
			seen.delete(value);
			return false;
		}
	}
	seen.delete(value);
	return true;
}

const JsonSchemaObjectSchema = Schema.declare(
	(input: unknown): input is Readonly<Record<string, unknown>> =>
		typeof input === "object" &&
		input !== null &&
		!Array.isArray(input) &&
		isStrictlyValidJsonValue(input),
	{ identifier: "ErrandResultJsonSchema" },
);

const ErrandInstructionsSchema = Schema.String.pipe(
	Schema.check(
		Schema.isMinLength(1),
		Schema.makeFilter((text) => Array.from(text).length <= 4_000, {
			description: "Errand instructions exceed 4,000 characters.",
		}),
	),
);

const HudsonUriSchema = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value) => value.startsWith("hudson://"), {
			description: "Errand input must start with hudson://",
		}),
	),
);

const ErrandLimitsSchema = args({
	wall_minutes: Schema.optionalKey(
		Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	),
	tokens: Schema.optionalKey(NonNegativeInt),
});

const EventErrandBriefSchema = args({
	kind: Schema.Literals(["research", "triage", "transaction"]),
	title: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	instructions: ErrandInstructionsSchema,
	owner_quote: Schema.optionalKey(Schema.String),
	facts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	inputs: Schema.optionalKey(Schema.Array(HudsonUriSchema)),
	access: Schema.optionalKey(ErrandAccessSchema),
	result_schema: Schema.Union([Schema.Boolean, JsonSchemaObjectSchema]),
	model_class: Schema.optionalKey(Schema.Literals(["deep", "standard", "utility"])),
	harness: Schema.optionalKey(HarnessKindSchema),
	model: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))),
	effort: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))),
	limits: Schema.optionalKey(ErrandLimitsSchema),
	owner_waiting: Schema.optionalKey(Schema.Boolean),
});

const EventErrandActionSchema = args({
	brief: EventErrandBriefSchema,
	targetHostId: Schema.optionalKey(HostId),
	onSeverityIncrease: Schema.optionalKey(Schema.Boolean),
	cooldownMs: Schema.optionalKey(NonNegativeInt),
	maxActive: Schema.optionalKey(PositiveInt),
	startWithinMs: Schema.optionalKey(PositiveInt),
	fields: Schema.optionalKey(Schema.Array(TriggerEventFieldSchema)),
});
type EventErrandAction = Schema.Schema.Type<typeof EventErrandActionSchema>;

const EventThreadActionSchema = args({
	role: trimmedNonEmpty(),
	prompt: trimmedNonEmpty(32_000),
	owner: Schema.optionalKey(trimmedNonEmpty()),
	targetHostId: Schema.optionalKey(HostId),
	workKind: Schema.optionalKey(Schema.Literals(["general", "coding", "research", "operations"])),
	harness: Schema.optionalKey(HarnessKindSchema),
	model: Schema.optionalKey(trimmedNonEmpty()),
	effort: Schema.optionalKey(trimmedNonEmpty()),
	onSeverityIncrease: Schema.optionalKey(Schema.Boolean),
	cooldownMs: Schema.optionalKey(NonNegativeInt),
	maxActive: Schema.optionalKey(PositiveInt),
	startWithinMs: Schema.optionalKey(PositiveInt),
	fields: Schema.optionalKey(Schema.Array(TriggerEventFieldSchema)),
});
type EventThreadAction = Schema.Schema.Type<typeof EventThreadActionSchema>;

const EventRuleErrorCodeSchema = Schema.Literals([
	"invalid_rule",
	"version_conflict",
	"identity_conflict",
	"target_mismatch",
	"invalid_window",
	"invalid_snooze",
	"wrong_seat",
]);

class EventRuleError extends Schema.TaggedError<EventRuleError>()("EventRuleError", {
	code: EventRuleErrorCodeSchema,
	message: Schema.String,
}) {}

interface RuleEvent {
	readonly provider: string;
	readonly type: string;
	readonly entity?: string | undefined;
	readonly sourceId?: string | undefined;
	readonly fingerprint?: string | undefined;
	readonly actor?: string | undefined;
	readonly severity: number;
	readonly typed: Readonly<Record<string, string | number | boolean>>;
}

export interface EventRuleRecord {
	readonly ruleId: string;
	readonly revision: number;
	readonly kind: EventRuleKind | (string & {});
	readonly priority: number;
	readonly match: unknown;
	readonly action: Readonly<Record<string, unknown>>;
	readonly expiresAt: number | null;
	readonly reason?: string | null;
	readonly targetId?: EventTargetId;
	readonly removed?: boolean;
}

const decodeTargetIdOption = Schema.decodeUnknownOption(EventTargetIdSchema);
const decodeSeverityOption = Schema.decodeUnknownOption(SeveritySchema);
const decodeUrgencyOption = Schema.decodeUnknownOption(UrgencySchema);
const decodeStaffIdOption = Schema.decodeUnknownOption(StaffId);
const decodeRuleMatchOption = Schema.decodeUnknownOption(EventRuleMatchSchema);
const decodeErrandActionOption = Schema.decodeUnknownOption(EventErrandActionSchema);
const decodeThreadActionOption = Schema.decodeUnknownOption(EventThreadActionSchema);

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function globMatch(pattern: string, text: string): boolean {
	let p = 0;
	let t = 0;
	let star = -1;
	let retry = 0;
	while (t < text.length) {
		if (pattern[p] === "?" || (pattern[p] !== "*" && pattern[p] === text[t])) {
			p++;
			t++;
		} else if (pattern[p] === "*") {
			star = p++;
			retry = t;
		} else if (star >= 0) {
			p = star + 1;
			t = ++retry;
		} else {
			return false;
		}
	}
	while (pattern[p] === "*") p++;
	return p === pattern.length;
}

function repositoryName(provider: string, value: string): string {
	if (provider !== "github") return value;
	const repo = value
		.replace(
			/^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/iu,
			"",
		)
		.replace(/\/$/u, "")
		.replace(/\.git$/iu, "");
	return /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/iu.test(repo) ? repo.toLowerCase() : value;
}

export function matchesEventRule(match: unknown, event: RuleEvent): boolean {
	if (!isRecord(match)) return false;
	return Object.entries(match).every(([key, condition]) => {
		switch (key) {
			case "severity_min":
				return typeof condition === "number" && event.severity >= condition;
			case "type":
				return typeof condition === "string" && globMatch(condition, event.type);
			case "entity":
				return typeof condition === "string" && event.entity?.startsWith(condition) === true;
			case "provider":
				return event.provider === condition;
			case "source":
			case "sourceId":
				return event.sourceId === condition;
			case "fingerprint":
				return event.fingerprint === condition;
			case "sender":
				return (event.typed.sender ?? event.actor) === condition;
			case "labels": {
				const required = Array.isArray(condition) ? condition : [condition];
				const labels = typeof event.typed.labels === "string" ? event.typed.labels.split(",") : [];
				return required.every((value) => typeof value === "string" && labels.includes(value));
			}
			case "repository": {
				const actual = event.typed.repository;
				if (typeof actual !== "string") return false;
				const normalized = repositoryName(event.provider, actual);
				const values = Array.isArray(condition) ? condition : [condition];
				return values.some(
					(value) =>
						typeof value === "string" && repositoryName(event.provider, value) === normalized,
				);
			}
			case "branch":
			case "channel":
			case "environment":
				return Array.isArray(condition)
					? condition.some((value) => typeof value === "string" && event.typed[key] === value)
					: event.typed[key] === condition;
			default:
				return false;
		}
	});
}

export function matchingRouteTargets(
	rules: readonly unknown[],
	event: RuleEvent,
	now: number,
): EventTargetId[] {
	const sorted = rules
		.filter(isRecord)
		.filter(
			(rule) =>
				(rule.kind === undefined || rule.kind === "route") &&
				Number.isSafeInteger(rule.priority) &&
				(rule.expiresAt == null || (typeof rule.expiresAt === "number" && rule.expiresAt > now)),
		)
		.sort((a, b) => {
			const diff = Number(b.priority) - Number(a.priority);
			if (diff !== 0) return diff;
			const aId = typeof a.ruleId === "string" ? a.ruleId : "";
			const bId = typeof b.ruleId === "string" ? b.ruleId : "";
			return aId < bId ? -1 : aId > bId ? 1 : 0;
		});
	const targets = new Set<EventTargetId>();
	for (const rule of sorted) {
		if (!matchesEventRule(rule.match, event)) continue;
		const candidate = rule.targetId ?? (isRecord(rule.action) ? rule.action.targetId : undefined);
		const parsed = decodeTargetIdOption(candidate);
		if (parsed._tag === "Some") targets.add(parsed.value);
	}
	return [...targets];
}

export function urgencyForSeverity(level: Severity): Urgency {
	switch (level) {
		case 5:
			return "immediate";
		case 4:
			return "expedite";
		case 3:
		case 2:
			return "routine";
		case 1:
			return "digest";
	}
}

const URGENCY_RANK: Readonly<Record<Urgency, number>> = {
	silent: 0,
	digest: 1,
	routine: 2,
	expedite: 3,
	immediate: 4,
};

function maxUrgency(left: Urgency, right: Urgency): Urgency {
	return URGENCY_RANK[right] > URGENCY_RANK[left] ? right : left;
}

function muteDeadline(
	rules: readonly Pick<EventRuleRecord, "kind" | "match" | "expiresAt">[],
	event: RuleEvent,
): number | null | undefined {
	let deadline: number | undefined;
	for (const rule of rules) {
		if (rule.kind !== "mute" || !matchesEventRule(rule.match, event)) continue;
		if (rule.expiresAt === null) return null;
		deadline = Math.max(deadline ?? 0, rule.expiresAt);
	}
	return deadline;
}

export function validateEventRuleDefinition(params: {
	readonly kind: EventRuleKind;
	readonly match: unknown;
	readonly action: unknown;
	readonly targetId: EventTargetId;
	readonly now: number;
}): Effect.Effect<void, EventRuleError> {
	if (!isRecord(params.action)) {
		return Effect.fail(
			new EventRuleError({
				code: "invalid_rule",
				message: "The event rule action must be an object.",
			}),
		);
	}
	if (decodeRuleMatchOption(params.match)._tag === "None") {
		return Effect.fail(
			new EventRuleError({
				code: "invalid_rule",
				message: "Supply a supported event field and match value.",
			}),
		);
	}
	const action = params.action;
	let valid = true;
	switch (params.kind) {
		case "spawn_errand":
			valid = decodeErrandActionOption(action)._tag === "Some";
			break;
		case "spawn_thread":
			valid = decodeThreadActionOption(action)._tag === "Some";
			break;
		case "severity":
			valid =
				(action.severity !== undefined || action.urgency !== undefined) &&
				(action.severity === undefined || decodeSeverityOption(action.severity)._tag === "Some") &&
				(action.urgency === undefined || decodeUrgencyOption(action.urgency)._tag === "Some");
			break;
		case "assign":
			valid = decodeStaffIdOption(action.staffId)._tag === "Some";
			break;
		case "fold":
			valid = typeof action.fingerprint === "string" && action.fingerprint.length > 0;
			break;
		case "inhibit":
			valid = typeof action.sourceFingerprint === "string" && action.sourceFingerprint.length > 0;
			break;
		case "mute":
			valid =
				action.forHours === undefined ||
				(typeof action.forHours === "number" &&
					action.forHours > 0 &&
					Number.isSafeInteger(params.now + Math.round(action.forHours * 3_600_000)));
			break;
		case "route": {
			if (action.targetId === undefined) {
				valid = true;
			} else {
				const parsed = decodeTargetIdOption(action.targetId);
				valid = parsed._tag === "Some" && parsed.value === params.targetId;
			}
			break;
		}
		default:
			valid = false;
			break;
	}
	if (!valid) {
		return Effect.fail(
			new EventRuleError({
				code: "invalid_rule",
				message: `Invalid action fields for ${params.kind} rule.`,
			}),
		);
	}
	return Effect.void;
}

type SnoozeWakeCondition =
	| { readonly kind: "never" }
	| { readonly kind: "severity_rises"; readonly severity: Severity }
	| { readonly kind: "count_exceeds"; readonly count: number };

interface MutedGroupSnapshot {
	readonly previousState: "open" | "snoozed" | "assigned";
	readonly underlyingUrgency: Urgency;
	readonly pendingSince: number | null;
	readonly pendingFirstSeq: number | null;
	readonly untilAt: number | null;
}

type GroupAckOutcome = "handled" | "no_action" | "tracking";

interface StoredEventGroup {
	readonly groupId: EventGroupId;
	readonly targetId: EventTargetId;
	readonly fingerprint: string;
	readonly generation: number;
	readonly sourceId: EventSourceId;
	readonly provider: string;
	readonly typeFamily: string;
	readonly latestType: string;
	readonly latestSourceKind: SourceKind;
	readonly entity: string | undefined;
	readonly latestEntity: string | undefined;
	readonly actor: string | undefined;
	readonly latestUrl: string | undefined;
	readonly latestTyped: Readonly<Record<string, string | number | boolean>>;
	readonly title: string;
	readonly titleRank: number;
	readonly severity: Severity;
	readonly urgency: Urgency;
	readonly state: GroupState;
	readonly count: number;
	readonly firstAt: number;
	readonly lastAt: number;
	readonly lastIngestAt: number;
	readonly pendingSince: number | null;
	readonly pendingFirstSeq: number | null;
	readonly lastSeq: number;
	readonly lastBatchId: BatchId | null;
	readonly lastBatchCreatedAt: number | null;
	readonly countAtLastBatch: number;
	readonly reportedSeverity: Severity | null;
	readonly repeatAfter: number | null;
	readonly ackOutcome: GroupAckOutcome | null;
	readonly ackNote: string | null;
	readonly ackedAt: number | null;
	readonly storm: boolean;
	readonly overflow: boolean;
	readonly assignedStaff: StaffId | null;
	readonly resolvedAt: number | null;
	readonly resolvedBy: string | null;
	readonly snoozeUntil: number | null;
	readonly snoozeWakeIf: SnoozeWakeCondition | null;
	readonly muteBackup: MutedGroupSnapshot | null;
	readonly eventIds: readonly EventId[];
}

interface StoredEventRecord {
	readonly eventId: EventId;
	readonly seq: number;
	readonly sourceId: EventSourceId;
	readonly externalId: string;
	readonly groupId: EventGroupId;
	readonly draft: ReceivedEventDraft;
}

interface StormWindowState {
	readonly sourceId: EventSourceId;
	readonly minimumUntil: number;
	readonly busyUntil: number;
	readonly stormUntil: number;
}

type TriggerAdmissionState =
	| "muted"
	| "inhibited"
	| "cooldown"
	| "coalesced"
	| "pending"
	| "launched"
	| "done"
	| "cancelled"
	| "expired";

interface TriggerAdmissionReceipt {
	readonly admissionId: number;
	readonly ruleId: string;
	readonly revision: number;
	readonly actionKind: "spawn_thread" | "spawn_errand";
	readonly groupId: EventGroupId;
	readonly eventId: EventId;
	readonly fingerprintHash: string;
	readonly transition: "group_open" | "severity_increase";
	readonly targetHostId: string;
	readonly state: TriggerAdmissionState;
	readonly queueSeq: number;
	readonly createdAt: number;
	readonly launchedAt: number | null;
	readonly maxActive: number | null;
	readonly expiresAt: number | null;
	readonly occurrenceId: string;
	readonly frozenSpecJson: string | null;
}

interface StaffAssignmentNotice {
	readonly staffId: StaffId;
	readonly groupId: EventGroupId;
	readonly eventId: EventId;
	readonly seq: number;
	readonly dueAt: number;
}

interface GmailHistoryHint {
	readonly sourceId: EventSourceId;
	readonly historyId: string;
	readonly emailAddress: string;
}

interface RuleApplicationOutcome {
	readonly draft: ReceivedEventDraft;
	readonly muted: boolean;
	readonly muteDeadline: number | null | undefined;
	readonly underlyingUrgency: Urgency;
	readonly inhibited: boolean;
	readonly assignedStaff: StaffId | undefined;
	readonly assignmentRule: EventRuleRecord | undefined;
}

interface EventCorrelationOutcome {
	readonly duplicate: boolean;
	readonly eventId: EventId;
	readonly seq: number | null;
	readonly groupId: EventGroupId | null;
	readonly effectiveFingerprint: string | null;
	readonly opened: boolean;
	readonly enteredStorm: boolean;
	readonly overflowed: boolean;
	readonly resolvedGroupId: EventGroupId | null;
	readonly muted: boolean;
	readonly inhibited: boolean;
	readonly staffAssignment: StaffAssignmentNotice | null;
	readonly triggerReceipts: readonly TriggerAdmissionReceipt[];
	readonly gmailHistoryHint: GmailHistoryHint | null;
}

interface PendingWakeGroupView {
	readonly groupId: EventGroupId;
	readonly urgency: Urgency;
	readonly pendingSince: number;
	readonly continuingOnly: boolean;
}

interface ClaimableCorrelatorGroup {
	readonly groupId: EventGroupId;
	readonly sourceId: EventSourceId;
	readonly typeFamily: string;
	readonly title: string;
	readonly severity: Severity;
	readonly urgency: { readonly raw: string; readonly value: Urgency };
	readonly count: number;
	readonly firstAt: number;
	readonly lastAt: number;
	readonly entity?: string;
	readonly provider: string;
	readonly storm: boolean;
	readonly overflow: boolean;
	readonly url?: string;
	readonly fromSeq: number;
	readonly toSeq: number;
	readonly eventIds: readonly EventId[];
	readonly eventEntries: readonly { readonly eventId: EventId; readonly seq: number }[];
	readonly allSigned: boolean;
	readonly coverage?: boolean;
	readonly previous: {
		readonly count: number;
		readonly reportedAt: number;
		readonly onlyGrew: boolean;
	} | null;
}

interface SourceServiceMetadata {
	readonly service?: string;
	readonly services?: readonly string[];
	readonly gmailDelivery?: boolean;
}

interface RetentionSweepResult {
	readonly eventsDeleted: number;
	readonly groupsDeleted: number;
	readonly admissionsPruned: number;
}

function isActiveGroupState(state: GroupState): boolean {
	return state === "open" || state === "assigned" || state === "snoozed";
}

function isTerminalAdmissionState(state: TriggerAdmissionState): boolean {
	return (
		state === "done" ||
		state === "cancelled" ||
		state === "expired" ||
		state === "coalesced" ||
		state === "muted" ||
		state === "inhibited" ||
		state === "cooldown"
	);
}

function substituteEventFields(template: string, facts: Readonly<Record<string, string>>): string {
	let text = template.replace(/\{\{event\.([a-zA-Z0-9_]+)\}\}/gu, (_, key: string) => {
		const value = facts[`event.${key}`];
		return value !== undefined ? value : "";
	});
	const entries = Object.entries(facts);
	if (entries.length) {
		text += `\n\nEvent context:\n${entries.map(([k, v]) => `- ${k}: ${v}`).join("\n")}`;
	}
	return text;
}

function duplicateOutcome(eventId: EventId, groupId: EventGroupId | null): EventCorrelationOutcome {
	return {
		duplicate: true,
		eventId,
		seq: null,
		groupId,
		effectiveFingerprint: null,
		opened: false,
		enteredStorm: false,
		overflowed: false,
		resolvedGroupId: null,
		muted: false,
		inhibited: false,
		staffAssignment: null,
		triggerReceipts: [],
		gmailHistoryHint: null,
	};
}

type ParsedTriggerAction =
	| { readonly kind: "spawn_thread"; readonly action: EventThreadAction }
	| { readonly kind: "spawn_errand"; readonly action: EventErrandAction };

function parseTriggerAction(rule: EventRuleRecord): ParsedTriggerAction | undefined {
	if (rule.kind === "spawn_thread") {
		const parsed = decodeThreadActionOption(rule.action);
		return parsed._tag === "Some" ? { kind: "spawn_thread", action: parsed.value } : undefined;
	}
	const parsed = decodeErrandActionOption(rule.action);
	return parsed._tag === "Some" ? { kind: "spawn_errand", action: parsed.value } : undefined;
}

function triggerEventFacts(
	draft: ReceivedEventDraft,
	fingerprint: string,
	fields: readonly string[] = [],
): Record<string, string> {
	const factSource: Record<string, unknown> = {
		...draft.typed,
		title: draft.title,
		type: draft.type,
		entity: draft.entity,
		provider: draft.provider,
		actor: draft.actor,
		sourceId: draft.sourceId,
		severity: draft.severity,
		fingerprint,
	};
	const facts: Record<string, string> = {};
	for (const field of fields) {
		const value = factSource[field];
		if (value !== undefined && value !== null) {
			facts[`event.${field}`] = Array.from(String(value).toWellFormed()).slice(0, 512).join("");
		}
	}
	return facts;
}

function frozenTriggerSpec(
	trigger: ParsedTriggerAction,
	facts: Readonly<Record<string, string>>,
	eventLink: string,
	defaultOwner: string,
): string {
	if (trigger.kind === "spawn_errand") {
		const { brief } = trigger.action;
		return canonicalJson({
			...brief,
			facts: { ...(brief.facts ?? {}), ...facts },
			inputs: [...new Set([...(brief.inputs ?? []), eventLink])],
		});
	}
	const action = trigger.action;
	return canonicalJson({
		role: action.role,
		prompt: `${substituteEventFields(action.prompt, facts)}\nSource: ${eventLink}`.toWellFormed(),
		owner: action.owner ?? defaultOwner,
		...(action.workKind !== undefined ? { workKind: action.workKind } : {}),
		...(action.harness !== undefined ? { harness: action.harness } : {}),
		...(action.model !== undefined ? { model: action.model } : {}),
		...(action.effort !== undefined ? { effort: action.effort } : {}),
		eventLink,
	});
}

interface RuleSubject extends RuleEvent {
	readonly fingerprint: string;
	readonly urgency: Urgency;
	readonly sourceKind: string;
}

interface AppliedEventRules {
	readonly severity: Severity;
	readonly urgency: Urgency;
	readonly fingerprint: string;
	readonly muted: boolean;
	readonly muteDeadline: number | null | undefined;
	readonly underlyingUrgency: Urgency;
	readonly inhibited: boolean;
	readonly assignedStaff: StaffId | undefined;
	readonly assignmentRule: EventRuleRecord | undefined;
}

export function applyEventRules(params: {
	readonly event: RuleSubject;
	readonly rules: readonly EventRuleRecord[];
	readonly hasActiveFingerprint: (fingerprint: string) => boolean;
	readonly hasActiveSiteDownForService?: (service: string) => boolean;
	readonly now: number;
}): AppliedEventRules {
	const event = params.event;
	const activeRules = params.rules
		.filter((rule) => !rule.removed && (rule.expiresAt === null || rule.expiresAt > params.now))
		.sort((a, b) =>
			b.priority !== a.priority
				? b.priority - a.priority
				: a.ruleId < b.ruleId
					? -1
					: a.ruleId > b.ruleId
						? 1
						: 0,
		);
	const matched = new Map<string, EventRuleRecord>();
	for (const rule of activeRules) {
		if (!matched.has(rule.kind) && matchesEventRule(rule.match, event)) {
			matched.set(rule.kind, rule);
		}
	}
	const original = decodeSeverityOption(event.severity);
	const baseSeverity: Severity = original._tag === "Some" ? original.value : 3;
	const remap = matched.get("severity")?.action;
	const remappedSeverity =
		remap?.severity === undefined
			? baseSeverity
			: decodeSeverityOption(remap.severity)._tag === "Some"
				? (remap.severity as Severity)
				: baseSeverity;
	const remappedUrgencyOpt =
		remap?.urgency !== undefined ? decodeUrgencyOption(remap.urgency) : { _tag: "None" as const };
	const mappedUrgency: Urgency =
		remappedUrgencyOpt._tag === "Some"
			? remappedUrgencyOpt.value
			: remap?.severity === undefined
				? event.urgency
				: urgencyForSeverity(remappedSeverity);

	const inhibitor = matched.get("inhibit")?.action;
	let inhibited = false;
	if (inhibitor && typeof inhibitor.sourceFingerprint === "string") {
		inhibited = params.hasActiveFingerprint(inhibitor.sourceFingerprint);
	}
	if (
		!inhibited &&
		event.sourceKind === "otlp" &&
		params.hasActiveSiteDownForService !== undefined
	) {
		const service = event.typed.service ?? event.entity;
		if (typeof service === "string") {
			inhibited = params.hasActiveSiteDownForService(service);
		}
	}

	const deadline = muteDeadline(activeRules, event);
	const muted = deadline !== undefined;
	const underlyingUrgency: Urgency =
		inhibited && mappedUrgency !== "silent" ? "digest" : mappedUrgency;

	const foldFp = matched.get("fold")?.action.fingerprint;
	const assignmentRule = matched.get("assign");
	const staffOpt = assignmentRule
		? decodeStaffIdOption(assignmentRule.action.staffId)
		: { _tag: "None" as const };

	return {
		severity: remappedSeverity,
		urgency: muted ? "silent" : underlyingUrgency,
		fingerprint: typeof foldFp === "string" && foldFp.length > 0 ? foldFp : event.fingerprint,
		muted,
		muteDeadline: deadline,
		underlyingUrgency,
		inhibited,
		assignedStaff: staffOpt._tag === "Some" ? staffOpt.value : undefined,
		assignmentRule,
	};
}

function evaluateEventRules(params: {
	readonly draft: ReceivedEventDraft;
	readonly rules: readonly EventRuleRecord[];
	readonly hasActiveFingerprint: (fingerprint: string) => boolean;
	readonly hasActiveSiteDownForService?: (service: string) => boolean;
	readonly now: number;
}): RuleApplicationOutcome {
	const applied = applyEventRules({
		event: {
			...params.draft,
			urgency: params.draft.urgency.value,
			sourceKind: params.draft.sourceKind.value,
		},
		rules: params.rules,
		hasActiveFingerprint: params.hasActiveFingerprint,
		...(params.hasActiveSiteDownForService !== undefined
			? { hasActiveSiteDownForService: params.hasActiveSiteDownForService }
			: {}),
		now: params.now,
	});
	return {
		draft: {
			...params.draft,
			fingerprint: applied.fingerprint,
			severity: applied.severity,
			urgency:
				applied.urgency === params.draft.urgency.value
					? params.draft.urgency
					: { raw: applied.urgency, value: applied.urgency },
		},
		muted: applied.muted,
		muteDeadline: applied.muteDeadline,
		underlyingUrgency: applied.underlyingUrgency,
		inhibited: applied.inhibited,
		assignedStaff: applied.assignedStaff,
		assignmentRule: applied.assignmentRule,
	};
}

class PlacedEventCorrelator {
	readonly targetId: EventTargetId;
	readonly homeHostId: string;
	readonly #rules = new Map<string, EventRuleRecord>();
	readonly #ruleRevisions = new Map<string, { revision: number; removed: boolean }>();
	readonly #eventsById = new Map<EventId, StoredEventRecord>();
	readonly #eventsBySourceExt = new Map<string, EventId>();
	readonly #groups = new Map<EventGroupId, StoredEventGroup>();
	readonly #groupEventIds = new Map<EventGroupId, EventId[]>();
	readonly #openOrMutedByFingerprint = new Map<string, Set<EventGroupId>>();
	readonly #openOrMutedIds = new Set<EventGroupId>();
	readonly #snoozedIds = new Set<EventGroupId>();
	readonly #activeSiteDownIds = new Set<EventGroupId>();
	readonly #generations = new Map<string, number>();
	readonly #stormOpenings = new Map<EventSourceId, Map<string, number>>();
	readonly #stormState = new Map<EventSourceId, StormWindowState>();
	readonly #sourceServices = new Map<EventSourceId, SourceServiceMetadata>();
	readonly #admissions: TriggerAdmissionReceipt[] = [];
	readonly #triggerCooldowns = new Map<
		string,
		{ readonly lastLaunchedAt: number; readonly untilAt: number }
	>();
	readonly #maxAdmissionsRetained: number;
	readonly #sequence: WakeSequenceAllocator;
	#activeNonOverflowCount = 0;
	#nextAdmissionId = 0;

	constructor(params: {
		readonly targetId: EventTargetId;
		readonly homeHostId: string;
		readonly maxAdmissionsRetained?: number;
		readonly sequence: WakeSequenceAllocator;
	}) {
		if (!params.sequence || typeof params.sequence.next !== "function") {
			throw new TypeError("PlacedEventCorrelator requires a shared WakeSequenceAllocator");
		}
		this.targetId = params.targetId;
		this.homeHostId = params.homeHostId;
		this.#maxAdmissionsRetained = params.maxAdmissionsRetained ?? DEFAULT_MAX_ADMISSIONS_RETAINED;
		this.#sequence = params.sequence;
	}

	setSourceMetadata(sourceId: EventSourceId, metadata: SourceServiceMetadata): void {
		this.#sourceServices.set(sourceId, metadata);
	}

	#snapshotGroup(group: StoredEventGroup): StoredEventGroup {
		const ids = this.#groupEventIds.get(group.groupId);
		return {
			...group,
			eventIds: ids ? [...ids] : [...group.eventIds],
		};
	}

	getGroup(groupId: EventGroupId): StoredEventGroup | undefined {
		const group = this.#groups.get(groupId);
		return group ? this.#snapshotGroup(group) : undefined;
	}

	listGroups(): StoredEventGroup[] {
		const out: StoredEventGroup[] = [];
		for (const group of this.#groups.values()) {
			out.push(this.#snapshotGroup(group));
		}
		return out;
	}

	heldGroupCount(): number {
		let count = 0;
		for (const groupId of this.#openOrMutedIds) {
			const group = this.#groups.get(groupId);
			if (group && (group.state === "muted" || group.state === "snoozed")) {
				count++;
			}
		}
		return count;
	}

	pendingCoverageGroupIds(): EventGroupId[] {
		const ids: EventGroupId[] = [];
		for (const groupId of this.#openOrMutedIds) {
			const group = this.#groups.get(groupId);
			if (
				group?.state === "open" &&
				group.urgency === "silent" &&
				group.pendingSince !== null &&
				group.latestSourceKind === "control" &&
				(group.latestType === "gap" ||
					group.latestType === "coverage.gap" ||
					group.latestType === "terminated")
			) {
				ids.push(group.groupId);
			}
		}
		ids.sort();
		return ids;
	}

	getEvent(eventId: EventId): StoredEventRecord | undefined {
		return this.#eventsById.get(eventId);
	}

	get retainedEventCount(): number {
		return this.#eventsById.size;
	}

	get retainedGroupCount(): number {
		return this.#groups.size;
	}

	listAdmissions(): readonly TriggerAdmissionReceipt[] {
		return [...this.#admissions];
	}

	getStormState(sourceId: EventSourceId): StormWindowState | undefined {
		return this.#stormState.get(sourceId);
	}

	#setGroup(next: StoredEventGroup): void {
		const prev = this.#groups.get(next.groupId);
		if (prev) {
			if (isActiveGroupState(prev.state) && !prev.overflow) {
				this.#activeNonOverflowCount -= 1;
			}
			if (prev.state === "snoozed") {
				this.#snoozedIds.delete(prev.groupId);
			}
			this.#activeSiteDownIds.delete(prev.groupId);
			if (isActiveGroupState(prev.state) || prev.state === "muted") {
				const bucket = this.#openOrMutedByFingerprint.get(prev.fingerprint);
				if (bucket) {
					bucket.delete(prev.groupId);
					if (bucket.size === 0) this.#openOrMutedByFingerprint.delete(prev.fingerprint);
				}
				this.#openOrMutedIds.delete(prev.groupId);
			}
		}

		this.#groups.set(next.groupId, next);

		if (isActiveGroupState(next.state) && !next.overflow) {
			this.#activeNonOverflowCount += 1;
		}
		if (next.state === "snoozed") {
			this.#snoozedIds.add(next.groupId);
		}
		if (isActiveGroupState(next.state) && next.severity === 5 && next.latestType === "site.down") {
			this.#activeSiteDownIds.add(next.groupId);
		}
		if (isActiveGroupState(next.state) || next.state === "muted") {
			let bucket = this.#openOrMutedByFingerprint.get(next.fingerprint);
			if (!bucket) {
				bucket = new Set();
				this.#openOrMutedByFingerprint.set(next.fingerprint, bucket);
			}
			bucket.add(next.groupId);
			this.#openOrMutedIds.add(next.groupId);
		}
	}

	pendingWakeGroups(now: number): PendingWakeGroupView[] {
		const out: PendingWakeGroupView[] = [];
		for (const groupId of this.#openOrMutedIds) {
			const group = this.#groups.get(groupId);
			if (group?.state !== "open" || group.pendingSince === null) continue;
			const repeatReady =
				group.repeatAfter === null ||
				group.repeatAfter <= now ||
				(group.reportedSeverity !== null && group.severity > group.reportedSeverity);
			if (!repeatReady) continue;
			out.push({
				groupId: group.groupId,
				urgency: group.urgency,
				pendingSince: group.pendingSince,
				continuingOnly:
					group.lastBatchId !== null &&
					group.reportedSeverity !== null &&
					group.reportedSeverity >= group.severity,
			});
		}
		out.sort((a, b) =>
			a.pendingSince !== b.pendingSince
				? a.pendingSince - b.pendingSince
				: a.groupId < b.groupId
					? -1
					: a.groupId > b.groupId
						? 1
						: 0,
		);
		return out;
	}

	claimableWakeGroups(
		groupIds: readonly EventGroupId[],
		options?: { readonly includeCoverage?: boolean },
	): ClaimableCorrelatorGroup[] {
		const requestedSet = new Set(groupIds);
		const coverageIds = options?.includeCoverage === false ? [] : this.pendingCoverageGroupIds();
		const allIds = [...new Set([...groupIds, ...coverageIds])];
		const out: ClaimableCorrelatorGroup[] = [];
		for (const groupId of allIds) {
			const group = this.#groups.get(groupId);
			if (!group || group.pendingSince === null) continue;
			const fromSeq = group.pendingFirstSeq ?? group.lastSeq;
			const toSeq = group.lastSeq;
			const backingIds = this.#groupEventIds.get(group.groupId) ?? group.eventIds;
			const eventEntries: { readonly eventId: EventId; readonly seq: number }[] = [];
			let allSigned = true;
			for (const eventId of backingIds) {
				const record = this.#eventsById.get(eventId);
				if (!record) continue;
				if (record.seq >= fromSeq && record.seq <= toSeq) {
					eventEntries.push({ eventId: record.eventId, seq: record.seq });
					if (record.draft.provenance.value !== "signed") allSigned = false;
				}
			}
			if (eventEntries.length === 0 && backingIds.length > 0) {
				for (let idx = backingIds.length - 1; idx >= 0; idx--) {
					const latestId = backingIds[idx];
					if (latestId === undefined) continue;
					const record = this.#eventsById.get(latestId);
					if (!record) continue;
					eventEntries.push({ eventId: record.eventId, seq: record.seq });
					allSigned = record.draft.provenance.value === "signed";
					break;
				}
			}
			eventEntries.sort((a, b) => a.seq - b.seq);
			const isCoverageOnly = !requestedSet.has(group.groupId);
			out.push({
				groupId: group.groupId,
				sourceId: group.sourceId,
				typeFamily: group.typeFamily,
				title: group.title,
				severity: group.severity,
				urgency: { raw: group.urgency, value: group.urgency },
				count: group.count,
				firstAt: group.firstAt,
				lastAt: group.lastAt,
				...(group.entity !== undefined ? { entity: group.entity } : {}),
				provider: group.provider,
				storm: group.storm,
				overflow: group.overflow,
				...(group.latestUrl !== undefined ? { url: group.latestUrl } : {}),
				fromSeq,
				toSeq,
				eventIds: eventEntries.map((entry) => entry.eventId),
				eventEntries,
				allSigned: eventEntries.length > 0 && allSigned,
				...(isCoverageOnly ? { coverage: true } : {}),
				previous:
					group.lastBatchId === null || group.lastBatchCreatedAt === null
						? null
						: {
								count: group.countAtLastBatch,
								reportedAt: group.lastBatchCreatedAt,
								onlyGrew: group.reportedSeverity === group.severity,
							},
			});
		}
		out.sort((a, b) => (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));
		return out;
	}

	markBatchClaimed(params: {
		readonly batchId: BatchId;
		readonly groupIds: readonly EventGroupId[];
		readonly repeatIntervalMs: number;
		readonly now: number;
		readonly claimedToSeq: ReadonlyMap<EventGroupId, number> | ReadonlyMap<string, number>;
	}): Effect.Effect<void, EventRuleError> {
		return Effect.suspend(() => {
			if (!(params.claimedToSeq instanceof Map)) {
				return Effect.fail(
					new EventRuleError({
						code: "invalid_window",
						message: "claimedToSeq map is required when marking a batch claimed",
					}),
				);
			}
			for (const groupId of params.groupIds) {
				const group = this.#groups.get(groupId);
				if (!group) continue;
				const claimedSeq = params.claimedToSeq.get(groupId);
				let countAtLastBatch = group.count;
				let pendingSince: number | null = null;
				let pendingFirstSeq: number | null = null;
				if (claimedSeq !== undefined && group.lastSeq > claimedSeq) {
					const backingIds = this.#groupEventIds.get(group.groupId) ?? group.eventIds;
					let claimedCount = 0;
					for (const eventId of backingIds) {
						const record = this.#eventsById.get(eventId);
						if (!record) continue;
						if (record.seq <= claimedSeq) {
							claimedCount++;
						} else if (pendingFirstSeq === null || record.seq < pendingFirstSeq) {
							pendingFirstSeq = record.seq;
							pendingSince = record.draft.receivedAt;
						}
					}
					if (claimedCount > 0) countAtLastBatch = claimedCount;
					pendingSince ??= params.now;
					pendingFirstSeq ??= group.lastSeq;
				}
				this.#setGroup({
					...group,
					lastBatchId: params.batchId,
					lastBatchCreatedAt: params.now,
					countAtLastBatch,
					reportedSeverity: group.severity,
					repeatAfter: params.now + params.repeatIntervalMs,
					pendingSince,
					pendingFirstSeq,
				});
			}
			return Effect.void;
		});
	}

	acknowledgeGroups(params: {
		readonly groupIds: readonly EventGroupId[];
		readonly outcome: GroupAckOutcome;
		readonly note?: string | null;
		readonly actorSeat?: "manager" | "chief" | "owner" | "staff";
		readonly staffId?: StaffId;
		readonly repeatIntervalMs?: number;
		readonly now: number;
	}): Effect.Effect<{ readonly acknowledged: number }, EventRuleError> {
		return Effect.suspend(() => {
			const seat = params.actorSeat ?? "manager";
			const uniqueIds = [...new Set(params.groupIds)];
			if (seat === "staff") {
				for (const id of uniqueIds) {
					const group = this.#groups.get(id);
					if (
						group?.state !== "assigned" ||
						params.staffId === undefined ||
						group.assignedStaff !== params.staffId
					) {
						return Effect.fail(
							new EventRuleError({
								code: "wrong_seat",
								message: `A staff agent acknowledges only event groups assigned to its seat (${id}).`,
							}),
						);
					}
				}
			}
			let acknowledged = 0;
			const repeatMs = params.repeatIntervalMs ?? DEFAULT_REPEAT_INTERVAL_MS;
			for (const id of uniqueIds) {
				const group = this.#groups.get(id);
				if (!group) continue;
				if (params.outcome === "tracking") {
					if (!isActiveGroupState(group.state)) continue;
					// invariant(AD-31): tracking acknowledgement sets repeat_after and reported_severity without clearing pendingSince so unreported events arriving while a batch is open are preserved
					this.#setGroup({
						...group,
						repeatAfter: params.now + repeatMs,
						reportedSeverity: group.severity,
						ackOutcome: "tracking",
						ackNote: params.note ?? null,
						ackedAt: params.now,
					});
					acknowledged++;
				} else {
					const resolved = this.resolveGroup(
						id,
						seat === "owner" ? "owner" : "manager",
						params.now,
					);
					if (!resolved) continue;
					const after = this.#groups.get(id);
					if (after) {
						this.#setGroup({
							...after,
							ackOutcome: params.outcome,
							ackNote: params.note ?? null,
							ackedAt: params.now,
						});
					}
					acknowledged++;
				}
			}
			return Effect.succeed({ acknowledged });
		});
	}

	putRule(
		input: {
			readonly ruleId: string;
			readonly kind: EventRuleKind;
			readonly priority: number;
			readonly match: unknown;
			readonly action: Record<string, unknown>;
			readonly expiresAt?: number | null;
			readonly reason?: string | null;
			readonly expectedRevision?: number;
		},
		now: number,
	): Effect.Effect<{ readonly ruleId: string; readonly revision: number }, EventRuleError> {
		return Effect.suspend(() =>
			Effect.gen({ self: this }, function* () {
				yield* validateEventRuleDefinition({
					kind: input.kind,
					match: input.match,
					action: input.action,
					targetId: this.targetId,
					now,
				});
				const rev = this.#ruleRevisions.get(input.ruleId);
				const current = rev?.revision ?? 0;
				if (
					(input.expectedRevision !== undefined && input.expectedRevision !== current) ||
					(rev?.removed === true && input.expectedRevision === undefined)
				) {
					return yield* new EventRuleError({
						code: "version_conflict",
						message: `Rule ${input.ruleId} is at revision ${current}${rev?.removed ? " (removed)" : ""}.`,
					});
				}
				const previousRule = this.#rules.get(input.ruleId);
				const revision = current + 1;
				const expiresAt =
					input.expiresAt ??
					(input.kind === "mute" && typeof input.action.forHours === "number"
						? now + Math.round(input.action.forHours * 3_600_000)
						: null);
				const record: EventRuleRecord = {
					ruleId: input.ruleId,
					revision,
					kind: input.kind,
					priority: input.priority,
					match: input.match,
					action: input.action,
					expiresAt,
					reason: input.reason ?? null,
					removed: false,
				};
				this.#rules.set(input.ruleId, record);
				this.#ruleRevisions.set(input.ruleId, { revision, removed: false });
				if (input.kind === "mute" || previousRule?.kind === "mute") {
					this.refreshMutes(now);
				}
				return { ruleId: input.ruleId, revision };
			}),
		);
	}

	removeRule(
		ruleId: string,
		expectedRevision: number | undefined,
		now: number,
	): Effect.Effect<{ readonly ruleId: string; readonly revision: number }, EventRuleError> {
		return Effect.suspend(() => {
			const rev = this.#ruleRevisions.get(ruleId);
			const current = rev?.revision ?? 0;
			if (expectedRevision !== undefined && expectedRevision !== current) {
				return Effect.fail(
					new EventRuleError({
						code: "version_conflict",
						message: `Rule ${ruleId} is at revision ${current}${rev?.removed ? " (removed)" : ""}.`,
					}),
				);
			}
			const existing = this.#rules.get(ruleId);
			if (!existing) {
				return Effect.succeed({ ruleId, revision: current });
			}
			const revision = current + 1;
			this.#rules.delete(ruleId);
			this.#ruleRevisions.set(ruleId, { revision, removed: true });
			if (existing.kind === "mute") {
				this.refreshMutes(now);
			}
			return Effect.succeed({ ruleId, revision });
		});
	}

	resolveGroup(groupId: EventGroupId, by: string, now: number): boolean {
		const group = this.#groups.get(groupId);
		if (!group || (!isActiveGroupState(group.state) && group.state !== "muted")) {
			return false;
		}
		this.#setGroup({
			...group,
			state: "resolved",
			resolvedAt: now,
			resolvedBy: by,
			pendingSince: null,
			pendingFirstSeq: null,
			repeatAfter: null,
			assignedStaff: null,
			snoozeUntil: null,
			snoozeWakeIf: null,
			muteBackup: null,
		});
		return true;
	}

	expireQuietGroups(now: number): EventGroupId[] {
		const expired: EventGroupId[] = [];
		const cutoff = now - QUIET_GROUP_EXPIRY_MS;
		for (const groupId of [...this.#openOrMutedIds]) {
			const group = this.#groups.get(groupId);
			// invariant(AD-31): quiet expiry sweeps only active (open/assigned/snoozed) groups so currently muted groups restore to open when their mute expires
			if (group && isActiveGroupState(group.state) && group.lastIngestAt <= cutoff) {
				if (this.resolveGroup(group.groupId, "quiet", now)) {
					expired.push(group.groupId);
				}
			}
		}
		return expired;
	}

	snoozeGroup(params: {
		readonly groupId: EventGroupId;
		readonly until: number;
		readonly wakeIf?: "severity_rises" | "never" | { readonly count_exceeds: number };
		readonly now: number;
	}): Effect.Effect<void, EventRuleError> {
		return Effect.suspend(() => {
			if (!Number.isSafeInteger(params.until) || params.until <= params.now) {
				return Effect.fail(
					new EventRuleError({
						code: "invalid_snooze",
						message: "Snooze deadline must be a future timestamp",
					}),
				);
			}
			const group = this.#groups.get(params.groupId);
			if (!group || !isActiveGroupState(group.state)) {
				return Effect.void;
			}
			const condition = params.wakeIf ?? "severity_rises";
			const wakeIf: SnoozeWakeCondition =
				condition === "never"
					? { kind: "never" }
					: condition === "severity_rises"
						? { kind: "severity_rises", severity: group.severity }
						: { kind: "count_exceeds", count: condition.count_exceeds };
			this.#setGroup({
				...group,
				state: "snoozed",
				snoozeUntil: params.until,
				snoozeWakeIf: wakeIf,
				pendingSince: null,
				pendingFirstSeq: null,
				repeatAfter: null,
			});
			return Effect.void;
		});
	}

	refreshSnoozes(now: number): EventGroupId[] {
		const woken: EventGroupId[] = [];
		for (const groupId of [...this.#snoozedIds]) {
			const group = this.#groups.get(groupId);
			if (group?.state !== "snoozed") continue;
			const dueByTime = group.snoozeUntil !== null && group.snoozeUntil <= now;
			const dueByCondition =
				group.snoozeWakeIf !== null &&
				((group.snoozeWakeIf.kind === "severity_rises" &&
					group.severity > group.snoozeWakeIf.severity) ||
					(group.snoozeWakeIf.kind === "count_exceeds" && group.count > group.snoozeWakeIf.count));
			if (!dueByTime && !dueByCondition) continue;
			const rearmedSeq =
				group.pendingFirstSeq === null ? this.#sequence.next() : group.pendingFirstSeq;
			this.#setGroup({
				...group,
				state: group.assignedStaff === null ? "open" : "assigned",
				snoozeUntil: null,
				snoozeWakeIf: null,
				pendingSince: now,
				pendingFirstSeq: rearmedSeq,
				lastSeq: Math.max(group.lastSeq, rearmedSeq),
			});
			woken.push(group.groupId);
		}
		return woken;
	}

	refreshMutes(now: number): void {
		const activeMuteRules = [...this.#rules.values()].filter(
			(rule) =>
				!rule.removed && rule.kind === "mute" && (rule.expiresAt === null || rule.expiresAt > now),
		);
		for (const groupId of [...this.#openOrMutedIds]) {
			const group = this.#groups.get(groupId);
			if (!group) continue;
			const deadline = muteDeadline(activeMuteRules, {
				provider: group.provider,
				type: group.latestType,
				entity: group.entity,
				sourceId: group.sourceId,
				fingerprint: group.fingerprint,
				actor: group.actor,
				severity: group.severity,
				typed: group.latestTyped,
			});
			if (deadline !== undefined || group.state === "muted") {
				this.#applyGroupMute(group.groupId, deadline);
			}
		}
	}

	#applyGroupMute(groupId: EventGroupId, deadline: number | null | undefined): void {
		const group = this.#groups.get(groupId);
		if (!group) return;
		if (deadline === undefined) {
			if (group.state !== "muted" || !group.muteBackup) return;
			const backup = group.muteBackup;
			const hasNewerActive = this.#hasActiveGroupForFingerprint(group.fingerprint, group.groupId);
			if (hasNewerActive) {
				this.#setGroup({
					...group,
					state: "resolved",
					resolvedBy: "superseded",
					resolvedAt: group.lastAt,
					muteBackup: null,
				});
				return;
			}
			const restoredUrgency = maxUrgency(backup.underlyingUrgency, group.urgency);
			this.#setGroup({
				...group,
				state: backup.previousState,
				urgency: restoredUrgency,
				pendingSince:
					backup.previousState === "snoozed" ? null : (backup.pendingSince ?? group.pendingSince),
				pendingFirstSeq: backup.pendingFirstSeq ?? group.pendingFirstSeq,
				muteBackup: null,
			});
			return;
		}
		const prevState: "open" | "snoozed" | "assigned" =
			group.muteBackup?.previousState ??
			(group.state === "snoozed" || group.state === "assigned" ? group.state : "open");
		const underlyingUrgency = group.muteBackup
			? maxUrgency(group.muteBackup.underlyingUrgency, group.urgency)
			: group.urgency;
		const backup: MutedGroupSnapshot = {
			previousState: prevState,
			underlyingUrgency,
			pendingSince: group.muteBackup?.pendingSince ?? group.pendingSince,
			pendingFirstSeq: group.muteBackup?.pendingFirstSeq ?? group.pendingFirstSeq,
			untilAt: deadline,
		};
		// invariant(AD-31): muting never advances lastIngestAt so idle muted groups expire after 24h quiet
		this.#setGroup({
			...group,
			state: "muted",
			urgency: "silent",
			pendingSince: null,
			pendingFirstSeq: null,
			muteBackup: backup,
		});
	}

	#hasActiveGroupForFingerprint(fingerprint: string, excludeGroupId?: EventGroupId): boolean {
		const bucket = this.#openOrMutedByFingerprint.get(fingerprint);
		if (!bucket) return false;
		for (const groupId of bucket) {
			if (groupId === excludeGroupId) continue;
			const group = this.#groups.get(groupId);
			if (group && isActiveGroupState(group.state)) return true;
		}
		return false;
	}

	#hasActiveSiteDownForService(service: string): boolean {
		for (const groupId of this.#activeSiteDownIds) {
			const group = this.#groups.get(groupId);
			if (!group) continue;
			if (group.latestEntity === service || group.latestTyped.service === service) return true;
			const meta = this.#sourceServices.get(group.sourceId);
			if (meta?.service === service || meta?.services?.includes(service)) return true;
		}
		return false;
	}

	#findLatestOpenOrMutedRaw(fingerprint: string): StoredEventGroup | undefined {
		const bucket = this.#openOrMutedByFingerprint.get(fingerprint);
		if (!bucket) return undefined;
		let best: StoredEventGroup | undefined;
		for (const groupId of bucket) {
			const group = this.#groups.get(groupId);
			if (!group) continue;
			if (!best || group.generation > best.generation) {
				best = group;
			}
		}
		return best;
	}

	#findLatestOpenOrMuted(fingerprint: string, now: number): StoredEventGroup | undefined {
		const best = this.#findLatestOpenOrMutedRaw(fingerprint);
		if (best && best.lastIngestAt <= now - QUIET_GROUP_EXPIRY_MS) {
			this.resolveGroup(best.groupId, "quiet", now);
			return undefined;
		}
		return best;
	}

	#evaluateStormFingerprint(
		draft: ReceivedEventDraft,
		baseFingerprint: string,
		family: string,
		now: number,
	): { readonly fingerprint: string; readonly enteredStorm: boolean } {
		const source = draft.sourceId;
		let state = this.#stormState.get(source);
		if (state && now >= state.minimumUntil && now >= state.busyUntil + STORM_QUIET_EXIT_MS) {
			this.#stormState.delete(source);
			state = undefined;
		}
		const wasInStorm = state !== undefined;
		const existing = this.#hasActiveGroupForFingerprint(baseFingerprint);
		if (!existing) {
			let openings = this.#stormOpenings.get(source);
			if (!openings) {
				openings = new Map();
				this.#stormOpenings.set(source, openings);
			}
			for (const [fp, at] of openings) {
				if (at <= now - STORM_WINDOW_MS) openings.delete(fp);
			}
			openings.set(baseFingerprint, now);
			const rate = openings.size;
			if (rate > STORM_OPENING_THRESHOLD || (state && rate >= STORM_SUSTAIN_THRESHOLD)) {
				const sortedTimes = [...openings.values()].sort((a, b) => b - a);
				const cutoffAt = sortedTimes[STORM_SUSTAIN_THRESHOLD - 1];
				if (cutoffAt !== undefined) {
					const minimumUntil = state?.minimumUntil ?? now + STORM_MIN_DURATION_MS;
					const busyUntil = Math.max(state?.busyUntil ?? 0, cutoffAt + STORM_WINDOW_MS);
					const stormUntil = Math.max(minimumUntil, busyUntil + STORM_QUIET_EXIT_MS);
					state = { sourceId: source, minimumUntil, busyUntil, stormUntil };
					this.#stormState.set(source, state);
				}
			}
		}
		return {
			fingerprint: state
				? `${draft.provider}:${family}:${draft.entity ?? draft.typed.service ?? draft.sourceId}`
				: baseFingerprint,
			enteredStorm: !wasInStorm && state !== undefined,
		};
	}

	#pruneAdmissions(now: number): number {
		for (const [key, entry] of this.#triggerCooldowns) {
			if (now >= entry.untilAt) {
				this.#triggerCooldowns.delete(key);
			}
		}
		if (this.#admissions.length <= this.#maxAdmissionsRetained) return 0;
		let excess = this.#admissions.length - this.#maxAdmissionsRetained;
		let pruned = 0;
		let writeIdx = 0;
		for (let readIdx = 0; readIdx < this.#admissions.length; readIdx++) {
			const item = this.#admissions[readIdx];
			if (!item) continue;
			if (excess > 0 && isTerminalAdmissionState(item.state)) {
				excess -= 1;
				pruned += 1;
				continue;
			}
			this.#admissions[writeIdx++] = item;
		}
		this.#admissions.length = writeIdx;
		return pruned;
	}

	#recordTriggerCooldown(ruleId: string, fingerprintHash: string, now: number): void {
		const rule = this.#rules.get(ruleId);
		const rawCooldown = rule?.action.cooldownMs;
		if (typeof rawCooldown === "number" && Number.isSafeInteger(rawCooldown) && rawCooldown > 0) {
			const cooldownKey = `${ruleId}\x1f${fingerprintHash}`;
			const untilAt = Math.min(Number.MAX_SAFE_INTEGER, now + rawCooldown);
			const prior = this.#triggerCooldowns.get(cooldownKey);
			this.#triggerCooldowns.set(cooldownKey, {
				lastLaunchedAt: prior ? Math.max(prior.lastLaunchedAt, now) : now,
				untilAt: prior ? Math.max(prior.untilAt, untilAt) : untilAt,
			});
		}
	}

	#drainTriggers(ruleId: string, now: number): void {
		for (const entry of this.#admissions) {
			if (entry.state === "pending" && entry.expiresAt !== null && entry.expiresAt <= now) {
				this.#updateAdmission(entry.admissionId, { state: "expired", frozenSpecJson: null });
			}
		}
		for (;;) {
			const pending = this.#admissions
				.filter(
					(item) =>
						item.ruleId === ruleId &&
						item.state === "pending" &&
						(item.expiresAt === null || item.expiresAt > now),
				)
				.sort((a, b) =>
					a.queueSeq !== b.queueSeq ? a.queueSeq - b.queueSeq : a.admissionId - b.admissionId,
				);
			const next = pending[0];
			if (!next) return;
			if (next.maxActive !== null) {
				const activeCount = this.#admissions.filter(
					(item) => item.ruleId === ruleId && item.state === "launched",
				).length;
				if (activeCount >= next.maxActive) return;
			}
			this.#updateAdmission(next.admissionId, { state: "launched", launchedAt: now });
			this.#recordTriggerCooldown(next.ruleId, next.fingerprintHash, now);
		}
	}

	#updateAdmission(
		admissionId: number,
		patch: Partial<Pick<TriggerAdmissionReceipt, "state" | "launchedAt" | "frozenSpecJson">>,
	): void {
		const idx = this.#admissions.findIndex((item) => item.admissionId === admissionId);
		if (idx < 0) return;
		const prior = this.#admissions[idx];
		if (!prior) return;
		this.#admissions[idx] = { ...prior, ...patch };
	}

	releaseTrigger(admissionId: number, outcome: "done" | "cancelled", now: number): void {
		const entry = this.#admissions.find((item) => item.admissionId === admissionId);
		if (!entry) return;
		if (entry.state !== "launched" && entry.state !== "pending") return;
		this.#updateAdmission(admissionId, { state: outcome, frozenSpecJson: null });
		this.#drainTriggers(entry.ruleId, now);
		this.#pruneAdmissions(now);
	}

	sweepRetention(params: {
		readonly now: number;
		readonly eventRetentionDays?: number;
		readonly resolvedGroupRetentionDays?: number;
		readonly maxRemovals?: number;
	}): Effect.Effect<RetentionSweepResult, EventRuleError> {
		return Effect.suspend(() => {
			const eventDays = params.eventRetentionDays ?? DEFAULT_EVENT_RETENTION_DAYS;
			const resolvedDays =
				params.resolvedGroupRetentionDays ?? DEFAULT_RESOLVED_GROUP_RETENTION_DAYS;
			let budget = params.maxRemovals ?? Number.POSITIVE_INFINITY;
			const eventCutoff = params.now - eventDays * QUIET_GROUP_EXPIRY_MS;
			const groupCutoff = params.now - resolvedDays * QUIET_GROUP_EXPIRY_MS;

			let eventsDeleted = 0;
			const affectedGroups = new Set<EventGroupId>();
			for (const [eventId, rec] of this.#eventsById) {
				if (budget <= 0) break;
				if (rec.draft.receivedAt <= eventCutoff) {
					this.#eventsById.delete(eventId);
					affectedGroups.add(rec.groupId);
					if (rec.externalId.length) {
						const key = `${rec.sourceId}\x1f${rec.externalId}`;
						if (this.#eventsBySourceExt.get(key) === eventId) {
							this.#eventsBySourceExt.delete(key);
						}
					}
					eventsDeleted++;
					budget--;
				}
			}

			for (const groupId of affectedGroups) {
				const list = this.#groupEventIds.get(groupId);
				if (!list) continue;
				const remaining = list.filter((eventId) => this.#eventsById.has(eventId));
				this.#groupEventIds.set(groupId, remaining);
				const group = this.#groups.get(groupId);
				if (group) {
					this.#groups.set(groupId, { ...group, eventIds: remaining });
				}
			}

			let groupsDeleted = 0;
			for (const [groupId, group] of this.#groups) {
				if (budget <= 0) break;
				if (
					(group.state === "resolved" || group.state === "muted") &&
					(group.resolvedAt ?? group.lastAt) <= groupCutoff
				) {
					if (group.state === "muted") {
						const bucket = this.#openOrMutedByFingerprint.get(group.fingerprint);
						if (bucket) {
							bucket.delete(groupId);
							if (bucket.size === 0) this.#openOrMutedByFingerprint.delete(group.fingerprint);
						}
						this.#openOrMutedIds.delete(groupId);
					}
					this.#groups.delete(groupId);
					this.#groupEventIds.delete(groupId);
					groupsDeleted++;
					budget--;
				}
			}

			const admissionsPruned = this.#pruneAdmissions(params.now);
			return Effect.succeed({ eventsDeleted, groupsDeleted, admissionsPruned });
		});
	}

	#activeTriggerRules(
		draft: ReceivedEventDraft,
		fingerprint: string,
		now: number,
	): EventRuleRecord[] {
		return [...this.#rules.values()]
			.filter(
				(rule) =>
					!rule.removed &&
					(rule.kind === "spawn_errand" || rule.kind === "spawn_thread") &&
					(rule.expiresAt === null || rule.expiresAt > now) &&
					matchesEventRule(rule.match, { ...draft, fingerprint }),
			)
			.sort((a, b) =>
				b.priority !== a.priority
					? b.priority - a.priority
					: a.ruleId < b.ruleId
						? -1
						: a.ruleId > b.ruleId
							? 1
							: 0,
			);
	}

	get #defaultTriggerOwner(): string {
		return this.targetId === "account" ? "chief" : "manager";
	}

	#validateTriggerCanonicalization(params: {
		readonly draft: ReceivedEventDraft;
		readonly fingerprint: string;
		readonly opened: boolean;
		readonly increased: boolean;
		readonly now: number;
	}): EventRuleError | null {
		if (!params.opened && !params.increased) return null;
		const triggerRules = this.#activeTriggerRules(params.draft, params.fingerprint, params.now);
		if (!triggerRules.length) return null;
		const sanitizedFingerprint = params.fingerprint.toWellFormed();
		const eventLink = `hudson://event/${params.draft.eventId}`;
		try {
			canonicalBytes(sanitizedFingerprint);
			for (const rule of triggerRules) {
				const trigger = parseTriggerAction(rule);
				if (!trigger || (!params.opened && !trigger.action.onSeverityIncrease)) continue;
				const facts = triggerEventFacts(params.draft, sanitizedFingerprint, trigger.action.fields);
				frozenTriggerSpec(trigger, facts, eventLink, this.#defaultTriggerOwner);
			}
			return null;
		} catch (error) {
			return new EventRuleError({
				code: "invalid_rule",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#admitTriggers(params: {
		readonly draft: ReceivedEventDraft;
		readonly group: StoredEventGroup;
		readonly opened: boolean;
		readonly previousSeverity: Severity | undefined;
		readonly muted: boolean;
		readonly inhibited: boolean;
		readonly seq: number;
		readonly now: number;
	}): TriggerAdmissionReceipt[] {
		const increased =
			params.previousSeverity !== undefined && params.draft.severity > params.previousSeverity;
		if (!params.opened && !increased) return [];
		const triggerRules = this.#activeTriggerRules(
			params.draft,
			params.group.fingerprint,
			params.now,
		);
		if (!triggerRules.length) return [];

		const sanitizedFingerprint = params.group.fingerprint.toWellFormed();
		const fingerprintHash = hexEncode(sha256(canonicalBytes(sanitizedFingerprint)));
		const eventLink = `hudson://event/${params.draft.eventId}`;

		const created: TriggerAdmissionReceipt[] = [];
		for (const rule of triggerRules) {
			const trigger = parseTriggerAction(rule);
			if (!trigger) continue;
			const common = trigger.action;
			if (!params.opened && !common.onSeverityIncrease) continue;

			const alreadyAdmitted = this.#admissions.some(
				(item) => item.ruleId === rule.ruleId && item.eventId === params.draft.eventId,
			);
			if (alreadyAdmitted) continue;

			let state: TriggerAdmissionState = params.muted
				? "muted"
				: params.inhibited
					? "inhibited"
					: "pending";
			if (state === "pending" && common.cooldownMs !== undefined && common.cooldownMs > 0) {
				const cutoff = params.now - common.cooldownMs;
				const cooldownKey = `${rule.ruleId}\x1f${fingerprintHash}`;
				const recordedCooldown = this.#triggerCooldowns.get(cooldownKey);
				const inCooldown =
					(recordedCooldown !== undefined && recordedCooldown.lastLaunchedAt > cutoff) ||
					this.#admissions.some(
						(item) =>
							item.ruleId === rule.ruleId &&
							item.fingerprintHash === fingerprintHash &&
							item.launchedAt !== null &&
							item.launchedAt > cutoff,
					);
				if (inCooldown) state = "cooldown";
			}

			let queueSeq = params.seq;
			if (state === "pending") {
				for (const prior of this.#admissions) {
					if (
						prior.ruleId === rule.ruleId &&
						prior.revision === rule.revision &&
						prior.groupId === params.group.groupId &&
						prior.state === "pending"
					) {
						queueSeq = Math.min(queueSeq, prior.queueSeq);
						this.#updateAdmission(prior.admissionId, { state: "coalesced", frozenSpecJson: null });
					}
				}
			}

			const frozenSpecJson =
				state === "pending"
					? frozenTriggerSpec(
							trigger,
							triggerEventFacts(params.draft, sanitizedFingerprint, common.fields),
							eventLink,
							this.#defaultTriggerOwner,
						)
					: null;

			const transition = params.opened ? "group_open" : "severity_increase";
			const occurrenceId = derivedKey(
				"hudson/event-trigger/v1",
				this.targetId,
				rule.ruleId,
				String(rule.revision),
				params.group.groupId,
				params.draft.eventId,
			);
			const receipt: TriggerAdmissionReceipt = {
				admissionId: ++this.#nextAdmissionId,
				ruleId: rule.ruleId,
				revision: rule.revision,
				actionKind: trigger.kind,
				groupId: params.group.groupId,
				eventId: params.draft.eventId,
				fingerprintHash,
				transition,
				targetHostId: common.targetHostId ?? this.homeHostId,
				state,
				queueSeq,
				createdAt: params.now,
				launchedAt: null,
				maxActive: common.maxActive ?? null,
				expiresAt:
					common.startWithinMs !== undefined
						? Math.min(Number.MAX_SAFE_INTEGER, params.now + common.startWithinMs)
						: null,
				occurrenceId,
				frozenSpecJson,
			};
			this.#admissions.push(receipt);
			if (state === "pending") {
				this.#drainTriggers(rule.ruleId, params.now);
			}
			const finalReceipt =
				this.#admissions.find((item) => item.admissionId === receipt.admissionId) ?? receipt;
			created.push(finalReceipt);
		}
		this.#pruneAdmissions(params.now);
		return created;
	}

	ingest(
		original: ReceivedEventDraft,
		now: number,
		options?: { readonly triageResult?: InboundEventTriage },
	): Effect.Effect<EventCorrelationOutcome, EventRuleError> {
		return Effect.suspend((): Effect.Effect<EventCorrelationOutcome, EventRuleError> => {
			if (original.targetId !== this.targetId) {
				return Effect.fail(
					new EventRuleError({
						code: "target_mismatch",
						message: "Event draft belongs to a different target",
					}),
				);
			}
			const sourceExtKey = `${original.sourceId}\x1f${original.externalId}`;
			const existingById = this.#eventsById.get(original.eventId);
			if (existingById) {
				if (
					existingById.sourceId !== original.sourceId ||
					existingById.externalId !== original.externalId
				) {
					return Effect.fail(
						new EventRuleError({
							code: "identity_conflict",
							message: "Event identity belongs to a different delivery",
						}),
					);
				}
				return Effect.succeed(duplicateOutcome(original.eventId, existingById.groupId));
			}
			const existingExtEventId = original.externalId.length
				? this.#eventsBySourceExt.get(sourceExtKey)
				: undefined;
			if (existingExtEventId) {
				const existingRecord = this.#eventsById.get(existingExtEventId);
				return Effect.succeed(duplicateOutcome(original.eventId, existingRecord?.groupId ?? null));
			}

			this.refreshMutes(now);
			const applied = evaluateEventRules({
				draft: original,
				rules: [...this.#rules.values()],
				hasActiveFingerprint: (fp) => this.#hasActiveGroupForFingerprint(fp),
				hasActiveSiteDownForService: (svc) => this.#hasActiveSiteDownForService(svc),
				now,
			});

			let effectiveDraft = applied.draft;
			let effectiveUnderlyingUrgency = applied.underlyingUrgency;
			if (options?.triageResult !== undefined) {
				const resolvedTriage = resolveTriagedEventUrgency({
					originalUrgency: original.urgency.value,
					ruleUrgency: applied.draft.urgency.value,
					muted: applied.muted,
					inhibited: applied.inhibited,
					triaged: options.triageResult,
				});
				if (resolvedTriage.appliedUrgency) {
					effectiveUnderlyingUrgency = resolvedTriage.effectiveUrgency;
				}
				effectiveDraft = {
					...effectiveDraft,
					...(resolvedTriage.appliedUrgency
						? {
								urgency: {
									raw: resolvedTriage.effectiveUrgency,
									value: resolvedTriage.effectiveUrgency,
								},
							}
						: {}),
					typed: {
						...effectiveDraft.typed,
						...resolvedTriage.typedMetadata,
					},
				};
			}

			let gmailHistoryHint: GmailHistoryHint | null = null;
			if (
				effectiveDraft.provider === "pubsub" &&
				effectiveDraft.type === "gmail.history" &&
				effectiveDraft.provenance.value === "signed"
			) {
				const meta = this.#sourceServices.get(effectiveDraft.sourceId);
				const gmailAllowed = meta?.gmailDelivery !== false;
				if (gmailAllowed) {
					const { historyId, emailAddress } = effectiveDraft.typed;
					if (
						(typeof historyId === "string" || typeof historyId === "number") &&
						typeof emailAddress === "string"
					) {
						gmailHistoryHint = {
							sourceId: effectiveDraft.sourceId,
							historyId: String(historyId),
							emailAddress,
						};
					}
					effectiveDraft = {
						...effectiveDraft,
						sourceKind: { raw: "control", value: "control" },
						urgency: { raw: "silent", value: "silent" },
					};
				}
			}

			const groupDraft: ReceivedEventDraft = applied.muted
				? {
						...effectiveDraft,
						urgency: { raw: effectiveUnderlyingUrgency, value: effectiveUnderlyingUrgency },
					}
				: effectiveDraft;

			const family = groupDraft.type.split(".")[0] ?? groupDraft.type;
			const overflowCandidateFingerprint = `${groupDraft.sourceId}:overflow:${family}`;

			const stormResult = this.#evaluateStormFingerprint(
				groupDraft,
				groupDraft.fingerprint,
				family,
				now,
			);
			let effectiveFingerprint = stormResult.fingerprint;
			const storm = effectiveFingerprint !== groupDraft.fingerprint;
			let overflowed = false;

			let existingGroup = this.#findLatestOpenOrMuted(effectiveFingerprint, now);
			if (!existingGroup && this.#activeNonOverflowCount >= MAX_ACTIVE_NON_OVERFLOW_GROUPS) {
				effectiveFingerprint = overflowCandidateFingerprint;
				overflowed = true;
				existingGroup = this.#findLatestOpenOrMuted(effectiveFingerprint, now);
			}

			const opened = !existingGroup;
			const previousSeverity = existingGroup?.severity;
			const increased =
				previousSeverity !== undefined && effectiveDraft.severity > previousSeverity;
			// invariant(AD-31): validate trigger canonical JSON only when a trigger can fire (group opens or severity rises), before mutating #events or #groups
			const triggerValidationError = this.#validateTriggerCanonicalization({
				draft: effectiveDraft,
				fingerprint: effectiveFingerprint,
				opened,
				increased,
				now,
			});
			if (triggerValidationError !== null) {
				return Effect.fail(triggerValidationError);
			}

			const seq = this.#sequence.next();

			const titleRank =
				typeof groupDraft.titleSpecificity === "number" &&
				Number.isSafeInteger(groupDraft.titleSpecificity)
					? groupDraft.titleSpecificity
					: 0;
			let groupId: EventGroupId;
			let updatedGroup: StoredEventGroup;

			if (!existingGroup) {
				const generation = (this.#generations.get(effectiveFingerprint) ?? 0) + 1;
				this.#generations.set(effectiveFingerprint, generation);
				groupId = deriveGroupId(this.targetId, effectiveFingerprint, generation);
				const eventIdsList: EventId[] = [groupDraft.eventId];
				this.#groupEventIds.set(groupId, eventIdsList);
				updatedGroup = {
					groupId,
					targetId: this.targetId,
					fingerprint: effectiveFingerprint,
					generation,
					sourceId: groupDraft.sourceId,
					provider: groupDraft.provider,
					typeFamily: family,
					latestType: groupDraft.type,
					latestSourceKind: groupDraft.sourceKind.value,
					entity: groupDraft.entity,
					latestEntity: groupDraft.entity,
					actor: groupDraft.actor,
					latestUrl: groupDraft.url,
					latestTyped: groupDraft.typed,
					title: overflowed
						? `1 further events from ${groupDraft.sourceId}, not itemised`
						: groupDraft.title,
					titleRank,
					severity: groupDraft.severity,
					urgency: groupDraft.urgency.value,
					state: "open",
					count: 1,
					firstAt: groupDraft.receivedAt,
					lastAt: groupDraft.receivedAt,
					lastIngestAt: now,
					pendingSince: now,
					pendingFirstSeq: seq,
					lastSeq: seq,
					lastBatchId: null,
					lastBatchCreatedAt: null,
					countAtLastBatch: 0,
					reportedSeverity: null,
					repeatAfter: null,
					ackOutcome: null,
					ackNote: null,
					ackedAt: null,
					storm,
					overflow: overflowed,
					assignedStaff: null,
					resolvedAt: null,
					resolvedBy: null,
					snoozeUntil: null,
					snoozeWakeIf: null,
					muteBackup: null,
					eventIds: eventIdsList,
				};
			} else {
				groupId = existingGroup.groupId;
				const nextCount = existingGroup.count + 1;
				const isOverflowGroup =
					overflowed || effectiveFingerprint.startsWith(`${groupDraft.sourceId}:overflow:`);
				const nextTitle = isOverflowGroup
					? `${nextCount} further events from ${groupDraft.sourceId}, not itemised`
					: titleRank > existingGroup.titleRank
						? groupDraft.title
						: existingGroup.title;
				const eventIdsList = this.#groupEventIds.get(groupId) ?? [...existingGroup.eventIds];
				eventIdsList.push(groupDraft.eventId);
				this.#groupEventIds.set(groupId, eventIdsList);
				const nextUrgency = maxUrgency(existingGroup.urgency, groupDraft.urgency.value);
				// invariant(AD-31): keep opening entity immutable on fold while updating provider and latestEntity to latest event
				updatedGroup = {
					...existingGroup,
					provider: groupDraft.provider,
					latestType: groupDraft.type,
					latestSourceKind: groupDraft.sourceKind.value,
					latestEntity: groupDraft.entity,
					actor: groupDraft.actor ?? existingGroup.actor,
					latestUrl: groupDraft.url ?? existingGroup.latestUrl,
					latestTyped: groupDraft.typed,
					title: nextTitle,
					titleRank: Math.max(existingGroup.titleRank, titleRank),
					severity: Math.max(existingGroup.severity, groupDraft.severity) as Severity,
					urgency: nextUrgency,
					count: nextCount,
					firstAt: Math.min(existingGroup.firstAt, groupDraft.receivedAt),
					lastAt: Math.max(existingGroup.lastAt, groupDraft.receivedAt),
					lastIngestAt: now,
					pendingSince:
						existingGroup.state === "snoozed" ? null : (existingGroup.pendingSince ?? now),
					pendingFirstSeq: existingGroup.pendingFirstSeq ?? seq,
					lastSeq: seq,
					overflow: isOverflowGroup,
					eventIds: eventIdsList,
				};
			}

			this.#setGroup(updatedGroup);

			if (applied.muteDeadline !== undefined || existingGroup?.state === "muted") {
				this.#applyGroupMute(groupId, applied.muteDeadline);
			} else if (
				applied.inhibited &&
				updatedGroup.urgency !== "digest" &&
				updatedGroup.urgency !== "silent"
			) {
				this.#setGroup({ ...updatedGroup, urgency: "digest" });
			}

			let resolvedGroupId: EventGroupId | null = null;
			if (groupDraft.resolves) {
				const targetFp =
					groupDraft.resolves === groupDraft.fingerprint
						? effectiveFingerprint
						: groupDraft.resolves;
				const targetGroup = this.#findLatestOpenOrMutedRaw(targetFp);
				if (targetGroup && this.resolveGroup(targetGroup.groupId, "provider", now)) {
					resolvedGroupId = targetGroup.groupId;
				}
			}

			let staffAssignment: StaffAssignmentNotice | null = null;
			const postFoldGroup = this.#groups.get(groupId) ?? updatedGroup;
			if (
				applied.assignedStaff &&
				(!applied.assignmentRule?.action.groupId ||
					applied.assignmentRule.action.groupId === groupId) &&
				(postFoldGroup.state === "open" || postFoldGroup.state === "assigned")
			) {
				this.#setGroup({
					...postFoldGroup,
					state: "assigned",
					assignedStaff: applied.assignedStaff,
				});
				staffAssignment = {
					staffId: applied.assignedStaff,
					groupId,
					eventId: groupDraft.eventId,
					seq,
					dueAt: now + STAFF_ASSIGN_FLUSH_DELAY_MS,
				};
			}

			this.#eventsById.set(original.eventId, {
				eventId: original.eventId,
				seq,
				sourceId: original.sourceId,
				externalId: original.externalId,
				groupId,
				draft: effectiveDraft,
			});
			if (original.externalId.length) {
				this.#eventsBySourceExt.set(sourceExtKey, original.eventId);
			}

			const triggerReceipts = this.#admitTriggers({
				draft: effectiveDraft,
				group: this.#groups.get(groupId) ?? updatedGroup,
				opened,
				previousSeverity,
				muted: applied.muted,
				inhibited: applied.inhibited,
				seq,
				now,
			});

			this.refreshSnoozes(now);

			return Effect.succeed({
				duplicate: false,
				eventId: original.eventId,
				seq,
				groupId,
				effectiveFingerprint,
				opened,
				enteredStorm: stormResult.enteredStorm,
				overflowed,
				resolvedGroupId,
				muted: applied.muted,
				inhibited: applied.inhibited,
				staffAssignment,
				triggerReceipts,
				gmailHistoryHint,
			});
		});
	}
}

interface HubEventAckFrame {
	readonly t: "ev.ack";
	readonly upTo: number;
	readonly credit: number;
}

class HubAckWatermark {
	#acked: number;
	#highestCommitted: number;
	#lastEmittedUpTo: number;
	readonly #credit: number;
	readonly #incomplete = new Set<number>();
	readonly #begunRanges = new Map<string, number>();

	constructor(params: { readonly afterSeq: number; readonly credit: number }) {
		if (
			!Number.isSafeInteger(params.afterSeq) ||
			params.afterSeq < 0 ||
			!Number.isSafeInteger(params.credit) ||
			params.credit < 0
		) {
			throw new RangeError("Invalid event stream window");
		}
		this.#acked = params.afterSeq;
		this.#highestCommitted = params.afterSeq;
		this.#lastEmittedUpTo = params.afterSeq;
		this.#credit = params.credit;
	}

	get ackedSeq(): number {
		return this.#acked;
	}

	get highestCommittedSeq(): number {
		return this.#highestCommitted;
	}

	get lastEmittedUpTo(): number {
		return this.#lastEmittedUpTo;
	}

	get incompleteCount(): number {
		return this.#incomplete.size;
	}

	#validateRange(seq: number, count: number): number | null {
		if (
			!Number.isSafeInteger(seq) ||
			seq < 1 ||
			!Number.isSafeInteger(count) ||
			count < 1 ||
			count > MAX_HUB_OFFER_RANGE
		) {
			return null;
		}
		const upTo = seq + count - 1;
		return Number.isSafeInteger(upTo) && upTo >= seq ? upTo : null;
	}

	beginRange(seq: number, count: number): Effect.Effect<{ readonly upTo: number }, EventRuleError> {
		return Effect.suspend(() => {
			const upTo = this.#validateRange(seq, count);
			if (upTo === null) {
				return Effect.fail(
					new EventRuleError({
						code: "invalid_window",
						message: "Invalid event offer bounds",
					}),
				);
			}
			const rangeKey = `${seq}:${upTo}`;
			this.#begunRanges.set(rangeKey, (this.#begunRanges.get(rangeKey) ?? 0) + 1);
			// invariant(AD-31): register every sequence number above acked watermark before target commit so cumulative ACK is withheld across incomplete ranges
			for (let i = Math.max(seq, this.#acked + 1); i <= upTo; i++) {
				this.#incomplete.add(i);
			}
			return Effect.succeed({ upTo });
		});
	}

	completeRange(
		seq: number,
		count: number,
	): Effect.Effect<HubEventAckFrame | null, EventRuleError> {
		return Effect.suspend(() => {
			const upTo = this.#validateRange(seq, count);
			if (upTo === null) {
				return Effect.fail(
					new EventRuleError({
						code: "invalid_window",
						message: "Invalid event offer bounds",
					}),
				);
			}
			const rangeKey = `${seq}:${upTo}`;
			const activeCount = this.#begunRanges.get(rangeKey) ?? 0;
			if (activeCount <= 0) {
				return Effect.fail(
					new EventRuleError({
						code: "invalid_window",
						message: "Cannot complete an event offer range that was never begun",
					}),
				);
			}
			if (activeCount === 1) this.#begunRanges.delete(rangeKey);
			else this.#begunRanges.set(rangeKey, activeCount - 1);

			for (let i = seq; i <= upTo; i++) {
				this.#incomplete.delete(i);
			}
			this.#highestCommitted = Math.max(this.#highestCommitted, upTo);
			if (this.#incomplete.size > 0) {
				return Effect.succeed(null);
			}
			this.#lastEmittedUpTo = Math.max(this.#lastEmittedUpTo, this.#highestCommitted);
			// invariant(AD-31): emit cumulative ev.ack without advancing #acked until confirm(upTo) runs after the ACK send resolves
			return Effect.succeed({
				t: "ev.ack" as const,
				upTo: this.#highestCommitted,
				credit: this.#credit,
			});
		});
	}

	abortRange(fromSeq: number, toSeq: number): Effect.Effect<void, EventRuleError> {
		return Effect.suspend(() => {
			if (
				!Number.isSafeInteger(fromSeq) ||
				fromSeq < 1 ||
				!Number.isSafeInteger(toSeq) ||
				toSeq < fromSeq ||
				toSeq - fromSeq + 1 > MAX_HUB_OFFER_RANGE
			) {
				return Effect.fail(
					new EventRuleError({
						code: "invalid_window",
						message: "Invalid event offer bounds",
					}),
				);
			}
			const rangeKey = `${fromSeq}:${toSeq}`;
			const activeCount = this.#begunRanges.get(rangeKey) ?? 0;
			if (activeCount <= 0) {
				return Effect.fail(
					new EventRuleError({
						code: "invalid_window",
						message: "Cannot abort an event offer range that was never begun",
					}),
				);
			}
			if (activeCount === 1) this.#begunRanges.delete(rangeKey);
			else this.#begunRanges.set(rangeKey, activeCount - 1);

			this.#incomplete.clear();
			for (const key of this.#begunRanges.keys()) {
				const sep = key.indexOf(":");
				const start = Number(key.slice(0, sep));
				const end = Number(key.slice(sep + 1));
				for (let i = Math.max(start, this.#acked + 1); i <= end; i++) {
					this.#incomplete.add(i);
				}
			}
			return Effect.void;
		});
	}

	confirm(upTo: number): Effect.Effect<void, EventRuleError> {
		return Effect.suspend(() => {
			if (
				!Number.isSafeInteger(upTo) ||
				upTo < 0 ||
				upTo > this.#lastEmittedUpTo ||
				upTo > this.#highestCommitted
			) {
				return Effect.fail(
					new EventRuleError({
						code: "invalid_window",
						message: "Invalid cumulative ACK confirmation watermark",
					}),
				);
			}
			this.#acked = Math.max(this.#acked, upTo);
			for (const seq of this.#incomplete) {
				if (seq <= this.#acked) this.#incomplete.delete(seq);
			}
			return Effect.void;
		});
	}
}

interface EventRulesEngineService {
	readonly matchesRule: (match: unknown, event: RuleEvent) => boolean;
	readonly routeTargets: (
		rules: readonly unknown[],
		event: RuleEvent,
		now: number,
	) => EventTargetId[];
	readonly evaluateRules: typeof evaluateEventRules;
	readonly createCorrelator: (params: {
		readonly targetId: EventTargetId;
		readonly homeHostId: string;
		readonly maxAdmissionsRetained?: number;
		readonly sequence: WakeSequenceAllocator;
	}) => PlacedEventCorrelator;
	readonly createAckWatermark: (params: {
		readonly afterSeq: number;
		readonly credit: number;
	}) => HubAckWatermark;
}

export class EventRulesEngine extends Context.Service<EventRulesEngine, EventRulesEngineService>()(
	"@hudson/events/EventRulesEngine",
) {}

export const EventRulesEngineLive: Layer.Layer<EventRulesEngine> = Layer.succeed(EventRulesEngine, {
	matchesRule: matchesEventRule,
	routeTargets: matchingRouteTargets,
	evaluateRules: evaluateEventRules,
	createCorrelator: (params) => new PlacedEventCorrelator(params),
	createAckWatermark: (params) => new HubAckWatermark(params),
});

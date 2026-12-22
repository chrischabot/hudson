import { canonicalBytes } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, randomBytes, sha256 } from "@hudson/protocol/crypto";
import {
	type BatchId,
	type EventGroupId,
	type EventId,
	ProjectId,
	ThreadId,
} from "@hudson/protocol/ids";
import { args } from "@hudson/protocol/schema";
import { ByteBoundedRing } from "@hudson/shared/ring";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { deriveBatchId, type EventTargetId, type WakeBatchClass } from "./ids.ts";
import { dailyHours } from "./wake-hours.ts";
import {
	createWakeSequenceAllocator,
	type EventWakePolicy,
	EventWakePolicySchema,
	type GroupSummary,
	type OpenWakeBatch,
	type Urgency,
	type WakeDecision,
	type WakeSequenceAllocator,
	type WakeSnapshot,
	type WakeWaitReason,
} from "./wire.ts";

export { createWakeSequenceAllocator };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const MANAGER_BASE_INTERVAL_MS = 5 * MINUTE_MS;
const MANAGER_COALESCE_WINDOW_MS = 30_000;
const PROJECT_PRIORITY_COALESCE_MS = MINUTE_MS;
const CHIEF_BASE_INTERVAL_MS = 15 * MINUTE_MS;
const CHIEF_COALESCE_WINDOW_MS = 120_000;
const DEFAULT_EXPEDITE_MS = MINUTE_MS;
const DEFAULT_REPEAT_INTERVAL_MS = 4 * HOUR_MS;
export const MAX_ADAPTIVE_WAKE_INTERVAL_MS = 8 * HOUR_MS;
const DEFAULT_OFF_HOURS_MAX_INTERVAL_MS = 4 * HOUR_MS;
export const DEFAULT_FULL_BATCH_ITEMS = 40;
const DEFAULT_DIGEST_MAX_WAIT_MS = 6 * HOUR_MS;
const DEFAULT_MAX_DELIVERIES = 5;
const DEFAULT_ROUTINE_BUDGET_TOKENS = 2_000;
const DEFAULT_IMMEDIATE_BUDGET_TOKENS = 800;
const MIN_EVENT_BUDGET_TOKENS = 300;
const MAX_EVENT_BUDGET_TOKENS = 8_000;
const DEFAULT_DRAINER_MAX_ROWS = 256;
const DEFAULT_DRAINER_MAX_BYTES = 512 * 1024;

const WAKE_SECTIONS = [
	"Requests and questions",
	"Staff reports",
	"Decisions answered",
	"Errand results",
	"Duties due",
] as const;
type WakeSection = (typeof WAKE_SECTIONS)[number];

type WakeItemKind =
	| "request"
	| "question"
	| "report"
	| "decision_answer"
	| "decision_defaulted"
	| "errand_result"
	| "duty"
	| "duty_failed"
	| "checkin"
	| "budget"
	| "stop_rule"
	| "staff_event"
	| "message_failed"
	| "notice"
	| "timer";

const WakeErrorCodeSchema = Schema.Literals([
	"invalid_policy",
	"invalid_budget",
	"slot_unavailable",
	"empty_batch",
	"snapshot_mismatch",
	"batch_not_found",
	"batch_already_exists",
	"invalid_boundary",
	"invalid_origin",
	"render_failed",
	"drainer_full",
]);
type WakeErrorCode = Schema.Schema.Type<typeof WakeErrorCodeSchema>;

class WakeError extends Schema.TaggedError<WakeError>()("WakeError", {
	code: WakeErrorCodeSchema,
	message: Schema.String,
}) {}

const wakeErr = (code: WakeErrorCode, message: string) => new WakeError({ code, message });

const utf8Encoder = new TextEncoder();
const usNumbers = new Intl.NumberFormat("en-US");
const decodePolicySync = Schema.decodeUnknownSync(EventWakePolicySchema);
const decodeThreadIdOption = Schema.decodeUnknownOption(ThreadId);

export function validatePolicy(policy: unknown): EventWakePolicy {
	return decodePolicySync(policy);
}

export function defaultWakePolicy(
	kind: "manager" | "chief",
	timezone: string,
	_cacheLifetimeMs?: number,
): EventWakePolicy {
	return validatePolicy({
		timezone,
		baseIntervalMs: kind === "manager" ? MANAGER_BASE_INTERVAL_MS : CHIEF_BASE_INTERVAL_MS,
		coalesceWindowMs: kind === "manager" ? MANAGER_COALESCE_WINDOW_MS : CHIEF_COALESCE_WINDOW_MS,
		expediteMs: DEFAULT_EXPEDITE_MS,
		repeatIntervalMs: DEFAULT_REPEAT_INTERVAL_MS,
		maxIntervalMs: 45 * MINUTE_MS,
		offHoursMaxIntervalMs: DEFAULT_OFF_HOURS_MAX_INTERVAL_MS,
		adaptive: { backoffFactor: 2, idleBatchesBeforeBackoff: 3 },
		fullBatchItems: DEFAULT_FULL_BATCH_ITEMS,
		quietHours: null,
		activeHours: null,
		digestMaxWaitMs: DEFAULT_DIGEST_MAX_WAIT_MS,
		maxDeliveries: DEFAULT_MAX_DELIVERIES,
		digestBudgetTokens: {
			routine: DEFAULT_ROUTINE_BUDGET_TOKENS,
			immediate: DEFAULT_IMMEDIATE_BUDGET_TOKENS,
		},
	});
}

function makeWait(now: number, until: number, reason: WakeWaitReason): WakeDecision {
	return { kind: "wait", reason, until: Math.max(now + 1000, until) };
}

function evaluateOutstandingBatch(
	policy: EventWakePolicy,
	batch: OpenWakeBatch,
	now: number,
): WakeDecision {
	if (batch.state === "stopped" || batch.deliveryCount >= policy.maxDeliveries) {
		return { kind: "stopped", batchId: batch.batchId };
	}
	if (batch.state === "unanswered") {
		if (batch.lastDeliveryAt === null) return { kind: "redeliver", batchId: batch.batchId };
		const retryAt = Math.min(now, batch.lastDeliveryAt) + policy.baseIntervalMs;
		return now < retryAt
			? makeWait(now, retryAt, "redelivery")
			: { kind: "redeliver", batchId: batch.batchId };
	}
	return makeWait(now, now + policy.baseIntervalMs, "queued");
}

function spacingDeadline(policy: EventWakePolicy, snapshot: WakeSnapshot, now: number): number {
	if (snapshot.state.lastWakeAt === null) return now;
	const last = Math.min(snapshot.state.lastWakeAt, now);
	const active = policy.activeHours ? dailyHours(now, policy.timezone, policy.activeHours) : null;
	const current = snapshot.state.currentIntervalMs;
	const ceiling = active && !active.inside ? policy.offHoursMaxIntervalMs : policy.maxIntervalMs;
	const deadline = last + Math.min(current, ceiling);
	if (active && !active.inside && last + Math.min(current, policy.maxIntervalMs) < deadline) {
		return Math.min(active.nextChangeAt, deadline);
	}
	return deadline;
}

export function decideWake(
	policy: EventWakePolicy,
	snapshot: WakeSnapshot,
	now: number,
): WakeDecision {
	if (snapshot.suspended !== null) {
		return makeWait(now, (Math.floor(now / MINUTE_MS) + 1) * MINUTE_MS, "suspended");
	}
	if (snapshot.immediateBatch)
		return evaluateOutstandingBatch(policy, snapshot.immediateBatch, now);
	const emergencies = snapshot.groups.filter((g) => g.verifiedEmergency && !g.continuingOnly);
	if (emergencies.length)
		return {
			kind: "wake",
			class: "immediate",
			groupIds: emergencies.map((g) => g.groupId),
			itemIds: [],
		};
	const routineHoldUntil = snapshot.routineHoldUntil;
	if (routineHoldUntil !== undefined && routineHoldUntil > now)
		return makeWait(now, routineHoldUntil, "active_chat");
	if (snapshot.routineBatch) {
		return evaluateOutstandingBatch(policy, snapshot.routineBatch, now);
	}
	const owners = snapshot.items.filter((item) => item.ownerWaiting);
	const immediate = snapshot.groups.filter(
		(group) => group.urgency === "immediate" && !group.continuingOnly,
	);
	if (owners.length) {
		return {
			kind: "wake",
			class: "immediate",
			itemIds: owners.map((item) => item.itemId),
			groupIds: [],
		};
	}
	if (immediate.length) {
		return {
			kind: "wake",
			class: "immediate",
			groupIds: immediate.map((group) => group.groupId),
			itemIds: [],
		};
	}
	const groups = snapshot.groups.filter(
		(group) => group.urgency !== "silent" && group.urgency !== "immediate",
	);
	const items = snapshot.items.filter((item) => !item.ownerWaiting && item.urgency !== "silent");
	const count = groups.length + items.length;
	if (!count) return { kind: "idle" };
	let oldest = now;
	let expedite = Number.POSITIVE_INFINITY;
	let digestOnly = true;
	for (const group of groups) {
		const at = Math.min(group.pendingSince, now);
		oldest = Math.min(oldest, at);
		if (group.urgency !== "digest") digestOnly = false;
		if (group.urgency === "expedite") expedite = Math.min(expedite, at);
	}
	for (const item of items) {
		const at = Math.min(item.pendingSince, now);
		oldest = Math.min(oldest, at);
		if (item.urgency !== "digest") digestOnly = false;
		if (item.urgency === "expedite") expedite = Math.min(expedite, at);
	}
	const digestAt = oldest + policy.digestMaxWaitMs;
	if (digestOnly && now < digestAt) return makeWait(now, digestAt, "digest_only");
	const expediteAt = expedite + policy.expediteMs;
	const windowAt = Math.min(oldest + policy.coalesceWindowMs, expediteAt);
	if (count < policy.fullBatchItems && now < windowAt) return makeWait(now, windowAt, "window");
	const spacingAt = Math.min(spacingDeadline(policy, snapshot, now), expediteAt);
	if (now < spacingAt) return makeWait(now, spacingAt, "spacing");
	if (policy.quietHours && expedite === Number.POSITIVE_INFINITY) {
		const quiet = dailyHours(now, policy.timezone, policy.quietHours);
		if (quiet.inside) return makeWait(now, quiet.nextChangeAt, "quiet_hours");
	}
	return {
		kind: "wake",
		class: "routine",
		groupIds: [
			...groups,
			...snapshot.groups.filter((group) => group.urgency === "immediate" && group.continuingOnly),
		].map((group) => group.groupId),
		itemIds: items.map((item) => item.itemId),
	};
}

type EventRenderGroup = Pick<
	GroupSummary,
	| "groupId"
	| "sourceId"
	| "severity"
	| "urgency"
	| "count"
	| "title"
	| "typeFamily"
	| "entity"
	| "firstAt"
	| "lastAt"
> & {
	readonly provider: string;
	readonly owner?: { readonly staffId: string; readonly title: string };
	readonly storm?: boolean;
	readonly overflow?: boolean;
	readonly url?: string;
	readonly previous: {
		readonly count: number;
		readonly reportedAt: number;
		readonly onlyGrew: boolean;
	} | null;
};

interface RenderEventsBatch {
	readonly batchId: BatchId;
	readonly at: number;
	readonly groups: readonly EventRenderGroup[];
	readonly budgetTokens: number;
	readonly repeatIntervalMs: number;
	readonly countTokens?: (text: string) => number;
	readonly sectionTokens?: (
		content: string,
		providers: readonly string[],
		eventCount: number,
	) => number;
}

interface RenderedEvents {
	readonly text: string;
	readonly tokens: number;
	readonly groupCount: number;
	readonly eventCount: number;
	readonly providers: readonly string[];
}

const renderUrgencyRank: Readonly<Record<EventRenderGroup["urgency"]["value"], number>> = {
	immediate: 0,
	expedite: 1,
	routine: 2,
	digest: 3,
	silent: 4,
	unknown: 5,
};
const severityLabel = ["", "info", "notice", "warning", "error", "critical"] as const;

function compareRenderGroups(a: EventRenderGroup, b: EventRenderGroup): number {
	return (
		renderUrgencyRank[a.urgency.value] - renderUrgencyRank[b.urgency.value] ||
		b.severity - a.severity ||
		Number(a.previous !== null) - Number(b.previous !== null) ||
		b.lastAt - a.lastAt ||
		(a.groupId < b.groupId ? -1 : Number(a.groupId > b.groupId))
	);
}

function sliceCodeUnitsWellFormed(text: string, maxCodeUnits: number): string {
	let end = Math.min(text.length, maxCodeUnits);
	if (end > 0 && end < text.length) {
		const last = text.charCodeAt(end - 1);
		const next = text.charCodeAt(end);
		if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			end -= 1;
		}
	}
	return text.slice(0, end).toWellFormed();
}

function oneLineText(text: string, characters: number): string {
	const prefix = [
		...sliceCodeUnitsWellFormed(text, characters * 2 + 2)
			.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
			.trim(),
	];
	return prefix.length <= characters
		? prefix.join("")
		: `${prefix.slice(0, characters - 1).join("")}…`;
}

function utcHhMm(at: number): string {
	return new Date(at).toISOString().slice(11, 16);
}

function formatGroupCount(group: EventRenderGroup): string {
	const count = usNumbers.format(group.count);
	if (!group.previous) return `×${count}`;
	return `×${count} (+${usNumbers.format(group.count - group.previous.count)} since ${utcHhMm(group.previous.reportedAt)})`;
}

type TokenCounter = (text: string) => number;

export function estimatedWakeTokens(bytes: number): number {
	return Math.ceil(bytes / 3.5);
}

function defaultTokenCounter(text: string): number {
	return estimatedWakeTokens(utf8Encoder.encode(text).byteLength);
}

function fitGroupLine(
	prefix: string,
	details: string,
	suffix: string,
	limit: number,
	tokens: TokenCounter,
): string {
	const complete = [prefix, details, suffix].filter(Boolean).join("  ");
	if (tokens(complete) <= limit) return complete;
	const points = [...details];
	let low = 0;
	let high = points.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const candidate = `${prefix}  ${points.slice(0, mid).join("")}…  ${suffix}`;
		if (tokens(candidate) <= limit) low = mid;
		else high = mid - 1;
	}
	return low ? `${prefix}  ${points.slice(0, low).join("")}…  ${suffix}` : `${prefix}  ${suffix}`;
}

function renderGroupLine(
	group: EventRenderGroup,
	full: boolean,
	tokens: TokenCounter,
	limit = full ? 120 : 30,
): string {
	const severity = [
		severityLabel[group.severity],
		group.storm ? "(storm)" : "",
		group.overflow ? "(overflow)" : "",
	]
		.filter(Boolean)
		.join(" ");
	const prefix = full
		? `${severity}  ${oneLineText(group.provider, 32)} ${oneLineText(group.typeFamily, 32)}  ${formatGroupCount(group)}`
		: `${severity} ${formatGroupCount(group)}`;
	const details = full
		? [
				oneLineText(group.title, 120),
				oneLineText(group.entity ?? "", 100),
				`${utcHhMm(group.firstAt)}–${utcHhMm(group.lastAt)} UTC`,
				oneLineText(group.url ?? "", 230),
			]
				.filter(Boolean)
				.join("  ")
		: oneLineText(group.title, 60);
	const owner = group.owner
		? `Owner: ${oneLineText(group.owner.title, 80)} [${group.owner.staffId}]  `
		: "";
	return fitGroupLine(prefix, details, `${owner}[${group.groupId}]`, limit, tokens);
}

interface SourceTailCount {
	readonly sourceId: EventRenderGroup["sourceId"];
	readonly provider: string;
	groups: number;
	events: number;
}

function renderTailLine(
	groups: number,
	events: number,
	batchId: BatchId,
	source?: SourceTailCount,
): string {
	const filter = source ? `, filter: { source: "${source.sourceId}" }` : "";
	const origin = source ? ` ${oneLineText(source.provider, 32)}` : "";
	return `… ${usNumbers.format(groups)} more${origin} ${groups === 1 ? "group" : "groups"} (${usNumbers.format(events)} ${events === 1 ? "event" : "events"}): events_read({ batch: "${batchId}"${filter} })`;
}

function renderEvents(batch: RenderEventsBatch): RenderedEvents {
	if (
		!Number.isInteger(batch.budgetTokens) ||
		batch.budgetTokens < MIN_EVENT_BUDGET_TOKENS ||
		batch.budgetTokens > MAX_EVENT_BUDGET_TOKENS
	) {
		throw new RangeError("event budget must be 300 to 8000 tokens");
	}
	const tokens = batch.countTokens ?? defaultTokenCounter;
	const groups = [...batch.groups].sort(compareRenderGroups);
	const sources = new Map<EventRenderGroup["sourceId"], SourceTailCount>();
	let remainingEvents = 0;
	for (const group of groups) {
		const source = sources.get(group.sourceId) ?? {
			sourceId: group.sourceId,
			provider: group.provider,
			groups: 0,
			events: 0,
		};
		source.groups++;
		source.events += group.count;
		remainingEvents += group.count;
		sources.set(group.sourceId, source);
	}
	const eventCount = remainingEvents;
	let text = "";
	let remainingGroups = groups.length;
	const providers = [...new Set(groups.map((group) => group.provider.toWellFormed()))];
	const budget = batch.budgetTokens;
	const emergencyBudget = 2 * budget;
	let limit = budget;
	let bytes = 0;
	let compactOnly = false;
	let tailOnly = false;

	function fits(candidate: string, ceiling: number, reserve: string): boolean {
		const next = reserve ? `${candidate}\n${reserve}` : candidate;
		if (batch.sectionTokens) {
			return (
				batch.sectionTokens(text ? `${text}\n${next}` : next, providers, eventCount) <= ceiling
			);
		}
		if (batch.countTokens) {
			return tokens(text ? `${text}\n${next}` : next) <= ceiling;
		}
		const size = bytes + (text ? 1 : 0) + utf8Encoder.encode(next).byteLength;
		return estimatedWakeTokens(size) <= ceiling;
	}

	function append(candidate: string): void {
		bytes += (text ? 1 : 0) + utf8Encoder.encode(candidate).byteLength;
		text = text ? `${text}\n${candidate}` : candidate;
	}

	for (const group of groups) {
		const priority = group.urgency.value === "immediate" || group.urgency.value === "expedite";
		const recentGrowth =
			group.previous?.onlyGrew === true &&
			batch.at - group.previous.reportedAt < batch.repeatIntervalMs;
		const reserve =
			remainingGroups > 1
				? renderTailLine(remainingGroups - 1, remainingEvents - group.count, batch.batchId)
				: "";
		let chosen: string | undefined;
		if (!recentGrowth && !compactOnly && !tailOnly) {
			const full = renderGroupLine(group, true, tokens);
			if (fits(full, budget, reserve)) chosen = full;
			else if (priority && fits(full, emergencyBudget, reserve)) {
				limit = emergencyBudget;
				chosen = full;
			} else if (priority) {
				tailOnly = true;
			} else {
				compactOnly = true;
			}
		}
		if (!chosen && !tailOnly) {
			const compact = renderGroupLine(group, false, tokens);
			if (fits(compact, budget, reserve)) chosen = compact;
			else {
				const short = renderGroupLine(group, false, tokens, 20);
				if (short !== compact && fits(short, budget, reserve)) chosen = short;
				else if (!recentGrowth) tailOnly = true;
			}
		}
		if (chosen) {
			append(chosen);
			const source = sources.get(group.sourceId);
			if (source) {
				source.groups--;
				source.events -= group.count;
			}
			remainingGroups--;
			remainingEvents -= group.count;
		}
		if (tailOnly) break;
	}

	for (const source of sources.values()) {
		if (!source.groups) continue;
		const after = remainingGroups - source.groups;
		const reserve = after
			? renderTailLine(after, remainingEvents - source.events, batch.batchId)
			: "";
		const detail = renderTailLine(source.groups, source.events, batch.batchId, source);
		if (!fits(detail, limit, reserve)) continue;
		append(detail);
		remainingGroups = after;
		remainingEvents -= source.events;
	}
	if (remainingGroups) {
		append(renderTailLine(remainingGroups, remainingEvents, batch.batchId));
	}
	return {
		text,
		tokens: tokens(text),
		groupCount: groups.length,
		eventCount,
		providers,
	};
}

export function escapeWakeField(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function defaultSourceBlock(content: string, from: string, boundary: string): string {
	if (!/^[0-9a-f]{16}$/u.test(boundary)) {
		throw new TypeError("Invalid stored source boundary");
	}
	return `<source kind="event" from="${escapeWakeField(from)}" id="s_${boundary}">\n${content}\n</source id="s_${boundary}">`;
}

interface WakeStatePart {
	readonly name: string;
	readonly value: unknown;
	readonly line: string;
}

interface WakeProjection {
	readonly targetPath: string;
	readonly protocolDigest: string;
	readonly sections: Readonly<Record<WakeSection, readonly string[]>>;
	readonly state: string;
	readonly stateParts?: readonly WakeStatePart[];
	readonly delegatedFooter: string;
	readonly projectReports: readonly string[];
}

interface WakeRenderInput {
	readonly batchId: BatchId;
	readonly class: WakeBatchClass;
	readonly at: number;
	readonly since: number | null;
	readonly reasons: readonly string[];
	readonly boundary: string;
	readonly groups: readonly EventRenderGroup[];
	readonly policy: EventWakePolicy;
	readonly projection: WakeProjection;
	readonly sourceBlock?: (content: string, from: string, boundary: string) => string;
	readonly countTokens?: (text: string) => number;
}

interface RenderedWake {
	readonly text: string;
	readonly tokens: number;
	readonly eventCount: number;
	readonly renderHash: string;
}

function sanitizeWellFormedValue(value: unknown, parents = new Set<object>()): unknown {
	if (typeof value === "string") return value.toWellFormed();
	if (value === null || typeof value !== "object") return value;
	if (parents.has(value)) return value;
	const proto: unknown = Object.getPrototypeOf(value);
	if (Array.isArray(value) && proto === Array.prototype) {
		if (Object.hasOwn(value, "toJSON")) return value;
		parents.add(value);
		try {
			const out = new Array<unknown>(value.length);
			for (let i = 0; i < value.length; i++) {
				const desc = Object.getOwnPropertyDescriptor(value, String(i));
				if (!desc || !("value" in desc)) return value;
				out[i] = sanitizeWellFormedValue(desc.value, parents);
			}
			return out;
		} finally {
			parents.delete(value);
		}
	}
	if (proto === null || proto === Object.prototype) {
		if (Object.hasOwn(value, "toJSON")) return value;
		parents.add(value);
		try {
			const out: Record<string, unknown> = Object.create(proto);
			for (const key of Object.keys(value)) {
				const desc = Object.getOwnPropertyDescriptor(value, key);
				if (!desc || !("value" in desc)) return value;
				Object.defineProperty(out, key.toWellFormed(), {
					value: sanitizeWellFormedValue(desc.value, parents),
					enumerable: true,
					configurable: true,
					writable: true,
				});
			}
			return out;
		} finally {
			parents.delete(value);
		}
	}
	return value;
}

function projectWakeStateParts(
	previous: Map<string, { readonly digest: string; readonly batchId: BatchId }>,
	parts: readonly WakeStatePart[],
	batchId: BatchId,
): string {
	const saved = new Map(previous);
	const lines: string[] = [];
	const unchanged = new Map<BatchId, string[]>();
	for (const part of parts) {
		const name = part.name.toWellFormed();
		const line = part.line.toWellFormed();
		const digest = hexEncode(sha256(canonicalBytes(sanitizeWellFormedValue(part.value))));
		const prior = saved.get(name);
		saved.delete(name);
		if (prior?.digest === digest) {
			const names = unchanged.get(prior.batchId) ?? [];
			names.push(name);
			unchanged.set(prior.batchId, names);
			continue;
		}
		lines.push(line);
		previous.set(name, { digest, batchId });
	}
	for (const removedName of saved.keys()) {
		lines.push(`${removedName} removed.`);
		previous.delete(removedName);
	}
	for (const [earlier, names] of unchanged) {
		lines.push(`Unchanged since ${earlier}: ${names.join(", ")}.`);
	}
	return lines.join("\n");
}

function renderWake(batch: WakeRenderInput): RenderedWake {
	const p = batch.projection;
	const at = new Date(batch.at);
	const localTime = new Intl.DateTimeFormat("en-GB", {
		timeZone: batch.policy.timezone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(at);
	const counter = batch.countTokens ?? defaultTokenCounter;
	const sourceBlock = batch.sourceBlock ?? defaultSourceBlock;
	const targetLabel = p.targetPath === "/chief" ? "the account's" : "this project's";
	const groupCount = batch.groups.length;
	const first = batch.groups.reduce((min, g) => Math.min(min, g.firstAt), Number.POSITIVE_INFINITY);
	const last = batch.groups.reduce((max, g) => Math.max(max, g.lastAt), Number.NEGATIVE_INFINITY);

	function eventSection(body: string, providers: readonly string[], count: number): string {
		const summary = groupCount
			? `${groupCount.toLocaleString("en-US")} ${groupCount === 1 ? "group" : "groups"}, ${count.toLocaleString("en-US")} ${count === 1 ? "event" : "events"}, ${utcHhMm(first)} to ${utcHhMm(last)} UTC, from ${targetLabel} watched sources.`
			: "";
		const events = body ? sourceBlock(body, providers.join(", "), batch.boundary) : "(none)";
		return ["## Events since the last wake", summary, events, p.delegatedFooter]
			.filter(Boolean)
			.join("\n");
	}

	const rendered = renderEvents({
		batchId: batch.batchId,
		at: batch.at,
		groups: batch.groups,
		budgetTokens: batch.policy.digestBudgetTokens[batch.class],
		repeatIntervalMs: batch.policy.repeatIntervalMs,
		countTokens: counter,
		sectionTokens: (body, providers, count) => counter(eventSection(body, providers, count)),
	});

	const reasons = [...new Set(batch.reasons)].sort().join(",");
	const since = batch.since === null ? at.toISOString() : new Date(batch.since).toISOString();
	const header = `<hudson_wake id="${batch.batchId}" target="${escapeWakeField(p.targetPath)}" class="${batch.class}" protocol="${escapeWakeField(p.protocolDigest)}" at="${at.toISOString()}" local="${escapeWakeField(`${localTime} ${batch.policy.timezone}`)}" since="${since}" reason="${escapeWakeField(reasons)}">`;
	const sections = WAKE_SECTIONS.map(
		(name) => `## ${name}\n${p.sections[name].join("\n") || "(none)"}`,
	);
	const state = [p.state, ...p.projectReports].filter(Boolean).join("\n") || "(none)";
	const text = [
		`${header}\nFollow wake protocol. Current time: ${at.toISOString().slice(11, 16)} UTC.`,
		...sections,
		eventSection(rendered.text, rendered.providers, rendered.eventCount),
		`## State\n${state}\n</hudson_wake>`,
	]
		.join("\n\n")
		.toWellFormed();
	const renderHash = hexEncode(sha256(utf8Encoder.encode(text)));
	return { text, tokens: counter(text), eventCount: rendered.eventCount, renderHash };
}

interface WakeAgentReturn {
	readonly thread: ThreadId;
	readonly errand: string;
}

interface WakeSourceRenderCheck {
	readonly sourceId: string;
	readonly eventId: EventId;
	readonly expected?: string;
}

const WAKE_ORIGIN_BOUNDARY_RE = /^[a-f0-9]{16}$/u;
const WAKE_ORIGIN_SHA256_RE = /^[a-f0-9]{64}$/u;
const WAKE_ORIGIN_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const WakeOriginTimestampSchema = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value: string) => {
			if (!WAKE_ORIGIN_ISO_RE.test(value)) return false;
			return Number.isFinite(Date.parse(value));
		}),
	),
);

const WakeOriginBaseFields = {
	principal: Schema.optionalKey(Schema.String),
	verified: Schema.Boolean,
	channel: Schema.optionalKey(Schema.String),
	project: Schema.optionalKey(ProjectId),
	derivedFrom: Schema.optionalKey(Schema.Array(Schema.String)),
	receivedAt: WakeOriginTimestampSchema,
	digest: Schema.String.pipe(Schema.check(Schema.isPattern(WAKE_ORIGIN_SHA256_RE))),
};

const BoundedWakeOriginSchema = args({
	...WakeOriginBaseFields,
	class: Schema.Literals(["event", "web"]),
	boundary: Schema.String.pipe(Schema.check(Schema.isPattern(WAKE_ORIGIN_BOUNDARY_RE))),
});

const UnboundedWakeOriginSchema = args({
	...WakeOriginBaseFields,
	class: Schema.Literals([
		"system",
		"owner",
		"owner_channel",
		"agent",
		"schedule",
		"tool",
		"skill",
		"memory",
	]),
});

const WakeOriginSchema = Schema.Union([BoundedWakeOriginSchema, UnboundedWakeOriginSchema]);
type WakeOrigin = Schema.Schema.Type<typeof WakeOriginSchema>;

const decodeWakeOriginSync = Schema.decodeUnknownSync(WakeOriginSchema);

interface WakeOriginBuildInput {
	readonly kind: "agent_message" | "scheduler" | "event_batch";
	readonly targetId: EventTargetId;
	readonly batchId: BatchId;
	readonly boundary: string;
	readonly rendered: RenderedWake;
	readonly now: number;
	readonly soleAgent?: WakeAgentReturn;
	readonly schedule?: string;
	readonly subscription?: string;
	readonly channel?: string;
	readonly entries: readonly string[];
	readonly signatureVerified: boolean;
}

type WakeOriginBuilder = (input: WakeOriginBuildInput) => WakeOrigin;

function defaultWakeOrigin(input: WakeOriginBuildInput): WakeOrigin {
	const receivedAt = new Date(input.now).toISOString();
	const digest = hexEncode(sha256(canonicalBytes(input.rendered.text.toWellFormed())));
	const projectScope = input.targetId === "account" ? undefined : input.targetId;
	if (input.kind === "agent_message" && input.soleAgent) {
		return {
			class: "agent",
			verified: true,
			principal: input.soleAgent.thread,
			derivedFrom: [input.soleAgent.errand],
			...(projectScope !== undefined ? { project: projectScope } : {}),
			receivedAt,
			digest,
		};
	}
	if (input.kind === "scheduler") {
		return {
			class: "schedule",
			verified: true,
			principal: input.schedule ?? input.batchId,
			receivedAt,
			digest,
		};
	}
	return {
		class: "event",
		boundary: input.boundary,
		verified: input.signatureVerified,
		principal: input.subscription ?? input.batchId,
		channel: (input.channel ?? "project").toWellFormed(),
		derivedFrom: [...input.entries],
		...(projectScope !== undefined ? { project: projectScope } : {}),
		receivedAt,
		digest,
	};
}

interface WakeSubmissionPayload {
	readonly threadId: ThreadId;
	readonly requestId: BatchId;
	readonly kind: "batch";
	readonly payload: {
		readonly type: "input";
		readonly content: string;
		readonly entry: {
			readonly kind: "hudson.wake";
			readonly data: {
				readonly origin: WakeOrigin;
				readonly batchId: BatchId;
				readonly trigger: "timer" | "duty" | "event_batch";
				readonly class: WakeBatchClass;
				readonly groupIds: readonly EventGroupId[];
				readonly itemIds: readonly string[];
				readonly eventCount: number;
				readonly traceAt: number;
				readonly traceEvents: readonly EventId[];
				readonly agentReturns?: readonly WakeAgentReturn[];
				readonly sourceTests?: readonly WakeSourceRenderCheck[];
				readonly renderHash: string;
				readonly boundary: string;
			};
		};
		readonly whenBusy: "steer" | "followUp";
		readonly onAbort: "keep";
	};
	readonly sender: { readonly type: "service"; readonly id: EventTargetId };
	readonly options: {
		readonly interactive: false;
		readonly tier: "work";
		readonly deliverAfter: 0;
		readonly receipt: "settled";
	};
}

function buildWakeSubmission(params: {
	readonly targetId: EventTargetId;
	readonly threadId: ThreadId;
	readonly batchId: BatchId;
	readonly wakeClass: WakeBatchClass;
	readonly trigger: "timer" | "duty" | "event_batch";
	readonly origin: WakeOrigin;
	readonly groupIds: readonly EventGroupId[];
	readonly itemIds: readonly string[];
	readonly traceEvents: readonly EventId[];
	readonly agentReturns?: readonly WakeAgentReturn[];
	readonly sourceTests?: readonly WakeSourceRenderCheck[];
	readonly rendered: RenderedWake;
	readonly boundary: string;
	readonly now: number;
}): WakeSubmissionPayload {
	return {
		threadId: params.threadId,
		requestId: params.batchId,
		kind: "batch",
		payload: {
			type: "input",
			content: params.rendered.text,
			entry: {
				kind: "hudson.wake",
				data: {
					origin: params.origin,
					batchId: params.batchId,
					trigger: params.trigger,
					class: params.wakeClass,
					groupIds: [...params.groupIds],
					itemIds: [...params.itemIds],
					eventCount: params.rendered.eventCount,
					traceAt: params.now,
					traceEvents: [...params.traceEvents],
					...(params.agentReturns && params.agentReturns.length > 0
						? { agentReturns: [...params.agentReturns] }
						: {}),
					...(params.sourceTests && params.sourceTests.length > 0
						? { sourceTests: [...params.sourceTests] }
						: {}),
					renderHash: params.rendered.renderHash,
					boundary: params.boundary,
				},
			},
			whenBusy: params.wakeClass === "immediate" ? "steer" : "followUp",
			onAbort: "keep",
		},
		sender: { type: "service", id: params.targetId },
		options: { interactive: false, tier: "work", deliverAfter: 0, receipt: "settled" },
	};
}

interface PendingWakeInboxItem {
	readonly itemId: string;
	readonly seq: number;
	readonly kind: WakeItemKind;
	readonly ref: string;
	readonly urgency: Urgency;
	readonly ownerWaiting: boolean;
	readonly actor: string | null;
	readonly coalesceKey: string | null;
	readonly reportBytes: number | null;
	readonly pendingSince: number;
	readonly batchId: BatchId | null;
	readonly settledAt: number | null;
}

interface FrozenWakeBatch {
	readonly batchId: BatchId;
	readonly wakeClass: WakeBatchClass;
	readonly fromSeq: number;
	readonly toSeq: number;
	readonly groupIds: readonly EventGroupId[];
	readonly claimedToSeq: ReadonlyMap<EventGroupId, number>;
	readonly itemIds: readonly string[];
	readonly renderedText: string;
	readonly renderHash: string;
	readonly tokens: number;
	readonly eventCount: number;
	readonly boundary: string;
	readonly submission: WakeSubmissionPayload;
	readonly attempt: number;
	readonly deliveries: number;
	readonly createdAt: number;
	readonly deliveredAt: number | null;
	readonly submissionId: string | null;
	readonly settledAt: number | null;
	readonly settledStatus: "done" | "unanswered" | "stopped" | null;
	readonly acted: boolean;
	readonly expedited: boolean;
}

type WakeReceipt =
	| { readonly kind: "delivered"; readonly submissionId: string; readonly attempt?: number }
	| {
			readonly kind: "settled";
			readonly status: "done" | "unanswered";
			readonly acted: boolean;
			readonly submissionId?: string;
			readonly attempt?: number;
	  };

type WakeBatchObservation =
	| { readonly outcome: "created"; readonly at: number; readonly size: number }
	| { readonly outcome: "stopped"; readonly at: number }
	| { readonly outcome: "consumed" | "idle"; readonly at: number; readonly elapsedMs: number };

const INBOX_URGENCY_RANK: Readonly<Record<Urgency, number>> = {
	silent: 0,
	digest: 1,
	routine: 2,
	expedite: 3,
	immediate: 4,
};

interface ClaimableWakeGroup extends EventRenderGroup {
	readonly fromSeq: number;
	readonly toSeq: number;
	readonly eventIds?: readonly EventId[];
	readonly eventEntries?: readonly { readonly eventId: EventId; readonly seq: number }[];
	readonly allSigned?: boolean;
	readonly coverage?: boolean;
}

interface WakeSnapshotParams {
	readonly groups: readonly {
		readonly groupId: EventGroupId;
		readonly urgency: Urgency;
		readonly pendingSince: number;
		readonly continuingOnly?: boolean;
		readonly verifiedEmergency?: boolean;
	}[];
	readonly routineHoldUntil?: number;
	readonly suspended: string | null;
	readonly now: number;
}

interface WakeSnapshotMetadata {
	readonly snapshot: WakeSnapshot;
	readonly priorityDue: number | null;
	readonly accompanying: readonly string[];
}

interface WakeNextDecision extends WakeSnapshotMetadata {
	readonly decision: WakeDecision;
}

interface EnqueueReceiptEntry {
	readonly itemId: string;
	readonly seq: number;
	readonly recordedAt: number;
}

const DEFAULT_RECEIPT_MIN_AGE_MS = 24 * HOUR_MS;

export interface PersistedWakeTargetState {
	readonly currentIntervalMs: number;
	readonly idleStreak: number;
	readonly lastWakeAt: number | null;
	readonly nextCheckAt: number | null;
}

interface TargetWakeStateMachineParams {
	readonly targetId: EventTargetId;
	readonly threadId: ThreadId;
	readonly policy: EventWakePolicy;
	readonly sequence: WakeSequenceAllocator;
	readonly buildOrigin?: WakeOriginBuilder;
	readonly initialState?: Partial<PersistedWakeTargetState>;
	readonly maxSettledRetained?: number;
	readonly maxReceiptsRetained?: number;
	readonly receiptMinAgeMs?: number;
	readonly maxClaimedBatchIds?: number;
}

export class TargetWakeStateMachine {
	readonly targetId: EventTargetId;
	readonly threadId: ThreadId;
	#policy: EventWakePolicy;
	readonly #sequence: WakeSequenceAllocator;
	readonly #buildOrigin: WakeOriginBuilder;
	#currentIntervalMs: number;
	#lastWakeAt: number | null;
	#nextCheckAt: number | null;
	#idleStreak: number;
	#openRoutineBatchId: BatchId | null = null;
	#openImmediateBatchId: BatchId | null = null;
	readonly #enqueueReceipts = new Map<string, EnqueueReceiptEntry>();
	readonly #items = new Map<string, PendingWakeInboxItem>();
	readonly #batches = new Map<BatchId, FrozenWakeBatch>();
	readonly #claimedBatchIds = new Set<BatchId>();
	readonly #stateParts = new Map<string, { readonly digest: string; readonly batchId: BatchId }>();
	readonly #maxSettledRetained: number;
	readonly #maxReceiptsRetained: number;
	readonly #receiptMinAgeMs: number;
	readonly #maxClaimedBatchIds: number;

	constructor(params: TargetWakeStateMachineParams) {
		if (!params.sequence || typeof params.sequence.next !== "function") {
			throw new TypeError("TargetWakeStateMachine requires a shared WakeSequenceAllocator");
		}
		this.targetId = params.targetId;
		this.threadId = params.threadId;
		this.#policy = validatePolicy(params.policy);
		this.#sequence = params.sequence;
		this.#buildOrigin = params.buildOrigin ?? defaultWakeOrigin;
		this.#currentIntervalMs = Math.max(
			this.#policy.baseIntervalMs,
			params.initialState?.currentIntervalMs ?? this.#policy.baseIntervalMs,
		);
		this.#lastWakeAt = params.initialState?.lastWakeAt ?? null;
		this.#nextCheckAt = params.initialState?.nextCheckAt ?? null;
		this.#idleStreak = Math.max(0, Math.trunc(params.initialState?.idleStreak ?? 0));
		this.#maxSettledRetained = Math.max(1, params.maxSettledRetained ?? 256);
		this.#maxReceiptsRetained = Math.max(
			1,
			params.maxReceiptsRetained ?? Math.max(2_048, this.#maxSettledRetained * 8),
		);
		this.#receiptMinAgeMs = Math.max(0, params.receiptMinAgeMs ?? DEFAULT_RECEIPT_MIN_AGE_MS);
		this.#maxClaimedBatchIds = Math.max(
			1,
			params.maxClaimedBatchIds ?? Math.max(4_096, this.#maxSettledRetained * 4),
		);
	}

	exportState(): PersistedWakeTargetState {
		return {
			currentIntervalMs: this.#currentIntervalMs,
			idleStreak: this.#idleStreak,
			lastWakeAt: this.#lastWakeAt,
			nextCheckAt: this.#nextCheckAt,
		};
	}

	onToolCall(now: number): PersistedWakeTargetState {
		this.#currentIntervalMs = this.#policy.baseIntervalMs;
		this.#idleStreak = 0;
		this.#nextCheckAt = now;
		return this.exportState();
	}

	advanceAdaptiveIdle(
		acted: boolean,
		now: number,
		options?: {
			readonly wakeClass?: WakeBatchClass;
			readonly expedited?: boolean;
			readonly maxCapMs?: number;
		},
	): PersistedWakeTargetState {
		if (acted || options?.wakeClass === "immediate" || options?.expedited) {
			this.#currentIntervalMs = this.#policy.baseIntervalMs;
			this.#idleStreak = 0;
			return this.exportState();
		}
		const nextIdle = this.#idleStreak + 1;
		const active =
			!this.#policy.activeHours ||
			dailyHours(now, this.#policy.timezone, this.#policy.activeHours).inside;
		const ceiling = Math.min(
			options?.maxCapMs ?? MAX_ADAPTIVE_WAKE_INTERVAL_MS,
			active ? this.#policy.maxIntervalMs : this.#policy.offHoursMaxIntervalMs,
		);
		const backoffEvery = this.#policy.adaptive.idleBatchesBeforeBackoff;
		this.#idleStreak = nextIdle;
		if (nextIdle >= backoffEvery && nextIdle % backoffEvery === 0) {
			this.#currentIntervalMs = Math.min(
				ceiling,
				Math.ceil(this.#currentIntervalMs * this.#policy.adaptive.backoffFactor),
			);
		}
		return this.exportState();
	}

	get policy(): EventWakePolicy {
		return this.#policy;
	}
	get openRoutineBatchId(): BatchId | null {
		return this.#openRoutineBatchId;
	}
	get openImmediateBatchId(): BatchId | null {
		return this.#openImmediateBatchId;
	}
	get openBatchCount(): number {
		return Number(this.#openRoutineBatchId !== null) + Number(this.#openImmediateBatchId !== null);
	}
	get pendingItemCount(): number {
		let count = 0;
		for (const item of this.#items.values()) {
			if (item.batchId === null && item.settledAt === null) count++;
		}
		return count;
	}
	get retainedBatchCount(): number {
		return this.#batches.size;
	}
	get retainedReceiptCount(): number {
		return this.#enqueueReceipts.size;
	}
	get currentIntervalMs(): number {
		return this.#currentIntervalMs;
	}
	get lastWakeAt(): number | null {
		return this.#lastWakeAt;
	}
	get nextCheckAt(): number | null {
		return this.#nextCheckAt;
	}
	get idleStreak(): number {
		return this.#idleStreak;
	}
	get retainedClaimedBatchIdCount(): number {
		return this.#claimedBatchIds.size;
	}
	nextSequence(): number {
		return this.#sequence.next();
	}
	getBatch(batchId: BatchId): FrozenWakeBatch | undefined {
		return this.#batches.get(batchId);
	}
	updatePolicy(policy: EventWakePolicy): void {
		this.#policy = validatePolicy(policy);
	}

	enqueueInboxItem(params: {
		readonly requestId: string;
		readonly kind: WakeItemKind;
		readonly ref: string;
		readonly urgency: Urgency;
		readonly ownerWaiting: boolean;
		readonly actor?: string;
		readonly coalesceKey?: string;
		readonly reportBytes?: number;
		readonly now: number;
	}): { readonly itemId: string; readonly seq: number; readonly deduplicated: boolean } {
		const causeId = derivedKey("hudson/wake-item/v1", params.requestId, params.kind, params.ref);
		const existingReceipt = this.#enqueueReceipts.get(causeId);
		if (existingReceipt !== undefined) {
			const existing = this.#items.get(existingReceipt.itemId);
			return {
				itemId: existingReceipt.itemId,
				seq: existing?.seq ?? existingReceipt.seq,
				deduplicated: true,
			};
		}
		const normalizedReportBytes =
			params.reportBytes !== undefined && Number.isFinite(params.reportBytes)
				? Math.max(0, Math.trunc(params.reportBytes))
				: null;
		const seq = this.nextSequence();
		let coalescedTarget: PendingWakeInboxItem | undefined;
		if (params.coalesceKey !== undefined) {
			for (const item of this.#items.values()) {
				if (
					item.coalesceKey === params.coalesceKey &&
					item.batchId === null &&
					item.settledAt === null
				) {
					coalescedTarget = item;
					break;
				}
			}
		}
		if (coalescedTarget) {
			const upgradedUrgency =
				INBOX_URGENCY_RANK[params.urgency] > INBOX_URGENCY_RANK[coalescedTarget.urgency]
					? params.urgency
					: coalescedTarget.urgency;
			const resetPendingSince =
				(params.kind === "question" || params.kind === "message_failed") &&
				params.urgency === "immediate" &&
				coalescedTarget.urgency !== "immediate";
			const updated: PendingWakeInboxItem = {
				...coalescedTarget,
				kind: params.kind,
				ref: params.ref,
				actor: params.actor ?? null,
				ownerWaiting: coalescedTarget.ownerWaiting || params.ownerWaiting,
				urgency: upgradedUrgency,
				reportBytes: normalizedReportBytes ?? coalescedTarget.reportBytes,
				pendingSince: resetPendingSince ? params.now : coalescedTarget.pendingSince,
			};
			this.#items.set(updated.itemId, updated);
			this.#enqueueReceipts.set(causeId, {
				itemId: updated.itemId,
				seq: updated.seq,
				recordedAt: params.now,
			});
			this.#nextCheckAt =
				this.#nextCheckAt === null ? params.now : Math.min(this.#nextCheckAt, params.now);
			return { itemId: updated.itemId, seq: updated.seq, deduplicated: false };
		}
		const item: PendingWakeInboxItem = {
			itemId: causeId,
			seq,
			kind: params.kind,
			ref: params.ref,
			urgency: params.urgency,
			ownerWaiting: params.ownerWaiting,
			actor: params.actor ?? null,
			coalesceKey: params.coalesceKey ?? null,
			reportBytes: normalizedReportBytes,
			pendingSince: params.now,
			batchId: null,
			settledAt: null,
		};
		this.#items.set(item.itemId, item);
		this.#enqueueReceipts.set(causeId, { itemId: item.itemId, seq, recordedAt: params.now });
		this.#nextCheckAt =
			this.#nextCheckAt === null ? params.now : Math.min(this.#nextCheckAt, params.now);
		return { itemId: item.itemId, seq, deduplicated: false };
	}

	#openBatchSnapshot(batchId: BatchId | null, now: number): OpenWakeBatch | null {
		if (batchId === null) return null;
		let batch = this.#batches.get(batchId);
		if (!batch) return null;
		if (batch.deliveredAt !== null && batch.deliveredAt > now) {
			batch = { ...batch, deliveredAt: now };
			this.#batches.set(batchId, batch);
		}
		const clampedLastDelivery = batch.deliveredAt;
		if (batch.settledStatus === "stopped") {
			return {
				batchId: batch.batchId,
				deliveryCount: batch.deliveries,
				state: "stopped",
				lastDeliveryAt: clampedLastDelivery ?? Math.min(batch.createdAt, now),
			};
		}
		if (batch.settledStatus === "unanswered") {
			return {
				batchId: batch.batchId,
				deliveryCount: batch.deliveries,
				state: "unanswered",
				lastDeliveryAt: clampedLastDelivery ?? Math.min(batch.createdAt, now),
			};
		}
		if (clampedLastDelivery === null) {
			return {
				batchId: batch.batchId,
				deliveryCount: batch.deliveries,
				state: "claimed",
				lastDeliveryAt: null,
			};
		}
		return {
			batchId: batch.batchId,
			deliveryCount: batch.deliveries,
			state: "queued",
			lastDeliveryAt: clampedLastDelivery,
		};
	}

	buildSnapshotWithMetadata(params: WakeSnapshotParams): WakeSnapshotMetadata {
		if (this.#lastWakeAt !== null && this.#lastWakeAt > params.now) {
			this.#lastWakeAt = params.now;
		}
		const pendingItems: PendingWakeInboxItem[] = [];
		for (const [itemId, item] of this.#items) {
			if (item.batchId !== null || item.settledAt !== null) continue;
			if (item.pendingSince > params.now) {
				const clamped = { ...item, pendingSince: params.now };
				this.#items.set(itemId, clamped);
				pendingItems.push(clamped);
			} else {
				pendingItems.push(item);
			}
		}
		pendingItems.sort((a, b) =>
			a.pendingSince !== b.pendingSince
				? a.pendingSince - b.pendingSince
				: a.itemId < b.itemId
					? -1
					: a.itemId > b.itemId
						? 1
						: 0,
		);
		const projectTarget = this.targetId !== "account";
		const coalesced = (item: PendingWakeInboxItem) =>
			projectTarget &&
			item.urgency === "immediate" &&
			(item.kind === "question" || item.kind === "message_failed");
		const firstUrgent = pendingItems.find(coalesced);
		const due = firstUrgent ? firstUrgent.pendingSince + PROJECT_PRIORITY_COALESCE_MS : undefined;
		const priorityDue = due !== undefined && due > params.now ? due : null;
		const accompanies = (item: PendingWakeInboxItem) =>
			projectTarget && item.urgency === "digest" && !item.ownerWaiting;
		const accompanying = pendingItems.filter(accompanies).map((item) => item.itemId);
		const deliverable = pendingItems.filter(
			(item) => !accompanies(item) && (priorityDue === null || !coalesced(item)),
		);
		const snapshot: WakeSnapshot = {
			groups: params.groups.map((g) => ({
				groupId: g.groupId,
				urgency: g.urgency,
				pendingSince: Math.min(g.pendingSince, params.now),
				...(g.verifiedEmergency !== undefined ? { verifiedEmergency: g.verifiedEmergency } : {}),
				...(g.continuingOnly !== undefined ? { continuingOnly: g.continuingOnly } : {}),
			})),
			items: deliverable.map((item) => ({
				itemId: item.itemId,
				urgency: item.urgency,
				pendingSince: item.pendingSince,
				ownerWaiting: item.ownerWaiting || coalesced(item),
			})),
			routineBatch: this.#openBatchSnapshot(this.#openRoutineBatchId, params.now),
			immediateBatch: this.#openBatchSnapshot(this.#openImmediateBatchId, params.now),
			state: {
				currentIntervalMs: this.#currentIntervalMs,
				lastWakeAt: this.#lastWakeAt,
				nextCheckAt: this.#nextCheckAt,
				idleStreak: this.#idleStreak,
			},
			suspended: params.suspended,
			...(params.routineHoldUntil !== undefined
				? { routineHoldUntil: params.routineHoldUntil }
				: {}),
		};
		return { snapshot, priorityDue, accompanying };
	}

	buildSnapshot(params: WakeSnapshotParams): WakeSnapshot {
		return this.buildSnapshotWithMetadata(params).snapshot;
	}

	recordDecision(
		decision: WakeDecision,
		now: number,
		priorityDue?: number | null,
		suspended = false,
	): number | null {
		let next: number | null;
		if (decision.kind === "wait") {
			next = decision.until;
		} else if (decision.kind === "wake" || decision.kind === "redeliver") {
			next = now + Math.max(1_000, this.#policy.baseIntervalMs);
		} else {
			next = null;
		}
		const isSuspended = suspended || (decision.kind === "wait" && decision.reason === "suspended");
		// invariant(AD-31): priorityDue caps nextCheckAt on every unsuspended decision (including wake/redeliver/wait/idle)
		if (!isSuspended && priorityDue !== undefined && priorityDue !== null) {
			next = next === null ? priorityDue : Math.min(next, priorityDue);
		}
		this.#nextCheckAt = next;
		return next;
	}

	decideNext(params: WakeSnapshotParams): WakeNextDecision {
		const { snapshot, priorityDue, accompanying } = this.buildSnapshotWithMetadata(params);
		const rawDecision = decideWake(this.#policy, snapshot, params.now);
		const decision: WakeDecision =
			rawDecision.kind === "wake" &&
			accompanying.length > 0 &&
			!snapshot.groups.some((g) => g.verifiedEmergency && rawDecision.groupIds.includes(g.groupId))
				? {
						...rawDecision,
						itemIds: [...new Set([...rawDecision.itemIds, ...accompanying])],
					}
				: rawDecision;
		this.recordDecision(decision, params.now, priorityDue, params.suspended !== null);
		return { decision, snapshot, priorityDue, accompanying };
	}

	claimBatch(params: {
		readonly decision: Extract<WakeDecision, { kind: "wake" }>;
		readonly groups: readonly ClaimableWakeGroup[];
		readonly projection: WakeProjection;
		readonly now: number;
		readonly boundary?: string;
		readonly buildOrigin?: WakeOriginBuilder;
		readonly sourceTests?: readonly WakeSourceRenderCheck[];
		readonly sourceBlock?: (content: string, from: string, boundary: string) => string;
		readonly countTokens?: (text: string) => number;
	}): Effect.Effect<FrozenWakeBatch, WakeError> {
		return Effect.suspend(() => {
			const slotBusy =
				params.decision.class === "immediate"
					? this.#openImmediateBatchId !== null
					: this.#openRoutineBatchId !== null;
			if (slotBusy) return Effect.fail(wakeErr("slot_unavailable", "wake batch slot unavailable"));
			const groupSet = new Set(params.decision.groupIds);
			const matchedDecisionGroupIds = new Set<EventGroupId>();
			const selectedGroups: ClaimableWakeGroup[] = [];
			for (const g of params.groups) {
				if (groupSet.has(g.groupId)) {
					matchedDecisionGroupIds.add(g.groupId);
					selectedGroups.push(g);
				} else if (g.coverage === true) {
					selectedGroups.push(g);
				}
			}
			const seenDecisionItems = new Set<string>();
			const pendingSelectedItems: PendingWakeInboxItem[] = [];
			for (const itemId of params.decision.itemIds) {
				if (seenDecisionItems.has(itemId)) continue;
				seenDecisionItems.add(itemId);
				const item = this.#items.get(itemId);
				if (!item || item.batchId !== null || item.settledAt !== null) {
					return Effect.fail(wakeErr("snapshot_mismatch", "wake snapshot changed before claim"));
				}
				pendingSelectedItems.push(item);
			}
			if (matchedDecisionGroupIds.size !== groupSet.size) {
				return Effect.fail(wakeErr("snapshot_mismatch", "wake snapshot changed before claim"));
			}
			if (!selectedGroups.length && !pendingSelectedItems.length) {
				return Effect.fail(wakeErr("empty_batch", "cannot claim an empty wake batch"));
			}
			pendingSelectedItems.sort((a, b) => a.seq - b.seq);
			const reportBudget = this.#policy.digestBudgetTokens[params.decision.class];
			let usedReportTokens = 0;
			let reportFull = false;
			const selectedItems = pendingSelectedItems.filter((item) => {
				if (item.reportBytes === null) return true;
				if (reportFull) return false;
				const tokens = Math.max(1, estimatedWakeTokens(item.reportBytes));
				if (usedReportTokens > 0 && usedReportTokens + tokens > reportBudget) {
					reportFull = true;
					return false;
				}
				usedReportTokens += tokens;
				return true;
			});

			let fromSeq = Number.POSITIVE_INFINITY;
			let toSeq = Number.NEGATIVE_INFINITY;
			const tracePool: { readonly eventId: EventId; readonly seq: number }[] = [];
			const claimedToSeq = new Map<EventGroupId, number>();
			let allGroupsSigned = selectedGroups.length > 0;
			for (const group of selectedGroups) {
				fromSeq = Math.min(fromSeq, group.fromSeq);
				toSeq = Math.max(toSeq, group.toSeq);
				claimedToSeq.set(group.groupId, group.toSeq);
				// invariant(AD-31): signature verification fails closed unless every selected group explicitly proves allSigned === true
				if (group.allSigned !== true) allGroupsSigned = false;
				if (group.eventEntries && group.eventEntries.length > 0) {
					for (const entry of group.eventEntries) {
						tracePool.push(entry);
					}
				} else if (group.eventIds && group.eventIds.length > 0) {
					const span = group.eventIds.length + 1;
					for (let idx = 0; idx < group.eventIds.length; idx++) {
						const eventId = group.eventIds[idx];
						if (eventId !== undefined) {
							tracePool.push({ eventId, seq: group.fromSeq + idx / span });
						}
					}
				}
			}
			tracePool.sort((a, b) =>
				a.seq !== b.seq
					? a.seq - b.seq
					: a.eventId < b.eventId
						? -1
						: a.eventId > b.eventId
							? 1
							: 0,
			);
			const traceEvents: EventId[] = tracePool.slice(0, 10_000).map((entry) => entry.eventId);

			for (const item of selectedItems) {
				fromSeq = Math.min(fromSeq, item.seq);
				toSeq = Math.max(toSeq, item.seq);
			}
			const batchId = deriveBatchId(this.targetId, params.decision.class, fromSeq, toSeq);
			if (this.#batches.has(batchId) || this.#claimedBatchIds.has(batchId)) {
				return Effect.fail(
					wakeErr("batch_already_exists", `wake batch ${batchId} was already claimed`),
				);
			}
			const boundary = params.boundary ?? hexEncode(randomBytes(8));
			if (!/^[0-9a-f]{16}$/u.test(boundary)) {
				return Effect.fail(wakeErr("invalid_boundary", "Invalid source boundary hex"));
			}

			// invariant(AD-31): stage state-part projection and rendering before mutating #stateParts or claiming the batch
			const stagedStateParts = new Map(this.#stateParts);
			let rendered: RenderedWake;
			const reasons = [
				...(selectedGroups.length ? ["event_batch"] : []),
				...new Set(selectedItems.map((item) => item.kind)),
			];
			const causes = new Set([
				...selectedGroups.map((group) => (group.provider === "timer" ? "timer" : "event_batch")),
				...selectedItems.map((item) =>
					item.kind === "timer" || item.kind === "duty" ? item.kind : "event_batch",
				),
			]);
			const trigger: "timer" | "duty" | "event_batch" =
				causes.size === 1 && causes.has("timer")
					? "timer"
					: causes.size === 1 && causes.has("duty")
						? "duty"
						: "event_batch";
			try {
				const resolvedProjection: WakeProjection = params.projection.stateParts
					? {
							...params.projection,
							state: projectWakeStateParts(stagedStateParts, params.projection.stateParts, batchId),
						}
					: params.projection;
				rendered = renderWake({
					batchId,
					class: params.decision.class,
					at: params.now,
					since: this.#lastWakeAt,
					reasons,
					boundary,
					groups: selectedGroups,
					policy: this.#policy,
					projection: resolvedProjection,
					...(params.sourceBlock !== undefined ? { sourceBlock: params.sourceBlock } : {}),
					...(params.countTokens !== undefined ? { countTokens: params.countTokens } : {}),
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const code: WakeErrorCode =
					error instanceof RangeError
						? "invalid_budget"
						: message.includes("boundary")
							? "invalid_boundary"
							: "render_failed";
				return Effect.fail(new WakeError({ code, message }));
			}

			const groupIds = selectedGroups.map((g) => g.groupId);
			const itemIds = selectedItems.map((i) => i.itemId);
			const agentReturns: WakeAgentReturn[] = [];
			for (const item of selectedItems) {
				if (item.kind !== "errand_result" || item.actor === null) continue;
				const parsed = decodeThreadIdOption(item.actor);
				if (Option.isSome(parsed)) {
					agentReturns.push({ thread: parsed.value, errand: item.ref });
				}
			}
			const soleAgent =
				!selectedGroups.length && selectedItems.length === 1 ? agentReturns[0] : undefined;
			const sources = [...new Set(selectedGroups.map((group) => group.sourceId))];
			const providers = [...new Set(selectedGroups.map((group) => group.provider.toWellFormed()))];
			const originBuilder = params.buildOrigin ?? this.#buildOrigin;
			const originKind: WakeOriginBuildInput["kind"] = soleAgent
				? "agent_message"
				: trigger === "timer" || trigger === "duty"
					? "scheduler"
					: "event_batch";
			const scheduleId =
				selectedItems.length === 1 && !selectedGroups.length
					? (selectedItems[0]?.ref ?? batchId)
					: !selectedItems.length && sources.length === 1
						? (sources[0] ?? batchId)
						: batchId;
			const originInput: WakeOriginBuildInput = {
				kind: originKind,
				targetId: this.targetId,
				batchId,
				boundary,
				rendered,
				now: params.now,
				...(soleAgent !== undefined ? { soleAgent } : {}),
				schedule: scheduleId,
				subscription: sources.length === 1 ? (sources[0] ?? batchId) : batchId,
				channel: providers.join(", ") || "project",
				entries: [...traceEvents, ...agentReturns.map(({ errand }) => errand)],
				signatureVerified: traceEvents.length > 0 && selectedItems.length === 0 && allGroupsSigned,
			};

			return Effect.try({
				try: () => decodeWakeOriginSync(originBuilder(originInput)),
				catch: (error) =>
					new WakeError({
						code: "invalid_origin",
						message: error instanceof Error ? error.message : String(error),
					}),
			}).pipe(
				Effect.map((origin) => {
					const submission = buildWakeSubmission({
						targetId: this.targetId,
						threadId: this.threadId,
						batchId,
						wakeClass: params.decision.class,
						trigger,
						origin,
						groupIds,
						itemIds,
						traceEvents,
						...(agentReturns.length > 0 ? { agentReturns } : {}),
						...(params.sourceTests && params.sourceTests.length > 0
							? { sourceTests: params.sourceTests }
							: {}),
						rendered,
						boundary,
						now: params.now,
					});
					const expedited =
						selectedGroups.some(
							(g) => g.urgency.value === "expedite" || g.urgency.value === "immediate",
						) || selectedItems.some((i) => i.urgency === "expedite" || i.urgency === "immediate");
					const frozen: FrozenWakeBatch = {
						batchId,
						wakeClass: params.decision.class,
						fromSeq,
						toSeq,
						groupIds,
						claimedToSeq,
						itemIds,
						renderedText: rendered.text,
						renderHash: rendered.renderHash,
						tokens: rendered.tokens,
						eventCount: rendered.eventCount,
						boundary,
						submission,
						attempt: 1,
						deliveries: 0,
						createdAt: params.now,
						deliveredAt: null,
						submissionId: null,
						settledAt: null,
						settledStatus: null,
						acted: false,
						expedited,
					};

					if (params.projection.stateParts) {
						this.#stateParts.clear();
						for (const [key, value] of stagedStateParts) {
							this.#stateParts.set(key, value);
						}
					}
					this.#batches.set(batchId, frozen);
					this.#claimedBatchIds.add(batchId);
					this.#pruneClaimedBatchIds();
					for (const item of selectedItems) {
						this.#items.set(item.itemId, { ...item, batchId });
					}
					if (params.decision.class === "immediate") {
						this.#openImmediateBatchId = batchId;
					} else {
						this.#openRoutineBatchId = batchId;
					}
					this.#lastWakeAt = params.now;
					if (this.#nextCheckAt !== null && this.#nextCheckAt <= params.now) {
						this.#nextCheckAt = params.now + Math.max(1_000, this.#policy.baseIntervalMs);
					}
					return frozen;
				}),
			);
		});
	}

	#pruneClaimedBatchIds(): void {
		if (this.#claimedBatchIds.size <= this.#maxClaimedBatchIds) return;
		for (const id of this.#claimedBatchIds) {
			if (this.#claimedBatchIds.size <= this.#maxClaimedBatchIds) break;
			if (
				id !== this.#openRoutineBatchId &&
				id !== this.#openImmediateBatchId &&
				!this.#batches.has(id)
			) {
				this.#claimedBatchIds.delete(id);
			}
		}
	}

	recordReceipt(
		batchId: BatchId,
		receipt: WakeReceipt,
		now: number,
	): WakeBatchObservation | undefined {
		const batch = this.#batches.get(batchId);
		if (!batch) return undefined;
		if (receipt.attempt !== undefined && receipt.attempt !== batch.attempt) return undefined;
		if (batch.submissionId && receipt.submissionId && batch.submissionId !== receipt.submissionId) {
			return undefined;
		}
		const updatedDeliveries = batch.deliveredAt === null ? batch.deliveries + 1 : batch.deliveries;
		const deliveredAt = batch.deliveredAt ?? now;
		const submissionId = batch.submissionId ?? receipt.submissionId ?? null;

		let updated: FrozenWakeBatch = {
			...batch,
			deliveries: updatedDeliveries,
			deliveredAt,
			submissionId,
		};
		this.#batches.set(batchId, updated);

		if (
			receipt.kind === "delivered" ||
			batch.settledStatus === "done" ||
			batch.settledStatus === receipt.status ||
			(batch.settledStatus === "stopped" && receipt.status !== "done")
		) {
			return undefined;
		}

		updated = {
			...updated,
			settledAt: now,
			settledStatus: receipt.status,
			acted: receipt.acted,
		};
		this.#batches.set(batchId, updated);

		if (receipt.status === "unanswered") {
			this.#nextCheckAt = now;
			return undefined;
		}

		for (const itemId of updated.itemIds) {
			const item = this.#items.get(itemId);
			if (item && item.settledAt === null) {
				this.#items.set(itemId, { ...item, settledAt: now });
			}
		}
		if (updated.wakeClass === "routine" && this.#openRoutineBatchId === batchId) {
			this.#openRoutineBatchId = null;
		} else if (updated.wakeClass === "immediate" && this.#openImmediateBatchId === batchId) {
			this.#openImmediateBatchId = null;
		}
		this.#nextCheckAt = now;
		this.advanceAdaptiveIdle(receipt.acted, now, {
			wakeClass: updated.wakeClass,
			expedited: updated.expedited,
		});
		this.pruneSettled(now);
		return {
			outcome: receipt.acted ? "consumed" : "idle",
			at: now,
			elapsedMs: Math.max(0, now - updated.createdAt),
		};
	}

	redeliver(batchId: BatchId): FrozenWakeBatch | undefined {
		const batch = this.#batches.get(batchId);
		if (batch?.settledStatus !== "unanswered") return undefined;
		const nextAttempt = batch.attempt + 1;
		// invariant(AD-31): redelivery reuses the exact frozen batchId, rendered text bytes, renderHash, and byte-identical delivery submission payload
		const redelivered: FrozenWakeBatch = {
			...batch,
			attempt: nextAttempt,
			submissionId: null,
			settledStatus: null,
			settledAt: null,
			deliveredAt: null,
		};
		this.#batches.set(batchId, redelivered);
		return redelivered;
	}

	stopBatch(batchId: BatchId, now: number): WakeBatchObservation | undefined {
		const batch = this.#batches.get(batchId);
		if (!batch || batch.settledStatus === "stopped" || batch.settledStatus === "done") {
			return undefined;
		}
		this.#batches.set(batchId, { ...batch, settledStatus: "stopped" });
		return { outcome: "stopped", at: now };
	}

	releaseStopped(batchId: BatchId): FrozenWakeBatch | undefined {
		const batch = this.#batches.get(batchId);
		if (batch?.settledStatus !== "stopped") return undefined;
		this.#batches.set(batchId, { ...batch, settledStatus: "unanswered", deliveries: 0 });
		return this.redeliver(batchId);
	}

	onOwnerMessage(now: number): readonly FrozenWakeBatch[] {
		this.#currentIntervalMs = this.#policy.baseIntervalMs;
		this.#idleStreak = 0;
		this.#nextCheckAt = now;
		const released: FrozenWakeBatch[] = [];
		for (const id of [this.#openRoutineBatchId, this.#openImmediateBatchId]) {
			if (id !== null) {
				const redelivered = this.releaseStopped(id);
				if (redelivered) released.push(redelivered);
			}
		}
		return released;
	}

	pruneSettled(now?: number): number {
		let removed = 0;
		for (const [itemId, item] of this.#items) {
			if (item.settledAt !== null) {
				this.#items.delete(itemId);
				removed++;
			}
		}
		if (this.#enqueueReceipts.size > this.#maxReceiptsRetained) {
			for (const [causeId, receipt] of this.#enqueueReceipts) {
				if (this.#enqueueReceipts.size <= this.#maxReceiptsRetained) break;
				const oldEnough = now === undefined || now - receipt.recordedAt >= this.#receiptMinAgeMs;
				if (!this.#items.has(receipt.itemId) && oldEnough) {
					this.#enqueueReceipts.delete(causeId);
					removed++;
				}
			}
		}
		const settledBatches: FrozenWakeBatch[] = [];
		for (const batch of this.#batches.values()) {
			if (
				batch.settledStatus === "done" &&
				batch.batchId !== this.#openRoutineBatchId &&
				batch.batchId !== this.#openImmediateBatchId
			) {
				settledBatches.push(batch);
			}
		}
		if (settledBatches.length > this.#maxSettledRetained) {
			settledBatches.sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0));
			const excess = settledBatches.length - this.#maxSettledRetained;
			for (let i = 0; i < excess; i++) {
				const victim = settledBatches[i];
				if (victim) {
					this.#batches.delete(victim.batchId);
					removed++;
				}
			}
		}
		this.#pruneClaimedBatchIds();
		return removed;
	}
}

interface WakeDrainTask {
	readonly targetId: EventTargetId;
	readonly estimatedBytes: number;
	readonly enqueuedAt: number;
}

interface BoundedWakeDrainerStats {
	readonly queuedRows: number;
	readonly queuedBytes: number;
	readonly maxRows: number;
	readonly maxBytes: number;
	readonly coalescedPokes: number;
	readonly rejectedPokes: number;
	readonly resyncNeeded: boolean;
}

class BoundedWakeDrainer {
	readonly #ring: ByteBoundedRing<WakeDrainTask>;
	readonly #pendingTargets = new Set<EventTargetId>();
	readonly #maxRows: number;
	readonly #maxBytes: number;
	#coalescedPokes = 0;
	#rejectedPokes = 0;
	#resyncNeeded = false;

	constructor(options?: { readonly maxRows?: number; readonly maxBytes?: number }) {
		this.#maxRows = options?.maxRows ?? DEFAULT_DRAINER_MAX_ROWS;
		this.#maxBytes = options?.maxBytes ?? DEFAULT_DRAINER_MAX_BYTES;
		this.#ring = new ByteBoundedRing<WakeDrainTask>({
			maxSlots: this.#maxRows,
			maxBytes: this.#maxBytes,
			overflow: "reject",
			measure: (task) => task.estimatedBytes,
		});
	}

	get resyncNeeded(): boolean {
		return this.#resyncNeeded;
	}

	clearResync(): void {
		this.#resyncNeeded = false;
	}

	signal(
		targetId: EventTargetId,
		estimatedBytes: number,
		now: number,
	): "queued" | "coalesced" | "full" {
		if (this.#pendingTargets.has(targetId)) {
			this.#coalescedPokes += 1;
			return "coalesced";
		}
		const safeBytes =
			Number.isFinite(estimatedBytes) && estimatedBytes > 0 ? Math.trunc(estimatedBytes) : 1;
		const boundedBytes = Math.max(1, Math.min(this.#maxBytes, safeBytes));
		const result = this.#ring.push({ targetId, estimatedBytes: boundedBytes, enqueuedAt: now });
		if (!result.accepted) {
			this.#rejectedPokes += 1;
			this.#resyncNeeded = true;
			return "full";
		}
		this.#pendingTargets.add(targetId);
		return "queued";
	}

	takeNext(): WakeDrainTask | undefined {
		const next = this.#ring.shift();
		if (next !== undefined) {
			this.#pendingTargets.delete(next.targetId);
		}
		return next;
	}

	drainBatch(maxCount: number): WakeDrainTask[] {
		const batch: WakeDrainTask[] = [];
		const limit = Math.max(0, Math.min(maxCount, this.#maxRows));
		while (batch.length < limit) {
			const next = this.takeNext();
			if (!next) break;
			batch.push(next);
		}
		return batch;
	}

	stats(): BoundedWakeDrainerStats {
		return {
			queuedRows: this.#ring.size,
			queuedBytes: this.#ring.usedBytes,
			maxRows: this.#maxRows,
			maxBytes: this.#maxBytes,
			coalescedPokes: this.#coalescedPokes,
			rejectedPokes: this.#rejectedPokes,
			resyncNeeded: this.#resyncNeeded,
		};
	}
}

interface WakeSchedulerService {
	readonly defaultPolicy: typeof defaultWakePolicy;
	readonly validatePolicy: typeof validatePolicy;
	readonly decide: (
		policy: EventWakePolicy,
		snapshot: WakeSnapshot,
		now?: number,
	) => Effect.Effect<WakeDecision>;
	readonly renderEvents: (batch: RenderEventsBatch) => Effect.Effect<RenderedEvents, WakeError>;
	readonly renderWake: (batch: WakeRenderInput) => Effect.Effect<RenderedWake, WakeError>;
	readonly createTargetState: (params: TargetWakeStateMachineParams) => TargetWakeStateMachine;
	readonly createDrainer: (options?: {
		readonly maxRows?: number;
		readonly maxBytes?: number;
	}) => BoundedWakeDrainer;
}

export class WakeScheduler extends Context.Service<WakeScheduler, WakeSchedulerService>()(
	"@hudson/events/WakeScheduler",
) {}

export const WakeSchedulerLive: Layer.Layer<WakeScheduler> = Layer.succeed(WakeScheduler, {
	defaultPolicy: defaultWakePolicy,
	validatePolicy,
	decide: (policy, snapshot, now) =>
		now !== undefined
			? Effect.succeed(decideWake(policy, snapshot, now))
			: Clock.currentTimeMillis.pipe(Effect.map((ms) => decideWake(policy, snapshot, ms))),
	renderEvents: (batch) =>
		Effect.try({
			try: () => renderEvents(batch),
			catch: (e) => wakeErr("invalid_budget", e instanceof Error ? e.message : String(e)),
		}),
	renderWake: (batch) =>
		Effect.try({
			try: () => renderWake(batch),
			catch: (e) => wakeErr("invalid_budget", e instanceof Error ? e.message : String(e)),
		}),
	createTargetState: (params) => new TargetWakeStateMachine(params),
	createDrainer: (options) => new BoundedWakeDrainer(options),
});

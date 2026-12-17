import {
	applyEventRules,
	EVENT_RULE_KINDS,
	type EventRuleRecord,
	matchesEventRule,
	urgencyForSeverity,
	validateEventRuleDefinition,
} from "@hudson/events/rules";
import { resolveTriagedEventUrgency } from "@hudson/events/triage";
import { defaultWakePolicy, validatePolicy } from "@hudson/events/wake";
import type { Urgency } from "@hudson/events/wire";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	EventSourceIdString,
	HookIdString,
	NonNegativeInt,
	ProjectId,
	RuleIdString,
} from "@hudson/protocol/ids";
import { EventPolicySettings } from "@hudson/protocol/shapes";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { groupEvents } from "./event-pages.ts";
import { RefusalSignal } from "./refusals.ts";
import type { EventUrgency } from "./wake-engine.ts";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Key = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const Fact = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);

export const RoomEventFacts = Schema.Struct({
	provider: Key,
	type: Text(256),
	sourceKind: Key,
	provenance: Key,
	entity: Schema.optionalKey(Text(512)),
	actor: Schema.optionalKey(Text(256)),
	typed: Schema.Record(Schema.String, Fact),
});
export type RoomEventFacts = typeof RoomEventFacts.Type;

export const RoomEventTriage = Schema.Struct({
	urgency: Schema.Literals(["silent", "routine", "important", "urgent"]),
	urgencyRefused: Schema.Boolean,
	targetProject: Text(128),
	actionNeeded: Schema.Boolean,
	actionProbability: Schema.Finite,
	untrustedInstructionInjection: Schema.Boolean,
	injectionProbability: Schema.Finite,
});
export type RoomEventTriage = typeof RoomEventTriage.Type;

const RuleInput = Schema.Struct({
	priority: Schema.Int,
	match: Schema.Json,
	action: Schema.Json,
	expiresAt: Schema.optionalKey(NonNegativeInt),
	reason: Schema.optionalKey(Text(1024)),
	createdBy: Schema.optionalKey(Key),
	kind: Schema.Literals(EVENT_RULE_KINDS),
	ruleId: RuleIdString,
});
const SourceState = Schema.Literals(["active", "paused"]);
const HookCredentials = Schema.Struct({ token: Key, secret: Text(512) });

export const EVENT_HOME_OPS = new Set([
	"event_rule_put",
	"event_rule_remove",
	"event_rules",
	"event_source_put",
	"event_source_update",
	"event_source_remove",
	"event_source_renewal",
	"event_sources",
	"event_sources_due",
	"event_groups",
	"event_group",
	"event_group_ack",
	"event_batch",
	"event_route_profile",
	"event_policy",
	"event_policy_set",
	"event_groups_snooze",
	"event_routes_declare",
	"event_routes_declared",
	"calendar_windows_set",
	"event_record_origin",
]);

const SnoozeWake = Schema.Union([
	Schema.Literals(["severity_rises", "never"]),
	Schema.Struct({ count_exceeds: NonNegativeInt }),
]);
const CalendarWindow = Schema.Struct({
	startMs: NonNegativeInt,
	endMs: NonNegativeInt,
	kind: Schema.Literals(["busy", "focus", "oof", "tentative"]),
	titles: Schema.Array(Text(256)).check(Schema.isMaxLength(16)),
});

export function refreshEventSnoozes(tx: SqliteSyncTx, now: number) {
	tx.run(
		`UPDATE event_groups SET state='open',snooze_until=NULL,snooze_wake_if=NULL WHERE state='snoozed' AND (snooze_until<=? OR CASE json_extract(snooze_wake_if,'$.kind')
		WHEN 'severity_rises' THEN severity>json_extract(snooze_wake_if,'$.severity')
		WHEN 'count_exceeds' THEN event_count>json_extract(snooze_wake_if,'$.count') ELSE 0 END)`,
		now,
	);
}

export const calendarWindows = (tx: SqliteReadSyncTx, now: number) =>
	tx
		.all<{ start_ms: number; end_ms: number; kind: string; titles_json: string }>(
			"SELECT start_ms,end_ms,kind,titles_json FROM calendar_windows WHERE end_ms>? ORDER BY start_ms",
			now,
		)
		.map((row) => ({
			startMs: row.start_ms,
			endMs: row.end_ms,
			kind: row.kind as "busy" | "focus" | "oof" | "tentative",
			sourceIds: ["calendar"],
			eventIds: [],
			titles: JSON.parse(row.titles_json) as string[],
		}));

export interface DeclaredRoutes {
	readonly projectId: string;
	readonly hookId: string;
	readonly host: string;
	readonly revision: number;
	readonly rules: readonly EventRuleRecord[];
}

const storedPolicy = (tx: SqliteReadSyncTx) =>
	tx.get<{ set_json: string; bounds_json: string | null; revision: number }>(
		"SELECT set_json,bounds_json,revision FROM event_policy",
	);
export function effectiveWakePolicy(
	tx: SqliteReadSyncTx,
	account: boolean,
	timezone: string,
): ReturnType<typeof validatePolicy> {
	const stored = storedPolicy(tx);
	return validatePolicy({
		...defaultWakePolicy(account ? "chief" : "manager", timezone),
		...(stored ? (JSON.parse(stored.set_json) as Record<string, unknown>) : {}),
	});
}
const outsideBounds = (set: Record<string, unknown>, bounds: Record<string, unknown>) =>
	Object.entries(bounds).some(([field, bound]) =>
		typeof bound === "number"
			? typeof set[field] === "number" && (set[field] as number) > bound
			: set[field] !== undefined && canonicalJson(set[field]) !== canonicalJson(bound),
	);

const decode = <S extends Schema.ConstraintDecoder<unknown>>(
	schema: S,
	raw: unknown,
): S["Type"] => {
	const result = Schema.decodeUnknownOption(schema)(raw, { onExcessProperty: "error" });
	if (result._tag === "None") throw new RefusalSignal("invalid_args");
	return result.value;
};
const targetOf = (scope: string) =>
	scope.startsWith("acct_") ? ("account" as const) : Schema.decodeUnknownSync(ProjectId)(scope);

interface RuleRow {
	readonly rule_id: string;
	readonly revision: number;
	readonly kind: string;
	readonly config_json: string;
	readonly created_at: number;
}
const ruleRecord = (
	row: RuleRow,
): EventRuleRecord & { readonly createdAt: number; readonly createdBy: string } => {
	const config = JSON.parse(row.config_json) as {
		priority: number;
		match: unknown;
		action: Record<string, unknown>;
		expiresAt?: number;
		reason?: string;
		createdBy?: string;
	};
	return {
		ruleId: row.rule_id,
		revision: row.revision,
		kind: row.kind,
		priority: config.priority,
		match: config.match,
		action: config.action,
		expiresAt: config.expiresAt ?? null,
		...(config.reason !== undefined ? { reason: config.reason } : {}),
		createdAt: row.created_at,
		createdBy: config.createdBy ?? "owner",
	};
};
export const activeEventRules = (tx: SqliteReadSyncTx, now: number) =>
	tx
		.all<RuleRow>(
			"SELECT rule_id,revision,kind,config_json,created_at FROM event_rules WHERE tombstoned=0 ORDER BY rule_id",
		)
		.map(ruleRecord)
		.filter((rule) => rule.expiresAt === null || rule.expiresAt > now);

interface SourceRow {
	readonly source_id: string;
	readonly provider: string;
	readonly hub_hook_id: string | null;
	readonly storm_until: number;
	readonly version: number;
	readonly created_at: number;
	readonly config_json: string;
	readonly state: string;
	readonly created_by: string;
	readonly renewal_json: string | null;
	readonly hook_json: string | null;
}
const sourceView = (tx: SqliteReadSyncTx, row: SourceRow, now: number) => {
	const stats = tx.get<{ last: number | null; day: number; held: number; heldEvents: number }>(
		`SELECT (SELECT max(received_at) FROM ingested_events WHERE source_id=?1) AS last,
			(SELECT count(*) FROM ingested_events WHERE source_id=?1 AND received_at>?2) AS day,
			(SELECT count(*) FROM event_groups WHERE source_id=?1 AND state='muted') AS held,
			(SELECT count(*) FROM wake_items w JOIN ingested_events e USING(seq) WHERE e.source_id=?1 AND w.state='held') AS heldEvents`,
		row.source_id,
		now - 86_400_000,
	);
	if (!stats) throw new Error(`Missing stats row for source ${row.source_id}`);
	const renewal = row.renewal_json
		? (JSON.parse(row.renewal_json) as {
				state: string;
				expiresAtMs: number;
				lastRenewedAtMs: number | null;
				lastError?: string | null;
			})
		: undefined;
	return {
		sourceId: row.source_id,
		provider: row.provider,
		sourceKind: row.provider === "otlp" ? "otlp" : row.provider === "email" ? "email" : "webhook",
		config: JSON.parse(row.config_json) as unknown,
		state: row.state,
		health: {
			...(renewal?.lastRenewedAtMs ? { lastOkAt: renewal.lastRenewedAtMs } : {}),
			...(stats.last !== null ? { lastEventAt: stats.last } : {}),
			received24h: stats.day,
			...(renewal?.lastError ? { lastError: renewal.lastError } : {}),
			coverage: renewal ? renewal.state : row.hub_hook_id ? "pending" : "full",
			heldGroups: stats.held,
			heldEvents: stats.heldEvents,
		},
		...(row.storm_until > now ? { stormUntil: row.storm_until } : {}),
		createdBy: row.created_by,
		createdAt: row.created_at,
		...(renewal ? { expiresAt: renewal.expiresAtMs } : {}),
		...(row.hub_hook_id
			? { hook: { hookId: row.hub_hook_id, verifyAt: "hub", highVolume: row.provider === "otlp" } }
			: {}),
	};
};
const sourceRow = (tx: SqliteReadSyncTx, sourceId: string) =>
	tx.get<SourceRow>(
		"SELECT * FROM event_sources WHERE source_id=? AND provider<>'placed' AND state<>'removed'",
		sourceId,
	);

const groupView = (tx: SqliteReadSyncTx, row: GroupRow) => {
	const latest = tx.get<{ subject: string; payload_json: string }>(
		"SELECT subject,payload_json FROM ingested_events WHERE group_id=? ORDER BY seq DESC LIMIT 1",
		row.group_id,
	);
	const facts = latest
		? (JSON.parse(latest.payload_json) as { facts?: RoomEventFacts }).facts
		: undefined;
	return {
		groupId: row.group_id,
		sourceId: row.source_id,
		typeFamily: facts?.type.split(".")[0] ?? "event",
		title: (latest?.subject ?? "").replace(/[\p{Cc}\u2028\u2029]/gu, " ").slice(0, 120),
		severity: row.severity,
		urgency: row.urgency,
		state: row.state,
		count: row.event_count,
		firstAt: row.created_at,
		lastAt: row.last_activity_at,
		...(facts?.entity ? { entity: facts.entity } : {}),
	};
};
interface GroupRow {
	readonly group_id: string;
	readonly source_id: string;
	readonly severity: number;
	readonly urgency: string;
	readonly state: string;
	readonly event_count: number;
	readonly created_at: number;
	readonly last_activity_at: number;
}

export function eventHomeOp(
	tx: SqliteSyncTx,
	scope: string,
	op: string,
	args: Record<string, unknown>,
	now: number,
): Record<string, unknown> {
	const targetId = targetOf(scope);
	if (op === "event_rule_put") {
		const { rule, expectedRevision } = decode(
			Schema.Struct({ rule: RuleInput, expectedRevision: Schema.optionalKey(NonNegativeInt) }),
			args,
		);
		const valid = Effect.runSyncExit(
			validateEventRuleDefinition({
				kind: rule.kind,
				match: rule.match,
				action: rule.action,
				targetId,
				now,
			}),
		);
		if (Exit.isFailure(valid)) throw new RefusalSignal("invalid_args");
		const current = tx.get<{ revision: number }>(
			"SELECT revision FROM event_rules WHERE rule_id=?",
			rule.ruleId,
		);
		if (expectedRevision !== undefined && (current?.revision ?? 0) !== expectedRevision)
			throw new RefusalSignal("stale_revision");
		const revision = (current?.revision ?? 0) + 1;
		const config = canonicalJson({
			priority: rule.priority,
			match: rule.match,
			action: rule.action,
			...(rule.expiresAt !== undefined ? { expiresAt: rule.expiresAt } : {}),
			...(rule.reason !== undefined ? { reason: rule.reason } : {}),
			...(rule.createdBy !== undefined ? { createdBy: rule.createdBy } : {}),
		});
		tx.run(
			`INSERT INTO event_rules(rule_id,revision,kind,config_json,tombstoned,created_at,updated_at) VALUES(?,?,?,?,0,?,?)
			ON CONFLICT(rule_id) DO UPDATE SET revision=excluded.revision,kind=excluded.kind,config_json=excluded.config_json,tombstoned=0,updated_at=excluded.updated_at`,
			rule.ruleId,
			revision,
			rule.kind,
			config,
			now,
			now,
		);
		return { ruleId: rule.ruleId, revision };
	}
	if (op === "event_rule_remove") {
		const { ruleId, expectedRevision } = decode(
			Schema.Struct({ ruleId: RuleIdString, expectedRevision: Schema.optionalKey(NonNegativeInt) }),
			args,
		);
		const current = tx.get<{ revision: number }>(
			"SELECT revision FROM event_rules WHERE rule_id=? AND tombstoned=0",
			ruleId,
		);
		if (!current) throw new RefusalSignal("not_found");
		if (expectedRevision !== undefined && current.revision !== expectedRevision)
			throw new RefusalSignal("stale_revision");
		tx.run(
			"UPDATE event_rules SET tombstoned=1,revision=revision+1,updated_at=? WHERE rule_id=?",
			now,
			ruleId,
		);
		return { ruleId, revision: current.revision + 1 };
	}
	if (op === "event_rules")
		return {
			rules: activeEventRules(tx, now).map((rule) => ({
				ruleId: rule.ruleId,
				revision: rule.revision,
				kind: rule.kind,
				priority: rule.priority,
				match: rule.match,
				action: rule.action,
				...(rule.expiresAt !== null ? { expiresAt: rule.expiresAt } : {}),
				...(rule.reason ? { reason: rule.reason } : {}),
				createdBy: rule.createdBy,
				createdAt: rule.createdAt,
			})),
		};
	if (op === "event_source_put") {
		const input = decode(
			Schema.Struct({
				sourceId: EventSourceIdString,
				provider: Key,
				hookId: HookIdString,
				config: Schema.Json,
				createdBy: Key,
				hook: HookCredentials,
			}),
			args,
		);
		const existing = tx.get<SourceRow>(
			"SELECT * FROM event_sources WHERE source_id=?",
			input.sourceId,
		);
		if (existing && existing.provider !== "placed") {
			if (existing.provider !== input.provider || existing.hub_hook_id !== input.hookId)
				throw new RefusalSignal("idempotency_conflict");
		} else
			tx.run(
				`INSERT INTO event_sources(source_id,provider,hub_hook_id,version,created_at,config_json,state,created_by,hook_json) VALUES(?,?,?,1,?,?,'active',?,?)
				ON CONFLICT(source_id) DO UPDATE SET provider=excluded.provider,hub_hook_id=excluded.hub_hook_id,config_json=excluded.config_json,state='active',created_by=excluded.created_by,hook_json=excluded.hook_json`,
				input.sourceId,
				input.provider,
				input.hookId,
				now,
				canonicalJson(input.config),
				input.createdBy,
				canonicalJson(input.hook),
			);
		const saved = sourceRow(tx, input.sourceId);
		if (!saved) throw new RefusalSignal("not_found");
		return sourceView(tx, saved, now);
	}
	if (op === "event_source_update" || op === "event_source_remove") {
		const input = decode(
			Schema.Struct({
				sourceId: EventSourceIdString,
				config: Schema.optionalKey(Schema.Json),
				state: Schema.optionalKey(SourceState),
				hook: Schema.optionalKey(HookCredentials),
			}),
			args,
		);
		const row = sourceRow(tx, input.sourceId);
		if (!row) throw new RefusalSignal("not_found");
		const state = op === "event_source_remove" ? "removed" : (input.state ?? row.state);
		const rehook =
			input.config !== undefined ||
			input.hook !== undefined ||
			(state === "active" && row.state !== "active");
		tx.run(
			"UPDATE event_sources SET config_json=coalesce(?,config_json),state=?,hook_json=coalesce(?,hook_json),renewal_json=CASE WHEN ? THEN NULL ELSE renewal_json END,version=version+1 WHERE source_id=?",
			input.config === undefined ? null : canonicalJson(input.config),
			state,
			input.hook === undefined ? null : canonicalJson(input.hook),
			Number(rehook),
			input.sourceId,
		);
		const updated = tx.get<SourceRow>(
			"SELECT * FROM event_sources WHERE source_id=?",
			input.sourceId,
		);
		if (!updated) throw new RefusalSignal("not_found");
		return {
			sourceId: input.sourceId,
			provider: row.provider,
			hookId: row.hub_hook_id,
			state,
			previousState: row.state,
			config: JSON.parse(updated.config_json) as unknown,
			hook: updated.hook_json ? (JSON.parse(updated.hook_json) as unknown) : null,
			version: row.version + 1,
		};
	}
	if (op === "event_source_renewal") {
		const input = decode(
			Schema.Struct({
				sourceId: EventSourceIdString,
				expectedVersion: Schema.Int,
				renewal: Schema.Json,
			}),
			args,
		);
		if (
			!tx.run(
				"UPDATE event_sources SET renewal_json=? WHERE source_id=? AND version=? AND state='active'",
				canonicalJson(input.renewal),
				input.sourceId,
				input.expectedVersion,
			).changes
		)
			throw new RefusalSignal("stale_revision");
		return { sourceId: input.sourceId, version: input.expectedVersion };
	}
	if (op === "event_sources_due")
		return {
			sources: tx
				.all<SourceRow>(
					"SELECT * FROM event_sources WHERE state='active' AND hub_hook_id IS NOT NULL AND hook_json IS NOT NULL ORDER BY source_id",
				)
				.map((row) => {
					if (row.hook_json === null) {
						throw new Error(`Missing hook_json for active source ${row.source_id}`);
					}
					return {
						sourceId: row.source_id,
						provider: row.provider,
						hookId: row.hub_hook_id,
						targetId,
						version: row.version,
						config: JSON.parse(row.config_json) as unknown,
						hook: JSON.parse(row.hook_json) as unknown,
						renewal: row.renewal_json ? (JSON.parse(row.renewal_json) as unknown) : null,
					};
				}),
		};
	if (op === "event_sources")
		return {
			sources: tx
				.all<SourceRow>(
					"SELECT * FROM event_sources WHERE provider<>'placed' AND state<>'removed' ORDER BY source_id",
				)
				.map((row) => sourceView(tx, row, now)),
		};
	if (op === "event_groups") {
		const { limit, cursor } = decode(
			Schema.Struct({
				limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
				cursor: Schema.optionalKey(Key),
			}),
			args,
		);
		const rows = tx.all<GroupRow>(
			"SELECT * FROM event_groups WHERE target_id=? AND (? IS NULL OR group_id>?) ORDER BY group_id LIMIT ?",
			targetId,
			cursor ?? null,
			cursor ?? null,
			(limit ?? 50) + 1,
		);
		const page = rows.slice(0, limit ?? 50);
		return {
			groups: page.map((row) => groupView(tx, row)),
			...(rows.length > page.length ? { nextCursor: String(page.at(-1)?.group_id) } : {}),
		};
	}
	if (op === "event_group") {
		const { groupId, ...page } = decode(
			Schema.Struct({
				groupId: Key,
				cursor: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d{1,15}$/u))),
				limit: Schema.optionalKey(Schema.Int),
			}),
			args,
		);
		const group = tx.get<GroupRow>(
			"SELECT * FROM event_groups WHERE group_id=? AND target_id=?",
			groupId,
			targetId,
		);
		if (!group) throw new RefusalSignal("not_found");
		return {
			group: groupView(tx, group),
			...groupEvents(tx, groupId, page),
		};
	}
	if (op === "event_group_ack") {
		const { groupIds, outcome } = decode(
			Schema.Struct({
				groupIds: Schema.Array(Key).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
				outcome: Schema.Literals(["handled", "no_action", "tracking"]),
				note: Schema.optionalKey(Text(2048)),
			}),
			args,
		);
		for (const groupId of groupIds) {
			if (!tx.get("SELECT 1 FROM event_groups WHERE group_id=? AND target_id=?", groupId, targetId))
				throw new RefusalSignal("not_found");
			tx.run(
				"UPDATE wake_items SET state='resolved' WHERE state='held' AND seq IN (SELECT seq FROM ingested_events WHERE group_id=?)",
				groupId,
			);
			tx.run(
				"UPDATE event_groups SET unseen_count=0,state=CASE WHEN ?='tracking' OR state='muted' THEN state ELSE 'resolved' END WHERE group_id=?",
				outcome,
				groupId,
			);
		}
		return { acknowledged: groupIds.length, outcome };
	}
	if (op === "event_route_profile") {
		const meta = tx.get<{ name: string; goal: string }>("SELECT name,goal FROM project_meta");
		return {
			name: meta?.name ?? scope,
			...(meta?.goal ? { description: meta.goal } : {}),
			routes: eventRouteRules(tx, now).map((rule) => ({ ...rule, targetId })),
			declarationRevision:
				tx.get<{ revision: number }>(
					"SELECT coalesce(sum(revision),0) AS revision FROM event_rules WHERE kind='route'",
				)?.revision ?? 0,
		};
	}
	if (op === "event_policy") {
		const stored = storedPolicy(tx);
		return {
			policy: effectiveWakePolicy(tx, targetId === "account", "UTC"),
			...(stored?.bounds_json ? { bounds: JSON.parse(stored.bounds_json) as unknown } : {}),
		};
	}
	if (op === "event_policy_set") {
		const input = decode(
			Schema.Struct({
				set: Schema.optionalKey(EventPolicySettings),
				bounds: Schema.optionalKey(Schema.NullOr(EventPolicySettings)),
			}),
			args,
		);
		const stored = storedPolicy(tx);
		const set = {
			...(stored ? (JSON.parse(stored.set_json) as Record<string, unknown>) : {}),
			...input.set,
		};
		const bounds =
			input.bounds === undefined
				? stored?.bounds_json
					? (JSON.parse(stored.bounds_json) as Record<string, unknown>)
					: null
				: input.bounds;
		if (bounds && outsideBounds(set, bounds)) throw new RefusalSignal("invalid_args");
		try {
			validatePolicy({
				...defaultWakePolicy(targetId === "account" ? "chief" : "manager", "UTC"),
				...set,
			});
		} catch {
			throw new RefusalSignal("invalid_args");
		}
		const revision = (stored?.revision ?? 0) + 1;
		tx.run(
			"INSERT INTO event_policy(singleton,set_json,bounds_json,revision) VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET set_json=excluded.set_json,bounds_json=excluded.bounds_json,revision=excluded.revision",
			canonicalJson(set),
			bounds ? canonicalJson(bounds) : null,
			revision,
		);
		return { revision };
	}
	if (op === "event_groups_snooze") {
		const input = decode(
			Schema.Struct({
				groupIds: Schema.optionalKey(Schema.Array(Key).check(Schema.isMaxLength(100))),
				match: Schema.optionalKey(Schema.Json),
				until: NonNegativeInt,
				wakeIf: Schema.optionalKey(SnoozeWake),
			}),
			args,
		);
		if ((!input.groupIds?.length && input.match === undefined) || input.until <= now)
			throw new RefusalSignal("invalid_args");
		const ids = new Set(input.groupIds);
		const condition = input.wakeIf ?? "severity_rises";
		const rows = tx.all<GroupRow & { fingerprint: string; latest_payload: string | null }>(
			"SELECT g.*,(SELECT payload_json FROM ingested_events WHERE group_id=g.group_id ORDER BY seq DESC LIMIT 1) AS latest_payload FROM event_groups g WHERE g.target_id=? AND g.state IN ('open','snoozed') ORDER BY g.group_id",
			targetId,
		);
		let snoozed = 0;
		for (const row of rows) {
			if (!ids.has(row.group_id)) {
				if (input.match === undefined) continue;
				const facts = row.latest_payload
					? (JSON.parse(row.latest_payload) as { facts?: RoomEventFacts }).facts
					: undefined;
				const subject = ruleSubject(facts, {
					source: row.source_id,
					group: row.fingerprint,
					severity: row.severity,
				});
				if (!matchesEventRule(input.match, subject)) continue;
			}
			tx.run(
				"UPDATE event_groups SET state='snoozed',snooze_until=?,snooze_wake_if=? WHERE group_id=?",
				input.until,
				canonicalJson(
					typeof condition === "string"
						? { kind: condition, severity: row.severity }
						: { kind: "count_exceeds", count: condition.count_exceeds },
				),
				row.group_id,
			);
			snoozed += 1;
		}
		if (ids.size > 0 && snoozed === 0) throw new RefusalSignal("not_found");
		return { snoozed, until: input.until };
	}
	if (op === "event_routes_declare") {
		if (targetId !== "account") throw new RefusalSignal("invalid_args");
		const input = decode(
			Schema.Struct({
				projectId: ProjectId,
				hookId: HookIdString,
				host: Key,
				revision: NonNegativeInt,
				rules: Schema.Array(Schema.Record(Schema.String, Schema.Json)).check(
					Schema.isMaxLength(64),
				),
			}),
			args,
		);
		const rules = input.rules.map((raw) => {
			const rule = decode(RuleInput, raw);
			if (
				rule.kind !== "route" ||
				Exit.isFailure(
					Effect.runSyncExit(
						validateEventRuleDefinition({
							kind: rule.kind,
							match: rule.match,
							action: rule.action,
							targetId: input.projectId,
							now,
						}),
					),
				)
			)
				throw new RefusalSignal("invalid_args");
			return rule;
		});
		const current = tx.get<{ revision: number }>(
			"SELECT revision FROM declared_routes WHERE project_id=?",
			input.projectId,
		);
		if (current && current.revision >= input.revision)
			return { projectId: input.projectId, revision: current.revision, applied: false };
		tx.run(
			`INSERT INTO declared_routes(project_id,hook_id,host_id,revision,rules_json,updated_at) VALUES(?,?,?,?,?,?)
			ON CONFLICT(project_id) DO UPDATE SET hook_id=excluded.hook_id,host_id=excluded.host_id,revision=excluded.revision,rules_json=excluded.rules_json,updated_at=excluded.updated_at`,
			input.projectId,
			input.hookId,
			input.host,
			input.revision,
			canonicalJson(rules),
			now,
		);
		return { projectId: input.projectId, revision: input.revision, applied: true };
	}
	if (op === "event_routes_declared") {
		if (targetId !== "account") throw new RefusalSignal("invalid_args");
		return {
			declarations: tx
				.all<{
					project_id: string;
					hook_id: string;
					host_id: string;
					revision: number;
					rules_json: string;
				}>("SELECT * FROM declared_routes ORDER BY project_id")
				.map(
					(row): DeclaredRoutes => ({
						projectId: row.project_id,
						hookId: row.hook_id,
						host: row.host_id,
						revision: row.revision,
						rules: (JSON.parse(row.rules_json) as (typeof RuleInput.Type)[])
							.map((rule) => ({
								ruleId: rule.ruleId,
								revision: row.revision,
								kind: rule.kind,
								priority: rule.priority,
								match: rule.match,
								action: { ...(rule.action as Record<string, unknown>), targetId: row.project_id },
								expiresAt: rule.expiresAt ?? null,
							}))
							.filter((rule) => rule.expiresAt === null || rule.expiresAt > now),
					}),
				),
		};
	}
	if (op === "event_record_origin") {
		const meta = tx.get<{ account: string; epoch: number }>(
			targetId === "account"
				? "SELECT account_id AS account,home_epoch AS epoch FROM account_meta"
				: "SELECT account_id AS account,home_epoch AS epoch FROM project_meta",
		);
		if (!meta) throw new RefusalSignal("not_found");
		return { accountId: meta.account, homeEpoch: meta.epoch };
	}
	if (op === "calendar_windows_set") {
		const input = decode(
			Schema.Struct({
				windows: Schema.Array(CalendarWindow).check(Schema.isMaxLength(256)),
			}),
			args,
		);
		tx.run("DELETE FROM calendar_windows");
		for (const w of input.windows)
			if (w.endMs > w.startMs && w.endMs > now)
				tx.run(
					"INSERT INTO calendar_windows(start_ms,end_ms,kind,titles_json) VALUES(?,?,?,?)",
					w.startMs,
					w.endMs,
					w.kind,
					canonicalJson(w.titles),
				);
		return { windows: calendarWindows(tx, now).length };
	}
	if (op === "event_batch") {
		const { batchId } = decode(Schema.Struct({ batchId: Key }), args);
		const batch = tx.get<{
			batch_id: string;
			wake_class: string;
			created_at: number;
			event_count: number;
			delivery_count: number;
			state: string;
			min_seq: number;
			max_seq: number;
			updated_at: number;
		}>("SELECT * FROM wake_batches WHERE batch_id=? AND target_id=?", batchId, targetId);
		if (!batch) throw new RefusalSignal("not_found");
		const members = tx.all<{ event_id: string; group_id: string }>(
			"SELECT e.event_id,e.group_id FROM wake_items w JOIN ingested_events e USING(seq) WHERE w.batch_id=? ORDER BY w.seq",
			batchId,
		);
		const settled = batch.state === "done" || batch.state === "stopped";
		return {
			batch: {
				batchId: batch.batch_id,
				class: batch.wake_class,
				createdAt: batch.created_at,
				groupIds: [...new Set(members.map((m) => m.group_id))],
				itemIds: members.map((m) => m.event_id),
				eventCount: batch.event_count,
				attempt: Math.max(1, batch.delivery_count),
				deliveries: batch.delivery_count,
				deliveredAt: batch.delivery_count > 0 ? batch.updated_at : null,
				submissionId: null,
				settledAt: settled ? batch.updated_at : null,
				settledStatus: settled ? batch.state : null,
				acted: null,
			},
		};
	}
	throw new RefusalSignal("invalid_args");
}

const eventRouteRules = (tx: SqliteReadSyncTx, now: number) =>
	activeEventRules(tx, now).filter((rule) => rule.kind === "route");

export const ruleSubject = (
	facts: RoomEventFacts | undefined,
	offer: { readonly source: string; readonly group: string; readonly severity: number },
) => ({
	provider: facts?.provider ?? "",
	type: facts?.type ?? "",
	entity: facts?.entity,
	actor: facts?.actor,
	sourceId: offer.source,
	fingerprint: offer.group,
	severity: offer.severity,
	typed: facts?.typed ?? {},
});

export const triageEligible = (facts: RoomEventFacts | undefined) =>
	facts !== undefined &&
	facts.provider !== "pubsub" &&
	((facts.type === "ingress.raw_request" &&
		facts.sourceKind === "control" &&
		facts.provenance === "local") ||
		(facts.sourceKind !== "control" && facts.provenance !== "local"));

export function placeWithRules(
	tx: SqliteReadSyncTx,
	offer: {
		readonly source: string;
		readonly group: string;
		readonly severity: 1 | 2 | 3 | 4 | 5;
		readonly facts?: RoomEventFacts;
		readonly triage?: RoomEventTriage;
	},
	now: number,
) {
	const subject = ruleSubject(offer.facts, offer);
	const originalUrgency: Urgency = urgencyForSeverity(offer.severity);
	const applied = applyEventRules({
		event: {
			...subject,
			urgency: originalUrgency,
			sourceKind: offer.facts?.sourceKind ?? "webhook",
		},
		rules: activeEventRules(tx, now),
		hasActiveFingerprint: (fingerprint) =>
			!!tx.get(
				"SELECT 1 FROM event_groups WHERE fingerprint=? AND state IN ('open','assigned') LIMIT 1",
				fingerprint,
			),
		now,
	});
	const resolution =
		offer.triage && triageEligible(offer.facts)
			? resolveTriagedEventUrgency({
					originalUrgency,
					ruleUrgency: applied.underlyingUrgency,
					muted: applied.muted,
					inhibited: applied.inhibited,
					triaged: offer.triage,
				})
			: undefined;
	const urgency: Urgency = applied.muted
		? "silent"
		: (resolution?.effectiveUrgency ?? applied.underlyingUrgency);
	return {
		severity: applied.severity,
		fingerprint: applied.fingerprint,
		muted: urgency === "silent",
		urgency: (urgency === "silent" ? "digest" : urgency) as EventUrgency,
		...(resolution ? { triage: resolution.typedMetadata } : {}),
	};
}

import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { rpMethodTable } from "@hudson/protocol/rp";
import { sspMethodTable } from "@hudson/protocol/ssp";
import { ulidFromUuid } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mapStoreErr } from "./call-support.ts";
import { HostCallError } from "./errors.ts";
import type { HostIdentityRecord } from "./identity.ts";
import type { HostMissions } from "./ssp/context.ts";
import type { EventSourceOps } from "./ssp/event-sources.ts";
import type { HostStoreWorkerService } from "./store.ts";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

const invalid = (message: string) => new HostCallError({ code: "invalid", message });

const digestId = (parts: readonly unknown[]) => {
	const hex = sha256Hex(canonicalJson(parts));
	return [...hex.slice(0, 26)].map((c, i) => BASE32[(parseInt(c, 16) + i) % 32]).join("");
};

const decode = <M extends keyof typeof rpMethodTable>(method: M, params: unknown) => {
	const descriptor = rpMethodTable[method];
	if (!descriptor) return Effect.fail(invalid(`Unknown RP method: ${String(method)}`));
	return Schema.decodeUnknownEffect(descriptor.params as Schema.Decoder<unknown, never>)(
		params,
	).pipe(
		Effect.map((value) => value as Record<string, unknown>),
		Effect.mapError((error) => invalid(error.message)),
	);
};

export const ReportSubmit = sspMethodTable["events.report.submit"].params as Schema.Decoder<
	{
		readonly projectId: string;
		readonly originEpoch: number;
		readonly destinationEpoch: number;
		readonly threadId: string;
		readonly taskId: string;
		readonly toolCallId: string;
		readonly report: Record<string, unknown>;
	},
	never
>;

type Input = Record<string, unknown>;
type Seat = {
	readonly scope: string;
	readonly role: string;
	readonly target: { readonly kind: "account" | "project"; readonly id: string };
};

export const RoutesDeclare = sspMethodTable["events.routes.declare"].params as Schema.Decoder<
	{
		readonly declaration: {
			readonly hookId: string;
			readonly projectId: string;
			readonly revision: number;
			readonly rules: readonly Record<string, unknown>[];
		};
		readonly owner: string;
		readonly originEpoch: number;
		readonly ownerEpoch: number;
		readonly effectId: string;
	},
	never
>;

interface RecordHome {
	readonly events: (
		scope: string,
		op: string,
		args: Record<string, unknown>,
	) => Effect.Effect<unknown, HostCallError>;
	readonly homeRoute: (
		scope: string,
	) => Effect.Effect<{ readonly homeHostId: string; readonly homeEpoch: number } | null, unknown>;
}

export function makeRecordCalls(deps: {
	readonly missionHome: RecordHome;
	readonly hostId: string;
}) {
	const home = (scope: string, op: string, args: Input) => deps.missionHome.events(scope, op, args);
	const route = (scope: string) =>
		deps.missionHome
			.homeRoute(scope)
			.pipe(
				Effect.mapError(
					() =>
						new HostCallError({ code: "unavailable", message: "The account Home is unreadable." }),
				),
			);
	const acceptReport = (account: string, submission: typeof ReportSubmit.Type) =>
		Effect.gen(function* () {
			const current = yield* route(account);
			if (current?.homeHostId !== deps.hostId)
				return yield* new HostCallError({
					code: "unavailable",
					message: "The account Home is not on this host.",
				});
			if (current.homeEpoch !== submission.destinationEpoch)
				return yield* new HostCallError({
					code: "conflict",
					message: "The account Home epoch changed; resubmit against the current Home.",
				});
			const r = submission.report;
			return {
				value: yield* home(account, "event_report_record", {
					reportId: digestId([
						"hudson/agent-report/tool/v1",
						submission.threadId,
						submission.taskId,
						submission.toolCallId,
					]),
					origin: submission.projectId,
					author: `manager:${submission.threadId}`,
					external_id: r.external_id,
					title: r.title,
					kind: r.kind ?? "observation",
					...(r.severity !== undefined ? { severity: r.severity } : {}),
					...(r.url !== undefined ? { url: r.url } : {}),
				}),
			};
		});
	const acceptRoutes = (account: string, source: string, raw: typeof RoutesDeclare.Type) =>
		Effect.gen(function* () {
			const current = yield* route(account);
			if (current?.homeHostId !== deps.hostId)
				return yield* new HostCallError({
					code: "unavailable",
					message: "The account Home is not on this host.",
				});
			if (raw.owner !== raw.declaration.projectId || current.homeEpoch !== raw.ownerEpoch)
				return yield* new HostCallError({
					code: "conflict",
					message: "The route declaration names another owner or an earlier account Home.",
				});
			const stored = (yield* home(account, "event_routes_declare", {
				projectId: raw.declaration.projectId,
				hookId: raw.declaration.hookId,
				host: source,
				revision: raw.declaration.revision,
				rules: raw.declaration.rules,
			})) as { revision: number; applied: boolean };
			return {
				receipt: {
					status: "applied" as const,
					seq: Math.max(1, stored.revision),
					result: { ...stored, effectId: raw.effectId },
				},
			};
		});
	return { acceptReport, acceptRoutes };
}

export type EventTools = ReturnType<typeof makeEventTools>;

export function makeEventTools(deps: {
	readonly store: HostStoreWorkerService;
	readonly identity: HostIdentityRecord;
	readonly missionHome: HostMissions["home"];
	readonly network: HostMissions["network"];
	readonly sources: () => EventSourceOps;
}) {
	const home = (scope: string, op: string, args: Input) => deps.missionHome.events(scope, op, args);
	const seat = (thread: string, instance: string, epoch: number) =>
		Effect.gen(function* () {
			const row = yield* deps.store
				.read((tx) =>
					tx.get<{ role: string; scope: string | null }>(
						"SELECT t.role,coalesce(t.project_id,t.account_id) AS scope FROM threads t JOIN runners r USING(thread_id) WHERE t.thread_id=? AND r.runner_instance_id=? AND r.state='connected' AND r.writer_epoch=t.writer_epoch AND t.placement_epoch=? AND t.placement_state='here'",
						thread,
						instance,
						epoch,
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			if (!row?.scope)
				return yield* new HostCallError({
					code: "forbidden",
					message:
						"Event tools belong to a project or account record; a standalone thread has no event history.",
				});
			const route = yield* deps.missionHome.homeRoute(row.scope);
			if (route?.homeHostId !== deps.identity.hostId)
				return yield* new HostCallError({
					code: "unavailable",
					message: "This thread's record Home is on another host.",
				});
			return {
				scope: row.scope,
				role: row.role,
				target: {
					kind: row.scope.startsWith("acct_") ? ("account" as const) : ("project" as const),
					id: row.scope,
				},
			} satisfies Seat;
		});
	const snoozeUntil = (input: Input, now: number) => {
		if ((input.until === undefined) === (input.for_minutes === undefined))
			return Effect.fail(invalid("A snooze needs exactly one of until or for_minutes."));
		const until =
			typeof input.until === "string"
				? Date.parse(input.until)
				: typeof input.until === "number"
					? input.until
					: now + Number(input.for_minutes) * 60_000;
		return Number.isSafeInteger(until) && until > now
			? Effect.succeed(until)
			: Effect.fail(invalid("The snooze deadline must be in the future."));
	};
	const mute = (s: Seat, input: Input, requestId: string, now: number) =>
		Effect.gen(function* () {
			const hours = input.for_hours === undefined ? 168 : (input.for_hours as number | null);
			const match = { ...((input.match as Input | undefined) ?? {}) };
			if (typeof input.source_id === "string") match.sourceId = input.source_id;
			if (Object.keys(match).length === 0)
				return yield* invalid("A mute needs a source_id or a match.");
			const ruleId = `rl_${ulidFromUuid(requestId)}`;
			const put = (yield* home(s.scope, "event_rule_put", {
				rule: {
					ruleId,
					kind: "mute",
					priority: 0,
					match,
					action: hours === null ? {} : { forHours: hours },
					...(hours === null ? {} : { expiresAt: now + Math.round(hours * 3_600_000) }),
					reason: String(input.reason),
					createdBy: s.role,
				},
			})) as { revision: number };
			return {
				rule_id: ruleId,
				revision: put.revision,
				...(hours === null ? {} : { for_hours: hours }),
			};
		});
	// invariant(mission-control-14): a message can talk an agent into silencing a feed, so an agent never disconnects one the owner connected.
	const ownsSource = (s: Seat, sourceId: string) =>
		home(s.scope, "event_sources", {}).pipe(
			Effect.map((listed) =>
				(listed as { readonly sources: readonly Input[] }).sources.some(
					(source) => source.sourceId === sourceId && source.createdBy === s.role,
				),
			),
		);
	const report = (s: Seat, thread: string, params: Input, input: Input) =>
		Effect.gen(function* () {
			const to = input.to === "chief" ? "chief" : "self";
			const body = {
				reportId: digestId([
					"hudson/agent-report/tool/v1",
					thread,
					params.taskId,
					params.toolCallId,
				]),
				origin: s.scope,
				author: `${s.role}:${thread}`,
				external_id: input.external_id,
				title: input.title,
				kind: input.kind ?? "observation",
				...(input.severity !== undefined ? { severity: input.severity } : {}),
				...(input.url !== undefined ? { url: input.url } : {}),
			};
			if (to === "self" || s.target.kind === "account")
				return yield* home(s.scope, "event_report_record", body);
			const origin = (yield* home(s.scope, "event_record_origin", {})) as {
				accountId: string;
				homeEpoch: number;
			};
			const local = yield* deps.missionHome.homeRoute(origin.accountId);
			if (local?.homeHostId === deps.identity.hostId)
				return yield* home(origin.accountId, "event_report_record", body);
			const network = yield* deps.network.lookup(origin.accountId).pipe(
				Effect.mapError(
					() =>
						new HostCallError({
							code: "unavailable",
							message: "The account Home is not reachable from this host.",
						}),
				),
			);
			const reply = yield* deps.network.send(
				origin.accountId,
				network.homeHostId,
				"events-report",
				{
					projectId: s.scope,
					originEpoch: origin.homeEpoch,
					destinationEpoch: network.homeEpoch ?? 1,
					threadId: thread,
					taskId: String(params.taskId),
					toolCallId: String(params.toolCallId),
					report: {
						external_id: input.external_id,
						title: input.title,
						to: "chief",
						...(input.kind !== undefined ? { kind: input.kind } : {}),
						...(input.severity !== undefined ? { severity: input.severity } : {}),
						...(input.url !== undefined ? { url: input.url } : {}),
					},
				},
			);
			return reply.value ?? reply;
		});
	const routeHook = (project: string) =>
		`hk_${ulidFromUuid(sha256Hex(canonicalJson(["hudson/route-hook/v1", project])).slice(0, 32))}`;
	const declareRoutes = (project: string) =>
		Effect.gen(function* () {
			const origin = (yield* home(project, "event_record_origin", {})) as {
				accountId: string;
				homeEpoch: number;
			};
			const local = yield* deps.missionHome.homeRoute(origin.accountId);
			if (local?.homeHostId === deps.identity.hostId) return { declared: false };
			const network = yield* deps.network.lookup(origin.accountId);
			const profile = (yield* home(project, "event_route_profile", {})) as {
				routes: readonly {
					ruleId: string;
					kind: string;
					priority: number;
					match: unknown;
					action: unknown;
					expiresAt: number | null;
				}[];
				declarationRevision: number;
			};
			const reply = yield* deps.network.send(
				origin.accountId,
				network.homeHostId,
				"events-routes",
				{
					declaration: {
						hookId: routeHook(project),
						projectId: project,
						revision: profile.declarationRevision,
						rules: profile.routes.map((rule) => ({
							ruleId: rule.ruleId,
							kind: rule.kind,
							priority: rule.priority,
							match: rule.match as never,
							action: rule.action as never,
							...(rule.expiresAt !== null ? { expiresAt: rule.expiresAt } : {}),
						})),
					},
					owner: project,
					originEpoch: origin.homeEpoch,
					ownerEpoch: network.homeEpoch ?? 1,
					effectId: `routes:${project}:${profile.declarationRevision}`,
				},
			);
			return { declared: true, reply };
		});
	return {
		...makeRecordCalls({ missionHome: deps.missionHome, hostId: deps.identity.hostId }),
		declareRoutes,
		disposition: (thread: string, instance: string, epoch: number, raw: unknown, now: number) =>
			Effect.gen(function* () {
				const params = yield* decode("events.disposition.tool", raw);
				const call = params.call as { name: string; input: Input };
				const s = yield* seat(thread, instance, epoch);
				const input = call.input;
				switch (call.name) {
					case "events_ack":
						return {
							value: yield* home(s.scope, "event_group_ack", {
								groupIds: input.group_ids,
								outcome: input.outcome,
								...(input.note !== undefined ? { note: input.note } : {}),
							}),
						};
					case "events_snooze":
						return {
							value: yield* home(s.scope, "event_groups_snooze", {
								...(input.group_ids !== undefined ? { groupIds: input.group_ids } : {}),
								...(input.match !== undefined ? { match: input.match } : {}),
								until: yield* snoozeUntil(input, now),
								...(input.wake_if !== undefined ? { wakeIf: input.wake_if } : {}),
							}),
						};
					default:
						return { value: yield* mute(s, input, String(params.requestId), now) };
				}
			}),
		source: (thread: string, instance: string, epoch: number, raw: unknown) =>
			Effect.gen(function* () {
				const params = yield* decode("events.source.tool", raw);
				const call = params.call as { name: string; input: Input };
				const s = yield* seat(thread, instance, epoch);
				const input = call.input;
				switch (call.name) {
					case "events_subscribe": {
						const config = input.config;
						if (!Schema.is(Schema.Record(Schema.String, Schema.Json))(config))
							return yield* invalid("The provider configuration must be a JSON object.");
						const created = yield* deps.sources().create({
							target: s.target,
							ulid: ulidFromUuid(String(params.requestId)),
							provider: String(input.provider),
							config,
							createdBy: s.role,
						});
						return {
							value: {
								status: "active",
								source_id: created.sourceId,
								setup:
									"The owner finishes the provider webhook setup from the event sources list; the hook secret is never shown to agents.",
								receipt: created.receipt,
							},
						};
					}
					case "events_unsubscribe": {
						const sourceId = String(input.source_id);
						if (!(yield* ownsSource(s, sourceId)))
							return yield* new HostCallError({
								code: "forbidden",
								message:
									"The owner connected this source, so only they can disconnect it. You can mute it.",
							});
						return { value: yield* deps.sources().remove(s.target, sourceId) };
					}
					case "events_policy":
						return {
							value:
								input.set === undefined
									? yield* home(s.scope, "event_policy", {})
									: yield* home(s.scope, "event_policy_set", { set: input.set }),
						};
					default:
						return { value: yield* report(s, thread, params, input) };
				}
			}),
	};
}

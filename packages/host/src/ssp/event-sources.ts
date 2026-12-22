import { base64UrlEncode, hexEncode, randomBytes } from "@hudson/protocol/crypto";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { generateDaemonUlid } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { makeEventTools, ReportSubmit, RoutesDeclare } from "../event-tools.ts";
import { HOOK_DELETE, HOOK_REGISTER } from "../host-outbox.ts";
import { ownerOnly, type SspDeps, type SspHandler, type SspHandlers } from "./context.ts";

type Target = { readonly kind: "account" | "project"; readonly id: string };
type Hook = { readonly token: string; readonly secret: string };
type SourceChange = {
	readonly sourceId: string;
	readonly provider: string;
	readonly hookId: string;
	readonly state: string;
	readonly previousState: string;
	readonly config: Record<string, unknown>;
	readonly hook: Hook | null;
	readonly version: number;
};

const decode = (method: keyof typeof sspMethodTable, params: unknown) =>
	Effect.try({
		try: () =>
			Schema.decodeUnknownSync(sspMethodTable[method].params as Schema.Decoder<unknown, never>)(
				params,
			) as Record<string, unknown> & { readonly target: Target },
		catch: (error) =>
			new HostCallError({
				code: "invalid",
				message: error instanceof Error ? error.message : String(error),
			}),
	});

const applied = (seq: number, result: unknown) => ({
	status: "applied" as const,
	seq: Math.max(1, seq),
	result,
});

const freshHook = (secret?: string): Hook => ({
	token: base64UrlEncode(randomBytes(32)),
	secret: secret ?? hexEncode(randomBytes(32)),
});

export type EventSourceOps = ReturnType<typeof makeEventSourceOps>;

export const makeEventSourceOps = (deps: {
	readonly missionHome: SspDeps["missionHome"];
	readonly hostOutbox: SspDeps["hostOutbox"];
	readonly edgeUplink: SspDeps["options"]["edgeUplink"];
	readonly onSourceChanged?: () => void;
}) => {
	const home = (target: Target, op: string, args: Record<string, unknown>) =>
		deps.missionHome.events(target.id, op, args);
	const edge = () =>
		deps.edgeUplink
			? Effect.succeed(deps.edgeUplink)
			: Effect.fail(
					new HostCallError({
						code: "unavailable",
						message: "Event sources need a paired Hudson edge to receive webhooks.",
					}),
				);
	const setup = (origin: string, hook: Hook) => ({
		hookUrl: new URL(`/h/${hook.token}`, origin).toString(),
		secret: hook.secret,
		steps: [
			"Add the hook URL as a webhook endpoint in the provider.",
			"Use the secret as the webhook signing secret.",
		],
	});
	const unregister = (change: SourceChange) =>
		Effect.gen(function* () {
			const { accountId } = yield* edge();
			yield* deps.hostOutbox.enqueue(
				HOOK_DELETE,
				`hook:${change.hookId}:${String(change.version)}:delete`,
				{ accountId, hookId: change.hookId },
			);
		});
	const change = (target: Target, op: string, args: Record<string, unknown>) =>
		home(target, op, args).pipe(Effect.map((r) => r as SourceChange));
	const reconcileHook = (updated: SourceChange) =>
		updated.state !== "active" && updated.previousState === "active"
			? unregister(updated)
			: Effect.void;

	const create = (input: {
		readonly target: Target;
		readonly ulid: string;
		readonly provider: string;
		readonly config: Record<string, unknown>;
		readonly createdBy: string;
		readonly secret?: string;
	}) =>
		Effect.gen(function* () {
			const { controlOrigin } = yield* edge();
			const sourceId = `src_${input.ulid}`;
			const hookId = `hk_${input.ulid}`;
			const hook = freshHook(input.secret);
			const created = (yield* home(input.target, "event_source_put", {
				sourceId,
				provider: input.provider,
				hookId,
				config: input.config,
				createdBy: input.createdBy,
				hook,
			})) as { createdAt: number };
			deps.onSourceChanged?.();
			return {
				sourceId,
				receipt: applied(1, { sourceId, hookId, createdAt: created.createdAt }),
				setup: setup(controlOrigin, hook),
			};
		});
	const remove = (target: Target, sourceId: string) =>
		Effect.gen(function* () {
			const removed = yield* change(target, "event_source_remove", { sourceId });
			yield* reconcileHook(removed);
			return { receipt: applied(removed.version, { sourceId, state: "removed" }) };
		});
	return { home, edge, setup, change, reconcileHook, create, remove };
};

export const makeEventSourceHandlers = (deps: SspDeps): SspHandlers => {
	const ops = makeEventSourceOps({
		missionHome: deps.missionHome,
		hostOutbox: deps.hostOutbox,
		edgeUplink: deps.options.edgeUplink,
		...(deps.onSourceChanged ? { onSourceChanged: deps.onSourceChanged } : {}),
	});
	const { home, edge, setup, change, reconcileHook, create, remove } = ops;
	const tools = makeEventTools({
		store: deps.store,
		identity: deps.identity,
		missionHome: deps.missionHome,
		network: deps.missions.network,
		sources: () => ops,
	});
	const accountOf = (project: string) =>
		home({ kind: "project", id: project }, "event_record_origin", {}).pipe(
			Effect.map((origin) => (origin as { accountId: string }).accountId),
		);
	const reportSubmit: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const submission = yield* Schema.decodeUnknownEffect(ReportSubmit)(params).pipe(
				Effect.mapError(
					(error) =>
						new HostCallError({
							code: "invalid",
							message: error instanceof Error ? error.message : String(error),
						}),
				),
			);
			return yield* tools.acceptReport(yield* accountOf(submission.projectId), submission);
		});
	const routesDeclare: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const declaration = yield* Schema.decodeUnknownEffect(RoutesDeclare)(params).pipe(
				Effect.mapError(
					(error) =>
						new HostCallError({
							code: "invalid",
							message: error instanceof Error ? error.message : String(error),
						}),
				),
			);
			return yield* tools.acceptRoutes(
				yield* accountOf(declaration.declaration.projectId),
				deps.identity.hostId,
				declaration,
			);
		});
	const sourceCreate: SspHandler = ({ req, params, nowMs }) =>
		Effect.gen(function* () {
			const rawPrincipal = (req as { readonly principalId?: string }).principalId;
			const callerPrincipal =
				typeof rawPrincipal === "string" && rawPrincipal.trim().length > 0
					? rawPrincipal.trim()
					: deps.identity.principalId;
			const q = yield* decode("events.source.create", params);
			return yield* create({
				target: q.target,
				ulid: generateDaemonUlid(nowMs),
				provider: String(q.provider),
				config: (q.config ?? {}) as Record<string, unknown>,
				createdBy: callerPrincipal,
				...(typeof q.secret === "string" ? { secret: q.secret } : {}),
			});
		});
	const sourceUpdate: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const q = yield* decode("events.source.update", params);
			const updated = yield* change(q.target, "event_source_update", {
				sourceId: q.sourceId,
				...(q.config !== undefined ? { config: q.config } : {}),
				...(q.state !== undefined ? { state: q.state } : {}),
			});
			const rehooked =
				typeof q.secret === "string" && updated.hook
					? yield* change(q.target, "event_source_update", {
							sourceId: q.sourceId,
							hook: { token: updated.hook.token, secret: q.secret },
						})
					: updated;
			yield* reconcileHook({ ...rehooked, previousState: updated.previousState });
			deps.onSourceChanged?.();
			return {
				receipt: applied(rehooked.version, { sourceId: q.sourceId, state: rehooked.state }),
			};
		});
	const sourceRemove: SspHandler = ({ params }) =>
		decode("events.source.remove", params).pipe(
			Effect.flatMap((q) => remove(q.target, String(q.sourceId))),
		);
	const sourceRotate: SspHandler = ({ params, nowMs }) =>
		Effect.gen(function* () {
			const q = yield* decode("events.source.rotate", params);
			const { controlOrigin } = yield* edge();
			const hook = freshHook();
			yield* change(q.target, "event_source_update", {
				sourceId: q.sourceId,
				hook,
			});
			deps.onSourceChanged?.();
			return { setup: setup(controlOrigin, hook), previousValidUntil: nowMs };
		});
	const sourceTest: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const q = yield* decode("events.source.test", params);
			if (q.send === true)
				return yield* new HostCallError({
					code: "unsupported",
					message:
						"The hub has no synthetic delivery; send a real provider event to the hook URL instead.",
				});
			const { sources } = (yield* home(q.target, "event_sources", {})) as {
				sources: readonly {
					sourceId: string;
					state: string;
					health: { lastEventAt?: number };
					hook?: { hookId: string };
				}[];
			};
			const source = sources.find((s) => s.sourceId === q.sourceId);
			if (!source)
				return yield* new HostCallError({ code: "not_found", message: "Unknown event source." });
			const outbox = source.hook ? yield* deps.hostOutbox.latest(source.hook.hookId) : null;
			const delivery =
				outbox === null
					? "missing"
					: outbox.state === "done"
						? outbox.effect === HOOK_REGISTER
							? "registered"
							: "unregistered"
						: outbox.state === "failed" || outbox.state === "abandoned"
							? "failed"
							: "pending";
			return {
				checks: {
					delivery,
					stored: source.health.lastEventAt !== undefined ? "received" : "none",
					card: source.state === "active" ? "ready" : source.state,
				},
				...(delivery === "failed"
					? { detail: "The hub refused the hook registration; rotate the source to retry." }
					: {}),
			};
		});
	const redeclare = (target: Target) =>
		target.kind === "project" ? tools.declareRoutes(target.id).pipe(Effect.ignore) : Effect.void;
	const ruleHandler =
		(method: "events.rule.put" | "events.rule.remove"): SspHandler =>
		({ params, nowMs }) =>
			Effect.gen(function* () {
				const q = yield* decode(method, params);
				if (method === "events.rule.put") {
					const rule = q.rule as Record<string, unknown>;
					const ruleId =
						typeof rule.ruleId === "string" ? rule.ruleId : `rl_${generateDaemonUlid(nowMs)}`;
					const put = (yield* home(q.target, "event_rule_put", {
						rule: { ...rule, ruleId },
						...(q.expectedRevision !== undefined ? { expectedRevision: q.expectedRevision } : {}),
					})) as { ruleId: string; revision: number };
					yield* redeclare(q.target);
					return { ruleId, revision: put.revision, receipt: applied(put.revision, put) };
				}
				const removed = (yield* home(q.target, "event_rule_remove", {
					ruleId: q.ruleId,
					...(q.expectedRevision !== undefined ? { expectedRevision: q.expectedRevision } : {}),
				})) as { ruleId: string; revision: number };
				yield* redeclare(q.target);
				return { revision: removed.revision, receipt: applied(removed.revision, removed) };
			});
	const read =
		(
			method: keyof typeof sspMethodTable,
			op: string,
			pick: (q: Record<string, unknown>) => Record<string, unknown> = () => ({}),
		): SspHandler =>
		({ params }) =>
			decode(method, params).pipe(Effect.flatMap((q) => home(q.target, op, pick(q))));

	return {
		"events.sources.list": read("events.sources.list", "event_sources"),
		"events.source.create": sourceCreate,
		"events.source.update": sourceUpdate,
		"events.source.remove": sourceRemove,
		"events.source.rotate": sourceRotate,
		"events.source.test": sourceTest,
		"events.rules.list": read("events.rules.list", "event_rules"),
		"events.rule.put": ruleHandler("events.rule.put"),
		"events.rule.remove": ruleHandler("events.rule.remove"),
		"events.groups.list": read("events.groups.list", "event_groups", (q) => ({
			...(q.limit !== undefined ? { limit: q.limit } : {}),
			...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
		})),
		"events.group.get": read("events.group.get", "event_group", (q) => ({
			groupId: q.groupId,
			...(q.cursor === undefined ? {} : { cursor: q.cursor }),
			...(q.limit === undefined ? {} : { limit: q.limit }),
		})),
		"events.group.ack": ({ params }) =>
			Effect.gen(function* () {
				const q = yield* decode("events.group.ack", params);
				const acked = (yield* home(q.target, "event_group_ack", {
					groupIds: q.groupIds,
					outcome: q.outcome,
					...(q.note !== undefined ? { note: q.note } : {}),
				})) as { acknowledged: number };
				return { receipt: applied(acked.acknowledged, acked) };
			}),
		"events.batch.get": read("events.batch.get", "event_batch", (q) => ({ batchId: q.batchId })),
		"events.policy.get": read("events.policy.get", "event_policy"),
		"events.policy.set": ({ params }) =>
			Effect.gen(function* () {
				const q = yield* decode("events.policy.set", params);
				const set = (yield* home(q.target, "event_policy_set", {
					...(q.set !== undefined ? { set: q.set } : {}),
					...(q.bounds !== undefined ? { bounds: q.bounds } : {}),
				})) as { revision: number };
				return { receipt: applied(set.revision, set) };
			}),
		"events.routes.declare": ownerOnly(routesDeclare),
		"events.report.submit": ownerOnly(reportSubmit),
	};
};

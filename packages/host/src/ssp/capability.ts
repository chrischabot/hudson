import { BpMcpServerEntry } from "@hudson/protocol/bp";
import { canonicalJson } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostStoreWorkerService } from "../store.ts";
import { ownerBrokerCall } from "./broker-owner.ts";
import { ownerOnly, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u;
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const RECORD_ID = /^ccr_[0-9A-HJKMNP-TV-Z]{26}$/u;
const UNDO = "hudson:capability-undo/";
const SKILL_RECORD = "hudson:skill-record/";
const SKILL_REMOVE = "hudson:skill-remove/";

type CapabilityType = "skill" | "mcp_server" | "oauth_grant_group";
type Config = Readonly<Record<string, unknown>>;

interface RecordRow {
	readonly type: CapabilityType;
	readonly name: string;
	readonly record_id: string;
	readonly enabled: number;
	readonly config_json: string;
	readonly updated_ms: number;
}

interface HistoryRow {
	readonly seq: number;
	readonly record_id: string;
	readonly type: CapabilityType;
	readonly name: string;
	readonly action: string;
	readonly prior_record_id: string | null;
	readonly enabled: number | null;
	readonly config_json: string | null;
	readonly author_json: string;
	readonly diff: string | null;
	readonly undo_source: string | null;
	readonly request_id: string;
	readonly at_ms: number;
}

interface Change {
	readonly type: CapabilityType;
	readonly name: string;
	readonly action: string;
	readonly config: Config | null;
	readonly enabled: boolean;
	readonly diff: string;
	readonly expect?: string;
}

interface ServerStatus {
	readonly name: string;
	readonly state: string;
	readonly reason?: string;
	readonly toolCount: number;
	readonly lastHandshakeAt?: number;
	readonly auth: { readonly state: string; readonly scopes?: readonly string[] };
}

interface BoundSkill {
	readonly name: string;
	readonly rev: string;
	readonly origin: string;
	readonly description: string;
	readonly source?: string;
}

const isEntry = Schema.is(BpMcpServerEntry);
const parse = (json: string | null): Config | null =>
	json === null ? null : (JSON.parse(json) as Config);
const fail = (code: HostCallError["code"], message: string) =>
	Effect.fail(new HostCallError({ code, message }));
const ownerScopeOnly = (scope: string | undefined, scopeRef: unknown) =>
	(scope === undefined || scope === "owner") && scopeRef === undefined
		? Effect.void
		: fail(
				"unsupported",
				"This host installs tool servers and skills for the owner only; the broker has no project, role or thread scope for owner installs.",
			);

const changedFields = (before: Config | null, after: Config | null) => {
	if (!before) return "added";
	if (!after) return "removed";
	const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((key) => canonicalJson(before[key] ?? null) !== canonicalJson(after[key] ?? null))
		.sort();
	return keys.length > 0 ? `changed ${keys.join(", ")}` : "unchanged";
};

const readCapabilityRecords = (store: HostStoreWorkerService, type?: CapabilityType) =>
	store
		.read((tx) =>
			type === undefined
				? tx.all<RecordRow>("SELECT * FROM capability_records ORDER BY type, name")
				: tx.all<RecordRow>("SELECT * FROM capability_records WHERE type = ? ORDER BY name", type),
		)
		.pipe(Effect.mapError(mapStoreErr));

export const makeCapabilityHandlers = (deps: SspDeps): SspHandlers => {
	const { store } = deps;
	const broker = (method: string, params: Record<string, unknown> = {}) =>
		ownerBrokerCall(deps, method, params);
	const listBoundSkills = broker("skills.owner.list").pipe(
		Effect.map((result) => (Array.isArray(result.skills) ? result.skills : []) as BoundSkill[]),
	);
	const syncServers = broker("servers.owner.list").pipe(
		Effect.map((result) => (Array.isArray(result.servers) ? result.servers : []) as ServerStatus[]),
	);

	const recordOf = (type: CapabilityType, name: string) =>
		store
			.read((tx) =>
				tx.get<RecordRow>(
					"SELECT * FROM capability_records WHERE type = ? AND name = ?",
					type,
					name,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
	const historyOf = (recordId: string) =>
		store
			.read((tx) =>
				tx.get<HistoryRow>("SELECT * FROM capability_history WHERE record_id = ?", recordId),
			)
			.pipe(Effect.mapError(mapStoreErr));
	const requireRecord = (type: CapabilityType, name: string) =>
		Effect.flatMap(recordOf(type, name), (row) =>
			row
				? Effect.succeed({ row, config: parse(row.config_json) ?? {} })
				: fail(
						"not_found",
						`No ${type === "skill" ? "skill" : type === "mcp_server" ? "tool server" : "OAuth group"} named ${name} is installed for the owner.`,
					),
		);

	const commit = (call: SspCall, changes: readonly Change[], gesture?: string) =>
		store
			.write((tx, nowMs) => {
				const replayed = tx.all<{ record_id: string }>(
					"SELECT record_id FROM capability_history WHERE request_id = ? ORDER BY seq",
					call.reqId,
				);
				if (replayed.length > 0)
					return { ok: true as const, recordIds: replayed.map((row) => row.record_id) };
				if (
					gesture !== undefined &&
					tx.get("SELECT 1 AS used FROM capability_history WHERE gesture = ?", gesture)
				)
					return {
						ok: false as const,
						message:
							"That confirmation was already used for another change; confirm this one again.",
					};
				const author = JSON.stringify({
					kind: "owner_device",
					principalId: `local:${call.req.peerUid}`,
				});
				const recordIds: string[] = [];
				for (const [index, change] of changes.entries()) {
					const latest = tx.get<{ record_id: string }>(
						"SELECT record_id FROM capability_history WHERE type = ? AND name = ? ORDER BY seq DESC LIMIT 1",
						change.type,
						change.name,
					);
					if (change.expect !== undefined && latest?.record_id !== change.expect)
						return {
							ok: false as const,
							message: `A later change to ${change.name} replaced that one; undo the newest change first.`,
						};
					const current = tx.get<{ record_id: string }>(
						"SELECT record_id FROM capability_records WHERE type = ? AND name = ?",
						change.type,
						change.name,
					);
					const recordId = `ccr_${generateDaemonUlid(nowMs)}`;
					if (change.config === null)
						tx.run(
							"DELETE FROM capability_records WHERE type = ? AND name = ?",
							change.type,
							change.name,
						);
					else
						tx.run(
							"INSERT INTO capability_records(type,name,record_id,enabled,config_json,updated_ms) VALUES (?,?,?,?,?,?) ON CONFLICT(type,name) DO UPDATE SET record_id=excluded.record_id,enabled=excluded.enabled,config_json=excluded.config_json,updated_ms=excluded.updated_ms",
							change.type,
							change.name,
							recordId,
							change.enabled ? 1 : 0,
							JSON.stringify(change.config),
							nowMs,
						);
					const undo =
						change.type !== "skill"
							? `${UNDO}${recordId}`
							: current
								? `${SKILL_RECORD}${current.record_id}`
								: `${SKILL_REMOVE}${recordId}/${encodeURIComponent(JSON.stringify(change.name))}`;
					tx.run(
						"INSERT INTO capability_history(record_id,type,name,action,prior_record_id,enabled,config_json,author_json,diff,undo_source,gesture,request_id,at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
						recordId,
						change.type,
						change.name,
						change.action,
						current?.record_id ?? null,
						change.config === null ? null : change.enabled ? 1 : 0,
						change.config === null ? null : JSON.stringify(change.config),
						author,
						change.diff,
						undo,
						index === 0 ? (gesture ?? null) : null,
						call.reqId,
						nowMs,
					);
					recordIds.push(recordId);
				}
				return { ok: true as const, recordIds };
			})
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.flatMap((result) =>
					result.ok ? Effect.succeed(result.recordIds) : fail("conflict", result.message),
				),
			);

	const restoreChange = (
		change: HistoryRow,
		action: string,
	): Effect.Effect<Change, HostCallError> =>
		Effect.gen(function* () {
			if (change.prior_record_id === null)
				return {
					type: change.type,
					name: change.name,
					action,
					config: null,
					enabled: false,
					diff: "removed",
					expect: change.record_id,
				};
			const prior = yield* historyOf(change.prior_record_id);
			if (!prior || prior.config_json === null)
				return yield* fail("not_found", `The record ${change.prior_record_id} is no longer held.`);
			return {
				type: change.type,
				name: change.name,
				action,
				config: parse(prior.config_json),
				enabled: prior.enabled === 1,
				diff: `restored ${prior.record_id}`,
				expect: change.record_id,
			};
		});

	const skillItem = (
		bound: BoundSkill | undefined,
		row: RecordRow | undefined,
		history: ReadonlyMap<string, HistoryRow>,
	) => {
		const config = row ? (parse(row.config_json) ?? {}) : {};
		const installed = row ? history.get(row.record_id) : undefined;
		const author = installed ? asRecord(JSON.parse(installed.author_json)) : {};
		const origin = bound?.origin ?? String(config.origin ?? "owner");
		const enabled = row ? row.enabled === 1 : true;
		return {
			name: bound?.name ?? row?.name ?? "",
			scope: origin === "bundled" ? "bundled" : "owner",
			type: "skill",
			recordId: row?.record_id ?? null,
			enabled,
			availableHere: enabled && bound !== undefined,
			...(!enabled
				? { unavailableReason: "Disabled by the owner." }
				: bound === undefined
					? { unavailableReason: "The broker does not hold this skill's revision." }
					: {}),
			skill: {
				rev: bound?.rev ?? String(config.rev ?? ""),
				origin,
				source: String(config.source ?? bound?.source ?? origin),
				...(Array.isArray(config.diagnostics) && config.diagnostics.length > 0
					? { diagnostics: config.diagnostics.map(String) }
					: {}),
				...(installed
					? {
							installedAt: installed.at_ms,
							installedBy: { device: String(author.principalId ?? "owner") },
						}
					: {}),
			},
		};
	};

	const listItems = (filter: { readonly type?: string; readonly scope?: string }) =>
		Effect.gen(function* () {
			const records = yield* readCapabilityRecords(store);
			const history = new Map(
				(yield* store
					.read((tx) =>
						tx.all<HistoryRow>(
							"SELECT h.* FROM capability_history h JOIN capability_records r ON r.record_id = h.record_id",
						),
					)
					.pipe(Effect.mapError(mapStoreErr))).map((row) => [row.record_id, row]),
			);
			const configRevision = String(
				(yield* store
					.read((tx) =>
						tx.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM capability_history"),
					)
					.pipe(Effect.mapError(mapStoreErr)))?.seq ?? 0,
			);
			const wants = (type: string) => filter.type === undefined || filter.type === type;
			const servers = records.filter((row) => row.type === "mcp_server");
			const statuses = new Map(
				(wants("mcp_server") || wants("oauth_grant_group")) &&
					servers.some((row) => row.enabled === 1)
					? (yield* syncServers.pipe(Effect.catch(() => Effect.succeed([] as ServerStatus[])))).map(
							(status) => [status.name, status],
						)
					: [],
			);
			const bound = wants("skill")
				? yield* listBoundSkills.pipe(Effect.catch(() => Effect.succeed([] as BoundSkill[])))
				: [];
			const items: Record<string, unknown>[] = [];
			for (const row of servers) {
				const config = parse(row.config_json) ?? {};
				const entry = asRecord(config.entry);
				const mode =
					asRecord(entry.transport).type === "codex"
						? "codex"
						: String(asRecord(entry.auth).mode ?? "none");
				const status = statuses.get(row.name);
				const enabled = row.enabled === 1;
				const state = !enabled ? "disabled" : (status?.state ?? "unknown");
				const reason = !enabled
					? "Disabled by the owner."
					: (status?.reason ?? (status ? undefined : "The broker did not report this server."));
				items.push({
					name: row.name,
					scope: "owner",
					type: "mcp_server",
					recordId: row.record_id,
					enabled,
					availableHere: state === "ready",
					...(state !== "ready" && reason !== undefined ? { unavailableReason: reason } : {}),
					server: {
						entry,
						...(status?.lastHandshakeAt !== undefined
							? { lastHandshakeAt: status.lastHandshakeAt }
							: {}),
						state,
						...(reason !== undefined ? { stateReason: reason } : {}),
						toolCount: status?.toolCount ?? 0,
						auth: {
							mode,
							state: status?.auth.state ?? (mode === "oauth" ? "signed_out" : "none"),
							...(status?.auth.scopes ? { scopes: status.auth.scopes } : {}),
							...(typeof config.group === "string" ? { group: config.group } : {}),
						},
					},
				});
			}
			for (const row of records.filter((candidate) => candidate.type === "oauth_grant_group")) {
				const group = parse(row.config_json) ?? {};
				const memberStates = servers
					.filter((server) => asRecord(parse(server.config_json)).group === row.name)
					.map((server) => statuses.get(server.name)?.auth.state)
					.filter((state): state is string => state !== undefined);
				const state = memberStates.includes("signed_in")
					? "signed_in"
					: memberStates.includes("pending")
						? "pending"
						: "signed_out";
				items.push({
					name: row.name,
					scope: "owner",
					type: "oauth_grant_group",
					recordId: row.record_id,
					enabled: row.enabled === 1,
					availableHere: state === "signed_in",
					...(state !== "signed_in" ? { unavailableReason: "Sign in to the group's issuer." } : {}),
					oauthGroup: { ...group, state },
				});
			}
			const skillRows = new Map(
				records.filter((row) => row.type === "skill").map((row) => [row.name, row]),
			);
			for (const skill of bound) items.push(skillItem(skill, skillRows.get(skill.name), history));
			for (const row of skillRows.values())
				if (!bound.some((skill) => skill.name === row.name))
					items.push(skillItem(undefined, row, history));
			return {
				configRevision,
				items: items.filter(
					(item) =>
						wants(String(item.type)) && (filter.scope === undefined || item.scope === filter.scope),
				),
			};
		});

	const serverEntry = (name: string, entry: Config) =>
		isEntry({ ...entry, name })
			? Effect.succeed(entry)
			: fail(
					"invalid",
					`The configuration for ${name} is not a runnable MCP server: stdio needs a command and http needs a URL.`,
				);

	const grantOf = (name: string, config: Config) =>
		typeof config.group === "string" ? `group:${config.group}` : name;

	const skillBind = (name: string, rev: string | null) =>
		broker("skills.owner.bind", { name, rev });

	const applySkill = (change: Change) =>
		skillBind(
			change.name,
			change.config !== null && change.enabled ? String(change.config.rev ?? "") || null : null,
		);

	const settle = <A>(effect: Effect.Effect<A, HostCallError>) =>
		Effect.tap(effect, () => syncServers.pipe(Effect.ignore));

	const preflight = (call: SspCall, gesture?: string) =>
		store
			.read((tx) => ({
				replayed: tx.all<{ record_id: string }>(
					"SELECT record_id FROM capability_history WHERE request_id = ? ORDER BY seq",
					call.reqId,
				),
				used:
					gesture !== undefined &&
					tx.get("SELECT 1 AS used FROM capability_history WHERE gesture = ?", gesture) !==
						undefined,
			}))
			.pipe(
				Effect.mapError(mapStoreErr),
				Effect.flatMap(({ replayed, used }) =>
					replayed.length === 0 && used
						? fail(
								"conflict",
								"That confirmation was already used for another change; confirm this one again.",
							)
						: Effect.succeed(replayed.map((row) => row.record_id)),
				),
			);

	const secretName = (params: Record<string, unknown>) =>
		typeof params.name === "string" && SECRET_NAME.test(params.name)
			? Effect.succeed(params.name)
			: fail(
					"invalid",
					"Secret names start with a letter or underscore and use letters, digits, '.', '_' or '-'.",
				);

	return {
		"capability.secret.set": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const name = yield* secretName(params);
				const card = asRecord(params.card);
				const value = typeof card.number === "string" ? card.number : params.value;
				if (typeof value !== "string" || value.length === 0)
					return yield* fail("invalid", "The secret value is empty.");
				const result = yield* broker("secrets.owner.set", {
					name,
					value,
					...(typeof params.origin === "string" ? { origin: params.origin } : {}),
					...(typeof params.username === "string" ? { username: params.username } : {}),
					...(typeof card.number === "string" ? { card } : {}),
				});
				return { handle: String(result.handle) };
			}),
		),
		"capability.secret.delete": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const name = yield* secretName(params);
				const result = yield* broker("secrets.owner.delete", { name });
				if (result.deleted !== true)
					return yield* fail("not_found", `No tool secret named ${name}.`);
				return {};
			}),
		),
		"capability.secret.list": ownerOnly(() =>
			Effect.gen(function* () {
				const servers = yield* readCapabilityRecords(store, "mcp_server");
				const { items } = yield* broker("secrets.owner.list");
				return {
					secrets: (Array.isArray(items) ? items : []).map((raw) => {
						const item = asRecord(raw);
						const name = String(item.name);
						return {
							name,
							setAt: Number(item.setAt),
							...(typeof item.origin === "string" ? { origin: item.origin } : {}),
							usedBy: servers
								.filter(
									(server) =>
										server.config_json.includes(name) ||
										server.config_json.includes(String(item.handle)),
								)
								.map((server) => server.name),
						};
					}),
				};
			}),
		),

		"capability.list": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.list", params);
				if (p.scopeRef !== undefined)
					return {
						configRevision: (yield* listItems({ type: "none" })).configRevision,
						items: [],
					};
				return yield* listItems({
					...(typeof p.type === "string" ? { type: p.type } : {}),
					...(typeof p.scope === "string" ? { scope: p.scope } : {}),
				});
			}),

		"capability.history": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.history", params);
				const limit = typeof p.limit === "number" ? p.limit : 50;
				const before =
					typeof p.cursor === "string" && /^\d+$/u.test(p.cursor)
						? Number(p.cursor)
						: Number.MAX_SAFE_INTEGER;
				const { rows, latest } = yield* store
					.read((tx) => ({
						rows: tx.all<HistoryRow>(
							"SELECT * FROM capability_history WHERE seq < ? AND (? IS NULL OR type = ?) ORDER BY seq DESC LIMIT ?",
							before,
							(p.type as string | undefined) ?? null,
							(p.type as string | undefined) ?? null,
							limit + 1,
						),
						latest: new Set(
							tx
								.all<{ seq: number }>(
									"SELECT MAX(seq) AS seq FROM capability_history GROUP BY type, name",
								)
								.map((row) => row.seq),
						),
					}))
					.pipe(Effect.mapError(mapStoreErr));
				const page = rows.slice(0, limit);
				return {
					changes: page.map((row) => ({
						name: row.name,
						scope: "owner",
						recordId: row.record_id,
						at: row.at_ms,
						type: row.type,
						action: row.action,
						author: JSON.parse(row.author_json),
						...(row.diff !== null ? { diff: row.diff } : {}),
						...(latest.has(row.seq) && row.undo_source !== null
							? { undo: { recordId: row.record_id, source: row.undo_source } }
							: {}),
					})),
					...(rows.length > limit ? { nextCursor: String(page.at(-1)?.seq ?? 0) } : {}),
				};
			}),

		"capability.tools": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.tools", params);
				const server = String(p.server);
				const { config } = yield* requireRecord("mcp_server", server);
				const approval = asRecord(asRecord(asRecord(config.entry).tools).approval);
				const { tools } = yield* broker("servers.owner.tools", { server });
				return {
					tools: (Array.isArray(tools) ? tools : []).map((raw) => {
						const tool = asRecord(raw);
						const name = String(tool.name);
						return {
							name,
							...(typeof tool.title === "string" ? { title: tool.title } : {}),
							summary: typeof tool.description === "string" ? tool.description : "",
							visibility: tool.modelVisible === true ? ["model"] : [],
							policy: String(
								Object.hasOwn(approval, name) ? approval[name] : (approval["*"] ?? "default"),
							),
							readOnly: tool.readOnly === true,
						};
					}),
				};
			}),

		"capability.server.probe": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.server.probe", params);
				const entry = asRecord(p.entry);
				if (!isEntry({ ...entry, name: "probe" }))
					return {
						ok: false,
						stage: "config",
						error: "This is not a runnable MCP server: stdio needs a command and http needs a URL.",
					};
				return yield* broker("servers.owner.probe", { entry });
			}),
		),

		"capability.server.save": ownerOnly((call) =>
			settle(
				Effect.gen(function* () {
					const p = yield* decodeSspParams("capability.server.save", call.params);
					const name = String(p.name);
					yield* ownerScopeOnly(p.scope as string | undefined, p.scopeRef);
					if (!SERVER_NAME.test(name))
						return yield* fail(
							"invalid",
							"Server names start with a letter or digit and use up to 64 letters, digits, '_' or '-'.",
						);
					const entry = yield* serverEntry(name, asRecord(p.entry));
					const current = yield* recordOf("mcp_server", name);
					const before = current ? parse(current.config_json) : null;
					const [recordId] = yield* commit(
						call,
						[
							{
								type: "mcp_server",
								name,
								action: current ? "update" : "install",
								config: {
									entry,
									...(typeof before?.group === "string" ? { group: before.group } : {}),
								},
								enabled:
									typeof entry.enabled === "boolean"
										? entry.enabled
										: (current?.enabled ?? 1) === 1,
								diff: changedFields(before ? asRecord(before.entry) : null, entry),
							},
						],
						String(p.gesture),
					);
					yield* syncServers.pipe(Effect.ignore);
					return { recordId: String(recordId) };
				}),
			),
		),

		"capability.item.mutate": ownerOnly((call) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.item.mutate", call.params);
				const name = String(p.name);
				const action = String(p.action);
				yield* ownerScopeOnly(p.scope as string, p.scopeRef);
				if (p.type === "website_operation")
					return yield* fail(
						"not_found",
						`No website operation named ${name} is installed for the owner on this host.`,
					);
				const type = p.type as "skill" | "mcp_server";
				const found = yield* recordOf(type, name);
				if (!found && type === "skill") {
					const bound = yield* listBoundSkills;
					if (bound.some((skill) => skill.name === name && skill.origin === "bundled"))
						return yield* fail(
							"invalid",
							`${name} ships with Hudson; bundled skills stay installed and cannot be disabled or removed.`,
						);
				}
				const { config } = yield* requireRecord(type, name);
				const change: Change = {
					type,
					name,
					action,
					config: action === "remove" ? null : config,
					enabled: action === "enable",
					diff: action === "remove" ? "removed" : action === "enable" ? "enabled" : "disabled",
				};
				const replayed = yield* preflight(call, String(p.gesture));
				if (replayed.length > 0) return { recordId: replayed[0] };
				if (type === "skill") yield* applySkill(change);
				const [recordId] = yield* commit(call, [change], String(p.gesture));
				if (type === "mcp_server") yield* syncServers.pipe(Effect.ignore);
				return { recordId: String(recordId) };
			}),
		),

		"capability.server.restart": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.server.restart", params);
				const server = String(p.server);
				const { row } = yield* requireRecord("mcp_server", server);
				if (row.enabled !== 1)
					return yield* fail("invalid", `${server} is disabled; enable it before restarting it.`);
				const restarted = yield* broker("servers.owner.restart", { server });
				return { state: String(restarted.state) };
			}),
		),

		"capability.server.undo": ownerOnly((call) =>
			settle(
				Effect.gen(function* () {
					const p = yield* decodeSspParams("capability.server.undo", call.params);
					yield* ownerScopeOnly(p.scope as string, p.scopeRef);
					const source = String(p.source);
					const recordId = source.startsWith(UNDO) ? source.slice(UNDO.length) : "";
					if (!RECORD_ID.test(recordId))
						return yield* fail(
							"invalid",
							"Pass the undo source from a capability.history change, such as hudson:capability-undo/ccr_….",
						);
					const change = yield* historyOf(recordId);
					if (!change) return yield* fail("not_found", `No change ${recordId} is recorded.`);
					if (change.type === "skill")
						return yield* fail(
							"invalid",
							"Skill changes are undone through capability.skill.install with the change's undo source.",
						);
					const [undone] = yield* commit(
						call,
						[yield* restoreChange(change, "undo")],
						String(p.gesture),
					);
					return { recordId: String(undone) };
				}),
			),
		),

		"capability.skill.install": ownerOnly((call) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.skill.install", call.params);
				yield* ownerScopeOnly(p.scope as string | undefined, p.scopeRef);
				const source = String(p.source);
				const gesture = typeof p.gesture === "string" ? p.gesture : undefined;
				const replayed = yield* preflight(call, gesture);
				let change: Change;
				if (replayed.length > 0) {
					const done = yield* historyOf(String(replayed[0]));
					if (!done) return yield* fail("not_found", "The replayed change is no longer held.");
					change = {
						type: "skill",
						name: done.name,
						action: done.action,
						config: parse(done.config_json),
						enabled: done.enabled === 1,
						diff: done.diff ?? "",
					};
				} else if (source.startsWith(SKILL_RECORD) || source.startsWith(SKILL_REMOVE)) {
					const restoring = source.startsWith(SKILL_RECORD);
					const recordId = restoring
						? source.slice(SKILL_RECORD.length)
						: source.slice(SKILL_REMOVE.length).split("/")[0];
					if (recordId === undefined || !RECORD_ID.test(recordId))
						return yield* fail("invalid", `${source} does not name a skill record.`);
					const named = yield* historyOf(recordId);
					if (named?.type !== "skill")
						return yield* fail("not_found", `No skill change ${recordId} is recorded.`);
					const latest = yield* store
						.read((tx) =>
							tx.get<HistoryRow>(
								"SELECT * FROM capability_history WHERE type = 'skill' AND name = ? ORDER BY seq DESC LIMIT 1",
								named.name,
							),
						)
						.pipe(Effect.mapError(mapStoreErr));
					if (!latest || latest.undo_source !== source)
						return yield* fail(
							"conflict",
							`A later change to ${named.name} replaced that one; undo the newest change first.`,
						);
					change = yield* restoreChange(latest, "undo");
					yield* applySkill(change);
				} else {
					const installed = yield* broker("skills.owner.install", { source });
					const name = String(installed.name);
					const current = yield* recordOf("skill", name);
					const config = {
						rev: String(installed.rev),
						source,
						origin: source.startsWith("/") ? "local" : "catalog",
						description: String(installed.description),
						diagnostics: Array.isArray(installed.diagnostics) ? installed.diagnostics : [],
					};
					change = {
						type: "skill",
						name,
						action: current ? "update" : "install",
						config,
						enabled: true,
						diff: changedFields(current ? parse(current.config_json) : null, config),
					};
					yield* applySkill(change);
				}
				const recordId = replayed[0] ?? (yield* commit(call, [change], gesture))[0] ?? "";
				const bound = yield* listBoundSkills;
				const row = yield* recordOf("skill", change.name);
				const history = new Map<string, HistoryRow>();
				const written = row ? yield* historyOf(row.record_id) : undefined;
				if (written) history.set(written.record_id, written);
				return {
					item: skillItem(
						bound.find((skill) => skill.name === change.name),
						row ??
							({
								type: "skill",
								name: change.name,
								record_id: recordId,
								enabled: 0,
								config_json: JSON.stringify(change.config ?? {}),
								updated_ms: 0,
							} satisfies RecordRow),
						history,
					),
				};
			}),
		),

		"capability.skill.find": ({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.skill.find", params);
				const query = String(p.query).trim().toLowerCase();
				const limit = typeof p.limit === "number" ? p.limit : 20;
				const listed = yield* broker("skills.owner.list", { query: String(p.query), limit });
				const bound = (Array.isArray(listed.skills) ? listed.skills : []) as BoundSkill[];
				const names = new Set(bound.map((skill) => skill.name));
				const catalog = (Array.isArray(listed.catalog) ? listed.catalog : []).map((raw) => {
					const row = asRecord(raw);
					return {
						name: String(row.name),
						source: String(row.source),
						description: String(row.description),
						...(typeof row.installs === "number" ? { installs: row.installs } : {}),
						installed: names.has(String(row.name)),
					};
				});
				const local = bound
					.filter(
						(skill) =>
							!query ||
							skill.name.toLowerCase().includes(query) ||
							skill.description.toLowerCase().includes(query),
					)
					.filter((skill) => !catalog.some((row) => row.name === skill.name))
					.map((skill) => ({
						name: skill.name,
						source: skill.source ?? skill.origin,
						description: skill.description,
						installed: true,
					}));
				return { results: [...catalog, ...local].slice(0, limit) };
			}),

		"capability.auth.begin": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.auth.begin", params);
				const server = String(p.server);
				const { config } = yield* requireRecord("mcp_server", server);
				const entry = asRecord(config.entry);
				const auth = asRecord(entry.auth);
				const transport = asRecord(entry.transport);
				if (auth.mode !== "oauth" || transport.type !== "http")
					return yield* fail("invalid", `${server} does not sign in with OAuth over HTTP.`);
				if (typeof config.group === "string")
					return yield* fail(
						"invalid",
						`${server} signs in through the OAuth group ${config.group}; use capability.oauthGroup.auth.begin.`,
					);
				const url = new URL(String(transport.url));
				return yield* broker("servers.owner.authBegin", {
					grant: server,
					issuer: url.origin,
					resource: url.toString(),
					scopes: Array.isArray(p.scopes)
						? p.scopes
						: Array.isArray(auth.scopes)
							? auth.scopes
							: [],
					...(typeof auth.clientId === "string" ? { clientId: auth.clientId } : {}),
				});
			}),
		),
		"capability.auth.status": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.auth.status", params);
				const status = yield* broker("servers.owner.authStatus", { flowId: p.flowId });
				return {
					state: String(status.state),
					...(typeof status.error === "string" ? { error: status.error } : {}),
				};
			}),
		),
		"capability.auth.cancel": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.auth.cancel", params);
				yield* broker("servers.owner.authCancel", { flowId: p.flowId });
				return {};
			}),
		),
		"capability.auth.signOut": ownerOnly(({ params }) =>
			settle(
				Effect.gen(function* () {
					const p = yield* decodeSspParams("capability.auth.signOut", params);
					const server = String(p.server);
					const { config } = yield* requireRecord("mcp_server", server);
					const grant = grantOf(server, config);
					const { revoked } = yield* broker("servers.owner.signOut", { grant });
					return { revoked: revoked === true ? grant : "" };
				}),
			),
		),

		"capability.oauthGroup.save": ownerOnly((call) =>
			settle(
				Effect.gen(function* () {
					const p = yield* decodeSspParams("capability.oauthGroup.save", call.params);
					const name = String(p.name);
					const group = asRecord(p.group);
					const members = (Array.isArray(group.members) ? group.members : []).map(asRecord);
					const current = yield* recordOf("oauth_grant_group", name);
					const changes: Change[] = [
						{
							type: "oauth_grant_group",
							name,
							action: current ? "update" : "install",
							config: group,
							enabled: true,
							diff: changedFields(current ? parse(current.config_json) : null, group),
						},
					];
					for (const member of members) {
						const server = String(member.server);
						if (!SERVER_NAME.test(server))
							return yield* fail("invalid", `${server} is not a valid server name.`);
						const entry = yield* serverEntry(server, {
							transport: {
								type: "http",
								url: member.url,
								...(member.headers !== undefined ? { headers: member.headers } : {}),
							},
							auth: { mode: "oauth", scopes: member.scopes, clientId: group.clientId },
						});
						const existing = yield* recordOf("mcp_server", server);
						const before = existing ? parse(existing.config_json) : null;
						changes.push({
							type: "mcp_server",
							name: server,
							action: existing ? "update" : "install",
							config: { entry, group: name },
							enabled: existing ? existing.enabled === 1 : true,
							diff: changedFields(before ? asRecord(before.entry) : null, entry),
						});
					}
					const [recordId, ...memberRecordIds] = yield* commit(call, changes, String(p.gesture));
					return { recordId: String(recordId), memberRecordIds };
				}),
			),
		),
		"capability.oauthGroup.remove": ownerOnly((call) =>
			settle(
				Effect.gen(function* () {
					const p = yield* decodeSspParams("capability.oauthGroup.remove", call.params);
					const name = String(p.name);
					yield* requireRecord("oauth_grant_group", name);
					const members =
						p.removeMembers === true
							? (yield* readCapabilityRecords(store, "mcp_server")).filter(
									(row) => asRecord(parse(row.config_json)).group === name,
								)
							: [];
					const [recordId, ...removedMemberRecordIds] = yield* commit(
						call,
						[
							{
								type: "oauth_grant_group",
								name,
								action: "remove",
								config: null,
								enabled: false,
								diff: "removed",
							},
							...members.map(
								(row): Change => ({
									type: "mcp_server",
									name: row.name,
									action: "remove",
									config: null,
									enabled: false,
									diff: "removed",
								}),
							),
						],
						String(p.gesture),
					);
					yield* broker("servers.owner.signOut", { grant: `group:${name}` });
					return { recordId: String(recordId), removedMemberRecordIds };
				}),
			),
		),
		"capability.oauthGroup.auth.begin": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const p = yield* decodeSspParams("capability.oauthGroup.auth.begin", params);
				const name = String(p.group);
				const { config } = yield* requireRecord("oauth_grant_group", name);
				const members = (Array.isArray(config.members) ? config.members : []).map(asRecord);
				const scopes = Array.isArray(p.scopes)
					? p.scopes
					: [
							...new Set(
								members.flatMap((member) => (Array.isArray(member.scopes) ? member.scopes : [])),
							),
						];
				return yield* broker("servers.owner.authBegin", {
					grant: `group:${name}`,
					issuer: String(config.issuer),
					resource: String(config.issuer),
					scopes,
					clientId: String(config.clientId),
					secretName: String(config.secretHandle).slice("secret:".length),
				});
			}),
		),
		"capability.oauthGroup.auth.signOut": ownerOnly(({ params }) =>
			settle(
				Effect.gen(function* () {
					const p = yield* decodeSspParams("capability.oauthGroup.auth.signOut", params);
					const name = String(p.group);
					yield* requireRecord("oauth_grant_group", name);
					const grant = `group:${name}`;
					const { revoked } = yield* broker("servers.owner.signOut", { grant });
					return { revoked: revoked === true ? grant : "" };
				}),
			),
		),
	};
};

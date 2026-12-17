import type { BpCapabilityCard, BpMcpServerEntry } from "@hudson/protocol/bp";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { toolSummary } from "@hudson/shared/discovery";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import { type BrokerFault, brokerPreEffectFault, makeRecordId } from "../errors.ts";
import type { makeOAuthOps } from "./oauth.ts";
import type { makeSdkTransportFactory } from "./sdk-transport.ts";
import { verifySignedStdioInstall } from "./stdio.ts";
import {
	isMcpToolAllowedForModel,
	type McpManagerService,
	type McpManagerState,
	type McpServerTransportPort,
	mcpToolPolicyRefusal,
	type RegisteredMcpServer,
} from "./types.ts";

export function makeServerOps(
	state: McpManagerState,
	deps: {
		readonly createSdkMcpTransport: ReturnType<typeof makeSdkTransportFactory>;
		readonly beginOAuthPkce: ReturnType<typeof makeOAuthOps>["beginOAuthPkce"];
	},
) {
	const visibleTools = (registration: RegisteredMcpServer, tools = registration.tools) => {
		return tools.filter(
			(tool) =>
				!mcpToolPolicyRefusal(registration.entry, tool.name) && isMcpToolAllowedForModel(tool),
		);
	};
	const accountState = (reg: RegisteredMcpServer) =>
		reg.transport.authState?.() ?? (reg.entry.auth?.mode === "oauth" ? "signed_out" : "none");
	const syncServerCatalogue = (
		reg: RegisteredMcpServer,
		listed?: RegisteredMcpServer["tools"],
	): Effect.Effect<{ readonly catalogueRev: string; readonly count: number }, BrokerFault> =>
		Effect.gen(function* () {
			const tools = listed ?? (yield* reg.transport.listTools());
			const cards: BpCapabilityCard[] = [];
			for (const tool of visibleTools(reg, tools)) {
				cards.push({
					id: `mcp:${reg.name}/${tool.name}`,
					kind: "tool",
					name: `${reg.name}__${tool.name}`.replace(/[^A-Za-z0-9_.:-]/gu, "_"),
					namespace: reg.name,
					summary: toolSummary(tool.description ?? tool.name),
					...(tool.description !== undefined ? { description: tool.description } : {}),
					tags: ["mcp", reg.name],
					...(tool.inputSchema !== undefined
						? {
								definition: tool.inputSchema as Record<string, never>,
								definitionDigest: sha256Hex(canonicalJson(tool.inputSchema)),
							}
						: {}),
					source: { kind: "mcp", id: reg.sourceId, revision: reg.revision },
					origin: "owner",
					effect: {},
					replay: "read",
					availability: reg.suspended ? "unavailable" : "available",
					exposure: reg.entry.exposure === "always" ? "resident" : "deferred",
					sortKey: `mcp:${reg.name}:${tool.name}`,
				});
			}
			const replaced = yield* state.catalogue.replaceSource(
				reg.sourceId,
				"mcp",
				cards,
				reg.scope === "thread" && reg.ownerThreadId !== undefined
					? { scope: reg.scope, ownerThreadId: reg.ownerThreadId }
					: undefined,
			);
			reg.tools = tools;
			reg.revision = replaced.catalogueRev;
			return replaced;
		});

	const initInitialServers = (): Effect.Effect<void, BrokerFault> =>
		Effect.gen(function* () {
			for (const init of state.options.initialServers ?? []) {
				const now = yield* Clock.currentTimeMillis;
				const reg: RegisteredMcpServer = {
					name: init.name,
					sourceId: init.transport.sourceId,
					entry: init.entry,
					transport: init.transport,
					scope: init.scope ?? "account",
					...(init.ownerThreadId !== undefined ? { ownerThreadId: init.ownerThreadId } : {}),
					tools: [],
					revision: "rev_1",
					lastUsedAt: now,
					crashes: [],
					suspended: false,
				};
				yield* Ref.update(state.serversRef, (m) => {
					const next = new Map(m);
					next.set(init.name, reg);
					return next;
				});
				yield* syncServerCatalogue(reg);
			}
		});

	const isServerAccessible = (reg: RegisteredMcpServer, callerThreadId?: string): boolean => {
		if (callerThreadId === undefined) return true;
		return (
			reg.ownerThreadId === callerThreadId || reg.scope === "account" || reg.scope === "shared"
		);
	};

	const requireServer = (
		name: string,
		callerThreadId?: string,
	): Effect.Effect<RegisteredMcpServer, BrokerFault> =>
		Effect.gen(function* () {
			const reg = (yield* Ref.get(state.serversRef)).get(name);
			if (!reg) {
				return yield* Effect.fail(brokerPreEffectFault("not_found", { server: name }));
			}
			if (!isServerAccessible(reg, callerThreadId)) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ server: name, reason: "server_owned_by_another_thread" },
						`MCP server '${name}' is owned by another thread`,
					),
				);
			}
			if (reg.suspended) {
				return yield* Effect.fail(
					brokerPreEffectFault("unavailable", { server: name, reason: "server_suspended" }),
				);
			}
			reg.lastUsedAt = yield* Clock.currentTimeMillis;
			return reg;
		});

	const addServer: McpManagerService["addServer"] = (
		params,
		transport,
		runnerInstanceId,
		principal = "runner",
	) =>
		Effect.gen(function* () {
			if ("service" in params.entry && typeof params.entry.service === "string") {
				const name = params.entry.service;
				const existing = yield* requireServer(name, params.threadId).pipe(
					Effect.mapError((fault) =>
						fault.code === "not_found"
							? brokerPreEffectFault(
									"not_found",
									{ server: name },
									`Service '${name}' is not connected. Add an HTTP entry or connect it in Settings.`,
								)
							: fault,
					),
				);
				return {
					server: name,
					tools: visibleTools(existing).map((tool) => tool.name),
					state:
						accountState(existing) === "signed_out"
							? ("auth_required" as const)
							: ("ready" as const),
				};
			}
			const entry = params.entry as BpMcpServerEntry;
			const name = entry.name ?? makeRecordId("mcp", params.callId);

			if (entry.transport.type === "codex" && principal !== "host")
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ server: name },
						"Only the owner can link a Codex profile server.",
					),
				);
			if (entry.transport.type === "stdio" && principal !== "host") {
				// invariant(03-host-broker §160): refuse unsigned runner stdio MCP spawns before allocating or connecting
				const signedOk = verifySignedStdioInstall(
					state.options.serverInstallKey,
					name,
					entry,
					params.scope,
					params,
				);
				if (!signedOk) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ server: name, reason: "unsigned_stdio_config" },
							`Runner principal cannot add unsigned stdio MCP server '${name}'`,
						),
					);
				}
			}

			// invariant(03-host-broker §160): atomically reserve server name in pendingAdds before awaiting connect
			const reserved = yield* Ref.modify(state.serversRef, (m) => {
				if (m.has(name) || state.pendingAdds.has(name)) {
					return [false, m] as const;
				}
				state.pendingAdds.add(name);
				return [true, m] as const;
			});
			if (!reserved) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"conflict",
						{ server: name, reason: "server_already_registered" },
						`MCP server '${name}' is already registered`,
					),
				);
			}

			let createdTransport: McpServerTransportPort | undefined;
			let registeredEntry: RegisteredMcpServer | undefined;

			return yield* Effect.gen(function* () {
				const sourceId = `mcp/${name}`;
				const resolvedTransport: McpServerTransportPort =
					transport ?? (yield* deps.createSdkMcpTransport(name, sourceId, entry));
				if (!transport) {
					createdTransport = resolvedTransport;
				}
				const now = yield* Clock.currentTimeMillis;
				const effectiveScope: RegisteredMcpServer["scope"] =
					principal === "host" && (params.scope === "owner" || entry.share === "host")
						? "account"
						: params.scope;
				const reg: RegisteredMcpServer = {
					name,
					sourceId,
					entry,
					transport: resolvedTransport,
					scope: effectiveScope,
					ownerThreadId: params.threadId,
					...(runnerInstanceId !== undefined ? { ownerRunnerId: runnerInstanceId } : {}),
					tools: [],
					revision: "rev_1",
					lastUsedAt: now,
					crashes: [],
					suspended: false,
				};
				registeredEntry = reg;
				yield* Ref.update(state.serversRef, (m) => {
					const next = new Map(m);
					next.set(name, reg);
					return next;
				});
				yield* syncServerCatalogue(reg);
				const tools = visibleTools(reg);
				return {
					server: name,
					recordId: makeRecordId("srv", params.threadId, params.callId, name),
					tools: tools.map((t) => t.name),
					state:
						accountState(reg) === "signed_out" ? ("auth_required" as const) : ("ready" as const),
				};
			}).pipe(
				Effect.onExit((exit) =>
					Effect.gen(function* () {
						state.pendingAdds.delete(name);
						if (Exit.isFailure(exit)) {
							if (registeredEntry) {
								yield* Ref.update(state.serversRef, (m) => {
									if (m.get(name) !== registeredEntry) return m;
									const next = new Map(m);
									next.delete(name);
									return next;
								});
							}
							if (createdTransport?.close) {
								yield* createdTransport.close().pipe(Effect.ignore);
							}
						}
					}),
				),
			);
		});

	const removeServer: McpManagerService["removeServer"] = (params, principal = "runner") =>
		Effect.gen(function* () {
			const existing = (yield* Ref.get(state.serversRef)).get(params.server);
			if (existing) {
				const canRemove =
					principal === "host" ||
					(existing.ownerThreadId !== undefined && existing.ownerThreadId === params.threadId);
				if (!canRemove) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ server: params.server, reason: "server_owned_by_another_thread" },
							`Cannot remove MCP server '${params.server}' owned by another principal`,
						),
					);
				}
				yield* existing.transport.close ? existing.transport.close() : Effect.void;
				yield* state.catalogue.removeSource(existing.sourceId);
				yield* Ref.update(state.serversRef, (m) => {
					const next = new Map(m);
					next.delete(params.server);
					return next;
				});
			}
			return {
				removed: existing !== undefined,
				...(existing
					? { recordId: makeRecordId("srvrm", params.threadId, params.callId, params.server) }
					: {}),
			};
		});

	const authServer: McpManagerService["authServer"] = (params) =>
		Effect.gen(function* () {
			const reg = yield* requireServer(params.server, params.threadId);
			const auth = accountState(reg);
			if (auth === "signed_in") return { state: "signed_in" as const };
			if (auth === "none") return { state: "not_required" as const };
			if (reg.entry.transport.type !== "http" || reg.transport.authState)
				return {
					state: "owner_needed" as const,
					reason:
						reg.entry.transport.type === "codex"
							? "Sign in through the linked Codex profile."
							: "Reconnect the server in Settings.",
				};
			const issuer = new URL(reg.entry.transport.url).origin;
			const grant = state.ledger.db
				.query<
					{ revoked_at: number | null; access_token_sealed: Uint8Array | null },
					[string, string]
				>(
					"SELECT revoked_at, access_token_sealed FROM broker_oauth_grant WHERE server = ? AND issuer = ? LIMIT 1",
				)
				.get(params.server, issuer);
			if (grant && grant.revoked_at === null && grant.access_token_sealed !== null) {
				return { state: "signed_in" as const };
			}
			const pkce = yield* deps.beginOAuthPkce({
				server: reg.name,
				issuer,
				resource: reg.entry.transport.url,
				scopes: reg.entry.auth?.scopes ?? ["openid"],
				protocolMode: reg.transport.protocolMode,
				...(reg.transport.negotiatedDiscoveryTtlMs !== undefined
					? { negotiatedTtlMs: reg.transport.negotiatedDiscoveryTtlMs }
					: {}),
			});
			return { state: "opened" as const, url: pkce.authorizationUrl };
		});

	const notifyToolsListChanged: McpManagerService["notifyToolsListChanged"] = (server) =>
		Effect.gen(function* () {
			const reg = yield* requireServer(server);
			return yield* syncServerCatalogue(reg);
		});

	return {
		syncServerCatalogue,
		initInitialServers,
		isServerAccessible,
		requireServer,
		addServer,
		removeServer,
		authServer,
		notifyToolsListChanged,
	};
}

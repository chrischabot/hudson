import { isDeepStrictEqual } from "node:util";
import type { BpMcpServerEntry, BpOwnerServersListResult } from "@hudson/protocol/bp";
import { canonicalJson } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { brokerFault, brokerPreEffectFault } from "../errors.ts";
import { openCustodyBytes } from "../secrets.ts";
import type { makeSdkTransportFactory } from "./sdk-transport.ts";
import type { makeServerOps } from "./servers.ts";
import {
	isMcpToolAllowedForModel,
	type McpCoverageObservation,
	type McpManagerService,
	type McpManagerState,
	mcpToolPolicyRefusal,
	type RegisteredMcpServer,
} from "./types.ts";

const declarationsByName = (tools: RegisteredMcpServer["tools"]) =>
	tools.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

export function makeOwnerServerOps(
	state: McpManagerState,
	deps: {
		readonly createSdkMcpTransport: ReturnType<typeof makeSdkTransportFactory>;
		readonly addServer: ReturnType<typeof makeServerOps>["addServer"];
		readonly removeServer: ReturnType<typeof makeServerOps>["removeServer"];
		readonly syncServerCatalogue: ReturnType<typeof makeServerOps>["syncServerCatalogue"];
	},
) {
	return Effect.gen(function* () {
		const ownerApplied = new Map<string, { readonly digest: string; readonly at: number }>();
		const ownerFailed = new Map<
			string,
			{ readonly digest: string; readonly reason: string; readonly retryAt: number }
		>();
		const ownerLock = yield* Semaphore.make(1);
		const ownerConfig = () => state.options.ownerServers?.().servers ?? new Map();

		const grantRows = (grant: string) =>
			state.ledger.db
				.query<
					{
						issuer: string;
						resource: string;
						state_nonce: string | null;
						access_token_sealed: Uint8Array | null;
						revoked_at: number | null;
						scopes_json: string;
					},
					[string]
				>(
					"SELECT issuer, resource, state_nonce, access_token_sealed, revoked_at, scopes_json FROM broker_oauth_grant WHERE server = ? ORDER BY updated_at DESC",
				)
				.all(grant);

		const grantAuth = (
			entry: BpMcpServerEntry,
			grant: string,
		): (typeof BpOwnerServersListResult.Type)["servers"][number]["auth"] => {
			if (entry.auth?.mode !== "oauth") return { state: "none" };
			const rows = grantRows(grant).filter((row) => row.revoked_at === null);
			const live = rows.find((row) => row.access_token_sealed !== null);
			if (live) {
				const scopes = Schema.decodeUnknownOption(
					Schema.fromJsonString(Schema.Array(Schema.String)),
				)(live.scopes_json);
				return { state: "signed_in", ...(scopes._tag === "Some" ? { scopes: scopes.value } : {}) };
			}
			return { state: rows.some((row) => row.state_nonce !== null) ? "pending" : "signed_out" };
		};

		const grantBearer = (grant: string) =>
			Effect.gen(function* () {
				const row = grantRows(grant).find(
					(candidate) => candidate.revoked_at === null && candidate.access_token_sealed !== null,
				);
				const sealed = row?.access_token_sealed;
				if (!row || !sealed) return undefined;
				const bytes = yield* Effect.tryPromise({
					try: () =>
						openCustodyBytes(
							state.options.masterKey,
							`oauth:${grant}:${row.issuer}:${row.resource}:access`,
							sealed,
						),
					catch: (cause) =>
						brokerFault("internal", { reason: "oauth_grant_unreadable" }, { cause }),
				});
				const token = new TextDecoder().decode(bytes);
				bytes.fill(0);
				return token;
			});

		const syncOwnerUnlocked = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const desired = ownerConfig();
			const digests = new Map(
				[...desired].map(([name, want]) => [
					name,
					canonicalJson([
						want.entry,
						want.grant ?? name,
						grantAuth(want.entry, want.grant ?? name).state,
					]),
				]),
			);
			const registry = yield* Ref.get(state.serversRef);
			for (const [name, applied] of ownerApplied) {
				if (registry.has(name) && digests.get(name) === applied.digest) continue;
				if (registry.has(name))
					yield* deps
						.removeServer({ threadId: "host", callId: `owner-sync:${now}`, server: name }, "host")
						.pipe(Effect.ignore);
				ownerApplied.delete(name);
			}
			for (const name of ownerFailed.keys()) if (!desired.has(name)) ownerFailed.delete(name);
			yield* Effect.forEach(
				[...desired],
				([name, want]) =>
					Effect.gen(function* () {
						const digest = digests.get(name) ?? "";
						const failed = ownerFailed.get(name);
						if (ownerApplied.has(name) || (failed?.digest === digest && now < failed.retryAt))
							return;
						const added = yield* Effect.gen(function* () {
							const bearer =
								want.entry.auth?.mode === "oauth"
									? yield* grantBearer(want.grant ?? name)
									: undefined;
							const transport = yield* deps.createSdkMcpTransport(
								name,
								`mcp/${name}`,
								want.entry,
								bearer,
							);
							return yield* deps
								.addServer(
									{
										threadId: "host",
										callId: `owner-sync:${now}`,
										entry: { ...want.entry, name },
										scope: "owner",
									},
									transport,
									undefined,
									"host",
								)
								.pipe(Effect.tapError(() => transport.close?.() ?? Effect.void));
						}).pipe(Effect.result);
						if (added._tag === "Success") {
							ownerApplied.set(name, { digest, at: yield* Clock.currentTimeMillis });
							ownerFailed.delete(name);
							yield* state.reportCoverage("mcp.silent", name, true, now);
							if (want.entry.auth?.mode === "oauth") {
								yield* state.reportCoverage("connector.refresh_failed", name, true, now);
							}
						} else {
							if (!(yield* Ref.get(state.serversRef)).has(name))
								yield* state.catalogue.removeSource(`mcp/${name}`).pipe(Effect.ignore);
							ownerFailed.set(name, {
								digest,
								reason: added.failure.message,
								retryAt: (yield* Clock.currentTimeMillis) + state.ownerSyncRetryMs,
							});
							const kind: McpCoverageObservation["kind"] =
								added.failure.code === "not_authenticated" ||
								added.failure.detail?.reason === "oauth_grant_unreadable"
									? "connector.refresh_failed"
									: "mcp.silent";
							yield* state.reportCoverage(kind, name, false, now);
						}
					}),
				{ concurrency: 8, discard: true },
			);
			const current = yield* Ref.get(state.serversRef);
			return {
				servers: [...desired].map(([name, want]) => {
					const auth = grantAuth(want.entry, want.grant ?? name);
					const reg = current.get(name);
					const applied = ownerApplied.get(name);
					if (reg && applied)
						return {
							name,
							state: reg.suspended ? ("suspended" as const) : ("ready" as const),
							...(reg.suspended
								? { reason: "The server crashed repeatedly and was suspended; restart it." }
								: {}),
							toolCount: reg.tools.length,
							lastHandshakeAt: applied.at,
							auth: reg.transport.authState ? { state: reg.transport.authState() } : auth,
						};
					return {
						name,
						state:
							want.entry.auth?.mode === "oauth" && auth.state !== "signed_in"
								? ("auth_required" as const)
								: ("failed" as const),
						reason: ownerFailed.get(name)?.reason ?? "The server has not connected yet.",
						toolCount: 0,
						auth,
					};
				}),
			};
		});

		const syncOwnerServers: McpManagerService["syncOwnerServers"] = () =>
			ownerLock.withPermit(syncOwnerUnlocked);

		const refresh = (reg: RegisteredMcpServer, tools: RegisteredMcpServer["tools"]) =>
			reg.tools === tools
				? Effect.void
				: ownerLock.withPermit(
						Effect.gen(function* () {
							if ((yield* Ref.get(state.serversRef)).get(reg.name) !== reg) return;

							if (isDeepStrictEqual(declarationsByName(reg.tools), declarationsByName(tools))) {
								reg.tools = tools;
								return;
							}
							yield* deps.syncServerCatalogue(reg, tools);
						}),
					);

		const checkOwnerServersHealth: McpManagerService["checkOwnerServersHealth"] = () =>
			Effect.gen(function* () {
				const snapshot = yield* ownerLock.withPermit(
					Effect.gen(function* () {
						const registry = yield* Ref.get(state.serversRef);
						return [...ownerApplied].flatMap(([name, applied]) => {
							const reg = registry.get(name);
							return reg ? [{ name, applied, reg }] : [];
						});
					}),
				);
				for (const { name, applied, reg } of snapshot) {
					const probed = yield* reg.transport.listTools().pipe(
						Effect.tap((tools) => refresh(reg, tools)),
						Effect.timeoutOption(Duration.millis(state.healthProbeTimeoutMs)),
						Effect.result,
					);
					const now = yield* Clock.currentTimeMillis;
					if (probed._tag === "Success" && Option.isSome(probed.success)) {
						yield* state.reportCoverage("mcp.silent", name, true, now);
					} else {
						yield* state.reportCoverage("mcp.silent", name, false, now);
						yield* ownerLock.withPermit(
							Effect.gen(function* () {
								if (ownerApplied.get(name)?.digest !== applied.digest) return;
								yield* deps
									.removeServer(
										{ threadId: "host", callId: `owner-health:${now}:${name}`, server: name },
										"host",
									)
									.pipe(Effect.timeoutOption(Duration.millis(1_000)), Effect.ignore);
								ownerApplied.delete(name);
								ownerFailed.set(name, {
									digest: applied.digest,
									reason:
										probed._tag === "Failure"
											? probed.failure.message
											: `MCP server '${name}' stopped answering health probes.`,
									retryAt: now + state.ownerSyncRetryMs,
								});
							}),
						);
					}
				}
			});

		const restartOwnerServer: McpManagerService["restartOwnerServer"] = (server) =>
			ownerLock.withPermit(
				Effect.gen(function* () {
					if (!ownerConfig().has(server))
						return yield* Effect.fail(
							brokerPreEffectFault(
								"not_found",
								{ server },
								`No enabled owner MCP server is named '${server}'.`,
							),
						);
					if ((yield* Ref.get(state.serversRef)).has(server))
						yield* deps.removeServer(
							{ threadId: "host", callId: `owner-restart:${server}`, server },
							"host",
						);
					ownerApplied.delete(server);
					ownerFailed.delete(server);
					const { servers } = yield* syncOwnerUnlocked;
					const status = servers.find((candidate) => candidate.name === server);
					return {
						state: status?.state ?? "failed",
						...(status?.reason !== undefined ? { reason: status.reason } : {}),
					};
				}),
			);

		const ownerServerTools: McpManagerService["ownerServerTools"] = (server) =>
			Effect.gen(function* () {
				if (!ownerApplied.has(server) && ownerConfig().has(server)) yield* syncOwnerServers();
				const reg = (yield* Ref.get(state.serversRef)).get(server);
				if (!reg || !ownerApplied.has(server))
					return yield* Effect.fail(
						brokerPreEffectFault(
							"not_found",
							{ server },
							`The owner MCP server '${server}' is not connected.`,
						),
					);
				const tools = yield* reg.transport.listTools();
				yield* refresh(reg, tools);
				return {
					tools: tools.map((tool) => ({
						name: tool.name,
						...(tool.title !== undefined ? { title: tool.title } : {}),
						...(tool.description !== undefined ? { description: tool.description } : {}),
						readOnly: tool.readOnly ?? false,
						modelVisible:
							!mcpToolPolicyRefusal(reg.entry, tool.name) && isMcpToolAllowedForModel(tool),
					})),
				};
			});

		const probeServer: McpManagerService["probeServer"] = (entry) =>
			Effect.gen(function* () {
				const name = `probe-${hexEncode(randomBytes(6))}`;
				const connected = yield* deps
					.createSdkMcpTransport(name, `probe/${name}`, entry)
					.pipe(Effect.result);
				if (connected._tag === "Failure")
					return { ok: false as const, stage: "connect", error: connected.failure.message };
				const transport = connected.success;
				const listed = yield* transport
					.listTools()
					.pipe(Effect.result, Effect.ensuring(transport.close?.() ?? Effect.void));
				if (listed._tag === "Failure")
					return { ok: false as const, stage: "list_tools", error: listed.failure.message };
				return {
					ok: true as const,
					era: transport.protocolMode,
					toolCount: listed.success.length,
					...(transport.instructions !== undefined ? { instructions: transport.instructions } : {}),
				};
			});

		return {
			syncOwnerServers,
			checkOwnerServersHealth,
			restartOwnerServer,
			ownerServerTools,
			probeServer,
		};
	});
}

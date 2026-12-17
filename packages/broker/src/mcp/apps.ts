import { Buffer } from "node:buffer";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { type BrokerFault, brokerFault, brokerPreEffectFault } from "../errors.ts";
import type { makeServerOps } from "./servers.ts";
import {
	isMcpToolVisibleTo,
	MCP_APP_BUDGET_MS,
	MCP_APP_MAX_MESSAGE_BYTES,
	MCP_APP_MAX_TOOLS,
	type McpManagerService,
	type McpManagerState,
	mcpToolPolicyRefusal,
} from "./types.ts";

export function makeAppOps(
	state: McpManagerState,
	deps: Pick<ReturnType<typeof makeServerOps>, "requireServer">,
) {
	const appRequest: McpManagerService["appRequest"] = (params) =>
		Effect.gen(function* () {
			if (!params.params || typeof params.params !== "object" || Array.isArray(params.params)) {
				return yield* Effect.fail(brokerPreEffectFault("invalid", { path: "params" }));
			}
			const envelope = params.params as Record<string, unknown>;
			const binding =
				envelope.binding && typeof envelope.binding === "object" && !Array.isArray(envelope.binding)
					? (envelope.binding as Record<string, unknown>)
					: undefined;
			const request =
				envelope.request && typeof envelope.request === "object" && !Array.isArray(envelope.request)
					? (envelope.request as Record<string, unknown>)
					: undefined;
			if (
				!binding ||
				!request ||
				binding.appInstanceId !== params.appInstanceId ||
				typeof binding.sourceId !== "string" ||
				typeof binding.brokerCallId !== "string" ||
				typeof binding.server !== "string" ||
				typeof binding.resourceUri !== "string"
			) {
				return yield* Effect.fail(
					brokerPreEffectFault("not_in_view", { reason: "invalid_app_binding" }),
				);
			}

			if (Buffer.byteLength(JSON.stringify(request), "utf8") > MCP_APP_MAX_MESSAGE_BYTES) {
				return yield* Effect.fail(brokerPreEffectFault("too_large", { limit: "app_message" }));
			}

			const reg = yield* deps.requireServer(binding.server, params.threadId);
			if (
				reg.sourceId !== binding.sourceId ||
				(typeof binding.sourceRevision === "string" && reg.revision !== binding.sourceRevision)
			) {
				return yield* Effect.fail(
					brokerPreEffectFault("not_in_view", { reason: "revision_mismatch" }),
				);
			}

			const originRow = state.ledger.db
				.query<{ outcome_json: string | null }, [string, string]>(
					`SELECT outcome_json FROM broker_request
					WHERE thread_id = ? AND call_id = ? AND method = 'mcp.call' AND state = 'completed'`,
				)
				.get(params.threadId, binding.brokerCallId);
			if (!originRow?.outcome_json) {
				return yield* Effect.fail(
					brokerPreEffectFault("not_in_view", { reason: "missing_origin_call" }),
				);
			}
			const originOutcome = JSON.parse(originRow.outcome_json) as {
				details?: Record<string, unknown>;
			};
			const originDetails = originOutcome.details;
			if (
				!originDetails ||
				originDetails.appInstanceId !== params.appInstanceId ||
				originDetails.sourceId !== binding.sourceId ||
				originDetails.resourceUri !== binding.resourceUri ||
				originDetails.server !== binding.server
			) {
				return yield* Effect.fail(
					brokerPreEffectFault("not_in_view", { reason: "binding_mismatch" }),
				);
			}
			if (request.server !== undefined && request.server !== binding.server) {
				return yield* Effect.fail(
					brokerPreEffectFault("denied", {
						rule: "An app can call only the server that supplied its view.",
					}),
				);
			}

			const runBounded = <A>(
				effect: Effect.Effect<A, BrokerFault>,
			): Effect.Effect<A, BrokerFault> =>
				effect.pipe(
					Effect.timeoutOption(Duration.millis(MCP_APP_BUDGET_MS)),
					Effect.flatMap((opt) =>
						opt._tag === "Some"
							? Effect.succeed(opt.value)
							: Effect.fail(
									brokerFault(
										"timeout",
										{ limit: "app_30s_budget" },
										{
											message: "The MCP App call exceeded its 30 second limit.",
										},
									),
								),
					),
				);

			const rawResult = yield* runBounded(
				Effect.gen(function* () {
					if (params.method === "tools/call") {
						const tools = yield* reg.transport.listTools();
						const appVisible = tools.filter(
							(t) => isMcpToolVisibleTo(t._meta, "app") && !mcpToolPolicyRefusal(reg.entry, t.name),
						);
						if (appVisible.length > MCP_APP_MAX_TOOLS) {
							return yield* Effect.fail(brokerPreEffectFault("too_large", { limit: "app_tools" }));
						}
						if (typeof request.name !== "string") {
							return yield* Effect.fail(brokerPreEffectFault("invalid", { path: "request.name" }));
						}
						const target = tools.find((t) => t.name === request.name);
						if (!target) {
							return yield* Effect.fail(brokerPreEffectFault("not_found", { tool: request.name }));
						}
						if (!isMcpToolVisibleTo(target._meta, "app")) {
							return yield* Effect.fail(
								brokerPreEffectFault("denied", {
									rule: "An app can call only tools exposed to this view.",
								}),
							);
						}
						const refusal = mcpToolPolicyRefusal(reg.entry, target.name);
						if (refusal) {
							return yield* Effect.fail(
								brokerPreEffectFault("denied", {
									server: reg.name,
									tool: target.name,
									reason: refusal,
								}),
							);
						}
						const normalizedCardName = `${reg.name}__${target.name}`.replace(
							/[^A-Za-z0-9_.:-]/gu,
							"_",
						);
						const appViewRefusal = yield* state.catalogue.evaluateViewAccess({
							threadId: params.threadId,
							cardId: `card:mcp:${reg.name}:${target.name}`,
							name: normalizedCardName,
							namespace: reg.name,
							sourceId: reg.sourceId,
							toolName: target.name,
						});
						if (appViewRefusal) {
							return yield* Effect.fail(
								brokerPreEffectFault("denied", {
									server: reg.name,
									tool: target.name,
									reason: appViewRefusal.setting,
									setting: appViewRefusal.setting,
									pattern: appViewRefusal.pattern,
								}),
							);
						}
						const res = yield* reg.transport.callTool(request.name, request.arguments ?? {});
						return res.kind === "completed"
							? { content: res.content, isError: res.isError ?? false }
							: res;
					}
					if (params.method === "resources/read") {
						if (typeof request.uri !== "string") {
							return yield* Effect.fail(brokerPreEffectFault("invalid", { path: "request.uri" }));
						}
						if (!reg.transport.readResource) {
							return yield* Effect.fail(
								brokerPreEffectFault("unavailable", { reason: "no_resources" }),
							);
						}
						return yield* reg.transport.readResource(request.uri);
					}
					if (params.method === "resources/list" || params.method === "resources/templates/list") {
						if (!reg.transport.listResources) {
							return yield* Effect.fail(
								brokerPreEffectFault("unavailable", { reason: "no_resources" }),
							);
						}
						return yield* reg.transport.listResources(
							typeof request.cursor === "string" ? request.cursor : undefined,
						);
					}
					if (params.method === "prompts/list") {
						if (!reg.transport.listPrompts) {
							return yield* Effect.fail(
								brokerPreEffectFault("unavailable", { reason: "no_prompts" }),
							);
						}
						return { prompts: yield* reg.transport.listPrompts() };
					}
					return yield* Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ method: params.method, reason: "unsupported_app_method" },
							`Unsupported MCP App method: ${params.method}`,
						),
					);
				}),
			);

			if (Buffer.byteLength(JSON.stringify(rawResult), "utf8") > MCP_APP_MAX_MESSAGE_BYTES) {
				return {
					result: {
						isError: true,
						content: [
							{ type: "text", text: "The MCP App response exceeded its 10 MB message limit." },
						],
					} as never,
				};
			}
			return { result: rawResult as never };
		});

	return { appRequest };
}

import type { DiscoverableToolCard, ToolDiscoveryApi } from "@hudson/agent/discovery";
import type {
	RegisteredTool,
	ToolExecutionContext,
	ToolExecutionError,
	ToolExecutionResult,
} from "@hudson/agent/types";
import type { BpClientResponse } from "@hudson/broker/transport";
import { BpCallOutcome, BpCatalogCardResult, BpCatalogSearchResult } from "@hudson/protocol/bp";
import { type CompiledJsonSchema, compileJsonSchema } from "@hudson/protocol/json-schema-runtime";
import { toolSummary } from "@hudson/shared/discovery";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
	argsDigest,
	callBrokerTool,
	type RunnerBroker,
	renderBrokerReply,
	runnerBroker,
} from "./broker.ts";
import type { RunnerPortMount } from "./context.ts";
import { discoveryPage } from "./discovery-page.ts";
import { interactionIdFor } from "./policy-ids.ts";

const BROKER_NAMESPACES = new Set([
	"web",
	"browser",
	"connectors",
	"secrets",
	"website",
	"simulator",
]);
const MCP_CARD = /^mcp:([^/]+)\/(.+)$/u;
const MCP_TASK_CEILING_MS = 15 * 60_000;

type Card = (typeof BpCatalogCardResult.Type)["cards"][number];

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const validators = new WeakMap<DiscoverableToolCard, CompiledJsonSchema>();
let builtins: readonly DiscoverableToolCard[] | undefined;
const builtinCards = Effect.promise(async () => {
	if (builtins) return builtins;
	const { FIXED_TOOL_CATALOGUE } = await import("@hudson/agent/tools");
	builtins = Object.values(FIXED_TOOL_CATALOGUE)
		.filter((spec) => BROKER_NAMESPACES.has(spec.namespace))
		.map(
			(spec): DiscoverableToolCard => ({
				id: `builtin:${spec.name}`,
				name: spec.name,
				namespace: spec.namespace,
				tags: spec.tags,
				summary: toolSummary(spec.description),
				description: spec.description,
				parameterText: spec.signature,
				revision: "builtin",
				declarationDigest: argsDigest(spec.parameters),
				definition: {
					kind: "function",
					name: spec.name,
					description: spec.description,
					parameters: spec.parameters,
				},
				sourceKind: "builtin",
			}),
		);
	return builtins;
});

const localCardsByTool = new WeakMap<RegisteredTool, DiscoverableToolCard>();
const localCard = (tool: RegisteredTool): DiscoverableToolCard => {
	const existing = localCardsByTool.get(tool);
	if (existing) return existing;
	const card: DiscoverableToolCard = {
		id: `local:${tool.name}`,
		name: tool.name,
		namespace: tool.policy.namespace,
		tags: tool.policy.tags ?? [],
		summary: tool.policy.summary ?? toolSummary(tool.description),
		description: tool.description,
		parameterText: tool.policy.signature ?? "",
		revision: "builtin",
		declarationDigest: argsDigest(tool.parameters),
		definition: {
			kind: "function",
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		},
		sourceKind: "native",
		deferred: true,
	};
	localCardsByTool.set(tool, card);
	return card;
};

const mcpCard = (card: Card): DiscoverableToolCard => ({
	id: card.id,
	name: card.name,
	namespace: card.namespace ?? card.source.id,
	tags: card.tags,
	summary: card.summary,
	description: card.description ?? card.summary,
	...(card.params ? { parameterText: card.params.signature } : {}),
	revision: card.source.revision,
	declarationDigest: card.definitionDigest ?? argsDigest(card.definition),
	definition: {
		kind: "function",
		name: card.name,
		description: card.description ?? card.summary,
		...(card.definition ? { parameters: card.definition } : {}),
	},
	sourceKind: "mcp",
	...(card.namespace ? { server: card.namespace } : {}),
});

export const mountDiscoveryPorts: RunnerPortMount = (context) => {
	let service: ToolDiscoveryApi | undefined;
	let lastNative:
		| { viewId: string; cards: readonly DiscoverableToolCard[]; key: string }
		| undefined;
	const discovery = Effect.suspend(() =>
		service
			? Effect.succeed(service)
			: Effect.promise(() => import("@hudson/agent/discovery")).pipe(
					Effect.flatMap((module) => module.makeToolDiscoveryService()),
					Effect.tap((made) =>
						Effect.sync(() => {
							service = made;
						}),
					),
				),
	);
	const view = { viewId: "runner", isAllowed: () => true };
	const refuse = (toolName: string, code: ToolExecutionError["code"], message: string) =>
		new context.ToolExecutionError({ code, toolName, message });

	const brokerCards = (
		toolName: string,
		selector: { readonly ids?: readonly string[]; readonly names?: readonly string[] },
	) =>
		Effect.gen(function* () {
			const broker = runnerBroker(context);
			if (!broker) return [];
			const viewId = yield* broker.viewId(toolName);
			const reply = yield* broker.call(toolName, "catalog.card", { viewId, ...selector });
			return (yield* Schema.decodeUnknownEffect(BpCatalogCardResult)(reply.result).pipe(
				Effect.mapError(() => refuse(toolName, "failed", "The broker returned malformed cards.")),
			)).cards.filter((card) => MCP_CARD.test(card.id));
		});

	const search = (args: Record<string, unknown>, ctx: ToolExecutionContext) =>
		Effect.gen(function* () {
			const query = String(args.query ?? "").trim();
			const bound = query.startsWith("select:") ? 4096 : 500;
			if (query.length > bound)
				return yield* refuse(
					"tool_search",
					"invalid_arguments",
					`Search supports up to ${bound} characters. Split this query into smaller searches.`,
				);
			const limit = typeof args.limit === "number" ? args.limit : 8;
			const offset = typeof args.offset === "number" ? args.offset : 0;
			const deferred = (ctx.deferredTools ?? []).map(localCard);
			const brokered =
				ctx.canCallTool && !context.localDiscoveryOnly ? runnerBroker(context) : undefined;
			const brokerView = brokered
				? yield* brokered.viewId("tool_search").pipe(
						Effect.map((viewId) => ({ broker: brokered, viewId })),
						Effect.catchIf(
							(error) => error.code === "unavailable" && deferred.length > 0,
							() => Effect.succeed(undefined),
						),
					)
				: undefined;
			const hosted = context.hostedSearch?.(String(ctx.conversationId));
			const localCards = [...(brokerView ? yield* builtinCards : []), ...deferred].filter(
				(card) => !hosted || card.name !== "web_search",
			);
			if (localCards.length === 0 && !brokerView)
				return {
					content: [{ type: "text", text: "No discoverable tools are available to this thread." }],
					structured: { tools: [] },
				} satisfies ToolExecutionResult;
			const api = yield* discovery;
			const found = yield* Effect.gen(function* () {
				if (!brokerView) {
					const local = yield* api.search({
						catalogue: {
							revision: argsDigest(localCards.map((c) => [c.id, c.revision, c.declarationDigest])),
							cards: localCards,
						},
						query,
						view,
						limit,
						offset,
					});
					return {
						cards: local.hits.map((hit) => hit.card),
						total: local.total,
						missing: local.missingSelections,
						nearest: local.nearest,
						catalogueRev: local.catalogueRevision,
						pending: [],
						connect: [],
					};
				}
				const describe = () =>
					localCards.map(({ id, name, namespace, tags, summary, description, parameterText }) => ({
						id,
						name,
						namespace,
						tags,
						summary: summary ?? "",
						description,
						parameterText: parameterText ?? "",
					}));
				const key =
					lastNative &&
					lastNative.viewId === brokerView.viewId &&
					lastNative.cards.length === localCards.length &&
					lastNative.cards.every((card, index) => card === localCards[index])
						? lastNative.key
						: undefined;
				const lookup = (native: string | ReturnType<typeof describe>) =>
					brokerView.broker
						.call("tool_search", "catalog.search", {
							viewId: brokerView.viewId,
							query,
							mcpOnly: true,
							native,
							offset,
							limit,
						})
						.pipe(
							Effect.flatMap((reply) =>
								Schema.decodeUnknownEffect(BpCatalogSearchResult)(reply.result).pipe(
									Effect.mapError(() =>
										refuse("tool_search", "failed", "The broker search failed."),
									),
								),
							),
						);
				const first = yield* lookup(key ?? describe());
				const page = first.reloadNative && key ? yield* lookup(describe()) : first;
				if (page.reloadNative)
					return yield* refuse(
						"tool_search",
						"unavailable",
						"The broker could not refresh the native tool catalogue.",
					);
				if (page.nativeKey)
					lastNative = { viewId: brokerView.viewId, cards: localCards, key: page.nativeKey };
				const byId = new Map(localCards.map((card) => [card.id, card]));
				for (const card of page.cards ?? []) {
					if (MCP_CARD.test(card.id)) byId.set(card.id, mcpCard(card));
				}
				const cards: DiscoverableToolCard[] = [];
				for (const row of page.rows) {
					const card = byId.get(row.cardId);
					if (!card)
						return yield* refuse(
							"tool_search",
							"unavailable",
							"The catalogue changed during search. Repeat tool_search to refresh it.",
						);
					cards.push(card);
				}
				return {
					...page,
					cards,
					total: page.total ?? cards.length,
					missing: page.missing,
					nearest: page.nearest,
				};
			});
			const page = discoveryPage({
				cards: found.cards,
				total: found.total,
				query,
				offset,
				part: args.part,
				tokens: ctx.inlineTokenBudget,
				catalogueRevision: found.catalogueRev,
				detail: {
					...(hosted && /\bweb[_ ]search\b/iu.test(query)
						? { hosted: "Use the provider web_search tool directly." }
						: {}),
					...(found.pending.length ? { connecting: found.pending } : {}),
					...(found.connect.length ? { connect: found.connect.map((row) => row.name) } : {}),
					...(found.missing?.length ? { missing: found.missing } : {}),
					...(found.cards.length === 0 && found.nearest ? { nearest: found.nearest } : {}),
					invoke: ctx.canCallTool
						? "Call a listed tool with call_tool({ name, arguments })."
						: "Call a listed tool by its name.",
				},
			});
			if ("error" in page) return yield* refuse("tool_search", "invalid_arguments", page.error);
			const pinned = yield* api
				.pinDeclarations(ctx.conversationId, page.cards, view)
				.pipe(Effect.mapError((error) => refuse("tool_search", "failed", error.message)));
			return {
				content: [{ type: "text", text: page.text }],
				structured: {
					...page.body,
					pinned: [...pinned.admitted, ...pinned.alreadyPinned].map((pin) => pin.name),
					catalogueRevision: found.catalogueRev,
				},
			} satisfies ToolExecutionResult;
		});

	const invoke = (args: Record<string, unknown>, ctx: ToolExecutionContext) =>
		Effect.gen(function* () {
			const name = String(args.name ?? "");
			const input = isRecord(args.arguments) ? args.arguments : {};
			if (context.localDiscoveryOnly)
				return yield* refuse(
					"call_tool",
					"denied",
					`Tool ${JSON.stringify(name)} is not available to this thread. Use tool_search for available tools.`,
				);
			if (name === "web_search" && context.hostedSearch?.(String(ctx.conversationId)))
				return yield* refuse(
					"call_tool",
					"invalid_arguments",
					"Use the provider web_search tool directly.",
				);
			const builtin = (yield* builtinCards).find((card) => card.name === name);
			if (builtin) {
				let validator = validators.get(builtin);
				if (!validator) {
					validator = compileJsonSchema(builtin.definition.parameters);
					validators.set(builtin, validator);
				}
				const validation = validator.validate(input);
				if (!validation.ok) {
					const issue = validation.issues[0];
					const detail = issue ? ` at ${issue.path || "$"}. ${issue.message}` : ".";
					return yield* refuse(
						"call_tool",
						"invalid_arguments",
						`Invalid arguments for ${name}${detail}`,
					);
				}
				return yield* callBrokerTool(context, name, input, ctx);
			}
			const broker = runnerBroker(context);
			if (!broker)
				return yield* refuse(
					"call_tool",
					"unavailable",
					"Broker unavailable. Core tools still work.",
				);
			const [card] = yield* brokerCards("call_tool", { names: [name] });
			const target = card ? MCP_CARD.exec(card.id) : null;
			if (!card || !target)
				return yield* refuse(
					"call_tool",
					"invalid_arguments",
					`No discovered tool named ${JSON.stringify(name)}. Run tool_search first.`,
				);
			const api = yield* discovery;
			const verified = yield* api.verifyPinnedInvocation(
				ctx.conversationId,
				name,
				{ revision: card.source.revision, cards: [mcpCard(card)] },
				view,
			);
			if (verified.status === "revision_changed")
				return yield* refuse(
					"call_tool",
					"denied",
					`${name} changed since tool_search. Run tool_search again before calling it.`,
				);
			const call = { threadId: broker.threadId, callId: broker.callId(ctx) };
			const server = target[1] ?? "";
			const tool = target[2] ?? "";
			const answer = ctx.resumed?.resolution;
			const round = ctx.resumed?.payload.round;
			const first =
				answer && ctx.resumed?.payload.kind === "mcp.elicitation" && typeof round === "number"
					? yield* broker.call("call_tool", "mcp.answer", {
							...call,
							server,
							round,
							action:
								answer.action === "decline" || answer.action === "cancel"
									? answer.action
									: "accept",
							...(isRecord(answer.content) ? { content: answer.content } : {}),
						})
					: yield* broker.call("call_tool", "mcp.call", {
							...call,
							cardId: card.id,
							server,
							tool,
							args: input,
							argsDigest: argsDigest(input),
							origin: "model",
						});
			return yield* settle(broker, first, { ...call, server, tool }, ctx);
		});

	const settle = (
		broker: RunnerBroker,
		reply: BpClientResponse,
		call: { readonly threadId: string; readonly callId: string; server: string; tool: string },
		ctx: ToolExecutionContext,
	) =>
		Effect.gen(function* () {
			let current = reply;
			let poll = 0;
			const started = yield* Clock.currentTimeMillis;
			for (;;) {
				const outcome = Schema.decodeUnknownOption(BpCallOutcome)(current.result);
				if (Option.isNone(outcome)) return renderBrokerReply(current);
				const state = outcome.value;
				if (state.state === "input_required")
					return yield* parkForOwner(call, state, ctx).pipe(
						Effect.orElseSucceed(() => renderBrokerReply(current)),
					);
				if (state.state !== "task_pending") return renderBrokerReply(current);
				if (
					(yield* Clock.currentTimeMillis) - started >=
					Math.min(state.ttlMs, MCP_TASK_CEILING_MS)
				)
					return {
						content: [
							{
								type: "text",
								text: "The MCP task did not finish before its deadline. Its outcome is unknown; check before repeating it.",
							},
						],
						structured: { state: "unknown", taskId: state.taskId },
						isError: true,
					} satisfies ToolExecutionResult;
				yield* Effect.sleep(Math.max(state.pollMs, 250));
				current = yield* broker.call("call_tool", "mcp.resume", {
					...call,
					round: ++poll,
					requestState: state.requestState ?? state.taskId,
					taskId: state.taskId,
				});
			}
		});

	const parkForOwner = (
		call: { readonly threadId: string; readonly callId: string; server: string; tool: string },
		state: Extract<BpCallOutcome, { readonly state: "input_required" }>,
		ctx: ToolExecutionContext,
	) =>
		Effect.gen(function* () {
			const access = context.broker;
			if (!access) return yield* Effect.fail("no host");
			const interactionId = interactionIdFor(access.threadId, `${ctx.callId}\0mcp\0${state.round}`);
			const payload = {
				kind: "mcp.elicitation",
				title: state.elicitation.message,
				server: call.server,
				tool: call.tool,
				round: state.round,
				elicitation: state.elicitation,
				answers: ["accept", "decline", "cancel"],
			};
			const requested = yield* access.ask("interaction.request", {
				interaction: { id: interactionId, threadId: access.threadId, status: "open", payload },
			});
			if (Option.isNone(requested)) return yield* Effect.fail("host unreachable");
			return {
				content: [
					{
						type: "text",
						text: `${call.server} asks the owner before it continues: ${state.elicitation.message}`,
					},
				],
				structured: { state: "input_required", interactionId, round: state.round },
				park: { interactionId, payload },
			} satisfies ToolExecutionResult;
		});

	return {
		discovery: (toolName, args, ctx) =>
			toolName === "tool_search" ? search(args, ctx) : invoke(args, ctx),
	};
};

import type { BpMcpServerEntry } from "@hudson/protocol/bp";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { validateFetchTargetWithPin } from "../capabilities.ts";
import { BrokerFault, brokerFault, brokerPreEffectFault, makeRecordId } from "../errors.ts";
import type { makeProfileConnections } from "./codex-profile.ts";
import { privateFields } from "./private-fields.ts";
import { mapCallToolResponse, resourceContent } from "./results.ts";
import { correlateRequests, readMcpPages } from "./sdk-correlation.ts";
import { makeBoundedMcpFetch } from "./sdk-http.ts";
import type { makeStdioOps } from "./stdio.ts";
import type { McpQuestion } from "./types.ts";
import {
	MCP_LEGACY_ELICITATION_ERROR_CODE,
	type McpManagerState,
	type McpServerTransportPort,
	type McpToolDefinition,
	type McpTransportCallResult,
} from "./types.ts";

const MCP_TASK_TTL_MS = 15 * 60_000;
const McpTaskState = Schema.Struct({
	taskId: Schema.String,
	status: Schema.Literals(["working", "input_required", "completed", "failed", "cancelled"]),
	createdAt: Schema.optionalKey(Schema.String),
	ttl: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	pollInterval: Schema.optionalKey(Schema.Number),
});
const McpCreateTaskResult = Schema.toStandardSchemaV1(Schema.Struct({ task: McpTaskState }));
const McpGetTaskResult = Schema.toStandardSchemaV1(McpTaskState);
const McpTaskPayload = Schema.toStandardSchemaV1(
	Schema.Struct({
		content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
		structuredContent: Schema.optionalKey(Schema.Unknown),
		isError: Schema.optionalKey(Schema.Boolean),
	}),
);

function unwrapBrokerFault(cause: unknown): BrokerFault | undefined {
	if (cause instanceof BrokerFault) return cause;
	if (cause instanceof Error && cause.cause instanceof BrokerFault) return cause.cause;
	return undefined;
}

export function makeSdkTransportFactory(
	state: McpManagerState,
	deps: Pick<ReturnType<typeof makeStdioOps>, "buildNarrowStdioEnv" | "recordStdioCrash"> & {
		readonly profileTransport: Effect.Success<ReturnType<typeof makeProfileConnections>>;
	},
) {
	return (
		name: string,
		sourceId: string,
		entry: BpMcpServerEntry,
		bearer?: string,
	): Effect.Effect<McpServerTransportPort, BrokerFault> =>
		Effect.gen(function* () {
			if (entry.transport.type === "codex")
				return deps.profileTransport(name, sourceId, entry.transport, entry.timeouts);
			let validatedHttpUrl: URL | undefined;
			if (entry.transport.type === "http") {
				// invariant(03-host-broker §160): validate MCP HTTP endpoint against SSRF/private-IP guard before connecting
				const url = entry.transport.url;
				const validated = yield* validateFetchTargetWithPin(url, {
					allowLocal: state.allowPrivateMcpUrls,
					...(state.options.resolveDns !== undefined
						? { resolveDns: state.options.resolveDns }
						: {}),
				}).pipe(
					Effect.mapError((err) =>
						brokerPreEffectFault(
							err.code === "local_blocked" || err.code === "reserved_address"
								? "denied"
								: err.code === "invalid_url"
									? "invalid"
									: "unavailable",
							{ server: name, url, reason: err.code },
							err.message,
						),
					),
				);
				validatedHttpUrl = validated.url;
			}

			const connectAbort = new AbortController();
			let connected = false;
			let closeRef: (() => Promise<void>) | undefined;
			let ssrfDeniedFault: BrokerFault | undefined;

			const connectEffect = Effect.tryPromise({
				try: async () => {
					const sdk = await import("@modelcontextprotocol/client");
					const client = new sdk.Client(
						{ name: "hudson-broker", version: "1.0.0" },
						{ capabilities: { elicitation: { form: {}, url: {} } } },
					);
					interface ActiveSdkCall {
						readonly callId: string;
						readonly ownerThreadId?: string;
						round: number;
						waiting: boolean;
						notifyElicitation: (entry: PendingSdkElicitation) => void;
						toolPromise?: Promise<McpTransportCallResult>;
					}
					interface PendingSdkElicitation {
						readonly requestState: string;
						readonly callId?: string;
						readonly ownerThreadId?: string;
						readonly callTracker?: ActiveSdkCall;
						readonly elicitation: McpQuestion;
						readonly deferred: Deferred.Deferred<{
							readonly action: "accept" | "decline" | "cancel";
							readonly content?: Readonly<Record<string, unknown>>;
						}>;
						readonly toolPromise?: Promise<McpTransportCallResult>;
					}
					const pendingElicitations = new Map<string, PendingSdkElicitation>();
					const activeCalls = new Map<string, ActiveSdkCall>();
					const waitingQueue: ActiveSdkCall[] = [];
					const pendingOutgoingCallIds: string[] = [];
					const rpcIdToCallId = new Map<string, string>();
					const elicitRpcIdToCallId = new Map<string, string>();
					const secrets = privateFields();

					const removeFromWaitingQueue = (target: ActiveSdkCall) => {
						target.waiting = false;
						const idx = waitingQueue.indexOf(target);
						if (idx >= 0) {
							waitingQueue.splice(idx, 1);
						}
					};

					const dequeueMatchingCall = (hintedCallId?: string): ActiveSdkCall | undefined => {
						if (hintedCallId !== undefined) {
							const direct = activeCalls.get(hintedCallId);
							if (direct?.waiting) {
								removeFromWaitingQueue(direct);
								return direct;
							}
						}
						while (waitingQueue.length > 0) {
							const next = waitingQueue.shift();
							if (next?.waiting) {
								next.waiting = false;
								return next;
							}
						}
						return undefined;
					};

					client.setRequestHandler("elicitation/create", async (request, ctx) => {
						const reqParams = request.params as {
							mode?: string;
							message?: string;
							requestedSchema?: { properties?: unknown; required?: readonly string[] };
							url?: string;
							elicitationId?: string;
							_meta?: Readonly<Record<string, unknown>>;
						};
						const elicitation =
							reqParams.mode === "url" && typeof reqParams.url === "string"
								? { mode: "url" as const, message: reqParams.message ?? "", url: reqParams.url }
								: {
										mode: "form" as const,
										message: reqParams.message ?? "",
										fields: secrets.mark(
											(ctx as { mcpReq?: { id?: string | number } } | undefined)?.mcpReq?.id,
											reqParams.requestedSchema?.properties ?? reqParams.requestedSchema ?? {},
										),
										...(reqParams.requestedSchema?.required
											? { required: reqParams.requestedSchema.required }
											: {}),
									};
						const incomingRpcId = (ctx as { mcpReq?: { id?: string | number } } | undefined)?.mcpReq
							?.id;
						const correlatedCallId =
							incomingRpcId !== undefined
								? elicitRpcIdToCallId.get(String(incomingRpcId))
								: undefined;
						if (incomingRpcId !== undefined && correlatedCallId !== undefined) {
							elicitRpcIdToCallId.delete(String(incomingRpcId));
						}
						const metaCallId =
							typeof reqParams._meta?.callId === "string" ? reqParams._meta.callId : undefined;
						const hintedCallId =
							correlatedCallId ??
							metaCallId ??
							(typeof reqParams.elicitationId === "string" &&
							activeCalls.has(reqParams.elicitationId)
								? reqParams.elicitationId
								: undefined);
						const currentCall = dequeueMatchingCall(hintedCallId);
						const callId = currentCall?.callId;
						const ownerThreadId = currentCall?.ownerThreadId;
						const round = currentCall ? ++currentCall.round : 1;
						const requestState =
							typeof reqParams.elicitationId === "string" && reqParams.elicitationId.length > 0
								? reqParams.elicitationId
								: makeRecordId(
										"elicit",
										name,
										callId ?? "standalone",
										String(round),
										hexEncode(randomBytes(6)),
									);
						const deferred = Effect.runSync(
							Deferred.make<{
								readonly action: "accept" | "decline" | "cancel";
								readonly content?: Readonly<Record<string, unknown>>;
							}>(),
						);
						const pendingEntry: PendingSdkElicitation = {
							requestState,
							...(callId !== undefined ? { callId } : {}),
							...(ownerThreadId !== undefined ? { ownerThreadId } : {}),
							...(currentCall !== undefined ? { callTracker: currentCall } : {}),
							elicitation,
							deferred,
							...(currentCall?.toolPromise !== undefined
								? { toolPromise: currentCall.toolPromise }
								: {}),
						};
						pendingElicitations.set(requestState, pendingEntry);
						if (callId !== undefined) {
							pendingElicitations.set(callId, pendingEntry);
						}
						const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
						if (signal) {
							signal.addEventListener(
								"abort",
								() => {
									pendingElicitations.delete(requestState);
									if (callId !== undefined && pendingElicitations.get(callId) === pendingEntry) {
										pendingElicitations.delete(callId);
									}
									void Effect.runPromise(Deferred.succeed(deferred, { action: "cancel" }));
								},
								{ once: true },
							);
						}
						currentCall?.notifyElicitation(pendingEntry);
						const answer = await Effect.runPromise(Deferred.await(deferred));
						return answer.action === "accept" && answer.content !== undefined
							? {
									action: "accept" as const,
									content: answer.content as Record<string, string | number | boolean | string[]>,
								}
							: { action: answer.action };
					});

					let transport:
						| {
								close: () => Promise<void>;
								onclose?: () => void;
								onerror?: (err: Error) => void;
								pid?: number | null;
						  }
						| undefined;
					let spawnedStdioPid: number | null = null;

					closeRef = async () => {
						for (const entryItem of pendingElicitations.values()) {
							void Effect.runPromise(Deferred.succeed(entryItem.deferred, { action: "cancel" }));
						}
						pendingElicitations.clear();
						activeCalls.clear();
						waitingQueue.length = 0;
						pendingOutgoingCallIds.length = 0;
						rpcIdToCallId.clear();
						elicitRpcIdToCallId.clear();
						const pidBeforeClose = transport?.pid ?? spawnedStdioPid;
						let clientClosed = false;
						try {
							await client.close();
							clientClosed = true;
						} catch {}
						if (!clientClosed) {
							try {
								await transport?.close();
							} catch {}
						}
						if (pidBeforeClose !== null && pidBeforeClose > 0) {
							try {
								process.kill(pidBeforeClose, 0);
								process.kill(pidBeforeClose, "SIGKILL");
							} catch {}
						}
					};

					if (entry.transport.type === "stdio") {
						const stdioMod = await import("@modelcontextprotocol/client/stdio");
						const narrowEnv = deps.buildNarrowStdioEnv(entry.transport.env);
						const stdioTransport = new stdioMod.StdioClientTransport({
							command: entry.transport.command,
							...(entry.transport.args ? { args: [...entry.transport.args] } : {}),
							env: narrowEnv,
							...(entry.transport.cwd ? { cwd: entry.transport.cwd } : {}),
							stderr: "pipe",
						});
						stdioTransport.onclose = () => {
							void Effect.runPromise(deps.recordStdioCrash(name)).catch(() => undefined);
						};
						stdioTransport.onerror = () => {
							void Effect.runPromise(deps.recordStdioCrash(name)).catch(() => undefined);
						};
						transport = stdioTransport;
						await client.connect(stdioTransport, { timeout: state.connectTimeoutMs });
						spawnedStdioPid = stdioTransport.pid;
						correlateRequests(stdioTransport, pendingOutgoingCallIds, rpcIdToCallId);
						secrets.watch(stdioTransport);
					} else if (entry.transport.type === "http") {
						const targetUrl = validatedHttpUrl ?? new URL(entry.transport.url);
						const boundedFetch = makeBoundedMcpFetch({
							state,
							name,
							headerNames: Object.keys(entry.transport.headers ?? {}),
							connectAbort,
							isConnected: () => connected,
							rpcIdToCallId,
							elicitRpcIdToCallId,
							onSsrfDeniedFault: (fault) => {
								ssrfDeniedFault = fault;
							},
						});
						const httpTransport = new sdk.StreamableHTTPClientTransport(targetUrl, {
							fetch: boundedFetch,
							...(entry.transport.headers || bearer !== undefined
								? {
										requestInit: {
											headers: {
												...entry.transport.headers,
												...(bearer !== undefined ? { Authorization: `Bearer ${bearer}` } : {}),
											},
										},
									}
								: {}),
						});
						transport = httpTransport;
						await client.connect(httpTransport, { timeout: state.connectTimeoutMs });
						correlateRequests(httpTransport, pendingOutgoingCallIds, rpcIdToCallId);
						secrets.watch(httpTransport);
					}
					connected = true;

					const taskTools = new Set<string>();
					const instructions = client.getInstructions();
					const port: McpServerTransportPort = {
						server: name,
						sourceId,
						protocolMode: "modern",
						...(instructions !== undefined ? { instructions } : {}),
						listTools: () =>
							Effect.tryPromise({
								try: async (signal) => {
									const res = await readMcpPages(() =>
										client.listTools(undefined, {
											signal,
											cacheMode: "refresh",
											timeout: state.healthProbeTimeoutMs,
										}),
									);
									taskTools.clear();
									for (const t of res.tools)
										if (
											(t as { readonly execution?: { readonly taskSupport?: string } }).execution
												?.taskSupport === "required"
										)
											taskTools.add(t.name);
									return res.tools.map(
										(t): McpToolDefinition => ({
											name: t.name,
											...(t.title !== undefined ? { title: t.title } : {}),
											...(t.annotations?.readOnlyHint !== undefined
												? { readOnly: t.annotations.readOnlyHint }
												: {}),
											...(t.description !== undefined ? { description: t.description } : {}),
											...(t.inputSchema !== undefined
												? { inputSchema: t.inputSchema as Readonly<Record<string, unknown>> }
												: {}),
											...(t._meta !== undefined
												? { _meta: t._meta as Readonly<Record<string, unknown>> }
												: {}),
										}),
									);
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault(
										"unavailable",
										{ server: name, reason: "mcp_list_tools_failed" },
										{ message: String(cause), cause },
									),
							}),
						callTool: (toolName, args, callOpts) =>
							Effect.tryPromise({
								try: async (): Promise<McpTransportCallResult> => {
									if (taskTools.has(toolName)) {
										const created = await client.request(
											{
												method: "tools/call",
												params: {
													name: toolName,
													arguments:
														args && typeof args === "object" && !Array.isArray(args)
															? (args as Record<string, unknown>)
															: {},
													task: { ttl: MCP_TASK_TTL_MS },
												},
											},
											McpCreateTaskResult,
										);
										const createdAt = Date.parse(created.task.createdAt ?? "");
										return {
											kind: "task_created",
											taskId: created.task.taskId,
											status: created.task.status,
											createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
											ttlMs: created.task.ttl ?? null,
											...(created.task.pollInterval !== undefined
												? { pollIntervalMs: created.task.pollInterval }
												: {}),
										};
									}
									let resolveElicitation!: (entryItem: PendingSdkElicitation) => void;
									const elicitationPromise = new Promise<PendingSdkElicitation>((resolve) => {
										resolveElicitation = resolve;
									});
									const callId = callOpts?.callId ?? makeRecordId("mcpc", name, toolName);
									const callTracker: ActiveSdkCall = {
										callId,
										...(callOpts?.threadId !== undefined
											? { ownerThreadId: callOpts.threadId }
											: {}),
										round: callOpts?.round ?? 0,
										waiting: true,
										notifyElicitation: (entryItem) => resolveElicitation(entryItem),
									};
									activeCalls.set(callId, callTracker);
									waitingQueue.push(callTracker);
									pendingOutgoingCallIds.push(callId);
									const rawPromise = client
										.callTool({
											name: toolName,
											arguments:
												args && typeof args === "object" && !Array.isArray(args)
													? (args as Record<string, unknown>)
													: {},
										})
										.then(mapCallToolResponse);
									callTracker.toolPromise = rawPromise;
									rawPromise
										.finally(() => {
											if (activeCalls.get(callId) === callTracker) {
												activeCalls.delete(callId);
											}
											removeFromWaitingQueue(callTracker);
										})
										.catch(() => undefined);
									try {
										const raced = await Promise.race([
											rawPromise.then((res) => ({ kind: "done" as const, res })),
											elicitationPromise.then((entryItem) => ({
												kind: "elicit" as const,
												entryItem,
											})),
										]);
										if (raced.kind === "done") {
											return raced.res;
										}
										return {
											kind: "legacy_elicitation",
											code: MCP_LEGACY_ELICITATION_ERROR_CODE,
											message: raced.entryItem.elicitation.message,
											requestState: raced.entryItem.requestState,
											elicitation: raced.entryItem.elicitation,
										};
									} finally {
										removeFromWaitingQueue(callTracker);
									}
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault(
										"unavailable",
										{ server: name, tool: toolName, reason: "mcp_call_tool_failed" },
										{ message: String(cause), cause },
									),
							}),
						pollTask: (taskId) =>
							Effect.tryPromise({
								try: async () => {
									const task = await client.request(
										{ method: "tasks/get", params: { taskId } },
										McpGetTaskResult,
									);
									const result =
										task.status === "completed"
											? mapCallToolResponse(
													await client.request(
														{ method: "tasks/result", params: { taskId } },
														McpTaskPayload,
													),
												)
											: undefined;
									return {
										taskId: task.taskId,
										status: task.status,
										...(task.pollInterval !== undefined
											? { pollIntervalMs: task.pollInterval }
											: {}),
										...(task.ttl !== undefined ? { ttlMs: task.ttl } : {}),
										...(result !== undefined ? { result } : {}),
									};
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault(
										"unavailable",
										{ server: name, taskId, reason: "mcp_task_poll_failed" },
										{ message: String(cause), cause },
									),
							}),
						answerElicitation: (input) =>
							Effect.tryPromise({
								try: async (): Promise<McpTransportCallResult> => {
									const lookupKey = input.requestState ?? input.callId;
									const pending =
										pendingElicitations.get(lookupKey) ?? pendingElicitations.get(input.callId);
									if (!pending) {
										throw brokerFault(
											"not_found",
											{ server: name, callId: input.callId, reason: "no_pending_elicitation" },
											{ message: "No active MCP elicitation request matches this answer" },
										);
									}
									// invariant(03-host-broker §160): enforce owning thread on every elicitation action (accept, decline, cancel)
									if (
										pending.ownerThreadId !== undefined &&
										(input.threadId === undefined || pending.ownerThreadId !== input.threadId)
									) {
										throw brokerPreEffectFault(
											"denied",
											{
												server: name,
												callId: input.callId,
												reason: "elicitation_owned_by_another_thread",
											},
											"MCP elicitation is owned by another thread",
										);
									}
									pendingElicitations.delete(pending.requestState);
									if (
										pending.callId !== undefined &&
										pendingElicitations.get(pending.callId) === pending
									) {
										pendingElicitations.delete(pending.callId);
									}
									let nextElicitationPromise: Promise<PendingSdkElicitation> | undefined;
									if (pending.callTracker && pending.toolPromise && input.action !== "cancel") {
										const tracker = pending.callTracker;
										nextElicitationPromise = new Promise<PendingSdkElicitation>((resolve) => {
											tracker.notifyElicitation = (entryItem) => resolve(entryItem);
										});
										tracker.waiting = true;
										waitingQueue.push(tracker);
									}
									await Effect.runPromise(
										Deferred.succeed(pending.deferred, {
											action: input.action,
											...(input.content !== undefined ? { content: { ...input.content } } : {}),
										}),
									);
									if (pending.toolPromise && input.action !== "cancel") {
										if (nextElicitationPromise && pending.callTracker) {
											try {
												const raced = await Promise.race([
													pending.toolPromise.then((res) => ({ kind: "done" as const, res })),
													nextElicitationPromise.then((entryItem) => ({
														kind: "elicit" as const,
														entryItem,
													})),
												]);
												if (raced.kind === "done") return raced.res;
												return {
													kind: "legacy_elicitation" as const,
													code: MCP_LEGACY_ELICITATION_ERROR_CODE,
													message: raced.entryItem.elicitation.message,
													requestState: raced.entryItem.requestState,
													elicitation: raced.entryItem.elicitation,
												};
											} finally {
												removeFromWaitingQueue(pending.callTracker);
											}
										}
										return await pending.toolPromise;
									}
									return {
										kind: "completed" as const,
										content: [
											{
												type: "text" as const,
												text: JSON.stringify({
													accepted: input.action === "accept",
													round: input.round,
												}),
											},
										],
										isError: false,
									};
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault("unavailable", { server: name }, { message: String(cause), cause }),
							}),
						listResources: (cursor) =>
							Effect.tryPromise({
								try: async () => {
									const res = await readMcpPages(() =>
										client.listResources(cursor ? { cursor } : undefined),
									);
									return {
										resources: res.resources.map((r) => ({
											uri: r.uri,
											...(r.name !== undefined ? { name: r.name } : {}),
											...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
										})),
										...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
									};
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault("unavailable", { server: name }, { message: String(cause), cause }),
							}),
						readResource: (uri) =>
							Effect.tryPromise({
								try: async () => {
									const res = await client.readResource({ uri });
									return resourceContent(res.contents);
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault(
										"unavailable",
										{ server: name, uri },
										{ message: String(cause), cause },
									),
							}),
						listPrompts: () =>
							Effect.tryPromise({
								try: async () => {
									const res = await readMcpPages(() => client.listPrompts());
									return res.prompts.map((p) => ({
										name: p.name,
										...(p.description !== undefined ? { description: p.description } : {}),
										...(p.arguments !== undefined
											? {
													arguments: p.arguments.map((a) => ({
														name: a.name,
														...(a.description !== undefined ? { description: a.description } : {}),
														...(a.required !== undefined ? { required: a.required } : {}),
													})),
												}
											: {}),
									}));
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault("unavailable", { server: name }, { message: String(cause), cause }),
							}),
						getPrompt: (promptName, args) =>
							Effect.tryPromise({
								try: async () => {
									const res = await client.getPrompt({
										name: promptName,
										...(args !== undefined ? { arguments: { ...args } } : {}),
									});
									return {
										messages: res.messages.map((m) => ({
											role: m.role,
											content:
												m.content.type === "text"
													? [{ type: "text" as const, text: m.content.text }]
													: [{ type: "text" as const, text: JSON.stringify(m.content) }],
										})),
									};
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault("unavailable", { server: name }, { message: String(cause), cause }),
							}),
						complete: (ref, argument) =>
							Effect.tryPromise({
								try: async () => {
									const res = await client.complete({
										ref: ref as Parameters<typeof client.complete>[0]["ref"],
										argument,
									});
									return {
										values: res.completion.values,
										hasMore: Boolean(res.completion.hasMore),
									};
								},
								catch: (cause) =>
									unwrapBrokerFault(cause) ??
									brokerFault("unavailable", { server: name }, { message: String(cause), cause }),
							}),
						close: () => Effect.promise(() => (closeRef ? closeRef() : Promise.resolve())),
					};
					return port;
				},
				catch: (cause) =>
					ssrfDeniedFault ??
					unwrapBrokerFault(cause) ??
					(connectAbort.signal.aborted
						? brokerFault(
								"timeout",
								{ server: name, reason: "mcp_connect_timeout", timeoutMs: state.connectTimeoutMs },
								{
									message: `Connecting to MCP server '${name}' timed out after ${state.connectTimeoutMs}ms`,
								},
							)
						: brokerFault(
								"unavailable",
								{ server: name, reason: "mcp_connect_failed" },
								{ message: `Failed to connect MCP server '${name}': ${String(cause)}`, cause },
							)),
			});

			const timed = yield* connectEffect.pipe(
				Effect.timeoutOption(Duration.millis(state.connectTimeoutMs)),
				Effect.onInterrupt(() =>
					Effect.promise(async () => {
						connectAbort.abort();
						if (closeRef) await closeRef();
					}),
				),
			);
			if (timed._tag === "None") {
				connectAbort.abort();
				if (closeRef) {
					yield* Effect.promise(() => closeRef?.() ?? Promise.resolve());
				}
				return yield* Effect.fail(
					brokerFault(
						"timeout",
						{ server: name, reason: "mcp_connect_timeout", timeoutMs: state.connectTimeoutMs },
						{
							message: `Connecting to MCP server '${name}' timed out after ${state.connectTimeoutMs}ms`,
						},
					),
				);
			}
			return timed.value;
		});
}

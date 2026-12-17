import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readRunnerSubscriptionGrant } from "@hudson/inference/providers";
import { isLoopbackInferenceEndpoint } from "@hudson/inference/types";
import type { JsonObject } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import type { ThinkingLevel } from "@hudson/protocol/harness-models";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
	type DriverConfigChange,
	type DriverEvent,
	DriverFault,
	type DriverStartOptions,
	type DriverSteerRequest,
	type DriverTurnRequest,
	type ExternalSession,
	type HarnessAutonomyClass,
} from "../types.ts";
import {
	acquireCodexTokenSocket,
	classifyCodexFault,
	codexApprovalPolicy,
	codexSandboxMode,
	codexSandboxPolicy,
} from "./codex-support.ts";
import { buildScrubbedEnv } from "./env.ts";
import {
	defaultInteractionDeny,
	extractHtmlRenderPayload,
	extractUiSpecPayload,
	tomlString,
} from "./helpers.ts";
import { bunProcessTransport } from "./process.ts";
import { openProfileDirectory } from "./profile-directory.ts";
import {
	CODEX_CAPABILITIES,
	DEFAULT_SIWC_BASE_URL,
	type ExternalDriverRuntimePorts,
	type JsonRpcMessage,
	MAX_STDERR_TAIL_BYTES,
} from "./types.ts";

export class CodexAppServerDriver {
	readonly #ports: ExternalDriverRuntimePorts;

	constructor(ports: ExternalDriverRuntimePorts) {
		this.#ports = ports;
	}

	open(options: DriverStartOptions): Effect.Effect<ExternalSession, DriverFault, Scope.Scope> {
		const ports = this.#ports;
		return Effect.gen(function* () {
			const accessLevel = options.sealed ? "sealed" : (options.accessLevel ?? "workspace");
			const containerHost = ports.containerHost === true;
			if (accessLevel === "sealed" && !containerHost) {
				return yield* Effect.fail(
					new DriverFault({
						harness: "codex",
						code: "sandbox_unavailable",
						recoverable: false,
						message: "Codex sealed access is container-only",
					}),
				);
			}

			const authMode = ports.authMode ?? "hudson_broker";
			const autonomy: HarnessAutonomyClass =
				authMode === "hudson_broker" ? "autonomous" : "interactive_only";
			const transport = ports.transport ?? bunProcessTransport;
			const mcpServerName = ports.mcpServerName ?? "hudson";
			const extraEnv: Record<string, string> = {};
			const excludedEnvVars: string[] = [];

			if (options.mcpBridgeUrl && options.mcpBearerToken) {
				extraEnv.HUDSON_MCP_BRIDGE_TOKEN = options.mcpBearerToken;
				excludedEnvVars.push("HUDSON_MCP_BRIDGE_TOKEN");
			}

			let invalidateTokenCache: (() => void) | undefined;

			if (authMode === "hudson_broker") {
				const authFault = () =>
					new DriverFault({
						harness: "codex",
						code: "auth_required",
						recoverable: false,
						message: "Invalid supervised subscription route.",
					});
				if (
					(ports.siwcBaseUrl !== undefined && !isLoopbackInferenceEndpoint(ports.siwcBaseUrl)) ||
					(ports.fetchCredentialToken && !isLoopbackInferenceEndpoint(ports.siwcBaseUrl)) ||
					(ports.runnerSubscription && ports.runnerSubscription.baseURL !== ports.siwcBaseUrl)
				)
					return yield* authFault();
				const runnerSubscription = ports.runnerSubscription;
				const tokenSource = runnerSubscription
					? () =>
							readRunnerSubscriptionGrant(runnerSubscription).pipe(
								Effect.map((grant) => ({
									accessToken: Redacted.value(grant.accessToken),
									expiresAtMs: grant.expiresAtMs,
								})),
								Effect.mapError(authFault),
							)
					: ports.fetchCredentialToken;
				if (!tokenSource) {
					return yield* Effect.fail(
						new DriverFault({
							harness: "codex",
							code: "auth_required",
							recoverable: true,
							cta: "reauthenticate",
							message: "Codex hudson_broker mode requires a SIWC credential token provider",
						}),
					);
				}
				const tmpBase = join(ports.hudsonHome, "tmp");
				const tokenSock = yield* acquireCodexTokenSocket(tmpBase, tokenSource);
				invalidateTokenCache = tokenSock.invalidateCache;

				const codexHome = join(
					ports.threadDir ?? join(ports.hudsonHome, "threads", options.threadId),
					`codex-home-${hexEncode(randomBytes(4))}`,
				);
				const codexConfigPath = join(codexHome, "config.toml");
				yield* Effect.acquireRelease(
					Effect.tryPromise({
						try: async () => {
							await mkdir(codexHome, { recursive: true, mode: 0o700 });
							await chmod(codexHome, 0o700);
							const cliEntrypoint = ports.cliEntrypoint ?? process.argv[1] ?? "hudson";
							const tokenArgs = [
								"run",
								cliEntrypoint,
								"codex-token",
								"--socket",
								tokenSock.socketPath,
							];
							const configLines = [
								`model_provider = "openai_token_sharing"`,
								`[model_providers.openai_token_sharing]`,
								`name = "Hudson SIWC"`,
								`base_url = ${tomlString(ports.siwcBaseUrl ?? DEFAULT_SIWC_BASE_URL)}`,
								`[model_providers.openai_token_sharing.auth]`,
								`command = ${tomlString(process.execPath)}`,
								`args = [${tokenArgs.map(tomlString).join(", ")}]`,
								`refresh_interval_ms = 300000`,
								`timeout_ms = 5000`,
							];
							if (options.mcpBridgeUrl) {
								configLines.push(
									`[mcp_servers.${mcpServerName}]`,
									`url = ${tomlString(options.mcpBridgeUrl)}`,
									`bearer_token_env_var = "HUDSON_MCP_BRIDGE_TOKEN"`,
								);
							}
							if (excludedEnvVars.length > 0) {
								configLines.push(
									`[shell_environment_policy]`,
									`exclude = [${excludedEnvVars.map(tomlString).join(", ")}]`,
								);
							}
							await writeFile(codexConfigPath, `${configLines.join("\n")}\n`, { mode: 0o600 });
							await chmod(codexConfigPath, 0o600);
							return codexHome;
						},
						catch: (error) =>
							new DriverFault({
								harness: "codex",
								code: "cli_crashed",
								recoverable: true,
								message: `Failed to prepare Codex broker home: ${error instanceof Error ? error.message : String(error)}`,
							}),
					}),
					(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {})),
				);
				extraEnv.CODEX_HOME = codexHome;
			} else {
				const directory = yield* openProfileDirectory("codex", ports);
				if (directory) extraEnv.CODEX_HOME = directory;
			}

			const env = buildScrubbedEnv({
				sourceEnv: ports.sourceEnv ?? process.env,
				extra: extraEnv,
			});

			const proc = yield* transport
				.spawn({
					binary: ports.binaryPath,
					args: ["app-server"],
					cwd: options.cwd,
					env,
					bootId: ports.bootId ?? ports.hostId,
					containerHost,
				})
				.pipe(
					Effect.mapError(
						(error) =>
							new DriverFault({
								harness: "codex",
								code: "cli_crashed",
								recoverable: true,
								cta: "resume",
								message: error.message,
							}),
					),
				);

			let nextId = 1;
			let threadId: string | undefined;
			let activeTurnId: string | undefined;
			let model: string | undefined = options.model;
			let effort: ThinkingLevel | undefined = options.effort;
			let stderrTail = "";
			const pendingRpc = new Map<number, Deferred.Deferred<unknown, DriverFault>>();
			const mcpToolArgs = new Map<string, JsonObject>();
			let activeQueue: Queue.Enqueue<DriverEvent, Cause.Done | DriverFault> | undefined;
			const services = yield* Effect.context<never>();

			const writeJson = (payload: Record<string, unknown>): Effect.Effect<void, DriverFault> => {
				const encoded = JSON.stringify({ jsonrpc: "2.0", ...payload });
				ports.recordFrame?.("out", encoded);
				return proc.writeStdin(`${encoded}\n`).pipe(
					Effect.mapError(
						(error) =>
							new DriverFault({
								harness: "codex",
								code: "cli_crashed",
								recoverable: true,
								message: error.message,
							}),
					),
				);
			};

			const rpcRequest = (
				method: string,
				params: Record<string, unknown>,
				signal?: AbortSignal,
			): Effect.Effect<unknown, DriverFault> =>
				Effect.gen(function* () {
					if (signal?.aborted) {
						return yield* Effect.fail(
							new DriverFault({
								harness: "codex",
								code: "aborted",
								recoverable: true,
								message: "Codex RPC request aborted",
							}),
						);
					}
					const id = nextId++;
					const deferred = yield* Deferred.make<unknown, DriverFault>();
					pendingRpc.set(id, deferred);
					const onAbort = () => {
						pendingRpc.delete(id);
						void Effect.runPromise(
							Deferred.fail(
								deferred,
								new DriverFault({
									harness: "codex",
									code: "aborted",
									recoverable: true,
									message: "Codex RPC request aborted",
								}),
							).pipe(Effect.ignore),
						);
					};
					signal?.addEventListener("abort", onAbort, { once: true });

					return yield* writeJson({ id, method, params }).pipe(
						Effect.tapError(() =>
							Effect.sync(() => {
								pendingRpc.delete(id);
							}),
						),
						Effect.andThen(Deferred.await(deferred)),
						Effect.ensuring(
							Effect.sync(() => {
								signal?.removeEventListener("abort", onAbort);
								pendingRpc.delete(id);
							}),
						),
					);
				});

			const emitEvent = (event: DriverEvent) => {
				if (activeQueue) {
					Queue.offerUnsafe(activeQueue, event);
				}
			};

			const endActiveQueue = () => {
				if (activeQueue) {
					const q = activeQueue;
					activeQueue = undefined;
					Queue.endUnsafe(q);
				}
			};

			const handleServerRequest = (
				id: number | string,
				method: string,
				params: Record<string, unknown>,
			): Effect.Effect<void> =>
				Effect.gen(function* () {
					if (
						method === "item/commandExecution/requestApproval" ||
						method === "item/fileChange/requestApproval" ||
						method === "item/permissions/requestApproval" ||
						method === "mcpServer/elicitation/request"
					) {
						const ask = ports.requestInteraction ?? defaultInteractionDeny;
						const answer = yield* ask({
							callId: String(params.itemId ?? params.callId ?? id),
							kind: method.includes("elicitation") ? "elicitation" : "approval",
							title: method.includes("command")
								? "Approve command"
								: method.includes("file")
									? "Approve file change"
									: method.includes("permissions")
										? "Approve permissions"
										: "MCP input requested",
							body: String(params.command ?? params.reason ?? params.message ?? ""),
							payload: params as JsonObject,
						});
						const accepted = answer.outcome === "approved" || answer.outcome === "answered";
						if (method === "mcpServer/elicitation/request") {
							yield* writeJson({
								id,
								result: {
									action: accepted ? "accept" : "decline",
									...(answer.answers ? { content: answer.answers } : {}),
								},
							});
							return;
						}
						if (method === "item/permissions/requestApproval") {
							yield* writeJson({
								id,
								result: {
									permissions: accepted ? (params.permissions ?? {}) : {},
									scope: "turn",
								},
							});
							return;
						}
						yield* writeJson({
							id,
							result: {
								decision: accepted ? "accept" : "decline",
								...(answer.answers ? { content: answer.answers } : {}),
							},
						});
						return;
					}
					yield* writeJson({
						id,
						error: {
							code: -32601,
							message: `Unsupported Codex server request: ${method}`,
						},
					});
				}).pipe(
					Effect.catch((error) =>
						writeJson({
							id,
							error: {
								code: -32000,
								message: error instanceof Error ? error.message : String(error),
							},
						}).pipe(Effect.ignore),
					),
					Effect.asVoid,
				);

			const handleNotification = (method: string, params: Record<string, unknown>) => {
				if (method === "modelProvider/authRecoveryStarted") {
					invalidateTokenCache?.();
					emitEvent({ _tag: "AuthRecovery", detail: "token_refresh" });
					return;
				}
				if (method === "item/agentMessage/delta") {
					const delta = typeof params.delta === "string" ? params.delta : "";
					if (delta.length > 0) emitEvent({ _tag: "TextDelta", delta });
					return;
				}
				if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
					const delta = typeof params.delta === "string" ? params.delta : "";
					if (delta.length > 0) emitEvent({ _tag: "ThinkingDelta", delta });
					return;
				}
				if (method === "item/started") {
					const item = params.item as Record<string, unknown> | undefined;
					if (!item) return;
					const itemType = String(item.type ?? "");
					const callId = String(item.id ?? `codex-${nextId++}`);
					if (itemType === "commandExecution") {
						emitEvent({
							_tag: "ToolStart",
							callId,
							name: "exec_command",
							input: { command: String(item.command ?? "") },
						});
					} else if (itemType === "fileChange") {
						emitEvent({
							_tag: "ToolStart",
							callId,
							name: "apply_patch",
							input: { changes: (item.changes ?? []) as JsonObject[] },
						});
					} else if (itemType === "mcpToolCall") {
						const server = String(item.server ?? "mcp");
						const tool = String(item.tool ?? "tool");
						const toolArgs = (item.arguments as JsonObject) ?? {};
						mcpToolArgs.set(callId, toolArgs);
						emitEvent({
							_tag: "ToolStart",
							callId,
							name: `mcp__${server}__${tool}`,
							input: toolArgs,
						});
					} else if (itemType === "webSearch") {
						emitEvent({
							_tag: "ToolStart",
							callId,
							name: "web_search",
							input: { query: String(item.query ?? "") },
						});
					}
					return;
				}
				if (method === "item/completed") {
					const item = params.item as Record<string, unknown> | undefined;
					if (!item) return;
					const itemType = String(item.type ?? "");
					const callId = String(item.id ?? `codex-${nextId++}`);
					if (itemType === "commandExecution") {
						emitEvent({
							_tag: "ToolEnd",
							callId,
							name: "exec_command",
							output: String(item.aggregatedOutput ?? item.output ?? ""),
							isError: item.status === "failed",
						});
					} else if (itemType === "fileChange") {
						const changes = Array.isArray(item.changes) ? item.changes : [];
						const diffs: {
							readonly path: string;
							readonly before?: string;
							readonly after?: string;
							readonly diff?: string;
						}[] = [];
						const diffChunks: string[] = [];
						for (const rawChange of changes) {
							const change = rawChange as Record<string, unknown> | undefined;
							if (!change || typeof change.path !== "string") continue;
							const diffText = typeof change.diff === "string" ? change.diff : undefined;
							if (diffText) diffChunks.push(diffText);
							diffs.push({
								path: change.path,
								...(typeof change.before === "string" ? { before: change.before } : {}),
								...(typeof change.after === "string" ? { after: change.after } : {}),
								...(diffText ? { diff: diffText } : {}),
							});
						}
						const aggregatedDiff =
							typeof item.diff === "string" && item.diff.length > 0
								? item.diff
								: diffChunks.join("\n");
						emitEvent({
							_tag: "ToolEnd",
							callId,
							name: "apply_patch",
							isError: item.status === "failed",
							output: aggregatedDiff,
							...(diffs.length > 0 ? { diffs } : {}),
						});
					} else if (itemType === "mcpToolCall") {
						const server = String(item.server ?? "mcp");
						const tool = String(item.tool ?? "tool");
						const storedArgs = mcpToolArgs.get(callId);
						mcpToolArgs.delete(callId);
						const argObj =
							(item.arguments && typeof item.arguments === "object"
								? (item.arguments as Record<string, unknown>)
								: undefined) ?? (storedArgs as Record<string, unknown> | undefined);
						const resultObj =
							item.result && typeof item.result === "object"
								? (item.result as Record<string, unknown>)
								: undefined;
						const htmlSource =
							argObj && typeof argObj.html === "string"
								? argObj
								: resultObj && typeof resultObj.html === "string"
									? resultObj
									: undefined;
						const isError = item.status === "failed";
						const htmlRender = extractHtmlRenderPayload(tool, htmlSource, isError, server, {
							bridgeServerName: mcpServerName,
						});
						const uiSource =
							argObj && argObj.spec !== undefined
								? argObj
								: resultObj && resultObj.spec !== undefined
									? resultObj
									: undefined;
						const uiSpec = extractUiSpecPayload(tool, uiSource, isError, server, {
							bridgeServerName: mcpServerName,
						});
						const presentation = htmlRender
							? { kind: "html" as const, title: htmlRender.title, payload: htmlRender }
							: uiSpec
								? { kind: "ui" as const, title: uiSpec.title, payload: uiSpec }
								: undefined;
						emitEvent({
							_tag: "ToolEnd",
							callId,
							name: `mcp__${server}__${tool}`,
							output:
								typeof item.result === "string" ? item.result : JSON.stringify(item.result ?? ""),
							isError,
							...(presentation ? { presentation } : {}),
						});
					} else if (itemType === "webSearch") {
						emitEvent({
							_tag: "ToolEnd",
							callId,
							name: "web_search",
							isError: item.status === "failed",
							output: String(item.summary ?? ""),
						});
					}
					return;
				}
				if (method === "thread/tokenUsage/updated") {
					const usage = params.tokenUsage as Record<string, unknown> | undefined;
					const last = (usage?.last ?? usage) as Record<string, unknown> | undefined;
					if (last) {
						const inputTokens = Number(last.inputTokens ?? 0);
						const outputTokens = Number(last.outputTokens ?? 0);
						const cachedTokens = Number(last.cachedInputTokens ?? 0);
						emitEvent({
							_tag: "Usage",
							usage: {
								inputTokens,
								outputTokens,
								cachedTokens,
								reasoningTokens: null,
								totalTokens: inputTokens + outputTokens + cachedTokens,
								estimatedPlanCredits: 0,
								replay: false,
							},
						});
					}
					return;
				}
				if (method === "turn/started") {
					const turn = params.turn as Record<string, unknown> | undefined;
					if (typeof turn?.id === "string") activeTurnId = turn.id;
					return;
				}
				if (method === "turn/completed") {
					const turn = params.turn as Record<string, unknown> | undefined;
					const status = String(turn?.status ?? "completed");
					const outcome =
						status === "interrupted"
							? ("interrupted" as const)
							: status === "failed"
								? ("model_error" as const)
								: ("answered" as const);
					activeTurnId = undefined;
					const detail =
						turn?.error && typeof turn.error === "object" && "message" in turn.error
							? String((turn.error as { readonly message: unknown }).message)
							: undefined;
					emitEvent({
						_tag: "TurnCompleted",
						outcome,
						...(detail ? { detail } : {}),
						...(threadId ? { nativeSessionId: threadId } : {}),
					});
					endActiveQueue();
				}
			};

			const stdoutFiber = yield* Effect.forkScoped(
				Stream.runForEach(proc.stdoutLines, (rawLine) =>
					Effect.sync(() => {
						const trimmed = rawLine.trim();
						if (!trimmed) return;
						ports.recordFrame?.("in", trimmed);
						let msg: JsonRpcMessage;
						try {
							msg = JSON.parse(trimmed) as JsonRpcMessage;
						} catch {
							return;
						}
						if (msg.id !== undefined && msg.method === undefined) {
							const pending = pendingRpc.get(Number(msg.id));
							if (!pending) return;
							pendingRpc.delete(Number(msg.id));
							if (msg.error) {
								const errMsg =
									msg.error.message ?? `Codex RPC error ${String(msg.error.code ?? "")}`;
								void Effect.runPromise(
									Deferred.fail(pending, classifyCodexFault(errMsg)).pipe(Effect.ignore),
								);
							} else {
								void Effect.runPromise(Deferred.succeed(pending, msg.result).pipe(Effect.ignore));
							}
							return;
						}
						if (msg.id !== undefined && msg.method) {
							void Effect.runPromise(
								handleServerRequest(msg.id, msg.method, msg.params ?? {}).pipe(
									Effect.provide(services),
								),
							);
							return;
						}
						if (msg.method) {
							handleNotification(msg.method, msg.params ?? {});
						}
					}),
				),
			);

			const stderrFiber = yield* Effect.forkScoped(
				Stream.runForEach(proc.stderrLines, (line) =>
					Effect.sync(() => {
						ports.recordFrame?.("stderr", line);
						stderrTail = `${stderrTail}\n${line}`.slice(-MAX_STDERR_TAIL_BYTES);
					}),
				),
			);

			const exitFiber = yield* Effect.forkScoped(
				proc.exited.pipe(
					Effect.tap((exitInfo) =>
						Effect.sync(() => {
							const suffix = stderrTail.trim() ? `: ${stderrTail.trim().slice(-400)}` : "";
							const detail = `Codex app-server exited (${String(exitInfo.exitCode ?? exitInfo.signalCode ?? "signal")})${suffix}`;
							const fault = classifyCodexFault(detail);
							for (const [, pending] of pendingRpc) {
								void Effect.runPromise(Deferred.fail(pending, fault).pipe(Effect.ignore));
							}
							pendingRpc.clear();
							if (activeQueue) {
								if (exitInfo.exitCode !== 0) {
									emitEvent({ _tag: "Error", fault });
								}
								emitEvent({
									_tag: "TurnCompleted",
									outcome: "model_error",
									detail,
									...(threadId ? { nativeSessionId: threadId } : {}),
								});
								endActiveQueue();
							}
						}),
					),
				),
			);

			yield* Effect.addFinalizer(() =>
				Effect.all(
					[
						Fiber.interrupt(stdoutFiber).pipe(Effect.ignore),
						Fiber.interrupt(stderrFiber).pipe(Effect.ignore),
						Fiber.interrupt(exitFiber).pipe(Effect.ignore),
					],
					{ discard: true },
				),
			);

			yield* rpcRequest(
				"initialize",
				{
					clientInfo: { name: "hudson", version: "1.0.0" },
					capabilities: { experimentalApi: true },
				},
				options.signal,
			);
			yield* writeJson({ method: "initialized", params: {} });

			if (authMode === "local_login") {
				const accountRes = (yield* rpcRequest("account/read", {}, options.signal)) as
					| { readonly account?: { readonly type?: string } }
					| undefined;
				if (accountRes?.account?.type !== "chatgpt") {
					return yield* Effect.fail(
						new DriverFault({
							harness: "codex",
							code: "auth_required",
							recoverable: true,
							cta: "reauthenticate",
							message: "Codex local_login requires an active ChatGPT subscription session",
						}),
					);
				}
			}

			const mcpThreadConfig = options.mcpBridgeUrl
				? {
						config: {
							[`mcp_servers.${mcpServerName}`]: {
								url: options.mcpBridgeUrl,
								bearer_token_env_var: "HUDSON_MCP_BRIDGE_TOKEN",
							},
							"shell_environment_policy.exclude": ["HUDSON_MCP_BRIDGE_TOKEN"],
						},
					}
				: {};

			if (options.resumeSessionId) {
				const resumed = (yield* rpcRequest(
					"thread/resume",
					{
						threadId: options.resumeSessionId,
						cwd: options.cwd,
						sandbox: codexSandboxMode(accessLevel),
						approvalPolicy: codexApprovalPolicy(accessLevel),
						...mcpThreadConfig,
					},
					options.signal,
				)) as { readonly thread?: { readonly id?: string } } | undefined;
				threadId = resumed?.thread?.id ?? options.resumeSessionId;
			} else if (options.forkFromSessionId) {
				const forked = (yield* rpcRequest(
					"thread/fork",
					{
						threadId: options.forkFromSessionId,
						cwd: options.cwd,
						sandbox: codexSandboxMode(accessLevel),
						approvalPolicy: codexApprovalPolicy(accessLevel),
						...mcpThreadConfig,
					},
					options.signal,
				)) as { readonly thread?: { readonly id?: string } } | undefined;
				threadId = forked?.thread?.id;
			} else {
				const started = (yield* rpcRequest(
					"thread/start",
					{
						cwd: options.cwd,
						...(options.model ? { model: options.model } : {}),
						sandbox: codexSandboxMode(accessLevel),
						approvalPolicy: codexApprovalPolicy(accessLevel),
						...mcpThreadConfig,
					},
					options.signal,
				)) as { readonly thread?: { readonly id?: string } } | undefined;
				threadId = started?.thread?.id;
			}

			const interruptTurn = (): Effect.Effect<void, DriverFault> => {
				if (!threadId || !activeTurnId) return Effect.void;
				return rpcRequest("turn/interrupt", { threadId, turnId: activeTurnId }).pipe(Effect.ignore);
			};

			const session: ExternalSession = {
				kind: "codex",
				autonomy,
				capabilities: CODEX_CAPABILITIES,
				processIdentity: () => proc.identity,
				runTurn: (request: DriverTurnRequest): Stream.Stream<DriverEvent, DriverFault> =>
					Stream.callback<DriverEvent, DriverFault>((queue) =>
						Effect.gen(function* () {
							if (autonomy === "interactive_only" && !request.humanToken && !request.mission) {
								Queue.failCauseUnsafe(
									queue,
									Cause.fail(
										new DriverFault({
											harness: "codex",
											code: "auth_required",
											recoverable: true,
											message: "Codex local_login requires verified human turn token",
										}),
									),
								);
								return;
							}
							if (!threadId) {
								Queue.failCauseUnsafe(
									queue,
									Cause.fail(
										new DriverFault({
											harness: "codex",
											code: "protocol_error",
											recoverable: false,
											message: "Codex thread not initialized",
										}),
									),
								);
								return;
							}

							activeQueue = queue;
							const inputBlocks: Record<string, unknown>[] = [
								{ type: "text", text: request.promptText },
							];
							for (const image of request.images ?? []) {
								inputBlocks.push({
									type: "image",
									url: `data:${image.mediaType};base64,${image.dataBase64}`,
								});
							}

							let sandboxPolicyObj: Record<string, unknown>;
							try {
								sandboxPolicyObj = codexSandboxPolicy(accessLevel, options.cwd, containerHost);
							} catch (error) {
								activeQueue = undefined;
								const fault =
									error instanceof DriverFault
										? error
										: new DriverFault({
												harness: "codex",
												code: "sandbox_unavailable",
												recoverable: false,
												message: error instanceof Error ? error.message : String(error),
											});
								Queue.failCauseUnsafe(queue, Cause.fail(fault));
								return;
							}

							const startExit = yield* Effect.exit(
								rpcRequest(
									"turn/start",
									{
										threadId,
										input: inputBlocks,
										sandboxPolicy: sandboxPolicyObj,
										approvalPolicy: codexApprovalPolicy(accessLevel),
										...(model ? { model } : {}),
										...(effort ? { effort } : {}),
									},
									request.signal,
								),
							);

							if (!Exit.isSuccess(startExit)) {
								activeQueue = undefined;
								const reason = startExit.cause.reasons[0];
								const fault =
									reason && "error" in reason && reason.error instanceof DriverFault
										? reason.error
										: new DriverFault({
												harness: "codex",
												code: "protocol_error",
												recoverable: true,
												message: "Codex turn/start failed",
											});
								Queue.failCauseUnsafe(queue, Cause.fail(fault));
								return;
							}

							const started = startExit.value as
								| { readonly turn?: { readonly id?: string } }
								| undefined;
							if (activeQueue === queue && typeof started?.turn?.id === "string") {
								activeTurnId = started.turn.id;
							}
							if (activeQueue === queue && threadId) {
								Queue.offerUnsafe(queue, { _tag: "SessionBound", nativeSessionId: threadId });
							}

							const onAbort = () => {
								void Effect.runPromise(interruptTurn().pipe(Effect.provide(services)));
							};
							request.signal?.addEventListener("abort", onAbort, { once: true });
							yield* Effect.addFinalizer(() =>
								Effect.sync(() => {
									request.signal?.removeEventListener("abort", onAbort);
									if (activeQueue === queue) activeQueue = undefined;
								}),
							);
						}),
					),
				steerTurn: (request: DriverSteerRequest) =>
					Effect.gen(function* () {
						if (autonomy === "interactive_only" && !request.humanToken && !request.mission) {
							return yield* Effect.fail(
								new DriverFault({
									harness: "codex",
									code: "auth_required",
									recoverable: true,
									message: "Codex local_login requires verified human turn token",
								}),
							);
						}
						const expectedTurnId = request.expectedTurnId ?? activeTurnId;
						if (!threadId || !expectedTurnId) {
							return yield* Effect.fail(
								new DriverFault({
									harness: "codex",
									code: "protocol_error",
									recoverable: true,
									message: "Codex has no active turn to steer",
								}),
							);
						}
						yield* rpcRequest("turn/steer", {
							threadId,
							expectedTurnId,
							input: [{ type: "text", text: request.text }],
						});
					}),
				interruptTurn,
				injectHistory: (capsuleText: string) => {
					if (!threadId || activeQueue !== undefined) return Effect.succeed(false);
					return rpcRequest("thread/inject_items", {
						threadId,
						items: [
							{
								type: "message",
								role: "user",
								content: [{ type: "input_text", text: capsuleText }],
							},
						],
					}).pipe(
						Effect.as(true),
						Effect.orElseSucceed(() => false),
					);
				},
				revertTurn: (turnIndex: number) => {
					if (!threadId) return Effect.succeed(false);
					return rpcRequest("thread/revert", { threadId, turnIndex }).pipe(
						Effect.as(true),
						Effect.orElseSucceed(() => false),
					);
				},
				configure: (change: DriverConfigChange) =>
					Effect.sync(() => {
						if (change.model !== undefined) model = change.model;
						if (change.effort !== undefined) effort = change.effort;
					}),
			};

			return session;
		});
	}
}

export function makeCodexDriver(ports: ExternalDriverRuntimePorts): {
	readonly open: (
		options: DriverStartOptions,
	) => Effect.Effect<ExternalSession, DriverFault, Scope.Scope>;
} {
	const driver = new CodexAppServerDriver(ports);
	return { open: (options) => driver.open(options) };
}

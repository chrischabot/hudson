import type { JsonObject } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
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
} from "../types.ts";
import {
	assertClaudePermissionMode,
	buildClaudeFileDiff,
	classifyClaudeFault,
	extractClaudeToolResultText,
	formatClaudeUserContent,
	verifyClaudeSubscriptionStatus,
} from "./claude-support.ts";
import { buildScrubbedEnv } from "./env.ts";
import {
	defaultInteractionDeny,
	extractHtmlRenderPayload,
	extractUiSpecPayload,
} from "./helpers.ts";
import { bunProcessTransport } from "./process.ts";
import { openProfileDirectory } from "./profile-directory.ts";
import {
	CLAUDE_CAPABILITIES,
	type ExternalDriverRuntimePorts,
	MAX_STDERR_TAIL_BYTES,
} from "./types.ts";

export class ClaudeCliDriver {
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
						harness: "claude",
						code: "sandbox_unavailable",
						recoverable: false,
						message: "Claude sealed access is container-only",
					}),
				);
			}
			if (accessLevel === "full" && !containerHost && process.getuid?.() === 0) {
				return yield* Effect.fail(
					new DriverFault({
						harness: "claude",
						code: "sandbox_unavailable",
						recoverable: false,
						message: "Claude bypassPermissions is prohibited as root (uid 0)",
					}),
				);
			}
			if (options.permissionMode) {
				yield* assertClaudePermissionMode(options.permissionMode, accessLevel, containerHost);
			}

			const claudeConfigDir = yield* openProfileDirectory("claude", ports);
			const extraEnv: Record<string, string> = {
				CLAUDE_CODE_ENTRYPOINT: "hudson",
				...(claudeConfigDir ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {}),
			};
			const env = buildScrubbedEnv({
				sourceEnv: ports.sourceEnv ?? process.env,
				extra: extraEnv,
			});

			const transport = ports.transport ?? bunProcessTransport;
			yield* verifyClaudeSubscriptionStatus(ports.binaryPath, env, { transport });

			const mcpServerName = ports.mcpServerName ?? "hudson";
			const args = [
				"-p",
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
				"--verbose",
				"--include-partial-messages",
				"--permission-prompt-tool",
				"stdio",
				"--replay-user-messages",
				"--setting-sources",
				"",
			];
			if (options.model) args.push("--model", options.model);
			if (options.effort) args.push("--effort", options.effort);
			if (options.permissionMode) args.push("--permission-mode", options.permissionMode);
			if (options.resumeSessionId) {
				args.push("--resume", options.resumeSessionId);
			} else if (options.forkFromSessionId) {
				args.push("--resume", options.forkFromSessionId, "--fork-session");
			}
			if (accessLevel !== "full") {
				const deniedRoots = [ports.hudsonHome, ...(ports.threadDir ? [ports.threadDir] : [])];
				const deniedPatterns = deniedRoots.flatMap((root) => [root, `${root}/**`]);
				const toClaudeAbsRuleRoot = (root: string): string =>
					root.startsWith("//") ? root : root.startsWith("/") ? `/${root}` : root;
				args.push(
					"--settings",
					JSON.stringify({
						sandbox: {
							enabled: true,
							autoAllowBashIfSandboxed: false,
							allowUnsandboxedCommands: false,
							filesystem: {
								denyRead: deniedPatterns,
								denyWrite: deniedPatterns,
							},
						},
						permissions: {
							...(options.mcpBridgeUrl ? { allow: [`mcp__${mcpServerName}__*`] } : {}),
							deny: deniedRoots.flatMap((root) => {
								const ruleRoot = toClaudeAbsRuleRoot(root);
								return [
									`Read(${ruleRoot}/**)`,
									`Edit(${ruleRoot}/**)`,
									`Write(${ruleRoot}/**)`,
									`Bash(*${root}*)`,
									`Grep(${ruleRoot}/**)`,
									`Glob(${ruleRoot}/**)`,
								];
							}),
						},
					}),
				);
			} else if (options.mcpBridgeUrl && options.permissionMode !== "bypassPermissions") {
				args.push(
					"--settings",
					JSON.stringify({
						permissions: {
							allow: [`mcp__${mcpServerName}__*`],
						},
					}),
				);
			}

			const proc = yield* transport
				.spawn({
					binary: ports.binaryPath,
					args,
					cwd: options.cwd,
					env,
					bootId: ports.bootId ?? ports.hostId,
					containerHost,
				})
				.pipe(
					Effect.mapError(
						(error) =>
							new DriverFault({
								harness: "claude",
								code: "cli_crashed",
								recoverable: true,
								cta: "resume",
								message: error.message,
							}),
					),
				);

			let sessionId: string | undefined;
			let initialized = false;
			let turnActive = false;
			let childExited = false;
			let exitFault: DriverFault | undefined;
			let stderrTail = "";
			let heldResult: Record<string, unknown> | undefined;
			const heldRootFrames: Record<string, unknown>[] = [];
			const echoedPromptUuids = new Set<string>();
			const steerUuids = new Set<string>();
			const toolNames = new Map<string, string>();
			const toolInputs = new Map<string, JsonObject>();
			const controlAborts = new Map<string, AbortController>();
			const pendingControlResponses = new Map<string, Deferred.Deferred<string | undefined>>();
			let activeQueue: Queue.Enqueue<DriverEvent, Cause.Done | DriverFault> | undefined;
			const services = yield* Effect.context<never>();

			const claudeExitedFault = (): DriverFault =>
				exitFault ??
				new DriverFault({
					harness: "claude",
					code: "cli_crashed",
					recoverable: true,
					cta: "resume",
					message: "Claude CLI process exited before handling request",
				});

			const emitEvent = (event: DriverEvent) => {
				if (activeQueue) Queue.offerUnsafe(activeQueue, event);
			};
			const endActiveQueue = () => {
				if (activeQueue) {
					const q = activeQueue;
					activeQueue = undefined;
					Queue.endUnsafe(q);
				}
			};

			const writeFrame = (frame: Record<string, unknown>): Effect.Effect<void, DriverFault> => {
				if (childExited || proc.isExited()) {
					return Effect.fail(claudeExitedFault());
				}
				const encoded = JSON.stringify(frame);
				if (ports.recordFrame) {
					const bearer = options.mcpBearerToken;
					const scrubbed = bearer ? encoded.replaceAll(bearer, "[REDACTED]") : encoded;
					ports.recordFrame("out", scrubbed);
				}
				return proc.writeStdin(`${encoded}\n`).pipe(
					Effect.mapError(
						(error) =>
							new DriverFault({
								harness: "claude",
								code: "cli_crashed",
								recoverable: true,
								message: error.message,
							}),
					),
					Effect.andThen(
						Effect.suspend(() =>
							childExited || proc.isExited() ? Effect.fail(claudeExitedFault()) : Effect.void,
						),
					),
				);
			};

			const emitResultFrame = (frame: Record<string, unknown>) => {
				turnActive = false;
				const usage = frame.usage as Record<string, unknown> | undefined;
				if (usage) {
					const inputTokens = Number(usage.input_tokens ?? 0);
					const outputTokens = Number(usage.output_tokens ?? 0);
					const cachedTokens = Number(usage.cache_read_input_tokens ?? 0);
					const cacheWriteTokens = Number(usage.cache_creation_input_tokens ?? 0);
					emitEvent({
						_tag: "Usage",
						usage: {
							inputTokens,
							outputTokens,
							cachedTokens,
							reasoningTokens: null,
							totalTokens: inputTokens + outputTokens + cachedTokens + cacheWriteTokens,
							estimatedPlanCredits: 0,
							replay: false,
						},
					});
				}
				const isError = frame.is_error === true;
				const subtype = String(frame.subtype ?? "");
				const detail = typeof frame.result === "string" && isError ? frame.result : undefined;
				if (isError && detail) {
					emitEvent({ _tag: "Error", fault: classifyClaudeFault(detail) });
				}
				emitEvent({
					_tag: "TurnCompleted",
					outcome: subtype === "interrupted" ? "interrupted" : isError ? "model_error" : "answered",
					...(detail ? { detail } : {}),
					...(sessionId ? { nativeSessionId: sessionId } : {}),
				});
				endActiveQueue();
			};

			const handleControlRequest = (frame: Record<string, unknown>): Effect.Effect<void> => {
				const requestId = String(frame.request_id ?? "");
				const request = (frame.request ?? {}) as Record<string, unknown>;
				const subtype = String(request.subtype ?? "");
				const localAbort = new AbortController();
				if (requestId) controlAborts.set(requestId, localAbort);

				return Effect.gen(function* () {
					if (subtype === "can_use_tool") {
						const input = (request.input ?? {}) as Record<string, unknown>;
						// invariant(AD-46): unconditionally deny dangerouslyDisableSandbox on Claude tool permission requests.
						if (input.dangerouslyDisableSandbox === true) {
							yield* writeFrame({
								type: "control_response",
								response: {
									subtype: "success",
									request_id: requestId,
									response: {
										behavior: "deny",
										message: "dangerouslyDisableSandbox is prohibited by Hudson policy",
									},
								},
							});
							return;
						}
						const ask = ports.requestInteraction ?? defaultInteractionDeny;
						const answer = yield* ask({
							callId: String(request.tool_use_id ?? requestId),
							kind: "approval",
							title: `Approve ${String(request.tool_name ?? "tool")}`,
							body: JSON.stringify(input),
							payload: request as JsonObject,
							signal: localAbort.signal,
						});
						if (localAbort.signal.aborted) return;
						yield* writeFrame({
							type: "control_response",
							response: {
								subtype: "success",
								request_id: requestId,
								response:
									answer.outcome === "approved" || answer.outcome === "answered"
										? { behavior: "allow", updatedInput: input }
										: { behavior: "deny", message: "Denied by owner" },
							},
						});
						return;
					}
					if (subtype === "elicitation" || subtype === "user_dialog") {
						const ask = ports.requestInteraction ?? defaultInteractionDeny;
						const answer = yield* ask({
							callId: requestId,
							kind: "elicitation",
							title: String(request.title ?? "Claude input requested"),
							body: String(request.message ?? ""),
							payload: request as JsonObject,
							signal: localAbort.signal,
						});
						if (localAbort.signal.aborted) return;
						yield* writeFrame({
							type: "control_response",
							response: {
								subtype: "success",
								request_id: requestId,
								response: {
									action:
										answer.outcome === "answered" || answer.outcome === "approved"
											? "accept"
											: "decline",
									...(answer.answers ? { content: answer.answers } : {}),
								},
							},
						});
						return;
					}
					yield* writeFrame({
						type: "control_response",
						response: { subtype: "success", request_id: requestId, response: {} },
					});
				}).pipe(
					Effect.catch((error) => {
						if (localAbort.signal.aborted) return Effect.void;
						return writeFrame({
							type: "control_response",
							response: {
								subtype: "error",
								request_id: requestId,
								error: error instanceof Error ? error.message : String(error),
							},
						}).pipe(Effect.ignore);
					}),
					Effect.ensuring(
						Effect.sync(() => {
							if (requestId) controlAborts.delete(requestId);
						}),
					),
					Effect.asVoid,
				);
			};

			const processFrame = (frame: Record<string, unknown>): void => {
				const type = String(frame.type ?? "");
				if (type === "control_response") {
					const response = frame.response as Record<string, unknown> | undefined;
					const reqId =
						typeof response?.request_id === "string"
							? response.request_id
							: typeof frame.request_id === "string"
								? frame.request_id
								: "";
					if (reqId) {
						const pending = pendingControlResponses.get(reqId);
						if (pending) {
							pendingControlResponses.delete(reqId);
							const errorDetail =
								response?.subtype === "error"
									? typeof response.error === "string"
										? response.error
										: "Claude control_request failed"
									: undefined;
							void Effect.runPromise(Deferred.succeed(pending, errorDetail).pipe(Effect.ignore));
						}
					}
					return;
				}
				if (type === "system" && frame.subtype === "init") {
					initialized = true;
					if (typeof frame.session_id === "string") {
						sessionId = frame.session_id;
						emitEvent({
							_tag: "SessionBound",
							nativeSessionId: frame.session_id,
							...(typeof frame.claude_code_version === "string"
								? { version: frame.claude_code_version }
								: {}),
						});
					}
					const backlog = heldRootFrames.splice(0);
					for (const queued of backlog) processFrame(queued);
					return;
				}
				if (!initialized) {
					heldRootFrames.push(frame);
					return;
				}
				if (type === "control_request") {
					void Effect.runPromise(handleControlRequest(frame).pipe(Effect.provide(services)));
					return;
				}
				if (type === "control_cancel_request") {
					const reqId = String(frame.request_id ?? "");
					const controller = controlAborts.get(reqId);
					if (controller) {
						controlAborts.delete(reqId);
						controller.abort(new Error("Cancelled by Claude control_cancel_request"));
					}
					return;
				}
				if (type === "user") {
					const message = frame.message as Record<string, unknown> | undefined;
					const content = message?.content;
					if (
						typeof content === "string" &&
						content.trimStart().startsWith("<task-notification>")
					) {
						return;
					}
					const isSteerUuid = typeof frame.uuid === "string" && steerUuids.has(frame.uuid);
					if (typeof frame.uuid === "string") {
						echoedPromptUuids.delete(frame.uuid);
						steerUuids.delete(frame.uuid);
					}
					if (Array.isArray(content)) {
						for (const rawBlock of content) {
							const block = rawBlock as Record<string, unknown> | undefined;
							if (block?.type !== "tool_result") continue;
							const callId = String(block.tool_use_id ?? "");
							const rawToolName = toolNames.get(callId) ?? "external_tool";
							const toolInput = toolInputs.get(callId);
							const fileDiff = buildClaudeFileDiff(rawToolName, toolInput);
							const isError = block.is_error === true;
							const htmlRender = extractHtmlRenderPayload(
								rawToolName,
								toolInput,
								isError,
								undefined,
								{
									bridgeServerName: mcpServerName,
								},
							);
							const uiSpec = extractUiSpecPayload(rawToolName, toolInput, isError, undefined, {
								bridgeServerName: mcpServerName,
							});
							const presentation = htmlRender
								? { kind: "html" as const, title: htmlRender.title, payload: htmlRender }
								: uiSpec
									? { kind: "ui" as const, title: uiSpec.title, payload: uiSpec }
									: undefined;
							toolNames.delete(callId);
							toolInputs.delete(callId);
							emitEvent({
								_tag: "ToolEnd",
								callId,
								name: rawToolName,
								output: extractClaudeToolResultText(block.content),
								isError,
								...(fileDiff ? { diffs: [fileDiff] } : {}),
								...(presentation ? { presentation } : {}),
							});
						}
					}
					if (isSteerUuid && heldResult) {
						const priorUsage = heldResult.usage as Record<string, unknown> | undefined;
						if (priorUsage) {
							const inputTokens = Number(priorUsage.input_tokens ?? 0);
							const outputTokens = Number(priorUsage.output_tokens ?? 0);
							const cachedTokens = Number(priorUsage.cache_read_input_tokens ?? 0);
							const cacheWriteTokens = Number(priorUsage.cache_creation_input_tokens ?? 0);
							emitEvent({
								_tag: "Usage",
								usage: {
									inputTokens,
									outputTokens,
									cachedTokens,
									reasoningTokens: null,
									totalTokens: inputTokens + outputTokens + cachedTokens + cacheWriteTokens,
									estimatedPlanCredits: 0,
									replay: false,
								},
							});
						}
						heldResult = undefined;
						return;
					}
					if (echoedPromptUuids.size === 0 && heldResult) {
						const pending = heldResult;
						heldResult = undefined;
						emitResultFrame(pending);
					}
					return;
				}
				if (type === "stream_event") {
					const event = frame.event as Record<string, unknown> | undefined;
					if (!event) return;
					if (event.type === "content_block_delta") {
						const delta = event.delta as Record<string, unknown> | undefined;
						if (
							delta?.type === "text_delta" &&
							typeof delta.text === "string" &&
							delta.text.length > 0
						) {
							emitEvent({ _tag: "TextDelta", delta: delta.text });
						} else if (
							delta?.type === "thinking_delta" &&
							typeof delta.thinking === "string" &&
							delta.thinking.length > 0
						) {
							emitEvent({ _tag: "ThinkingDelta", delta: delta.thinking });
						}
					}
					return;
				}
				if (type === "assistant") {
					const message = frame.message as Record<string, unknown> | undefined;
					if (message?.model === "<synthetic>") return;
					const content = Array.isArray(message?.content)
						? (message.content as Record<string, unknown>[])
						: [];
					for (const block of content) {
						if (block.type === "tool_use") {
							const callId = String(block.id ?? "");
							const rawToolName = String(block.name ?? "external_tool");
							const input = (block.input as JsonObject) ?? {};
							if (callId) {
								toolNames.set(callId, rawToolName);
								toolInputs.set(callId, input);
							}
							emitEvent({
								_tag: "ToolStart",
								callId,
								name: rawToolName,
								input,
							});
						}
					}
					return;
				}
				if (type === "tool_result") {
					const callId = String(frame.tool_use_id ?? "");
					const rawToolName =
						typeof frame.tool_name === "string"
							? frame.tool_name
							: (toolNames.get(callId) ?? "external_tool");
					const toolInput = toolInputs.get(callId);
					const fileDiff = buildClaudeFileDiff(rawToolName, toolInput);
					const isError = frame.is_error === true;
					const htmlRender = extractHtmlRenderPayload(rawToolName, toolInput, isError, undefined, {
						bridgeServerName: mcpServerName,
					});
					const uiSpec = extractUiSpecPayload(rawToolName, toolInput, isError, undefined, {
						bridgeServerName: mcpServerName,
					});
					const presentation = htmlRender
						? { kind: "html" as const, title: htmlRender.title, payload: htmlRender }
						: uiSpec
							? { kind: "ui" as const, title: uiSpec.title, payload: uiSpec }
							: undefined;
					toolNames.delete(callId);
					toolInputs.delete(callId);
					emitEvent({
						_tag: "ToolEnd",
						callId,
						name: rawToolName,
						output: extractClaudeToolResultText(frame.content),
						isError,
						...(fileDiff ? { diffs: [fileDiff] } : {}),
						...(presentation ? { presentation } : {}),
					});
					return;
				}
				if (type === "result") {
					const isTerminalNow =
						frame.is_error === true || String(frame.subtype ?? "") === "interrupted";
					if (steerUuids.size > 0 && !isTerminalNow) {
						heldResult = frame;
						return;
					}
					echoedPromptUuids.clear();
					steerUuids.clear();
					heldResult = undefined;
					emitResultFrame(frame);
				}
			};

			const stdoutFiber = yield* Effect.forkScoped(
				Stream.runForEach(proc.stdoutLines, (rawLine) =>
					Effect.sync(() => {
						const trimmed = rawLine.trim();
						if (!trimmed) return;
						ports.recordFrame?.("in", trimmed);
						try {
							const parsed: unknown = JSON.parse(trimmed);
							if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
								processFrame(parsed as Record<string, unknown>);
							}
						} catch {
							// external(claude-cli): ignore non-JSON stdout lines emitted during CLI startup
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
							const detail = `Claude CLI exited (${String(exitInfo.exitCode ?? exitInfo.signalCode ?? "signal")})${suffix}`;
							childExited = true;
							exitFault = classifyClaudeFault(detail);
							turnActive = false;
							for (const controller of controlAborts.values()) {
								controller.abort(new Error("Claude CLI exited"));
							}
							controlAborts.clear();
							for (const [, pending] of pendingControlResponses) {
								void Effect.runPromise(
									Deferred.succeed(
										pending,
										"Claude CLI exited before responding to control_request",
									).pipe(Effect.ignore),
								);
							}
							pendingControlResponses.clear();
							echoedPromptUuids.clear();
							steerUuids.clear();
							if (heldResult && activeQueue) {
								const pending = heldResult;
								heldResult = undefined;
								emitResultFrame(pending);
								return;
							}
							if (activeQueue) {
								if (exitInfo.exitCode !== 0) {
									emitEvent({ _tag: "Error", fault: exitFault });
								}
								emitEvent({
									_tag: "TurnCompleted",
									outcome: "model_error",
									detail,
									...(sessionId ? { nativeSessionId: sessionId } : {}),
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

			let mcpReadyDeferred: Deferred.Deferred<string | undefined> | undefined;
			let mcpReqId: string | undefined;
			if (options.mcpBridgeUrl && options.mcpBearerToken) {
				mcpReqId = `mcp_${hexEncode(randomBytes(6))}`;
				mcpReadyDeferred = yield* Deferred.make<string | undefined>();
				pendingControlResponses.set(mcpReqId, mcpReadyDeferred);
				yield* writeFrame({
					type: "control_request",
					request_id: mcpReqId,
					request: {
						subtype: "mcp_set_servers",
						servers: {
							[mcpServerName]: {
								type: "http",
								url: options.mcpBridgeUrl,
								headers: {
									Authorization: `Bearer ${options.mcpBearerToken}`,
								},
							},
						},
					},
				});
			}

			const interruptTurn = (): Effect.Effect<void, DriverFault> => {
				const reqId = `int_${hexEncode(randomBytes(6))}`;
				return writeFrame({
					type: "control_request",
					request_id: reqId,
					request: { subtype: "interrupt" },
				});
			};

			const session: ExternalSession = {
				kind: "claude",
				autonomy: "interactive_only",
				capabilities: CLAUDE_CAPABILITIES,
				processIdentity: () => proc.identity,
				runTurn: (request: DriverTurnRequest): Stream.Stream<DriverEvent, DriverFault> =>
					Stream.callback<DriverEvent, DriverFault>((queue) =>
						Effect.gen(function* () {
							if (!request.humanToken && !request.mission) {
								Queue.failCauseUnsafe(
									queue,
									Cause.fail(
										new DriverFault({
											harness: "claude",
											code: "auth_required",
											recoverable: true,
											message: "Claude interactive_only requires verified human turn token",
										}),
									),
								);
								return;
							}
							if (childExited || proc.isExited()) {
								Queue.failCauseUnsafe(queue, Cause.fail(claudeExitedFault()));
								return;
							}
							if (mcpReadyDeferred !== undefined) {
								const ready = mcpReadyDeferred;
								const reqId = mcpReqId;
								mcpReadyDeferred = undefined;
								mcpReqId = undefined;
								const waited = yield* Deferred.await(ready).pipe(
									Effect.timeoutOption(Duration.seconds(10)),
								);
								if (reqId) pendingControlResponses.delete(reqId);
								if (childExited || proc.isExited()) {
									Queue.failCauseUnsafe(queue, Cause.fail(claudeExitedFault()));
									return;
								}
								if (request.signal?.aborted) {
									Queue.failCauseUnsafe(
										queue,
										Cause.fail(
											new DriverFault({
												harness: "claude",
												code: "aborted",
												recoverable: true,
												message: "Claude turn aborted",
											}),
										),
									);
									return;
								}
								if (waited._tag === "Some" && waited.value) {
									Queue.offerUnsafe(queue, {
										_tag: "Error",
										fault: classifyClaudeFault(waited.value),
									});
								}
							}

							activeQueue = queue;
							heldResult = undefined;
							echoedPromptUuids.clear();
							steerUuids.clear();
							const promptUuid = `u_${hexEncode(randomBytes(8))}`;
							echoedPromptUuids.add(promptUuid);
							const content = formatClaudeUserContent(request.promptText, request.images);
							turnActive = true;

							const writeExit = yield* Effect.exit(
								writeFrame({
									type: "user",
									uuid: promptUuid,
									message: { role: "user", content },
								}),
							);
							if (!Exit.isSuccess(writeExit) || childExited || proc.isExited()) {
								turnActive = false;
								activeQueue = undefined;
								const reason = Exit.isFailure(writeExit) ? writeExit.cause.reasons[0] : undefined;
								const fault =
									reason && "error" in reason && reason.error instanceof DriverFault
										? reason.error
										: claudeExitedFault();
								Queue.failCauseUnsafe(queue, Cause.fail(fault));
								return;
							}

							if (activeQueue === queue && sessionId) {
								Queue.offerUnsafe(queue, { _tag: "SessionBound", nativeSessionId: sessionId });
							}

							const onAbort = () => {
								void Effect.runPromise(
									interruptTurn().pipe(Effect.provide(services), Effect.ignore),
								);
							};
							request.signal?.addEventListener("abort", onAbort, { once: true });
							yield* Effect.addFinalizer(() =>
								Effect.sync(() => {
									request.signal?.removeEventListener("abort", onAbort);
									turnActive = false;
									if (activeQueue === queue) activeQueue = undefined;
								}),
							);
						}),
					),
				steerTurn: (request: DriverSteerRequest) =>
					Effect.gen(function* () {
						if (!request.humanToken && !request.mission) {
							return yield* Effect.fail(
								new DriverFault({
									harness: "claude",
									code: "auth_required",
									recoverable: true,
									message: "Claude interactive_only requires verified human turn token",
								}),
							);
						}
						if (!turnActive || activeQueue === undefined) {
							return yield* Effect.fail(
								new DriverFault({
									harness: "claude",
									code: "protocol_error",
									recoverable: true,
									message: "Claude has no active turn to steer",
								}),
							);
						}
						const uuid = `u_${hexEncode(randomBytes(8))}`;
						echoedPromptUuids.add(uuid);
						steerUuids.add(uuid);
						yield* writeFrame({
							type: "user",
							uuid,
							message: { role: "user", content: request.text },
						});
					}),
				interruptTurn,
				configure: (change: DriverConfigChange) =>
					Effect.gen(function* () {
						if (change.model) {
							const reqId = `cfg_${hexEncode(randomBytes(6))}`;
							yield* writeFrame({
								type: "control_request",
								request_id: reqId,
								request: { subtype: "set_model", model: change.model },
							});
						}
						if (change.permissionMode) {
							yield* assertClaudePermissionMode(change.permissionMode, accessLevel, containerHost);
							const reqId = `cfg_${hexEncode(randomBytes(6))}`;
							yield* writeFrame({
								type: "control_request",
								request_id: reqId,
								request: { subtype: "set_permission_mode", mode: change.permissionMode },
							});
						}
					}),
			};

			return session;
		});
	}
}

export function makeClaudeDriver(ports: ExternalDriverRuntimePorts): {
	readonly open: (
		options: DriverStartOptions,
	) => Effect.Effect<ExternalSession, DriverFault, Scope.Scope>;
} {
	const driver = new ClaudeCliDriver(ports);
	return { open: (options) => driver.open(options) };
}

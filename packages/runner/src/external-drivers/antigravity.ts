import { chmod, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { JsonObject } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
	DEFAULT_SAFE_ASSET_MAX_BYTES,
	hasDeniedCredentialSegment,
	readSafeWorkspaceAsset,
} from "../mcp-bridge.ts";
import {
	type DriverConfigChange,
	type DriverEvent,
	DriverFault,
	type DriverStartOptions,
	type DriverTurnRequest,
	type ExternalSession,
} from "../types.ts";
import { buildScrubbedEnv } from "./env.ts";
import {
	compareSemver,
	defaultInteractionDeny,
	extractHtmlRenderPayload,
	extractUiSpecPayload,
	isInsideRoot,
	sanitizeAntigravityToolPayload,
} from "./helpers.ts";
import { bunProcessTransport } from "./process.ts";
import { openProfileDirectory } from "./profile-directory.ts";
import {
	ANTIGRAVITY_CAPABILITIES,
	type DriverInteractionOption,
	type ExternalDriverRuntimePorts,
	type JsonRpcMessage,
	MAX_STDERR_TAIL_BYTES,
	MIN_ANTIGRAVITY_VERSION,
} from "./types.ts";

function classifyAntigravityFault(detail: string): DriverFault {
	const lower = detail.toLowerCase();
	if (
		lower.includes("quota_exhausted") ||
		lower.includes("resource_exhausted") ||
		lower.includes("quota")
	) {
		return new DriverFault({
			harness: "antigravity",
			code: "quota_exceeded",
			recoverable: true,
			cta: "switch_to_native",
			message: detail,
		});
	}
	if (lower.includes("unauthenticated") || lower.includes("auth") || lower.includes("login")) {
		return new DriverFault({
			harness: "antigravity",
			code: "auth_required",
			recoverable: true,
			cta: "reauthenticate",
			message: detail,
		});
	}
	return new DriverFault({
		harness: "antigravity",
		code: "cli_crashed",
		recoverable: true,
		cta: "resume",
		message: detail,
	});
}

export class AntigravityAcpDriver {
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
						harness: "antigravity",
						code: "sandbox_unavailable",
						recoverable: false,
						message: "Antigravity sealed access is container-only",
					}),
				);
			}

			const mcpServerName = ports.mcpServerName ?? "hudson";
			const shortBoot = ports.hostId.slice(-8);
			const tmpDir = join(
				ports.hudsonHome,
				"tmp",
				"agy",
				`run-${process.pid}-${shortBoot}-${hexEncode(randomBytes(4))}`,
			);
			const ownerMarkerPath = join(tmpDir, ".owner.json");

			yield* Effect.acquireRelease(
				Effect.tryPromise({
					try: async () => {
						await mkdir(tmpDir, { recursive: true, mode: 0o700 });
						await chmod(tmpDir, 0o700);
						await writeFile(
							ownerMarkerPath,
							JSON.stringify({
								pid: process.pid,
								pgid: process.pid,
								bootId: ports.bootId ?? ports.hostId,
								startSignature: "",
								runInstanceId: "starting",
								binaryPath: ports.binaryPath,
							}),
							{ mode: 0o600 },
						);
						return tmpDir;
					},
					catch: (error) =>
						new DriverFault({
							harness: "antigravity",
							code: "cli_crashed",
							recoverable: true,
							message: `Failed to prepare Antigravity temp dir: ${error instanceof Error ? error.message : String(error)}`,
						}),
				}),
				(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {})),
			);

			const extraEnv: Record<string, string> = {};
			const cliArgs = ["acp", "--stdio"];
			if (accessLevel === "full") {
				cliArgs.push("--dangerously-skip-permissions");
			}
			const directory = yield* openProfileDirectory("antigravity", ports);
			if (directory) {
				extraEnv.GEMINI_HOME = directory;
				cliArgs.push("--gemini-dir", directory, "--app-data-dir", "antigravity-acp");
			}

			const env = buildScrubbedEnv({
				sourceEnv: ports.sourceEnv ?? process.env,
				tmpDir,
				extra: extraEnv,
			});

			const transport = ports.transport ?? bunProcessTransport;
			const proc = yield* transport
				.spawn({
					binary: ports.binaryPath,
					args: cliArgs,
					cwd: options.cwd,
					env,
					bootId: ports.bootId ?? ports.hostId,
					containerHost,
				})
				.pipe(
					Effect.mapError(
						(error) =>
							new DriverFault({
								harness: "antigravity",
								code: "cli_crashed",
								recoverable: true,
								cta: "resume",
								message: error.message,
							}),
					),
				);

			yield* Effect.tryPromise({
				try: () => writeFile(ownerMarkerPath, JSON.stringify(proc.identity), { mode: 0o600 }),
				catch: () => undefined,
			}).pipe(Effect.ignore);

			let nextId = 1;
			let sessionId: string | undefined;
			let cliVersion: string | undefined;
			let stderrTail = "";
			let reportedUsedTokens = 0;
			let childExited = false;
			let exitFault: DriverFault | undefined;
			let activeTurnSignal: AbortSignal | undefined;
			const pendingRpc = new Map<number, Deferred.Deferred<unknown, DriverFault>>();
			const permissionAborts = new Set<AbortController>();
			const toolNames = new Map<string, string>();
			const toolInputs = new Map<string, JsonObject>();
			let activeQueue: Queue.Enqueue<DriverEvent, Cause.Done | DriverFault> | undefined;
			const services = yield* Effect.context<never>();

			const antigravityExitedFault = (): DriverFault =>
				exitFault ??
				new DriverFault({
					harness: "antigravity",
					code: "cli_crashed",
					recoverable: true,
					cta: "resume",
					message: "Antigravity ACP process exited before handling request",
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

			const sendRaw = (payload: Record<string, unknown>): Effect.Effect<void, DriverFault> => {
				if (childExited || proc.isExited()) {
					return Effect.fail(antigravityExitedFault());
				}
				const encoded = JSON.stringify(payload);
				if (ports.recordFrame) {
					const bearer = options.mcpBearerToken;
					const safe = bearer ? encoded.replaceAll(bearer, "[REDACTED]") : encoded;
					ports.recordFrame("out", safe);
				}
				return proc.writeStdin(`${encoded}\n`).pipe(
					Effect.mapError(
						(error) =>
							new DriverFault({
								harness: "antigravity",
								code: "cli_crashed",
								recoverable: true,
								message: error.message,
							}),
					),
					Effect.andThen(
						Effect.suspend(() =>
							childExited || proc.isExited() ? Effect.fail(antigravityExitedFault()) : Effect.void,
						),
					),
				);
			};

			const acpRequest = (
				method: string,
				params: Record<string, unknown>,
				signal?: AbortSignal,
			): Effect.Effect<unknown, DriverFault> =>
				Effect.gen(function* () {
					if (childExited || proc.isExited()) {
						return yield* Effect.fail(antigravityExitedFault());
					}
					if (signal?.aborted) {
						return yield* Effect.fail(
							new DriverFault({
								harness: "antigravity",
								code: "aborted",
								recoverable: true,
								message: "ACP request aborted",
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
									harness: "antigravity",
									code: "aborted",
									recoverable: true,
									message: "ACP request aborted",
								}),
							).pipe(Effect.ignore),
						);
					};
					signal?.addEventListener("abort", onAbort, { once: true });

					return yield* sendRaw({ jsonrpc: "2.0", id, method, params }).pipe(
						Effect.tapError(() =>
							Effect.sync(() => {
								pendingRpc.delete(id);
							}),
						),
						Effect.andThen(
							Effect.suspend(() =>
								childExited || proc.isExited()
									? Effect.fail(antigravityExitedFault())
									: Deferred.await(deferred),
							),
						),
						Effect.ensuring(
							Effect.sync(() => {
								signal?.removeEventListener("abort", onAbort);
								pendingRpc.delete(id);
							}),
						),
					);
				});

			const handleNotification = (method: string, params: Record<string, unknown>) => {
				if (method !== "session/update") return;
				const update = (params.update ?? params) as Record<string, unknown>;
				const kind = String(update.sessionUpdate ?? update.type ?? "");
				if (kind === "agent_message_chunk") {
					const content = update.content as Record<string, unknown> | undefined;
					const text = typeof content?.text === "string" ? content.text : "";
					if (text.length > 0) emitEvent({ _tag: "TextDelta", delta: text });
					return;
				}
				if (kind === "agent_thought_chunk") {
					const content = update.content as Record<string, unknown> | undefined;
					const text = typeof content?.text === "string" ? content.text : "";
					if (text.length > 0) emitEvent({ _tag: "ThinkingDelta", delta: text });
					return;
				}
				if (kind === "tool_call") {
					const callId = String(update.toolCallId ?? `agy-${nextId++}`);
					const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
					const isExplicitMcpTool =
						rawTitle.length > 0 &&
						/^(?:mcp__?[A-Za-z0-9._:-]+|hudson_[A-Za-z0-9_]+|html_render|ui_render)$/iu.test(
							rawTitle,
						);
					const acpKind = typeof update.kind === "string" ? update.kind.toLowerCase() : "";
					const mappedKind = isExplicitMcpTool
						? rawTitle
						: acpKind === "execute"
							? "exec_command"
							: acpKind === "edit"
								? "apply_patch"
								: acpKind === "read"
									? "read"
									: acpKind === "search"
										? "grep"
										: acpKind === "fetch"
											? "web_fetch"
											: String(update.title ?? update.kind ?? "external_tool");
					const rawInput = ((update.rawInput as JsonObject | undefined) ?? {}) as JsonObject;
					const args: JsonObject =
						!isExplicitMcpTool &&
						typeof update.title === "string" &&
						!("command" in rawInput) &&
						!("path" in rawInput)
							? {
									...rawInput,
									...(mappedKind === "exec_command"
										? { command: update.title }
										: { title: update.title }),
								}
							: rawInput;
					toolNames.set(callId, mappedKind);
					toolInputs.set(callId, args);
					emitEvent({
						_tag: "ToolStart",
						callId,
						name: mappedKind,
						input: args,
					});
					return;
				}
				if (kind === "tool_call_update") {
					const callId = String(update.toolCallId ?? "");
					const status = String(update.status ?? "");
					if (status === "completed" || status === "failed") {
						const contentArr = Array.isArray(update.content)
							? (update.content as Record<string, unknown>[])
							: [];
						const diffs: {
							readonly path: string;
							readonly before?: string;
							readonly after?: string;
						}[] = [];
						const textParts: string[] = [];
						for (const item of contentArr) {
							if (item.type === "diff" && typeof item.path === "string") {
								diffs.push({
									path: item.path,
									...(typeof item.oldText === "string" ? { before: item.oldText } : {}),
									...(typeof item.newText === "string" ? { after: item.newText } : {}),
								});
							} else if (item.type === "content") {
								const nested = item.content as Record<string, unknown> | undefined;
								if (nested?.type === "text" && typeof nested.text === "string") {
									textParts.push(nested.text);
								}
							} else if (item.type === "text" && typeof item.text === "string") {
								textParts.push(item.text);
							}
						}
						const rawOut =
							typeof update.rawOutput === "string"
								? update.rawOutput
								: update.rawOutput !== undefined
									? JSON.stringify(update.rawOutput)
									: textParts.join("\n");
						const updateTitle = typeof update.title === "string" ? update.title.trim() : "";
						const updateIsExplicitMcp =
							updateTitle.length > 0 &&
							/^(?:mcp__?[A-Za-z0-9._:-]+|hudson_[A-Za-z0-9_]+|html_render|ui_render)$/iu.test(
								updateTitle,
							);
						const resolvedToolName = String(
							toolNames.get(callId) ??
								(updateIsExplicitMcp ? updateTitle : (update.kind ?? update.title)) ??
								"external_tool",
						);
						const toolInput = toolInputs.get(callId) as Record<string, unknown> | undefined;
						toolNames.delete(callId);
						toolInputs.delete(callId);
						const isError = status === "failed";
						const extractOptions = {
							bridgeServerName: mcpServerName,
							requireExplicitServer: true,
						};
						const htmlRender = extractHtmlRenderPayload(
							resolvedToolName,
							toolInput,
							isError,
							undefined,
							extractOptions,
						);
						const uiSpec = extractUiSpecPayload(
							resolvedToolName,
							toolInput,
							isError,
							undefined,
							extractOptions,
						);
						const presentation = htmlRender
							? { kind: "html" as const, title: htmlRender.title, payload: htmlRender }
							: uiSpec
								? { kind: "ui" as const, title: uiSpec.title, payload: uiSpec }
								: undefined;
						emitEvent({
							_tag: "ToolEnd",
							callId,
							name: resolvedToolName,
							output: sanitizeAntigravityToolPayload(rawOut),
							isError,
							...(diffs.length > 0 ? { diffs } : {}),
							...(presentation ? { presentation } : {}),
						});
					} else {
						emitEvent({
							_tag: "ToolUpdate",
							callId,
							status: status === "pending" ? "pending" : "running",
						});
					}
					return;
				}
				if (kind === "usage_update") {
					const used = Number(update.used ?? 0);
					if (Number.isFinite(used) && used > reportedUsedTokens) {
						reportedUsedTokens = used;
					}
					return;
				}
				if (kind === "plan") {
					const entries = Array.isArray(update.entries) ? update.entries : [];
					emitEvent({
						_tag: "PlanUpdate",
						items: entries.map((entry, idx) => {
							const row = entry as Record<string, unknown>;
							const status = String(row.status ?? "pending");
							return {
								id: String(row.id ?? idx),
								title: String(row.content ?? row.title ?? ""),
								status:
									status === "completed"
										? ("completed" as const)
										: status === "in_progress"
											? ("in_progress" as const)
											: ("pending" as const),
							};
						}),
					});
				}
			};

			const handleServerRequest = (
				id: number | string,
				method: string,
				params: Record<string, unknown>,
			): Effect.Effect<void> =>
				Effect.gen(function* () {
					if (method === "fs/read_text_file") {
						// invariant(01 §2.1): enforce workspace-local single-link non-credential 8 MiB read-only check on ACP fs/read_text_file.
						const requestedPath = String(params.path ?? "");
						const realCwd = yield* Effect.tryPromise({
							try: () => realpath(options.cwd),
							catch: (error) => (error instanceof Error ? error : new Error(String(error))),
						});
						const candidate = resolve(realCwd, requestedPath);
						const resolvedHudsonHome = yield* Effect.tryPromise({
							try: () => realpath(ports.hudsonHome),
							catch: () => resolve(ports.hudsonHome),
						}).pipe(Effect.orElseSucceed(() => resolve(ports.hudsonHome)));
						const resolvedThreadDir = ports.threadDir
							? yield* Effect.tryPromise({
									try: () => realpath(ports.threadDir as string),
									catch: () => resolve(ports.threadDir as string),
								}).pipe(Effect.orElseSucceed(() => resolve(ports.threadDir as string)))
							: undefined;

						if (
							hasDeniedCredentialSegment(candidate) ||
							isInsideRoot(resolvedHudsonHome, candidate) ||
							(resolvedThreadDir !== undefined && isInsideRoot(resolvedThreadDir, candidate))
						) {
							return yield* Effect.fail(new Error("Access to credential file is denied"));
						}
						const asset = yield* readSafeWorkspaceAsset(realCwd, requestedPath, {
							maxBytes: DEFAULT_SAFE_ASSET_MAX_BYTES,
						}).pipe(Effect.mapError((err) => new Error(err.message)));
						const text = new TextDecoder("utf-8").decode(asset.bytes);
						yield* sendRaw({ jsonrpc: "2.0", id, result: { content: text } }).pipe(Effect.ignore);
						return;
					}
					if (method === "session/request_permission") {
						const rawOptions = Array.isArray(params.options)
							? (params.options as Record<string, unknown>[])
							: [];
						const optionMetaEntries = rawOptions.map((opt) => {
							const meta = (opt._meta ?? {}) as Record<string, unknown>;
							const warning =
								typeof meta["agy.security.warning"] === "string"
									? meta["agy.security.warning"]
									: undefined;
							const kind = typeof opt.kind === "string" ? opt.kind.trim().toLowerCase() : undefined;
							const option: DriverInteractionOption = {
								id: String(opt.optionId ?? opt.id ?? ""),
								label: String(opt.name ?? opt.kind ?? "Allow"),
								...(warning ? { warning } : {}),
							};
							return { option, kind };
						});
						const mappedOptions: DriverInteractionOption[] = optionMetaEntries.map(
							(entry) => entry.option,
						);
						const firstWarning = mappedOptions.find((item) => item.warning)?.warning;
						const ask = ports.requestInteraction ?? defaultInteractionDeny;
						const localAbort = new AbortController();
						permissionAborts.add(localAbort);
						const interactionSignal = activeTurnSignal
							? AbortSignal.any([activeTurnSignal, localAbort.signal])
							: localAbort.signal;
						const answer = yield* ask({
							callId: String(params.toolCallId ?? id),
							kind: "approval",
							title: String(
								(params.toolCall as Record<string, unknown> | undefined)?.title ??
									"Approve Antigravity action",
							),
							body: JSON.stringify(params.toolCall ?? {}),
							...(firstWarning ? { warning: firstWarning } : {}),
							options: mappedOptions,
							payload: params as JsonObject,
							signal: interactionSignal,
						}).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									permissionAborts.delete(localAbort);
								}),
							),
						);
						if (
							!interactionSignal.aborted &&
							(answer.outcome === "approved" || answer.outcome === "answered")
						) {
							const hasAuthoritativeKinds = optionMetaEntries.some(
								(entry) => entry.kind !== undefined && entry.kind.length > 0,
							);
							const offeredIds = new Set(optionMetaEntries.map((entry) => entry.option.id));
							const explicitId =
								answer.selectedOptionId !== undefined && offeredIds.has(answer.selectedOptionId)
									? answer.selectedOptionId
									: undefined;
							const selectedId =
								explicitId ??
								(answer.selectedOptionId !== undefined
									? undefined
									: hasAuthoritativeKinds
										? optionMetaEntries.find((entry) => entry.kind === "allow_once")?.option.id
										: optionMetaEntries.find(
												(entry) =>
													!/reject|deny|cancel|always|forever|permanent|session|remember/iu.test(
														entry.option.id,
													) &&
													!/reject|deny|cancel|always|forever|permanent|session|remember|don't ask/iu.test(
														entry.option.label,
													) &&
													(/allow[_-]?once|proceed[_-]?once|\bonce\b/iu.test(entry.option.id) ||
														/\bonce\b/iu.test(entry.option.label)),
											)?.option.id);
							if (!selectedId) {
								yield* sendRaw({
									jsonrpc: "2.0",
									id,
									result: { outcome: { outcome: "cancelled" } },
								}).pipe(Effect.ignore);
								return;
							}
							yield* sendRaw({
								jsonrpc: "2.0",
								id,
								result: { outcome: { outcome: "selected", optionId: selectedId } },
							}).pipe(Effect.ignore);
							return;
						}
						yield* sendRaw({
							jsonrpc: "2.0",
							id,
							result: { outcome: { outcome: "cancelled" } },
						}).pipe(Effect.ignore);
						return;
					}
					yield* sendRaw({
						jsonrpc: "2.0",
						id,
						error: {
							code: -32601,
							message: `Method not found: ${method}`,
						},
					}).pipe(Effect.ignore);
				}).pipe(
					Effect.catch((error) =>
						sendRaw({
							jsonrpc: "2.0",
							id,
							error: {
								code: -32000,
								message: error instanceof Error ? error.message : String(error),
							},
						}).pipe(Effect.ignore),
					),
					Effect.asVoid,
				);

			const stdoutFiber = yield* Effect.forkScoped(
				Stream.runForEach(proc.stdoutLines, (rawLine) =>
					Effect.sync(() => {
						const trimmed = rawLine.trim();
						if (!trimmed) return;
						ports.recordFrame?.("in", trimmed);
						if (!trimmed.startsWith("{")) return;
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
								const errMsg = msg.error.message ?? `ACP error ${String(msg.error.code ?? "")}`;
								void Effect.runPromise(
									Deferred.fail(pending, classifyAntigravityFault(errMsg)).pipe(Effect.ignore),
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
							const detail = `ACP process exited (${String(exitInfo.exitCode ?? exitInfo.signalCode ?? "signal")})`;
							const fault = classifyAntigravityFault(`${detail}\n${stderrTail}`);
							childExited = true;
							exitFault = fault;
							for (const controller of permissionAborts) {
								controller.abort(new Error(detail));
							}
							permissionAborts.clear();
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
									...(sessionId ? { nativeSessionId: sessionId } : {}),
								});
								endActiveQueue();
							}
						}),
					),
				),
			);

			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					for (const controller of permissionAborts) {
						controller.abort(new Error("Antigravity session closed"));
					}
					permissionAborts.clear();
				}).pipe(
					Effect.andThen(
						Effect.all(
							[
								Fiber.interrupt(stdoutFiber).pipe(Effect.ignore),
								Fiber.interrupt(stderrFiber).pipe(Effect.ignore),
								Fiber.interrupt(exitFiber).pipe(Effect.ignore),
							],
							{ discard: true },
						),
					),
				),
			);

			// invariant(01 §2.1): identify truthfully as Hudson and fail closed below agy 1.5.1.
			const init = (yield* acpRequest(
				"initialize",
				{
					protocolVersion: 1,
					clientCapabilities: {
						fs: { readTextFile: true, writeTextFile: false },
					},
					clientInfo: { name: "hudson", title: "Hudson", version: "1.0.0" },
				},
				options.signal,
			)) as { readonly agentInfo?: { readonly version?: string } } | undefined;

			cliVersion = init?.agentInfo?.version;
			if (!cliVersion || compareSemver(cliVersion, MIN_ANTIGRAVITY_VERSION) < 0) {
				return yield* Effect.fail(
					new DriverFault({
						harness: "antigravity",
						code: "protocol_error",
						recoverable: false,
						message: `Antigravity version ${cliVersion ?? "unknown"} is below minimum ${MIN_ANTIGRAVITY_VERSION}`,
					}),
				);
			}

			// invariant(01 §2.1): use session/resume with session/new fallback; expose Hudson strictly as a standard MCP server.
			const mcpServers =
				options.mcpBridgeUrl && options.mcpBearerToken
					? [
							{
								type: "http",
								name: mcpServerName,
								url: options.mcpBridgeUrl,
								headers: [{ name: "Authorization", value: `Bearer ${options.mcpBearerToken}` }],
							},
						]
					: [];

			if (options.resumeSessionId) {
				const resumedExit = yield* Effect.exit(
					acpRequest(
						"session/resume",
						{
							sessionId: options.resumeSessionId,
							cwd: options.cwd,
							mcpServers,
						},
						options.signal,
					),
				);
				if (Exit.isSuccess(resumedExit)) {
					const resumed = resumedExit.value as { readonly sessionId?: string } | undefined;
					sessionId = resumed?.sessionId ?? options.resumeSessionId;
				} else {
					if (options.signal?.aborted) {
						return yield* Effect.fail(
							new DriverFault({
								harness: "antigravity",
								code: "aborted",
								recoverable: true,
								message: "Antigravity session resume aborted",
							}),
						);
					}
					const created = (yield* acpRequest(
						"session/new",
						{ cwd: options.cwd, mcpServers },
						options.signal,
					)) as { readonly sessionId?: string } | undefined;
					sessionId = created?.sessionId;
				}
			} else {
				const created = (yield* acpRequest(
					"session/new",
					{ cwd: options.cwd, mcpServers },
					options.signal,
				)) as { readonly sessionId?: string } | undefined;
				sessionId = created?.sessionId;
			}

			if (options.model && sessionId) {
				yield* acpRequest(
					"session/set_model",
					{ sessionId, modelId: options.model },
					options.signal,
				).pipe(ports.requireModel ? Effect.asVoid : Effect.ignore);
			}

			const interruptTurn = (): Effect.Effect<void, DriverFault> => {
				for (const controller of permissionAborts) {
					controller.abort(new Error("Antigravity turn interrupted"));
				}
				if (!sessionId) return Effect.void;
				return sendRaw({
					jsonrpc: "2.0",
					method: "session/cancel",
					params: { sessionId },
				}).pipe(Effect.ignore);
			};

			const session: ExternalSession = {
				kind: "antigravity",
				autonomy: "interactive_only",
				capabilities: ANTIGRAVITY_CAPABILITIES,
				processIdentity: () => proc.identity,
				runTurn: (request: DriverTurnRequest): Stream.Stream<DriverEvent, DriverFault> =>
					Stream.callback<DriverEvent, DriverFault>((queue) =>
						Effect.gen(function* () {
							if (!request.humanToken && !request.mission) {
								Queue.failCauseUnsafe(
									queue,
									Cause.fail(
										new DriverFault({
											harness: "antigravity",
											code: "auth_required",
											recoverable: true,
											message: "Antigravity interactive_only requires verified human turn token",
										}),
									),
								);
								return;
							}
							if (childExited || proc.isExited()) {
								Queue.failCauseUnsafe(queue, Cause.fail(antigravityExitedFault()));
								return;
							}
							if (!sessionId) {
								Queue.failCauseUnsafe(
									queue,
									Cause.fail(
										new DriverFault({
											harness: "antigravity",
											code: "protocol_error",
											recoverable: false,
											message: "Antigravity session not started",
										}),
									),
								);
								return;
							}

							activeQueue = queue;
							activeTurnSignal = request.signal;
							reportedUsedTokens = 0;
							Queue.offerUnsafe(queue, {
								_tag: "SessionBound",
								nativeSessionId: sessionId,
								...(cliVersion ? { version: cliVersion } : {}),
							});

							const promptBlocks: Record<string, unknown>[] = [
								{ type: "text", text: request.promptText },
							];
							for (const img of request.images ?? []) {
								promptBlocks.push({
									type: "image",
									mimeType: img.mediaType,
									data: img.dataBase64,
								});
							}

							const onAbort = () => {
								void Effect.runPromise(
									interruptTurn().pipe(Effect.provide(services), Effect.ignore),
								);
							};
							request.signal?.addEventListener("abort", onAbort, { once: true });

							const promptFiber = yield* Effect.forkDetach(
								Effect.exit(
									acpRequest("session/prompt", { sessionId, prompt: promptBlocks }, request.signal),
								).pipe(
									Effect.tap((exit) =>
										Effect.sync(() => {
											if (activeQueue !== queue) return;
											if (Exit.isSuccess(exit)) {
												const payload = exit.value as Record<string, unknown> | undefined;
												const usage = payload?.usage as Record<string, unknown> | undefined;
												if (usage) {
													const inputTokens = Number(usage.inputTokens ?? 0);
													const outputTokens = Number(usage.outputTokens ?? 0);
													const cachedTokens = Number(usage.cachedReadTokens ?? 0);
													const cacheWriteTokens = Number(usage.cachedWriteTokens ?? 0);
													emitEvent({
														_tag: "Usage",
														usage: {
															inputTokens,
															outputTokens,
															cachedTokens,
															reasoningTokens: null,
															totalTokens:
																inputTokens + outputTokens + cachedTokens + cacheWriteTokens,
															estimatedPlanCredits: 0,
															replay: false,
														},
													});
												} else if (reportedUsedTokens > 0) {
													emitEvent({
														_tag: "Usage",
														usage: {
															inputTokens: reportedUsedTokens,
															outputTokens: 0,
															cachedTokens: 0,
															reasoningTokens: null,
															totalTokens: reportedUsedTokens,
															estimatedPlanCredits: 0,
															replay: false,
														},
													});
												}
												const stopReason = String(payload?.stopReason ?? "end_turn");
												emitEvent({
													_tag: "TurnCompleted",
													outcome: stopReason === "cancelled" ? "interrupted" : "answered",
													...(sessionId ? { nativeSessionId: sessionId } : {}),
												});
												endActiveQueue();
											} else {
												const reason = exit.cause.reasons[0];
												const fault =
													reason && "error" in reason && reason.error instanceof DriverFault
														? reason.error
														: classifyAntigravityFault(`Antigravity prompt failed\n${stderrTail}`);
												if (!request.signal?.aborted) {
													emitEvent({ _tag: "Error", fault });
												}
												emitEvent({
													_tag: "TurnCompleted",
													outcome: request.signal?.aborted ? "interrupted" : "model_error",
													detail: fault.message,
													...(sessionId ? { nativeSessionId: sessionId } : {}),
												});
												endActiveQueue();
											}
										}),
									),
									Effect.asVoid,
								),
							);

							yield* Effect.addFinalizer(() =>
								Effect.gen(function* () {
									request.signal?.removeEventListener("abort", onAbort);
									if (activeQueue === queue) activeQueue = undefined;
									if (activeTurnSignal === request.signal) activeTurnSignal = undefined;
									yield* Fiber.interrupt(promptFiber).pipe(Effect.ignore);
								}),
							);
						}),
					),
				interruptTurn,
				configure: (change: DriverConfigChange) => {
					if (!sessionId || !change.model) return Effect.void;
					return acpRequest("session/set_model", { sessionId, modelId: change.model }).pipe(
						Effect.asVoid,
					);
				},
			};

			return session;
		});
	}
}

export function makeAntigravityDriver(ports: ExternalDriverRuntimePorts): {
	readonly open: (
		options: DriverStartOptions,
	) => Effect.Effect<ExternalSession, DriverFault, Scope.Scope>;
} {
	const driver = new AntigravityAcpDriver(ports);
	return { open: (options) => driver.open(options) };
}

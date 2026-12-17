import { dirname, join } from "node:path";
import type { ToolRuntimePorts } from "@hudson/agent/tools";
import type { RegisteredTool, ToolExecutionResult } from "@hudson/agent/types";
import type { RunnerInferenceSession } from "@hudson/inference/providers";
import type { JsonObject } from "@hudson/protocol/canonical";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import {
	defaultModelSlugForHarness,
	defaultModelsForHarness,
	type ExternalHarnessKind,
	findModelDescriptor,
	type HarnessKind,
	type ThinkingLevel,
} from "@hudson/protocol/harness-models";
import { ConversationId, HostId, type InteractionId, ThreadId } from "@hudson/protocol/ids";
import { createDefaultExternalWorkLoader } from "@hudson/runner/boot";
import {
	type DriverInteractionAnswer,
	type DriverInteractionRequest,
	type ExternalDriverRuntimePorts,
	makeAntigravityDriver,
	makeClaudeDriver,
	makeCodexDriver,
} from "@hudson/runner/external-drivers";
import {
	buildUpsertDocumentOp,
	EXTERNAL_RUN_TASK_KIND,
	type ExternalHarnessRuntimeService,
	HARNESS_DOC_KIND,
	HARNESS_SESSION_DOC_KIND,
	type HarnessDocState,
	type HarnessSessionDocState,
	readConversationDoc,
} from "@hudson/runner/external-runtime";
import { prepareConversationHandoffFromTx } from "@hudson/runner/handoff";
import { type BridgeToolDefinition, startHudsonMcpBridge } from "@hudson/runner/mcp-bridge";
import { isInteractionDeniedResolution } from "@hudson/runner/tool-runner";
import {
	DriverFault,
	RunnerError,
	type RunOutcomeKind,
	type ThreadEngineService,
} from "@hudson/runner/types";
import type { BlobStoreService } from "@hudson/store/blobs";
import type { JournalOp, ThreadJournalService } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { RunnerPolicy } from "./runner-ports/policy.ts";
import { interactionIdFor } from "./runner-ports/policy-ids.ts";

const BRIDGE_TOOLS = new Set([
	"html_render",
	"ui_render",
	"web_search",
	"web_fetch",
	"web_structured",
	"browser",
	"browser_navigate",
	"browser_snapshot",
	"browser_click",
	"browser_fill",
	"browser_type",
	"browser_screenshot",
	"browser_extract",
	"browser_close",
	"secrets_list",
	"workspace_status",
	"workspace_diff",
	"publish",
]);

const OWNER_POLL_MS = 200;

export interface ExternalWorkOptions {
	readonly harness: ExternalHarnessKind;
	readonly binary: string;
	readonly directory: string;
	readonly workspace: string;
	readonly model: string | undefined;
	readonly harnessProfileId?: string;
	readonly agent?: {
		readonly model: string;
		readonly effort?: ThinkingLevel;
		readonly directory: string | null;
		readonly imported: boolean;
	};
	readonly mission?: {
		readonly tools: readonly RegisteredTool[];
		readonly current: () => Effect.Effect<boolean>;
	};
	readonly inference: RunnerInferenceSession;
	readonly journal: ThreadJournalService;
	readonly blobs: BlobStoreService;
	readonly ask: (
		method: string,
		params: Record<string, unknown>,
	) => Effect.Effect<Option.Option<unknown>>;
	readonly policy: Pick<RunnerPolicy, "hooks">;
	readonly toolPorts: ToolRuntimePorts;
	readonly redact: (text: string) => string;
}

const storage = (e: { message: string }) =>
	new RunnerError({ code: "storage_failed", message: e.message });

const commit = (journal: ThreadJournalService, ops: readonly JournalOp[]) =>
	journal
		.commitBatch(ops, (applied) => applied.outcomes)
		.pipe(
			Effect.mapError(storage),
			Effect.flatMap((result) =>
				result._tag === "PartialPrefix"
					? Effect.fail(storage(result.reason))
					: Effect.succeed(result.value),
			),
		);

// invariant(mission-control-12): a model this tool does not list is passed on exactly, so the tool itself accepts or refuses it. Only a model that belongs to another tool is replaced, when a conversation changes tools.
const harnessModel = (harness: ExternalHarnessKind, model: string | undefined) =>
	model &&
	(defaultModelsForHarness(harness).some((m) => m.slug === model) || !findModelDescriptor(model))
		? model
		: defaultModelSlugForHarness(harness);

function ownerHolds(options: ExternalWorkOptions) {
	const { journal } = options;
	const wait = (interactionId: InteractionId, signal: AbortSignal | undefined) =>
		Effect.gen(function* () {
			for (;;) {
				const row = yield* journal
					.read((tx) =>
						tx.get<{ status: string; resolution_json: string | null }>(
							"SELECT status, resolution_json FROM thread_interactions WHERE id=?",
							interactionId,
						),
					)
					.pipe(Effect.mapError(storage));
				if (row && row.status !== "open") {
					const resolution = JSON.parse(row.resolution_json ?? "{}") as Record<string, unknown>;
					return row.status === "answered" && !isInteractionDeniedResolution(resolution)
						? Option.some(resolution)
						: Option.none<Record<string, unknown>>();
				}
				if (signal?.aborted) return Option.none<Record<string, unknown>>();
				yield* Effect.sleep(OWNER_POLL_MS);
			}
		});
	return (input: {
		readonly conversationId: number;
		readonly runTaskId: number;
		readonly callId: string;
		readonly interactionId: InteractionId;
		readonly payload: Record<string, unknown>;
		readonly signal?: AbortSignal;
	}) =>
		Effect.gen(function* () {
			const [created] = yield* commit(journal, [
				{
					_tag: "UpsertTask",
					conversationId: input.conversationId,
					ownerTaskId: input.runTaskId,
					kind: "hudson.tool",
					status: "running",
					phase: "execute",
					inputJson: JSON.stringify({ callId: input.callId }),
					checkpointJson: JSON.stringify({ callId: input.callId }),
				},
			]);
			if (created?._tag !== "UpsertTask") return yield* storage({ message: "Hold task missing" });
			const payloadJson = JSON.stringify(input.payload);
			const digest = hexEncode(new Bun.CryptoHasher("sha256").update(payloadJson).digest());
			yield* commit(journal, [
				{
					_tag: "ParkToolWithInteraction",
					taskId: created.taskId,
					phase: "parked",
					interaction: {
						id: input.interactionId,
						conversationId: input.conversationId,
						kind: typeof input.payload.kind === "string" ? input.payload.kind : "approval",
						audience: "owner",
						toolCallId: input.callId,
						wait: true,
						urgency: "blocking",
						payloadJson,
						payloadDigest: digest,
						questionDigest: digest,
					},
				},
			]);
			const answer = yield* wait(input.interactionId, input.signal);
			yield* commit(journal, [
				{
					_tag: "TransitionTask",
					taskId: created.taskId,
					status: Option.isSome(answer) ? "completed" : "aborted",
					phase: "finish",
				},
			]);
			return answer;
		});
}

function bridgeTools(
	options: ExternalWorkOptions,
	hold: ReturnType<typeof ownerHolds>,
	tools: readonly RegisteredTool[],
	conversationId: number,
	runTaskId: number,
): readonly BridgeToolDefinition[] {
	const ids = {
		threadId: Schema.decodeUnknownSync(ThreadId)(options.inference.threadId),
		hostId: Schema.decodeUnknownSync(HostId)(options.inference.hostId),
		conversationId: Schema.decodeUnknownSync(ConversationId)(conversationId),
	};
	const failed = (message: string) => Effect.fail(new Error(message));
	return tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters as JsonObject,
		handler: (args, signal) =>
			Effect.gen(function* () {
				const callId = `mcp_${hexEncode(randomBytes(8))}`;
				const hook = {
					conversationId: ids.conversationId,
					taskId: runTaskId,
					callId,
					toolName: tool.name,
					args,
					replayClass: tool.resolveReplay?.(args) ?? tool.policy.replay,
				};
				const verdict = options.policy.hooks.beforeTool
					? yield* options.policy.hooks.beforeTool(hook)
					: ({ action: "run" } as const);
				if (verdict.action === "deny") return yield* failed(verdict.reason);
				if (verdict.action === "park") {
					const answer = yield* hold({
						conversationId,
						runTaskId,
						callId,
						interactionId: verdict.interactionId,
						payload: verdict.payload,
						signal,
					});
					if (Option.isNone(answer)) {
						const declined: ToolExecutionResult = {
							content: [{ type: "text", text: "The owner declined this action." }],
							isError: true,
							structured: { code: "denied", toolName: tool.name },
						};
						if (options.policy.hooks.afterTool)
							yield* options.policy.hooks.afterTool({ ...hook, result: declined });
						return yield* failed("The owner declined this action.");
					}
				}
				const executed = yield* tool
					.execute(args, {
						...ids,
						taskId: runTaskId,
						callId,
						cwd: options.workspace,
						inlineTokenBudget: 4096,
						signal,
					})
					.pipe(Effect.mapError((error) => new Error(error.message)));
				const result = options.policy.hooks.afterTool
					? yield* options.policy.hooks.afterTool({ ...hook, result: executed })
					: executed;
				if (result.isError)
					return yield* failed(
						result.content.map((block) => block.text ?? "").join("\n") || "Tool failed",
					);
				return {
					content: result.content.map((block) => ({ ...block })),
					...(result.structured ? { structured: result.structured } : {}),
				} as JsonObject;
			}),
	}));
}

export function supervisedExternalLoader(options: ExternalWorkOptions) {
	const hold = ownerHolds(options);
	const hudsonHome = dirname(dirname(options.directory));
	const threadId = options.inference.threadId;
	let tools: readonly RegisteredTool[] | undefined;
	const loadTools = Effect.promise(async () => {
		tools ??= (await import("@hudson/agent/tools")).createAllFixedTools(options.toolPorts);
		return tools;
	});
	const askOwner =
		(harness: ExternalHarnessKind, conversationId: number, runTaskId: number) =>
		(request: DriverInteractionRequest): Effect.Effect<DriverInteractionAnswer, DriverFault> =>
			Effect.gen(function* () {
				const interactionId = interactionIdFor(
					threadId,
					`${harness}:${runTaskId}:${request.callId}`,
				);
				const payload = {
					kind: request.kind,
					harness,
					title: request.title,
					body: options.redact(request.body),
					...(request.warning ? { warning: request.warning } : {}),
					...(request.options ? { options: request.options.map((option) => ({ ...option })) } : {}),
				};
				const asked = yield* options.ask("interaction.request", {
					interaction: { id: interactionId, threadId, status: "open", payload },
				});
				if (Option.isNone(asked)) return { outcome: "denied" as const };
				const answer = yield* hold({
					conversationId,
					runTaskId,
					callId: request.callId,
					interactionId,
					payload,
					...(request.signal ? { signal: request.signal } : {}),
				});
				if (Option.isNone(answer))
					return {
						outcome: request.signal?.aborted ? ("cancelled" as const) : ("denied" as const),
					};
				const selected = answer.value.optionId ?? answer.value.selectedOptionId;
				const answers = answer.value.answers ?? answer.value.content;
				return {
					outcome: request.kind === "elicitation" ? ("answered" as const) : ("approved" as const),
					...(typeof selected === "string" ? { selectedOptionId: selected } : {}),
					...(answers && typeof answers === "object" && !Array.isArray(answers)
						? { answers: answers as Record<string, unknown> }
						: {}),
				};
			}).pipe(
				Effect.mapError(
					(error) =>
						new DriverFault({
							harness,
							code: "protocol_error",
							recoverable: true,
							message: error.message,
						}),
				),
			);
	return createDefaultExternalWorkLoader({
		accessLevel: "workspace",
		workspace: options.workspace,
		emitRunEndEntry: true,
		...(options.mission ? { missionCurrent: options.mission.current } : {}),
		writeBlob: (bytes, mediaType) =>
			options.blobs.put(bytes, { mediaType, origin: "tool_output" }).pipe(
				Effect.map((blob) => ({ sha256: blob.sha256, bytes: blob.bytes })),
				Effect.mapError(storage),
			),
		openDriver: (harness, start, { doc, taskId }) => {
			const brokered = doc.authMode === "hudson_broker";
			const ports: ExternalDriverRuntimePorts = {
				binaryPath: doc.binaryPath ?? options.binary,
				hudsonHome,
				threadDir: options.directory,
				hostId: options.inference.hostId,
				cliEntrypoint: new URL("./main.ts", import.meta.url).pathname,
				...(doc.profileDir ? { profileDir: doc.profileDir } : {}),
				...(options.agent?.imported ? { importedProfile: true } : {}),
				...(options.agent ? { requireModel: true } : {}),
				requestInteraction: askOwner(harness, start.conversationId, taskId),
				...(brokered
					? {
							authMode: "hudson_broker" as const,
							runnerSubscription: options.inference,
							...(options.inference.baseURL ? { siwcBaseUrl: options.inference.baseURL } : {}),
						}
					: { authMode: "local_login" as const }),
			};
			const driver =
				harness === "codex"
					? makeCodexDriver(ports)
					: harness === "claude"
						? makeClaudeDriver(ports)
						: makeAntigravityDriver(ports);
			return driver.open(start);
		},
		mcpBridgeForConversation: (conversationId, taskId) =>
			Effect.gen(function* () {
				const offered =
					options.mission?.tools ??
					(yield* loadTools).filter((tool) => BRIDGE_TOOLS.has(tool.name));
				const catalogue = bridgeTools(options, hold, offered, conversationId, taskId);
				const bridge = yield* startHudsonMcpBridge({
					serverName: "hudson",
					permits: () => true,
					tools: catalogue,
					redact: (value) => JSON.parse(options.redact(JSON.stringify(value))),
				});
				return { url: bridge.url, bearerToken: bridge.bearerToken };
			}),
	});
}

export function externalWorkEngine(
	runtime: ExternalHarnessRuntimeService,
	options: ExternalWorkOptions,
) {
	const { journal, harness } = options;
	return Effect.gen(function* () {
		const current = () =>
			journal.read((tx) => tx.getMeta().active_conversation_id).pipe(Effect.mapError(storage));
		const prepare = (conversationId: number) =>
			journal
				.read((tx) => {
					const doc = readConversationDoc<HarnessDocState | undefined>(
						tx,
						conversationId,
						HARNESS_DOC_KIND,
						undefined,
					);
					const last = (kind: string) =>
						tx.get<{ id: number | null }>(
							"SELECT MAX(id) AS id FROM thread_tasks WHERE conversation_id=? AND kind=?",
							conversationId,
							kind,
						)?.id ?? 0;
					const nativeSince = last("hudson.turn") > last(EXTERNAL_RUN_TASK_KIND);
					const hasHistory =
						tx.get(
							"SELECT 1 FROM thread_entries WHERE conversation_id=? LIMIT 1",
							conversationId,
						) !== undefined;
					const from: HarnessKind | undefined = nativeSince
						? "native"
						: doc && doc.harness !== harness
							? doc.harness
							: undefined;
					const { agent } = options;
					const ownFolder = agent ? agent.directory : options.harnessProfileId;
					const target: HarnessDocState = {
						harness,
						binaryPath: options.binary,
						model:
							agent?.model ??
							(doc?.harness === harness && !from
								? harnessModel(harness, doc.model)
								: harnessModel(harness, options.model)),
						...(agent?.effort ? { effort: agent.effort } : {}),
						authMode:
							harness === "codex" && !ownFolder && options.inference.profileId !== undefined
								? "hudson_broker"
								: "local_login",
						...(agent?.directory ? { profileDir: agent.directory } : {}),
						...(!agent && options.harnessProfileId
							? {
									harnessProfileId: options.harnessProfileId,
									profileDir: join(
										dirname(dirname(options.directory)),
										"harness-profiles",
										harness,
										options.harnessProfileId,
									),
								}
							: {}),
					};
					const ops: JournalOp[] = [];
					if (
						!doc ||
						from ||
						doc.binaryPath !== target.binaryPath ||
						doc.authMode !== target.authMode ||
						doc.profileDir !== target.profileDir ||
						doc.model !== target.model ||
						doc.effort !== target.effort
					)
						ops.push(
							buildUpsertDocumentOp(
								tx,
								conversationId,
								HARNESS_DOC_KIND,
								"latest",
								"initial",
								target,
							),
						);
					if (from && hasHistory) {
						const session = readConversationDoc<HarnessSessionDocState>(
							tx,
							conversationId,
							HARNESS_SESSION_DOC_KIND,
							{ hostId: options.inference.hostId },
						);
						const {
							nativeSessionId: _session,
							forkOrigin: _fork,
							lastError: _error,
							handoff: _handoff,
							...kept
						} = session;
						const { handoff } = prepareConversationHandoffFromTx(tx, conversationId, from, harness);
						ops.push(
							buildUpsertDocumentOp(
								tx,
								conversationId,
								HARNESS_SESSION_DOC_KIND,
								"latest",
								"initial",
								{ ...kept, handoff } satisfies HarnessSessionDocState,
							),
						);
					}
					return ops;
				})
				.pipe(
					Effect.mapError(storage),
					Effect.flatMap((ops) => (ops.length > 0 ? commit(journal, ops) : Effect.void)),
					Effect.asVoid,
				);
		yield* prepare(yield* current());
		yield* runtime.recover();
		yield* journal
			.read((tx) =>
				tx.all<{ id: number }>(
					"SELECT id FROM thread_tasks WHERE kind='hudson.tool' AND status NOT IN ('completed','failed','aborted') AND owner_task_id IN (SELECT id FROM thread_tasks WHERE kind=?)",
					EXTERNAL_RUN_TASK_KIND,
				),
			)
			.pipe(
				Effect.mapError(storage),
				Effect.flatMap((stale) =>
					stale.length === 0
						? Effect.void
						: commit(
								journal,
								stale.map(
									(task): JournalOp => ({
										_tag: "TransitionTask",
										taskId: task.id,
										status: "aborted",
										phase: "finish",
									}),
								),
							),
				),
			);
		const deliver: ThreadEngineService["deliver"] = (envelope) =>
			Effect.gen(function* () {
				const conversation = envelope.conversationId ?? (yield* current());
				yield* prepare(conversation);
				return yield* runtime.deliver(conversation, envelope, {
					wantsReceipt: envelope.data?.settlementReceipt === true,
				});
			});
		const interrupt: ThreadEngineService["interrupt"] = (input) =>
			Effect.gen(function* () {
				const conversation = input.conversationId ?? (yield* current());
				const res = yield* runtime.interrupt(conversation, { queuePolicy: input.queuePolicy });
				return { interruptedTasks: Number(res.interrupted), withdrawnCount: 0 };
			});
		const runPending = () =>
			Effect.gen(function* () {
				let turnsExecuted = 0,
					lastOutcome: RunOutcomeKind | undefined;
				for (;;) {
					const task = yield* journal
						.read((tx) =>
							tx.get<{ id: number; conversation_id: number }>(
								"SELECT id,conversation_id FROM thread_tasks WHERE kind=? AND status='queued' ORDER BY id LIMIT 1",
								EXTERNAL_RUN_TASK_KIND,
							),
						)
						.pipe(Effect.mapError(storage));
					if (!task) return { turnsExecuted, ...(lastOutcome ? { lastOutcome } : {}) };
					const result = yield* runtime.runExternalTask(task.conversation_id, task.id);
					turnsExecuted++;
					lastOutcome = result.outcome === "answered" ? "done" : result.outcome;
				}
			});
		const getLiveState = () =>
			journal
				.read((tx) => {
					const conversationId = Schema.decodeUnknownSync(ConversationId)(
						tx.getMeta().active_conversation_id,
					);
					const active = runtime.activeHandle(conversationId);
					return {
						conversationId,
						cursor: {
							head:
								tx.get<{ id: number }>(
									"SELECT COALESCE(MAX(id),0) AS id FROM thread_entries WHERE conversation_id=?",
									conversationId,
								)?.id ?? 0,
						},
						activeRunTaskId: active?.taskId,
						streaming: !!active,
						activeToolCount: 0,
						compacting: false,
						retrying: false,
						queuedCount:
							tx.get<{ n: number }>(
								"SELECT count(*) AS n FROM thread_tasks WHERE kind=? AND status='queued'",
								EXTERNAL_RUN_TASK_KIND,
							)?.n ?? 0,
					};
				})
				.pipe(Effect.mapError(storage));
		const ReviewParams = Schema.Struct({
			conversationId: Schema.optionalKey(Schema.Int),
			reviewId: Schema.String.check(Schema.isMinLength(1)),
			editedText: Schema.optionalKey(Schema.String),
			whenBusy: Schema.optionalKey(Schema.Literals(["steer", "followUp"])),
			deviceId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
		});
		const review = (params: unknown) =>
			Effect.gen(function* () {
				const request = yield* Schema.decodeUnknownEffect(ReviewParams)(params).pipe(
					Effect.mapError(
						() => new RunnerError({ code: "wrong_target", message: "Invalid review request" }),
					),
				);
				return { request, conversationId: request.conversationId ?? (yield* current()) };
			});
		const requests: Readonly<
			Record<
				string,
				(
					params: unknown,
				) => Effect.Effect<{ readonly result: Record<string, unknown> }, RunnerError>
			>
		> = {
			"harness.review.dispatch": (params: unknown) =>
				Effect.gen(function* () {
					const { request, conversationId } = yield* review(params);
					const reply = yield* runtime.dispatchPendingReview(conversationId, {
						reviewId: request.reviewId,
						deviceId: request.deviceId ?? "local",
						...(request.editedText !== undefined ? { editedText: request.editedText } : {}),
						...(request.whenBusy
							? { whenBusy: request.whenBusy === "followUp" ? "follow_up" : "steer" }
							: {}),
					});
					return {
						result: {
							dispatched: reply.dispatched,
							...(reply.submissionId !== undefined
								? { submissionId: String(reply.submissionId) }
								: {}),
						},
					};
				}),
			"harness.review.dismiss": (params: unknown) =>
				Effect.gen(function* () {
					const { request, conversationId } = yield* review(params);
					const reply = yield* runtime.dismissPendingReview(conversationId, request.reviewId);
					return { result: { dismissed: reply.dismissed } };
				}),
		};
		return { deliver, interrupt, runPending, getLiveState, requests };
	});
}

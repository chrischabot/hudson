import { channel } from "node:diagnostics_channel";
import type {
	CapabilityCatalogueInput,
	SkillCatalogueInput,
	SkillCatalogueItem,
} from "@hudson/agent/catalogues";
import type { ContextSnapshots, PromptRoleInput } from "@hudson/agent/prompts";
import type { ToolResultRedactor, ToolResultSpillCallback } from "@hudson/agent/result";
import {
	type AgentKind,
	type CompactionControllerService,
	INLINE_DEFAULT_TOKENS,
	ToolRegistry,
	type ToolRegistryService,
} from "@hudson/agent/types";
import {
	assertNoAmbientApiKey,
	InferenceProvider,
	type InferenceProviderError,
	type InferenceProviderService,
	type InferenceResponse,
} from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { ThinkingLevel } from "@hudson/protocol/harness-models";
import type { ConversationId, HostId, ProjectId, ThreadId } from "@hudson/protocol/ids";
import {
	type BusyBeforeBeginError,
	type CommitOutcomeUnknownError,
	FenceSupersededError,
	StoreError,
} from "@hudson/store/errors";
import {
	type JournalOp,
	type SubmissionKind,
	ThreadJournal,
	type ThreadJournalService,
	type ThreadSubmissionRow,
	type ThreadTaskRow,
} from "@hudson/store/journal";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
	createHookRegistry,
	type HookRegistry,
	type NamedRunnerHooks,
	RunnerHookRegistry,
} from "./hooks.ts";
import { endMissionWait, missionWakeOf } from "./mission-wake.ts";
import {
	buildUserSubmissionEntryPayload as buildUserSubmissionEntry,
	createTurnScheduler,
	DEFAULT_MAX_RETRIES,
	DEFAULT_MAX_TURNS,
	findKeepWatermarkRecordId,
	LIVE_DOCUMENT_KIND,
	type PromptAuthorityPorts,
	TOOL_TASK_KIND,
	TURN_DEFINITION_VERSION,
	TURN_TASK_KIND,
	type TurnLiveDeltaUpdate,
	type TurnTaskInput,
} from "./scheduler.ts";
import {
	answerInteractionCas,
	createToolRunner,
	synthesizeInterruptedToolResult,
	type ToolReattachRecord,
	type ToolRunOutcome,
} from "./tool-runner.ts";
import {
	type DeliveryResult,
	type HudsonLiveViewState,
	type LiveViewEvent,
	LiveViewPublisher,
	type LiveViewPublisherService,
	RunnerError,
	type RunnerHooks,
	type RunOutcomeKind,
	type StreamObserverEvent,
	type SubmissionEnvelope,
	ThreadEngine,
	type ThreadEngineService,
} from "./types.ts";

export interface ThreadEngineConfig extends PromptAuthorityPorts {
	readonly threadId?: ThreadId;
	readonly hostId?: HostId;
	readonly projectId?: ProjectId;
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly defaultModel?: string;
	readonly defaultThinkingLevel?: ThinkingLevel;
	readonly instructions?: string;
	readonly release?: string;
	readonly agentKind?: AgentKind;
	readonly contextWindow?: number;
	readonly zstdConfirmed?: boolean;
	readonly promptRole?: PromptRoleInput;
	readonly promptCapabilities?: CapabilityCatalogueInput;
	readonly promptSkills?: SkillCatalogueInput | readonly SkillCatalogueItem[];
	readonly promptMemory?: { readonly text: string };
	readonly promptContext?: ContextSnapshots;
	readonly promptCodeMode?: string;
	readonly codemodeEnabled?: boolean;
	readonly enabledOverlays?: Readonly<Partial<Record<"utility" | "vision" | "reasoning", boolean>>>;
	readonly compactionController?: CompactionControllerService;
	readonly compactMessages?: Parameters<typeof createTurnScheduler>[0]["compactMessages"];
	readonly maxTurns?: number;
	readonly maxRetries?: number;
	readonly inlineTokenBudget?: number;
	readonly maxInlineImages?: number;
	readonly redact?: ToolResultRedactor;
	readonly spillOutput?: ToolResultSpillCallback;
	readonly livePartialFlushChars?: number;
	readonly livePartialFlushMs?: number;
	readonly hooks?: HookRegistry | readonly (RunnerHooks | NamedRunnerHooks)[];
	readonly liveViewPublisher?: LiveViewPublisherService;
	readonly pollResponse?: (
		handle: string,
	) => Effect.Effect<
		| { readonly status: "pending"; readonly pollAfterMs?: number }
		| { readonly status: "completed"; readonly response: InferenceResponse },
		InferenceProviderError
	>;
	readonly onStreamEvent?: (event: StreamObserverEvent) => Effect.Effect<void>;
	readonly readAttachmentBlob?: Parameters<typeof createTurnScheduler>[0]["readAttachmentBlob"];
	readonly recoverKeyedEffect?: Parameters<typeof createToolRunner>[0]["recoverKeyedEffect"];
	readonly reattachTool?: (input: {
		readonly taskId: number;
		readonly callId: string;
		readonly toolName: string;
		readonly args: Record<string, unknown>;
		readonly command?: ToolReattachRecord;
		readonly memo?: Record<string, unknown>;
	}) => ReturnType<NonNullable<Parameters<typeof createToolRunner>[0]["reattachTool"]>>;
}

export interface MakeThreadEngineDependencies extends ThreadEngineConfig {
	readonly journal: ThreadJournalService;
	readonly provider: InferenceProviderService;
	readonly tools: ToolRegistryService;
}

interface MutationJob {
	readonly run: Effect.Effect<void>;
	readonly failClosed: Effect.Effect<void>;
}

function cancelOpenInteractions(
	journal: ThreadJournalService,
	options: {
		readonly taskIds?: readonly number[];
		readonly conversationId?: ConversationId;
		readonly all?: boolean;
		readonly nowMs: number;
	},
): Effect.Effect<number, RunnerError> {
	const hasTasks = options.taskIds !== undefined && options.taskIds.length > 0;
	if (!hasTasks && options.conversationId === undefined && options.all !== true) {
		return Effect.succeed(0);
	}
	return journal.connection
		.writeImmediate((tx) => {
			const meta = tx.get<{
				readonly writer_epoch: number;
				readonly placement_epoch: number;
				readonly placement_state: string;
			}>(
				"SELECT writer_epoch, placement_epoch, placement_state FROM thread_meta WHERE singleton = 1",
			);
			if (!meta) {
				throw new StoreError({
					code: "missing_thread_meta",
					message: "thread_meta singleton missing while cancelling open interactions",
				});
			}
			const expectedPlacementEpoch = journal.placementEpoch();
			if (
				meta.writer_epoch !== journal.writerEpoch ||
				meta.placement_epoch !== expectedPlacementEpoch ||
				meta.placement_state === "released"
			) {
				throw new FenceSupersededError({
					message: `Thread ${journal.threadId} writer fence superseded while cancelling interactions`,
					expectedWriterEpoch: journal.writerEpoch,
					actualWriterEpoch: meta.writer_epoch,
					expectedPlacementEpoch,
					actualPlacementEpoch: meta.placement_epoch,
					placementState: meta.placement_state as never,
				});
			}
			let total = 0;
			if (hasTasks && options.taskIds) {
				const placeholders = options.taskIds.map(() => "?").join(", ");
				const res = tx.run(
					`UPDATE thread_interactions
					 SET status = 'cancelled', revision = revision + 1, resolved_ms = ?
					 WHERE status = 'open' AND task_id IN (${placeholders})`,
					options.nowMs,
					...options.taskIds,
				);
				total += res.changes;
			}
			if (options.all === true) {
				const res = tx.run(
					`UPDATE thread_interactions
					 SET status = 'cancelled', revision = revision + 1, resolved_ms = ?
					 WHERE status = 'open'`,
					options.nowMs,
				);
				total += res.changes;
			} else if (options.conversationId !== undefined) {
				const res = tx.run(
					`UPDATE thread_interactions
					 SET status = 'cancelled', revision = revision + 1, resolved_ms = ?
					 WHERE status = 'open' AND conversation_id = ?`,
					options.nowMs,
					options.conversationId,
				);
				total += res.changes;
			}
			return total;
		})
		.pipe(Effect.mapError(mapJournalError));
}

type JournalCommitFailure =
	| StoreError
	| BusyBeforeBeginError
	| FenceSupersededError
	| CommitOutcomeUnknownError;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function mapJournalError(error: JournalCommitFailure): RunnerError {
	switch (error._tag) {
		case "FenceSupersededError":
			return new RunnerError({ code: "fence_lost", message: error.message });
		case "BusyBeforeBeginError":
			return new RunnerError({ code: "busy", message: error.message });
		case "StoreError":
		case "CommitOutcomeUnknownError":
			return new RunnerError({ code: "storage_failed", message: error.message });
	}
}

function defaultOnAbortForEnvelope(envelope: SubmissionEnvelope): "withdraw" | "keep" {
	if (envelope.onAbort !== undefined) return envelope.onAbort;
	const senderKind = envelope.sender?.kind;
	if (senderKind === "service" || senderKind === "timer" || senderKind === "agent") {
		return "keep";
	}
	return "withdraw";
}

function resolveBusyPlacement(
	envelope: SubmissionEnvelope,
	activeTurnPhase: string,
): { readonly kind: SubmissionKind; readonly placed: "steer" | "follow_up" } {
	if (envelope.kind === "passive_write") {
		return {
			kind: "passive_write",
			placed: activeTurnPhase === "drain" || activeTurnPhase === "finish" ? "follow_up" : "steer",
		};
	}

	// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): a steer delivered during afterRun/drain/finish degrades cleanly to follow_up.
	const inDrainOrFinish = activeTurnPhase === "drain" || activeTurnPhase === "finish";
	const wantsSteer =
		envelope.kind === "steer" || (envelope.kind === "input" && envelope.whenBusy === "steer");

	if (wantsSteer && !inDrainOrFinish) {
		return { kind: "steer", placed: "steer" };
	}
	if (wantsSteer && inDrainOrFinish) {
		return { kind: "follow_up", placed: "follow_up" };
	}
	if (envelope.kind === "follow_up" || envelope.kind === "input") {
		return { kind: "follow_up", placed: "follow_up" };
	}
	return { kind: envelope.kind, placed: "follow_up" };
}

function buildSubmissionPayloadJson(
	envelope: SubmissionEnvelope,
	onAbort: "withdraw" | "keep",
): string {
	return canonicalJson({
		text: envelope.text,
		originalKind: envelope.kind,
		onAbort,
		...(envelope.whenBusy !== undefined ? { whenBusy: envelope.whenBusy } : {}),
		...(envelope.sender !== undefined ? { sender: envelope.sender } : {}),
		...(envelope.targetRunRef !== undefined ? { targetRunRef: envelope.targetRunRef } : {}),
		...(envelope.attachments !== undefined ? { attachments: envelope.attachments } : {}),
		...(envelope.data !== undefined ? { data: envelope.data } : {}),
	});
}

function buildUserEntryPayloadFromEnvelope(
	envelope: SubmissionEnvelope,
	submissionKind: SubmissionKind,
): { readonly payloadJson: string; readonly searchText: string } {
	const payload = {
		v: 1,
		kind: "user",
		requestId: envelope.requestId,
		submissionKind,
		text: envelope.text,
		...(envelope.attachments !== undefined ? { attachments: envelope.attachments } : {}),
		...(envelope.sender !== undefined ? { sender: envelope.sender } : {}),
		...(envelope.data !== undefined ? { data: envelope.data } : {}),
		model: [{ role: "user", content: envelope.text }],
	};
	return {
		payloadJson: JSON.stringify(payload),
		searchText: envelope.text,
	};
}

function isHookRegistry(
	value: HookRegistry | readonly (RunnerHooks | NamedRunnerHooks)[] | undefined,
): value is HookRegistry {
	return (
		value !== undefined &&
		!Array.isArray(value) &&
		typeof value === "object" &&
		value !== null &&
		"runBeforeRequest" in value
	);
}

export function makeFallbackLiveViewPublisher(
	initial: HudsonLiveViewState,
): Effect.Effect<LiveViewPublisherService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const stateRef = yield* Ref.make(initial);
		const pubsub = yield* PubSub.unbounded<LiveViewEvent>();

		yield* Effect.addFinalizer(() => PubSub.shutdown(pubsub));

		const currentState: LiveViewPublisherService["currentState"] = () => Ref.get(stateRef);

		const publishState: LiveViewPublisherService["publishState"] = (next) =>
			Effect.gen(function* () {
				const updated = yield* Ref.modify(stateRef, (prev) => {
					const rev = Math.max(prev.rev + 1, next.rev);
					const snapshot: HudsonLiveViewState = {
						...next,
						rev,
					};
					return [snapshot, snapshot] as const;
				});
				const event: LiveViewEvent = {
					rev: updated.rev,
					cursor: updated.cursor,
					snapshot: updated,
				};
				yield* PubSub.publish(pubsub, event);
				return event;
			});

		const subscribe: LiveViewPublisherService["subscribe"] = () => Stream.fromPubSub(pubsub);

		return {
			currentState,
			publishState,
			subscribe,
		};
	});
}

export function makeThreadEngine(
	deps: MakeThreadEngineDependencies,
): Effect.Effect<ThreadEngineService, RunnerError, Scope.Scope> {
	return Effect.gen(function* () {
		// invariant(01-inference-and-credentials §492, §1379): refuse startup whenever ambient OPENAI_API_KEY is present, even when empty.
		yield* assertNoAmbientApiKey(deps.env ?? process.env).pipe(
			Effect.mapError(
				(error) =>
					new RunnerError({
						code: "ambient_api_key",
						...(error.exitCode !== undefined ? { exitCode: error.exitCode } : { exitCode: 78 }),
						message: error.message,
					}),
			),
		);

		const { journal, provider, tools } = deps;

		const hooks: HookRegistry = isHookRegistry(deps.hooks)
			? deps.hooks
			: yield* createHookRegistry(deps.hooks);

		const bootSnapshot = yield* journal
			.read((tx) => {
				const meta = tx.getMeta();
				const tasks = tx.listTasks();
				const latestEntry = tx.get<{ readonly id: number }>(
					"SELECT id FROM thread_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
					meta.active_conversation_id,
				);
				const openLive = tx.getOpenDocument({
					kind: LIVE_DOCUMENT_KIND,
					scopeKind: "conversation",
					ownerId: meta.active_conversation_id,
					isFamily: false,
				});
				const latestLiveRev = openLive
					? tx.get<{ readonly payload_json: string }>(
							"SELECT payload_json FROM thread_doc_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
							openLive.id,
						)
					: undefined;
				const queuedCount =
					tx.get<{ readonly count: number }>(
						"SELECT COUNT(*) AS count FROM thread_submissions WHERE conversation_id = ? AND status = 'queued'",
						meta.active_conversation_id,
					)?.count ?? 0;
				const openInteractions =
					tx.get<{ readonly count: number }>(
						"SELECT COUNT(*) AS count FROM thread_interactions WHERE conversation_id = ? AND status = 'open'",
						meta.active_conversation_id,
					)?.count ?? 0;

				return {
					meta,
					tasks,
					headEntryId: latestEntry?.id ?? 0,
					livePayload: parseJsonObject(latestLiveRev?.payload_json),
					queuedCount,
					openInteractions,
				};
			})
			.pipe(Effect.mapError(mapJournalError));

		const threadId = deps.threadId ?? (bootSnapshot.meta.thread_id as ThreadId);
		const hostId = deps.hostId ?? (bootSnapshot.meta.host_id as HostId);
		const projectId =
			deps.projectId ??
			(bootSnapshot.meta.project_id !== null
				? (bootSnapshot.meta.project_id as ProjectId)
				: undefined);
		const cwd = deps.cwd ?? ".";

		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): normalize any crashed 'running' tasks to 'queued' on boot while preserving exact phase, checkpoint_json, and memo_json for deterministic 10-cut recovery.
		const bootRecoveryOps: JournalOp[] = [];
		const bootNowMs = yield* Clock.currentTimeMillis;
		const taskById = new Map<number, ThreadTaskRow>();
		for (const row of bootSnapshot.tasks) {
			taskById.set(row.id, row);
		}
		for (const row of bootSnapshot.tasks) {
			if (row.status === "running") {
				bootRecoveryOps.push({
					_tag: "TransitionTask",
					taskId: row.id,
					status: "queued",
					phase: row.phase,
					restartCount: row.restart_count + 1,
					updatedMs: bootNowMs,
				});
			} else if (
				row.kind === TURN_TASK_KIND &&
				row.status === "sleeping" &&
				row.wake_at_ms === null &&
				row.wake_key?.startsWith("wait_tool:")
			) {
				const waitedId = Number(row.wake_key.slice("wait_tool:".length));
				const waitedChild = Number.isSafeInteger(waitedId) ? taskById.get(waitedId) : undefined;
				if (waitedChild?.status !== "parked") {
					bootRecoveryOps.push({
						_tag: "TransitionTask",
						taskId: row.id,
						status: "queued",
						phase: row.phase,
						wakeAtMs: null,
						wakeKey: null,
						updatedMs: bootNowMs,
					});
				}
			}
		}
		if (bootRecoveryOps.length > 0) {
			yield* journal
				.commitBatch(bootRecoveryOps, () => undefined)
				.pipe(Effect.mapError(mapJournalError));
		}

		const initialActiveTurn = bootSnapshot.tasks.find(
			(t) =>
				t.kind === TURN_TASK_KIND &&
				t.conversation_id === bootSnapshot.meta.active_conversation_id &&
				(t.status === "queued" || t.status === "running" || t.status === "sleeping"),
		);
		const initialActiveTools = bootSnapshot.tasks.filter(
			(t) =>
				t.kind === TOOL_TASK_KIND &&
				t.conversation_id === bootSnapshot.meta.active_conversation_id &&
				(t.status === "queued" || t.status === "running" || t.status === "parked"),
		).length;

		const initialLiveState: HudsonLiveViewState = {
			threadId,
			conversationId: bootSnapshot.meta.active_conversation_id as ConversationId,
			rev: 0,
			cursor: {
				epoch: bootSnapshot.meta.placement_epoch,
				live: 0,
				head: bootSnapshot.headEntryId,
			},
			streaming: false,
			activeToolCount: initialActiveTools,
			compacting: false,
			retrying: false,
			partialText:
				typeof bootSnapshot.livePayload.text === "string" ? bootSnapshot.livePayload.text : "",
			partialThinking:
				typeof bootSnapshot.livePayload.reasoning === "string"
					? bootSnapshot.livePayload.reasoning
					: "",
			...(initialActiveTurn !== undefined ? { activeRunTaskId: initialActiveTurn.id } : {}),
			queuedCount: bootSnapshot.queuedCount,
			openInteractionCount: bootSnapshot.openInteractions,
		};

		const livePublisher =
			deps.liveViewPublisher ?? (yield* makeFallbackLiveViewPublisher(initialLiveState));

		const closedRef = yield* Ref.make(false);
		let turnDefaults: { model?: string; thinkingLevel?: ThinkingLevel } = {
			...(deps.defaultModel !== undefined ? { model: deps.defaultModel } : {}),
			...(deps.defaultThinkingLevel !== undefined
				? { thinkingLevel: deps.defaultThinkingLevel }
				: {}),
		};
		let codemodeEnabled = deps.codemodeEnabled ?? true;
		const runSemaphore = yield* Semaphore.make(1);
		const liveViewSemaphore = yield* Semaphore.make(1);
		const activeTurnFiberRef = yield* Ref.make<Fiber.Fiber<unknown, unknown> | undefined>(
			undefined,
		);
		const activeToolFibersRef = yield* Ref.make<
			ReadonlyMap<string, Fiber.Fiber<ToolRunOutcome, RunnerError>>
		>(new Map());
		const interruptFinalizeLocks = new Map<number, Semaphore.Semaphore>();
		const withInterruptFinalizeLock = <A, E>(
			taskId: number,
			effect: Effect.Effect<A, E>,
		): Effect.Effect<A, E> =>
			Effect.suspend(() => {
				let lock = interruptFinalizeLocks.get(taskId);
				if (!lock) {
					lock = Semaphore.makeUnsafe(1);
					interruptFinalizeLocks.set(taskId, lock);
				}
				return lock.withPermits(1)(effect);
			});

		const refreshLiveView = (
			override?: Partial<
				Pick<
					HudsonLiveViewState,
					| "streaming"
					| "retrying"
					| "compacting"
					| "activeToolCount"
					| "partialText"
					| "partialThinking"
					| "lastOutcome"
				>
			>,
		): Effect.Effect<void> =>
			liveViewSemaphore.withPermit(
				Effect.gen(function* () {
					const prev = yield* livePublisher.currentState();
					const snap = yield* journal
						.read((tx) => {
							const meta = tx.getMeta();
							const convId = meta.active_conversation_id;
							const latestEntry = tx.get<{ readonly id: number }>(
								"SELECT id FROM thread_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
								convId,
							);
							const activeTurn = tx.get<ThreadTaskRow>(
								"SELECT * FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') ORDER BY id ASC LIMIT 1",
								convId,
								TURN_TASK_KIND,
							);
							const activeTools =
								tx.get<{ readonly count: number }>(
									"SELECT COUNT(*) AS count FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'parked')",
									convId,
									TOOL_TASK_KIND,
								)?.count ?? 0;
							const queuedCount =
								tx.get<{ readonly count: number }>(
									"SELECT COUNT(*) AS count FROM thread_submissions WHERE conversation_id = ? AND status = 'queued'",
									convId,
								)?.count ?? 0;
							const openInteractionCount =
								tx.get<{ readonly count: number }>(
									"SELECT COUNT(*) AS count FROM thread_interactions WHERE conversation_id = ? AND status = 'open'",
									convId,
								)?.count ?? 0;
							return {
								convId: convId as ConversationId,
								placementEpoch: meta.placement_epoch,
								headEntryId: latestEntry?.id ?? 0,
								activeTurn,
								activeTools,
								queuedCount,
								openInteractionCount,
							};
						})
						.pipe(Effect.catch(() => Effect.succeed(undefined)));

					if (!snap) return;

					const activeTurnInput = snap.activeTurn
						? parseJsonObject(snap.activeTurn.input_json)
						: undefined;
					const activeTurnMemo = snap.activeTurn
						? parseJsonObject(snap.activeTurn.memo_json)
						: undefined;
					const activeRunFirstEntryId =
						typeof activeTurnMemo?.firstEntryId === "number"
							? activeTurnMemo.firstEntryId
							: typeof activeTurnInput?.firstEntryId === "number"
								? activeTurnInput.firstEntryId
								: undefined;

					const nextPartialText = override?.partialText ?? prev.partialText;
					const nextPartialThinking = override?.partialThinking ?? prev.partialThinking;
					const nextLiveSeq =
						override?.streaming === true ||
						nextPartialText !== prev.partialText ||
						nextPartialThinking !== prev.partialThinking
							? prev.cursor.live + 1
							: prev.cursor.live;
					const lastOutcome = override?.lastOutcome ?? prev.lastOutcome;

					yield* livePublisher.publishState({
						threadId,
						conversationId: snap.convId,
						rev: prev.rev + 1,
						cursor: {
							epoch: snap.placementEpoch,
							live: nextLiveSeq,
							head: snap.headEntryId,
						},
						streaming: override?.streaming ?? prev.streaming,
						activeToolCount: override?.activeToolCount ?? snap.activeTools,
						compacting: override?.compacting ?? prev.compacting,
						retrying: override?.retrying ?? prev.retrying,
						partialText: nextPartialText,
						partialThinking: nextPartialThinking,
						...(snap.activeTurn !== undefined ? { activeRunTaskId: snap.activeTurn.id } : {}),
						...(activeRunFirstEntryId !== undefined ? { activeRunFirstEntryId } : {}),
						queuedCount: snap.queuedCount,
						openInteractionCount: snap.openInteractionCount,
						...(lastOutcome !== undefined ? { lastOutcome } : {}),
					});
				}),
			);

		const toolRunner = createToolRunner({
			journal,
			tools,
			hooks,
			threadId,
			hostId,
			cwd,
			...(projectId !== undefined ? { projectId } : {}),
			inlineTokenBudget: deps.inlineTokenBudget ?? INLINE_DEFAULT_TOKENS,
			...(deps.maxInlineImages !== undefined ? { maxInlineImages: deps.maxInlineImages } : {}),
			...(deps.redact !== undefined ? { redact: deps.redact } : {}),
			...(deps.spillOutput !== undefined ? { spillOutput: deps.spillOutput } : {}),
			...(deps.recoverKeyedEffect !== undefined
				? { recoverKeyedEffect: deps.recoverKeyedEffect }
				: {}),
			...(deps.reattachTool !== undefined ? { reattachTool: deps.reattachTool } : {}),
		});

		const executeTrackedToolSlot = (
			toolTaskId: number,
			callId: string,
		): Effect.Effect<ToolRunOutcome, RunnerError> =>
			Effect.gen(function* () {
				const fiber = yield* Effect.forkChild(toolRunner.executeToolTask(toolTaskId));
				yield* Ref.update(activeToolFibersRef, (current) => {
					const next = new Map(current);
					next.set(callId, fiber);
					return next;
				});
				const exit = yield* Fiber.await(fiber).pipe(
					Effect.ensuring(
						Ref.update(activeToolFibersRef, (current) => {
							const next = new Map(current);
							next.delete(callId);
							return next;
						}),
					),
				);
				if (Exit.isSuccess(exit)) {
					return exit.value;
				}
				if (Cause.hasInterruptsOnly(exit.cause)) {
					return yield* toolRunner.executeToolTask(toolTaskId);
				}
				return yield* Effect.failCause(exit.cause);
			});

		const scheduler = createTurnScheduler({
			journal,
			provider,
			tools,
			toolRunner,
			hooks,
			threadId,
			...(deps.defaultModel !== undefined ? { defaultModel: deps.defaultModel } : {}),
			...(deps.defaultThinkingLevel !== undefined
				? { defaultThinkingLevel: deps.defaultThinkingLevel }
				: {}),
			turnDefaults: () => turnDefaults,
			...(deps.instructions !== undefined ? { instructions: deps.instructions } : {}),
			...(deps.release !== undefined ? { release: deps.release } : {}),
			...(deps.agentKind !== undefined ? { agentKind: deps.agentKind } : {}),
			...(deps.contextWindow !== undefined ? { contextWindow: deps.contextWindow } : {}),
			...(deps.zstdConfirmed !== undefined ? { zstdConfirmed: deps.zstdConfirmed } : {}),
			...(deps.promptRole !== undefined ? { promptRole: deps.promptRole } : {}),
			...(deps.promptCapabilities !== undefined
				? { promptCapabilities: deps.promptCapabilities }
				: {}),
			...(deps.promptSkills !== undefined ? { promptSkills: deps.promptSkills } : {}),
			...(deps.promptMemory !== undefined ? { promptMemory: deps.promptMemory } : {}),
			...(deps.attestDreamContext ? { attestDreamContext: deps.attestDreamContext } : {}),
			...(deps.promptPublication ? { promptPublication: deps.promptPublication } : {}),
			...(deps.promptSources ? { promptSources: deps.promptSources } : {}),
			...(deps.admitModelTurn ? { admitModelTurn: deps.admitModelTurn } : {}),
			...(deps.forgetWatermark !== undefined ? { forgetWatermark: deps.forgetWatermark } : {}),
			...(deps.promptContext !== undefined ? { promptContext: deps.promptContext } : {}),
			...(deps.renderEnvironment ? { renderEnvironment: deps.renderEnvironment } : {}),
			...(deps.promptCodeMode !== undefined ? { promptCodeMode: deps.promptCodeMode } : {}),
			isCodeModeEnabled: () => codemodeEnabled,
			...(deps.enabledOverlays !== undefined ? { enabledOverlays: deps.enabledOverlays } : {}),
			...(deps.compactionController !== undefined
				? { compactionController: deps.compactionController }
				: {}),
			...(deps.compactMessages !== undefined ? { compactMessages: deps.compactMessages } : {}),
			maxTurns: deps.maxTurns ?? DEFAULT_MAX_TURNS,
			maxRetries: deps.maxRetries ?? DEFAULT_MAX_RETRIES,
			...(deps.livePartialFlushChars !== undefined
				? { livePartialFlushChars: deps.livePartialFlushChars }
				: {}),
			...(deps.livePartialFlushMs !== undefined
				? { livePartialFlushMs: deps.livePartialFlushMs }
				: {}),
			...(deps.pollResponse !== undefined ? { pollResponse: deps.pollResponse } : {}),
			...(deps.onStreamEvent !== undefined ? { onStreamEvent: deps.onStreamEvent } : {}),
			...(deps.readAttachmentBlob !== undefined
				? { readAttachmentBlob: deps.readAttachmentBlob }
				: {}),
			onLiveUpdate: (update: TurnLiveDeltaUpdate) =>
				refreshLiveView({
					streaming: update.streaming,
					retrying: update.retrying,
					compacting: update.compacting,
					activeToolCount: update.activeToolCount,
					partialText: update.partialText,
					partialThinking: update.partialThinking,
					...(update.lastOutcome !== undefined ? { lastOutcome: update.lastOutcome } : {}),
				}),
			executeToolSlot: executeTrackedToolSlot,
		});

		const mutationQueue = yield* Queue.unbounded<MutationJob>();
		const pendingMutations = new Set<Effect.Effect<void>>();

		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): one serialized mutation consumer per writer preserves strict deterministic delivery order without blocking on slow model turns.
		const consumerFiber = yield* Effect.forkScoped(
			Effect.forever(Effect.flatMap(Queue.take(mutationQueue), (job) => job.run)).pipe(
				Effect.catchCause(() => Effect.void),
			),
		);

		const enqueueMutation = <A>(
			effect: Effect.Effect<A, RunnerError>,
		): Effect.Effect<A, RunnerError> =>
			Effect.gen(function* () {
				const isClosed = yield* Ref.get(closedRef);
				if (isClosed) {
					return yield* Effect.fail(
						new RunnerError({ code: "closed", message: "ThreadEngine is closed" }),
					);
				}
				const reply = yield* Deferred.make<A, RunnerError>();
				const failClosed: Effect.Effect<void> = Deferred.fail(
					reply,
					new RunnerError({ code: "closed", message: "ThreadEngine closed" }),
				).pipe(Effect.asVoid);
				pendingMutations.add(failClosed);
				if (yield* Ref.get(closedRef)) {
					pendingMutations.delete(failClosed);
					return yield* Effect.fail(
						new RunnerError({ code: "closed", message: "ThreadEngine is closed" }),
					);
				}
				const offered = yield* Queue.offer(mutationQueue, {
					run: Effect.flatMap(Effect.exit(effect), (exit) =>
						Deferred.done(reply, exit).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									pendingMutations.delete(failClosed);
								}),
							),
							Effect.asVoid,
						),
					),
					failClosed,
				});
				if (!offered) {
					pendingMutations.delete(failClosed);
					return yield* Effect.fail(
						new RunnerError({ code: "closed", message: "ThreadEngine mutation queue is closed" }),
					);
				}
				return yield* Deferred.await(reply).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							pendingMutations.delete(failClosed);
						}),
					),
				);
			});

		const promoteQueuedSubmission = (
			targetConversationId?: ConversationId,
			options?: { readonly respectAbortedKeepWatermark?: boolean },
		): Effect.Effect<{ readonly started: boolean; readonly submissionId?: number }, RunnerError> =>
			Effect.gen(function* () {
				for (;;) {
					const state = yield* journal
						.read((tx) => {
							const convId = targetConversationId ?? tx.getMeta().active_conversation_id;
							const activeTurn = tx.get<ThreadTaskRow>(
								"SELECT * FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') LIMIT 1",
								convId,
								TURN_TASK_KIND,
							);
							let next: ThreadSubmissionRow | undefined;
							if (options?.respectAbortedKeepWatermark) {
								const keepWatermarkRecordId = findKeepWatermarkRecordId(tx, convId);
								const candidates = tx.all<ThreadSubmissionRow>(
									"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status = 'queued' AND kind != 'passive_write' ORDER BY id ASC",
									convId,
								);
								for (const sub of candidates) {
									if (keepWatermarkRecordId > 0 && sub.id <= keepWatermarkRecordId) {
										continue;
									}
									next = sub;
									break;
								}
							} else {
								next = tx.get<ThreadSubmissionRow>(
									"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status = 'queued' AND kind != 'passive_write' ORDER BY id ASC LIMIT 1",
									convId,
								);
							}
							return {
								convId,
								activeTurn,
								next,
							};
						})
						.pipe(Effect.mapError(mapJournalError));

					if (state.activeTurn || !state.next) {
						return { started: false };
					}

					const next = state.next;
					const nowMs = yield* Clock.currentTimeMillis;
					const turnInput: TurnTaskInput = {
						conversationId: state.convId as ConversationId,
						initialSubmissionId: next.id,
						...(turnDefaults.model !== undefined ? { model: turnDefaults.model } : {}),
						...(turnDefaults.thinkingLevel !== undefined
							? { thinkingLevel: turnDefaults.thinkingLevel }
							: {}),
						...(deps.instructions !== undefined ? { instructions: deps.instructions } : {}),
						maxTurns: deps.maxTurns ?? DEFAULT_MAX_TURNS,
					};
					const entry = next.kind === "continue" ? undefined : buildUserSubmissionEntry(next);
					const committed = yield* journal
						.commitBatch(
							[
								{
									_tag: "SettleSubmissions",
									submissionIds: [next.id],
									expectedStatus: ["queued"],
									status: "placed",
									settledMs: nowMs,
								},
								...(entry
									? [
											{
												_tag: "AppendEntry" as const,
												conversationId: state.convId,
												kind: "user" as const,
												createdMs: nowMs,
												payloadJson: entry.payloadJson,
												searchText: entry.searchText,
											},
										]
									: []),
								{
									_tag: "UpsertTask",
									conversationId: state.convId,
									kind: TURN_TASK_KIND,
									definitionVersion: TURN_DEFINITION_VERSION,
									status: "queued",
									phase: "prepare",
									inputJson: JSON.stringify(turnInput),
									checkpointJson: JSON.stringify({ phase: "prepare", attempt: 1 }),
									memoJson: JSON.stringify({ turnsExecuted: 0 }),
									createdMs: nowMs,
									updatedMs: nowMs,
								},
							],
							(applied) => applied.outcomes.find((out) => out._tag === "AppendEntry")?.entryId,
						)
						.pipe(Effect.mapError(mapJournalError));

					if (committed._tag === "PartialPrefix") {
						if (
							committed.acceptedCount === 0 &&
							(committed.reason.code === "stale_submission_state" ||
								committed.reason.code === "missing_submission")
						) {
							continue;
						}
						return yield* Effect.fail(
							new RunnerError({
								code: "storage_failed",
								message: `Queued submission could not start: ${committed.reason.message}`,
							}),
						);
					}

					if (committed.value !== undefined) {
						const linkCommitted = yield* journal
							.commitBatch(
								[
									{
										_tag: "SettleSubmissions",
										submissionIds: [next.id],
										expectedStatus: ["placed"],
										status: "placed",
										placedEntryId: committed.value,
									},
								],
								() => undefined,
							)
							.pipe(Effect.mapError(mapJournalError));
						if (
							linkCommitted._tag === "PartialPrefix" &&
							linkCommitted.reason.code !== "stale_submission_state"
						) {
							return yield* Effect.fail(
								new RunnerError({
									code: "storage_failed",
									message: `Queued submission entry link failed: ${linkCommitted.reason.message}`,
								}),
							);
						}
					}

					yield* refreshLiveView();
					return { started: true, submissionId: next.id };
				}
			});

		const deliverSingleSerialized = (
			envelope: SubmissionEnvelope,
		): Effect.Effect<DeliveryResult, RunnerError> =>
			Effect.gen(function* () {
				const isClosed = yield* Ref.get(closedRef);
				if (isClosed) {
					return {
						requestId: envelope.requestId,
						placed: "closed" as const,
						duplicate: false,
						refusalCode: "closed" as const,
					};
				}

				if (!envelope.requestId || envelope.requestId.trim().length === 0) {
					return {
						requestId: envelope.requestId,
						placed: "rejected" as const,
						duplicate: false,
						refusalCode: "invalid_input" as const,
					};
				}

				const nowMs = yield* Clock.currentTimeMillis;

				const inspection = yield* journal
					.read((tx) => {
						const meta = tx.getMeta();
						const convId = (envelope.conversationId ??
							meta.active_conversation_id) as ConversationId;
						const conv = tx.getConversation(convId);
						if (!conv) {
							return { kind: "missing_conv" as const, convId };
						}
						const existing = tx.getSubmission(convId, envelope.requestId);
						const activeTurn = tx.get<ThreadTaskRow>(
							"SELECT * FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') ORDER BY id ASC LIMIT 1",
							convId,
							TURN_TASK_KIND,
						);
						const priorTurns =
							envelope.targetRunRef !== undefined
								? tx.all<ThreadTaskRow>(
										"SELECT * FROM thread_tasks WHERE conversation_id = ? AND kind = ?",
										convId,
										TURN_TASK_KIND,
									)
								: [];
						return {
							kind: "ready" as const,
							convId,
							existing,
							activeTurn,
							priorTurns,
						};
					})
					.pipe(Effect.mapError(mapJournalError));

				if (inspection.kind === "missing_conv") {
					return {
						requestId: envelope.requestId,
						placed: "rejected" as const,
						duplicate: false,
						refusalCode: "wrong_target" as const,
					};
				}

				const wake = missionWakeOf(envelope, inspection.activeTurn?.id);
				if (wake) {
					const phases = channel("hudson.mission.phase");
					phases.publish({ stage: "before:writer-wake", requestId: envelope.requestId });
					const outcome = yield* journal
						.commitBatch(
							[
								{
									_tag: "MissionWake",
									conversationId: inspection.convId,
									...wake,
									requestId: envelope.requestId,
									digest: sha256Hex(canonicalJson([envelope.data, envelope.text])),
									text: envelope.text,
								},
							],
							(batch) => batch.outcomes[0],
						)
						.pipe(Effect.mapError(mapJournalError));
					phases.publish({ stage: "after:writer-wake", requestId: envelope.requestId });
					if (outcome._tag !== "Committed" || outcome.value?._tag !== "MissionWake")
						return {
							requestId: envelope.requestId,
							placed: "rejected" as const,
							duplicate: false,
							refusalCode: "invalid_input" as const,
						};
					return {
						requestId: envelope.requestId,
						submissionId: outcome.value.submissionId,
						placed: outcome.value.duplicate ? ("duplicate" as const) : ("run" as const),
						duplicate: outcome.value.duplicate,
					};
				}
				if (inspection.existing) {
					return {
						requestId: envelope.requestId,
						submissionId: inspection.existing.id,
						placed: "duplicate" as const,
						duplicate: true,
						...(inspection.existing.placed_entry_id !== null
							? { entryId: inspection.existing.placed_entry_id }
							: {}),
					};
				}

				const { convId, activeTurn, priorTurns } = inspection;

				if (envelope.targetRunRef !== undefined) {
					const matchesTurn = (row: ThreadTaskRow): boolean => {
						const tInput = parseJsonObject(row.input_json);
						const tMemo = parseJsonObject(row.memo_json);
						if (String(row.id) === envelope.targetRunRef) return true;
						if (
							typeof tInput.targetRunRef === "string" &&
							tInput.targetRunRef === envelope.targetRunRef
						) {
							return true;
						}
						if (
							typeof tInput.firstEntryId === "number" &&
							String(tInput.firstEntryId) === envelope.targetRunRef
						) {
							return true;
						}
						if (
							typeof tMemo.firstEntryId === "number" &&
							String(tMemo.firstEntryId) === envelope.targetRunRef
						) {
							return true;
						}
						return false;
					};

					if (!activeTurn) {
						const matchedHistorical = priorTurns.some(matchesTurn);
						return {
							requestId: envelope.requestId,
							placed: "rejected" as const,
							duplicate: false,
							refusalCode: matchedHistorical
								? ("stale_target" as const)
								: ("wrong_target" as const),
						};
					}

					if (!matchesTurn(activeTurn)) {
						const matchedHistorical = priorTurns.some(
							(row) => row.id !== activeTurn.id && matchesTurn(row),
						);
						return {
							requestId: envelope.requestId,
							placed: "rejected" as const,
							duplicate: false,
							refusalCode: matchedHistorical
								? ("stale_target" as const)
								: ("wrong_target" as const),
						};
					}
				}

				const onAbort = defaultOnAbortForEnvelope(envelope);
				const payloadJson = buildSubmissionPayloadJson(envelope, onAbort);

				if (!activeTurn) {
					const { payloadJson: entryPayloadJson, searchText } = buildUserEntryPayloadFromEnvelope(
						envelope,
						envelope.kind,
					);
					const turnInput: TurnTaskInput = {
						conversationId: convId,
						...(turnDefaults.model !== undefined ? { model: turnDefaults.model } : {}),
						...(turnDefaults.thinkingLevel !== undefined
							? { thinkingLevel: turnDefaults.thinkingLevel }
							: {}),
						...(deps.instructions !== undefined ? { instructions: deps.instructions } : {}),
						maxTurns: deps.maxTurns ?? DEFAULT_MAX_TURNS,
						...(envelope.targetRunRef !== undefined ? { targetRunRef: envelope.targetRunRef } : {}),
					};

					// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): idle delivery appends user entry, records placed submission, and creates hudson.turn task in ONE atomic commitBatch.
					const committed = yield* journal
						.commitBatch(
							[
								...(envelope.kind === "continue"
									? []
									: [
											{
												_tag: "AppendEntry" as const,
												conversationId: convId,
												kind: "user" as const,
												createdMs: nowMs,
												payloadJson: entryPayloadJson,
												searchText,
											},
										]),
								{
									_tag: "SubmitInput",
									conversationId: convId,
									requestId: envelope.requestId,
									kind: envelope.kind,
									status: "placed",
									payloadJson,
									createdMs: nowMs,
								},
								{
									_tag: "UpsertTask",
									conversationId: convId,
									kind: TURN_TASK_KIND,
									definitionVersion: TURN_DEFINITION_VERSION,
									status: "queued",
									phase: "prepare",
									inputJson: JSON.stringify(turnInput),
									checkpointJson: JSON.stringify({ phase: "prepare", attempt: 1 }),
									memoJson: JSON.stringify({ turnsExecuted: 0 }),
									createdMs: nowMs,
									updatedMs: nowMs,
								},
							],
							(applied) => {
								let entryId = 0;
								let submissionId = 0;
								let duplicate = false;
								let turnTaskId = 0;
								for (const out of applied.outcomes) {
									if (out._tag === "AppendEntry") entryId = out.entryId;
									if (out._tag === "SubmitInput") {
										submissionId = out.submissionId;
										duplicate = out.duplicate;
									}
									if (out._tag === "UpsertTask") turnTaskId = out.taskId;
								}
								return { entryId, submissionId, duplicate, turnTaskId };
							},
						)
						.pipe(Effect.mapError(mapJournalError));

					if (committed._tag === "PartialPrefix") {
						return yield* Effect.fail(
							new RunnerError({
								code: "storage_failed",
								message: `Idle delivery refused: ${committed.reason.message}`,
							}),
						);
					}

					const { entryId, submissionId, duplicate, turnTaskId } = committed.value;
					if (!duplicate && submissionId > 0 && entryId > 0) {
						const linkCommitted = yield* journal
							.commitBatch(
								[
									{
										_tag: "SettleSubmissions",
										submissionIds: [submissionId],
										expectedStatus: ["placed"],
										status: "placed",
										placedEntryId: entryId,
									},
									...(turnTaskId > 0
										? [
												{
													_tag: "TransitionTask" as const,
													taskId: turnTaskId,
													expectedStatus: "queued" as const,
													expectedPhase: "prepare",
													status: "queued" as const,
													phase: "prepare",
													memoJson: JSON.stringify({
														turnsExecuted: 0,
														firstEntryId: entryId,
													}),
													updatedMs: nowMs,
												},
											]
										: []),
								],
								() => undefined,
							)
							.pipe(Effect.mapError(mapJournalError));
						if (
							linkCommitted._tag === "PartialPrefix" &&
							linkCommitted.reason.code !== "stale_task_state" &&
							linkCommitted.reason.code !== "stale_submission_state"
						) {
							return yield* Effect.fail(
								new RunnerError({
									code: "storage_failed",
									message: `Idle delivery follow-up link refused: ${linkCommitted.reason.message}`,
								}),
							);
						}
					}

					yield* refreshLiveView();
					return {
						requestId: envelope.requestId,
						submissionId,
						placed: duplicate ? ("duplicate" as const) : ("run" as const),
						duplicate,
						...(entryId > 0 ? { entryId } : {}),
					};
				}

				const { kind: busyKind, placed } = resolveBusyPlacement(envelope, activeTurn.phase);
				const committed = yield* journal
					.commitBatch(
						[
							{
								_tag: "SubmitInput",
								conversationId: convId,
								requestId: envelope.requestId,
								kind: busyKind,
								status: "queued",
								payloadJson,
								createdMs: nowMs,
							},
							...(placed === "steer" ? endMissionWait(activeTurn, nowMs) : []),
						],
						(applied) => {
							const out = applied.outcomes[0];
							const hasActiveTurn =
								applied.read.get<ThreadTaskRow>(
									"SELECT * FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') LIMIT 1",
									convId,
									TURN_TASK_KIND,
								) !== undefined;
							if (out && out._tag === "SubmitInput") {
								return {
									submissionId: out.submissionId,
									duplicate: out.duplicate,
									hasActiveTurn,
								};
							}
							return { submissionId: 0, duplicate: false, hasActiveTurn };
						},
					)
					.pipe(Effect.mapError(mapJournalError));

				if (committed._tag === "PartialPrefix") {
					return yield* Effect.fail(
						new RunnerError({
							code: "storage_failed",
							message: `Busy delivery refused: ${committed.reason.message}`,
						}),
					);
				}

				if (
					busyKind !== "passive_write" &&
					!committed.value.duplicate &&
					!committed.value.hasActiveTurn
				) {
					yield* promoteQueuedSubmission(convId, { respectAbortedKeepWatermark: true });
				}

				yield* refreshLiveView();
				return {
					requestId: envelope.requestId,
					submissionId: committed.value.submissionId,
					placed: committed.value.duplicate ? ("duplicate" as const) : placed,
					duplicate: committed.value.duplicate,
				};
			});

		const deliver: ThreadEngineService["deliver"] = (envelope) =>
			Effect.gen(function* () {
				const isClosed = yield* Ref.get(closedRef);
				if (isClosed) {
					return {
						requestId: envelope.requestId,
						placed: "closed" as const,
						duplicate: false,
						refusalCode: "closed" as const,
					};
				}
				return yield* enqueueMutation(deliverSingleSerialized(envelope));
			});

		const deliverBatch: ThreadEngineService["deliverBatch"] = (envelopes) =>
			Effect.gen(function* () {
				const isClosed = yield* Ref.get(closedRef);
				if (isClosed) {
					return envelopes.map((env) => ({
						requestId: env.requestId,
						placed: "closed" as const,
						duplicate: false,
						refusalCode: "closed" as const,
					}));
				}
				return yield* enqueueMutation(
					Effect.gen(function* () {
						const results: DeliveryResult[] = [];
						for (const env of envelopes) {
							results.push(yield* deliverSingleSerialized(env));
						}
						return results;
					}),
				);
			});

		const answerInteraction: ThreadEngineService["answerInteraction"] = (input) =>
			enqueueMutation(
				Effect.gen(function* () {
					const cas = yield* answerInteractionCas(journal, {
						id: input.id,
						answerId: input.answerId,
						resolution: input.resolution,
						by: input.by,
						via: input.via,
						unparkTask: true,
					});

					if (cas.unparkedTaskId !== null) {
						const wakeKey = `wait_tool:${cas.unparkedTaskId}`;
						const nowMs = yield* Clock.currentTimeMillis;
						const waitingTurns = yield* journal
							.read((tx) =>
								tx.all<ThreadTaskRow>(
									"SELECT * FROM thread_tasks WHERE kind = ? AND status = 'sleeping' AND wake_key = ?",
									TURN_TASK_KIND,
									wakeKey,
								),
							)
							.pipe(Effect.mapError(mapJournalError));

						if (waitingTurns.length > 0) {
							const ops: JournalOp[] = waitingTurns.map((turn) => ({
								_tag: "TransitionTask",
								taskId: turn.id,
								status: "queued",
								phase: turn.phase,
								wakeAtMs: null,
								wakeKey: null,
								updatedMs: nowMs,
							}));
							yield* journal
								.commitBatch(ops, () => undefined)
								.pipe(Effect.mapError(mapJournalError));
						}
					}

					yield* refreshLiveView();
					return {
						applied: cas.applied,
						taskResumed: cas.taskResumed,
					};
				}),
			);

		const finalizeInterruptedTurnTask = (taskId: number): Effect.Effect<void, RunnerError> =>
			withInterruptFinalizeLock(
				taskId,
				Effect.gen(function* () {
					for (let attempt = 0; attempt < 5; attempt++) {
						const task = yield* journal
							.read((tx) => tx.getTask(taskId))
							.pipe(Effect.mapError(mapJournalError));
						if (!task) return;
						if (
							task.status === "completed" ||
							task.status === "failed" ||
							task.status === "aborted"
						) {
							return;
						}
						const nowMs = yield* Clock.currentTimeMillis;
						const memo = parseJsonObject(task.memo_json);
						const turnsExecuted = typeof memo.turnsExecuted === "number" ? memo.turnsExecuted : 0;

						if (task.phase === "drain") {
							const cp = parseJsonObject(task.checkpoint_json);
							const memoOutcome =
								typeof memo.outcome === "string" ? (memo.outcome as RunOutcomeKind) : "aborted";
							const terminalStatus: "completed" | "aborted" | "failed" =
								memoOutcome === "done" ||
								memoOutcome === "turn_limit" ||
								memoOutcome === "nothing_to_answer" ||
								memoOutcome === "reset"
									? "completed"
									: memoOutcome === "aborted" || memoOutcome === "interrupted"
										? "aborted"
										: "failed";
							const answerEntryId =
								typeof cp.answerEntryId === "number"
									? cp.answerEntryId
									: typeof memo.answerEntryId === "number"
										? memo.answerEntryId
										: undefined;
							const reason = typeof memo.reason === "string" ? memo.reason : undefined;
							const resultJson = JSON.stringify({
								outcome: memoOutcome,
								...(reason !== undefined ? { reason } : {}),
								turnsExecuted,
								...(answerEntryId !== undefined ? { answerEntryId } : {}),
							});
							const drainFinalizeCommitted = yield* journal
								.commitBatch(
									[
										{
											_tag: "TransitionTask",
											taskId: task.id,
											expectedStatus: ["queued", "running", "sleeping", "parked"],
											expectedPhase: "drain",
											status: terminalStatus,
											phase: "drain",
											abortRequested: true,
											wakeAtMs: null,
											wakeKey: null,
											memoJson: null,
											resultJson,
											updatedMs: nowMs,
										},
									],
									() => undefined,
								)
								.pipe(Effect.mapError(mapJournalError));
							if (drainFinalizeCommitted._tag === "Committed") {
								return;
							}
							if (
								drainFinalizeCommitted.acceptedCount === 0 &&
								drainFinalizeCommitted.reason.code === "stale_task_state"
							) {
								return;
							}
							return yield* Effect.fail(
								new RunnerError({
									code: "storage_failed",
									message: `Failed to finalize drain turn task: ${drainFinalizeCommitted.reason.message}`,
								}),
							);
						}

						yield* scheduler.recoverCommittedLivePartial(
							task.conversation_id as ConversationId,
							task.id,
						);
						const placedSubmissions = yield* journal
							.read((tx) =>
								tx.all<ThreadSubmissionRow>(
									"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status = 'placed' ORDER BY id ASC",
									task.conversation_id,
								),
							)
							.pipe(Effect.mapError(mapJournalError));

						const ops: JournalOp[] = [
							{
								_tag: "TransitionTask",
								taskId: task.id,
								expectedStatus: ["queued", "running", "sleeping", "parked"],
								expectedPhase: task.phase,
								status: "aborted",
								phase: "drain",
								abortRequested: true,
								wakeAtMs: null,
								wakeKey: null,
								memoJson: null,
								resultJson: JSON.stringify({ outcome: "interrupted", turnsExecuted }),
								updatedMs: nowMs,
							},
							{
								_tag: "AppendEntry",
								conversationId: task.conversation_id,
								kind: "notice",
								turnId: task.id,
								byTaskId: task.id,
								createdMs: nowMs,
								payloadJson: JSON.stringify({
									v: 1,
									kind: "run_end",
									taskId: task.id,
									outcome: "interrupted",
									answerEntryId: null,
									turnsExecuted,
								}),
								searchText: "run_end:interrupted",
							},
						];
						if (placedSubmissions.length > 0) {
							ops.push({
								_tag: "SettleSubmissions",
								submissionIds: placedSubmissions.map((s) => s.id),
								expectedStatus: ["placed"],
								status: "aborted",
								settledMs: nowMs,
								outcomeJson: JSON.stringify({ outcome: "interrupted", turnsExecuted }),
							});
						}
						const committed = yield* journal
							.commitBatch(ops, () => undefined)
							.pipe(Effect.mapError(mapJournalError));
						if (committed._tag === "Committed") {
							return;
						}
						if (committed.acceptedCount === 0 && committed.reason.code === "stale_task_state") {
							continue;
						}
						if (
							committed.acceptedCount >= 2 &&
							committed.reason.code === "stale_submission_state"
						) {
							for (const sub of placedSubmissions) {
								const settleOne = yield* journal
									.commitBatch(
										[
											{
												_tag: "SettleSubmissions",
												submissionIds: [sub.id],
												expectedStatus: ["placed"],
												status: "aborted",
												settledMs: nowMs,
												outcomeJson: JSON.stringify({ outcome: "interrupted", turnsExecuted }),
											},
										],
										() => undefined,
									)
									.pipe(Effect.mapError(mapJournalError));
								if (
									settleOne._tag === "PartialPrefix" &&
									settleOne.reason.code !== "stale_submission_state" &&
									settleOne.reason.code !== "missing_submission"
								) {
									return yield* Effect.fail(
										new RunnerError({
											code: "storage_failed",
											message: `Failed to settle placed submission after interrupt: ${settleOne.reason.message}`,
										}),
									);
								}
							}
							return;
						}
						return yield* Effect.fail(
							new RunnerError({
								code: "storage_failed",
								message: `Failed to finalize interrupted turn task: ${committed.reason.message}`,
							}),
						);
					}
				}),
			);

		const interrupt: ThreadEngineService["interrupt"] = (input) =>
			enqueueMutation(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const digest = sha256Hex(
						canonicalJson({
							actor: input.actor,
							queuePolicy: input.queuePolicy,
							conversationId: input.conversationId ?? null,
						}),
					);

					const priorRequest = yield* journal
						.read((tx) => tx.getRequest(input.requestId))
						.pipe(Effect.mapError(mapJournalError));
					if (priorRequest && priorRequest.digest === digest && priorRequest.result_json) {
						const cached = parseJsonObject(priorRequest.result_json);
						return {
							interruptedTasks:
								typeof cached.interruptedTasks === "number" ? cached.interruptedTasks : 0,
							withdrawnCount: typeof cached.withdrawnCount === "number" ? cached.withdrawnCount : 0,
						};
					}

					const committedTaskIds = new Set<number>();
					const committedRunningTaskIds = new Set<number>();
					const committedTurnTaskIds = new Set<number>();
					const committedWithdrawnSubIds = new Set<number>();

					const finalizeCommittedTasks = Effect.gen(function* () {
						const toolFibers = yield* Ref.get(activeToolFibersRef);
						for (const fiber of toolFibers.values()) {
							yield* Fiber.interrupt(fiber);
						}
						const activeTurnFiber = yield* Ref.get(activeTurnFiberRef);
						if (activeTurnFiber !== undefined) {
							yield* Fiber.interrupt(activeTurnFiber);
						}

						for (const taskId of committedTurnTaskIds) {
							yield* finalizeInterruptedTurnTask(taskId);
						}
						for (const runningId of committedRunningTaskIds) {
							const row = yield* journal
								.read((tx) => tx.getTask(runningId))
								.pipe(Effect.mapError(mapJournalError));
							if (
								row &&
								(row.status === "running" ||
									row.status === "parked" ||
									row.status === "queued" ||
									row.status === "sleeping")
							) {
								const doneNowMs = yield* Clock.currentTimeMillis;
								const finishCommitted = yield* journal
									.commitBatch(
										[
											{
												_tag: "TransitionTask",
												taskId: row.id,
												expectedStatus: [row.status],
												status: "aborted",
												phase: row.phase,
												abortRequested: true,
												wakeAtMs: null,
												wakeKey: null,
												cancelOpenInteractions: true,
												updatedMs: doneNowMs,
											},
										],
										() => undefined,
									)
									.pipe(Effect.mapError(mapJournalError));
								if (
									finishCommitted._tag === "PartialPrefix" &&
									finishCommitted.reason.code !== "stale_task_state"
								) {
									return yield* Effect.fail(
										new RunnerError({
											code: "storage_failed",
											message: `Failed to finalize running interrupted task: ${finishCommitted.reason.message}`,
										}),
									);
								}
							}
						}
					});

					const settleOutcomeJson = JSON.stringify({
						outcome: "aborted",
						actor: input.actor,
						queuePolicy: input.queuePolicy,
					});
					for (let pass = 0; pass < 3; pass++) {
						const toWithdrawIds = yield* journal
							.read((tx) => {
								const meta = tx.getMeta();
								const queuedSubmissions =
									input.queuePolicy === "withdraw"
										? tx.all<ThreadSubmissionRow>(
												"SELECT * FROM thread_submissions WHERE status = 'queued' ORDER BY id ASC",
											)
										: tx.all<ThreadSubmissionRow>(
												"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status = 'queued' ORDER BY id ASC",
												input.conversationId ?? meta.active_conversation_id,
											);
								const ids: number[] = [];
								for (const sub of queuedSubmissions) {
									if (sub.kind === "passive_write") {
										continue;
									}
									if (input.queuePolicy === "withdraw") {
										ids.push(sub.id);
									} else {
										const payload = parseJsonObject(sub.payload_json);
										if (payload.onAbort !== "keep") {
											ids.push(sub.id);
										}
									}
								}
								return ids;
							})
							.pipe(Effect.mapError(mapJournalError));

						if (toWithdrawIds.length === 0) {
							break;
						}

						const batchCommitted = yield* journal
							.commitBatch(
								[
									{
										_tag: "SettleSubmissions",
										submissionIds: toWithdrawIds,
										expectedStatus: ["queued"],
										status: "aborted",
										settledMs: nowMs,
										outcomeJson: settleOutcomeJson,
									},
								],
								() => undefined,
							)
							.pipe(Effect.mapError(mapJournalError));

						if (batchCommitted._tag === "Committed") {
							for (const subId of toWithdrawIds) {
								committedWithdrawnSubIds.add(subId);
							}
							continue;
						}

						if (
							batchCommitted.reason.code === "stale_submission_state" ||
							batchCommitted.reason.code === "missing_submission"
						) {
							for (const subId of toWithdrawIds) {
								const oneCommitted = yield* journal
									.commitBatch(
										[
											{
												_tag: "SettleSubmissions",
												submissionIds: [subId],
												expectedStatus: ["queued"],
												status: "aborted",
												settledMs: nowMs,
												outcomeJson: settleOutcomeJson,
											},
										],
										() => undefined,
									)
									.pipe(Effect.mapError(mapJournalError));
								if (oneCommitted._tag === "Committed") {
									committedWithdrawnSubIds.add(subId);
								} else if (
									oneCommitted.reason.code !== "stale_submission_state" &&
									oneCommitted.reason.code !== "missing_submission"
								) {
									return yield* Effect.fail(
										new RunnerError({
											code: "storage_failed",
											message: `Failed to commit interrupt withdrawal: ${oneCommitted.reason.message}`,
										}),
									);
								}
							}
							continue;
						}

						return yield* Effect.fail(
							new RunnerError({
								code: "storage_failed",
								message: `Failed to commit interrupt withdrawal: ${batchCommitted.reason.message}`,
							}),
						);
					}

					let receipt:
						| { readonly interruptedTasks: number; readonly withdrawnCount: number }
						| undefined;
					let taskInterruptError: RunnerError | undefined;
					for (let attempt = 0; attempt < 5; attempt++) {
						const snapshot = yield* journal
							.read((tx) => {
								const targetConversationId =
									input.conversationId ?? tx.getMeta().active_conversation_id;
								const tasks =
									input.conversationId !== undefined
										? tx.listTasks({ conversationId: input.conversationId })
										: tx.listTasks();
								const activeTasks = tasks.filter(
									(t) =>
										t.status === "queued" ||
										t.status === "running" ||
										t.status === "sleeping" ||
										t.status === "parked",
								);
								let keepThroughRecordId: number | undefined;
								if (input.queuePolicy === "keep") {
									const queuedSubs = tx.all<ThreadSubmissionRow>(
										"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status = 'queued' AND kind != 'passive_write' ORDER BY id ASC",
										targetConversationId,
									);
									let maxKeptId = 0;
									for (const sub of queuedSubs) {
										const payload = parseJsonObject(sub.payload_json);
										if (payload.onAbort === "keep" && sub.id > maxKeptId) {
											maxKeptId = sub.id;
										}
									}
									if (maxKeptId > 0) {
										keepThroughRecordId = maxKeptId;
									}
								}
								return {
									activeTasks,
									targetConversationId,
									keepThroughRecordId,
								};
							})
							.pipe(Effect.mapError(mapJournalError));
						const activeTasks = snapshot.activeTasks;

						const ops: JournalOp[] = [];
						const taskKindById = new Map<number, string>();
						const attemptRunningTaskIds = new Set<number>();
						for (const task of activeTasks) {
							taskKindById.set(task.id, task.kind);
							if (task.kind === TURN_TASK_KIND) {
								ops.push({
									_tag: "TransitionTask",
									taskId: task.id,
									expectedStatus: task.status,
									status: task.status,
									abortRequested: true,
									updatedMs: nowMs,
								});
							} else if (task.status === "running") {
								attemptRunningTaskIds.add(task.id);
								ops.push({
									_tag: "TransitionTask",
									taskId: task.id,
									expectedStatus: "running",
									status: "running",
									abortRequested: true,
									updatedMs: nowMs,
								});
							} else {
								ops.push({
									_tag: "TransitionTask",
									taskId: task.id,
									expectedStatus: task.status,
									status: "aborted",
									phase: task.phase,
									abortRequested: true,
									wakeAtMs: null,
									wakeKey: null,
									...(task.status === "parked" ? { cancelOpenInteractions: true } : {}),
									updatedMs: nowMs,
								});
							}
						}

						const allInterruptedTaskIds = new Set<number>(committedTaskIds);
						for (const task of activeTasks) {
							allInterruptedTaskIds.add(task.id);
						}
						const nextReceipt = {
							interruptedTasks: allInterruptedTaskIds.size,
							withdrawnCount: committedWithdrawnSubIds.size,
						};
						ops.push({
							_tag: "RecordEvent",
							atMs: nowMs,
							kind: "interrupt",
							detailJson: JSON.stringify({
								requestId: input.requestId,
								actor: input.actor,
								queuePolicy: input.queuePolicy,
								conversationId: input.conversationId ?? null,
								...(snapshot.keepThroughRecordId !== undefined
									? {
											keepConversationId: snapshot.targetConversationId,
											keepThroughRecordId: snapshot.keepThroughRecordId,
										}
									: {}),
								interruptedTaskIds: Array.from(allInterruptedTaskIds),
								withdrawnSubmissionIds: Array.from(committedWithdrawnSubIds),
							}),
						});
						ops.push({
							_tag: "RecordRequest",
							requestId: input.requestId,
							digest,
							state: "committed",
							resultJson: JSON.stringify(nextReceipt),
							createdMs: nowMs,
						});

						const committed = yield* journal
							.commitBatch(ops, () => undefined)
							.pipe(Effect.mapError(mapJournalError));
						if (committed._tag === "Committed") {
							for (const task of activeTasks) {
								committedTaskIds.add(task.id);
								if (attemptRunningTaskIds.has(task.id)) {
									committedRunningTaskIds.add(task.id);
								}
								if (task.kind === TURN_TASK_KIND) {
									committedTurnTaskIds.add(task.id);
								}
							}
							receipt = nextReceipt;
							break;
						}

						for (const op of ops.slice(0, committed.acceptedCount)) {
							if (op._tag === "TransitionTask") {
								committedTaskIds.add(op.taskId);
								const kind = taskKindById.get(op.taskId);
								if (kind === TURN_TASK_KIND) {
									committedTurnTaskIds.add(op.taskId);
								} else if (op.status === "running") {
									committedRunningTaskIds.add(op.taskId);
								}
							}
						}

						if (
							committed.reason.code === "stale_task_state" ||
							committed.reason.code === "missing_task"
						) {
							continue;
						}

						taskInterruptError = new RunnerError({
							code: "storage_failed",
							message: `Failed to commit interrupt: ${committed.reason.message}`,
						});
						break;
					}

					if (receipt === undefined) {
						if (committedTaskIds.size > 0) {
							yield* cancelOpenInteractions(journal, {
								taskIds: Array.from(committedTaskIds),
								...(input.conversationId !== undefined
									? { conversationId: input.conversationId }
									: { all: true }),
								nowMs,
							});
							yield* finalizeCommittedTasks;
						}
						return yield* Effect.fail(
							taskInterruptError ??
								new RunnerError({
									code: "storage_failed",
									message: "Failed to commit interrupt after retries",
								}),
						);
					}

					// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): cancel open interactions and atomically commit interrupt receipt, queue withdrawals, and abort_requested flags BEFORE interrupting active fibers.
					const interruptedTaskIdsList = Array.from(committedTaskIds);
					yield* cancelOpenInteractions(journal, {
						...(interruptedTaskIdsList.length > 0 ? { taskIds: interruptedTaskIdsList } : {}),
						...(input.conversationId !== undefined
							? { conversationId: input.conversationId }
							: { all: true }),
						nowMs,
					});

					yield* finalizeCommittedTasks;

					yield* refreshLiveView({
						streaming: false,
						retrying: false,
						activeToolCount: 0,
						partialText: "",
						partialThinking: "",
						lastOutcome: "aborted",
					});

					return receipt;
				}),
			);

		const stopTool: ThreadEngineService["stopTool"] = (input) =>
			enqueueMutation(
				Effect.gen(function* () {
					for (let attempt = 0; attempt < 5; attempt++) {
						const nowMs = yield* Clock.currentTimeMillis;
						const candidates = yield* journal
							.read((tx) =>
								tx.all<ThreadTaskRow>(
									"SELECT * FROM thread_tasks WHERE kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') ORDER BY id ASC",
									TOOL_TASK_KIND,
								),
							)
							.pipe(Effect.mapError(mapJournalError));

						const target = candidates.find((row) => {
							const cp = parseJsonObject(row.checkpoint_json);
							if (cp.callId === input.callId) return true;
							const inp = parseJsonObject(row.input_json);
							return inp.callId === input.callId;
						});

						if (!target) {
							return { stopped: false };
						}

						const cp = parseJsonObject(target.checkpoint_json);
						const toolName = typeof cp.toolName === "string" ? cp.toolName : "unknown";
						const replayClass =
							cp.replayClass === "read" ||
							cp.replayClass === "idempotent" ||
							cp.replayClass === "keyed" ||
							cp.replayClass === "reattachable" ||
							cp.replayClass === "unrepeatable"
								? cp.replayClass
								: "unrepeatable";
						const publishedPartialOutput =
							typeof cp.publishedPartialOutput === "string" ? cp.publishedPartialOutput : undefined;

						const wasRunning = target.status === "running";
						const wakeKey = `wait_tool:${target.id}`;
						const stopContext = yield* journal
							.read((tx) => {
								const existingEntry = tx.get<{ readonly id: number }>(
									"SELECT id FROM thread_entries WHERE conversation_id = ? AND by_task_id = ? AND kind = 'tool_result' ORDER BY id DESC LIMIT 1",
									target.conversation_id,
									target.id,
								);
								const waitingTurns = tx.all<ThreadTaskRow>(
									"SELECT * FROM thread_tasks WHERE kind = ? AND status = 'sleeping' AND wake_key = ?",
									TURN_TASK_KIND,
									wakeKey,
								);
								return { existingEntryId: existingEntry?.id, waitingTurns };
							})
							.pipe(Effect.mapError(mapJournalError));

						const ops: JournalOp[] = [];
						let interruptedResultPayload: Record<string, unknown> | undefined;
						if (!wasRunning) {
							const interruptedResult = synthesizeInterruptedToolResult({
								callId: input.callId,
								toolName,
								replayClass,
								...(publishedPartialOutput !== undefined ? { publishedPartialOutput } : {}),
								reason: `Tool "${toolName}" (callId=${input.callId}) was stopped by stopTool.`,
							});
							interruptedResultPayload = {
								callId: input.callId,
								toolName,
								replayClass,
								interrupted: true,
								result: interruptedResult,
								...(stopContext.existingEntryId !== undefined
									? { resultEntryId: stopContext.existingEntryId }
									: {}),
							};
							// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): cancel open interactions for the stopped tool task before committing aborted state so late answers return applied=false.
							ops.push({
								_tag: "TransitionTask",
								taskId: target.id,
								expectedStatus: target.status === "parked" ? ["parked"] : ["queued", "sleeping"],
								status: "aborted",
								phase: "finish",
								abortRequested: true,
								wakeAtMs: null,
								wakeKey: null,
								...(target.status === "parked" ? { cancelOpenInteractions: true } : {}),
								checkpointJson: JSON.stringify({
									...cp,
									...(stopContext.existingEntryId !== undefined
										? { resultEntryId: stopContext.existingEntryId }
										: {}),
								}),
								memoJson: null,
								resultJson: JSON.stringify(interruptedResultPayload),
								updatedMs: nowMs,
							});
							if (stopContext.existingEntryId === undefined) {
								ops.push({
									_tag: "AppendEntry",
									conversationId: target.conversation_id,
									kind: "tool_result",
									turnId: target.owner_task_id ?? target.id,
									byTaskId: target.id,
									createdMs: nowMs,
									payloadJson: JSON.stringify({
										v: 1,
										kind: "tool_result",
										callId: input.callId,
										toolName,
										replayClass,
										isError: true,
										interrupted: true,
										result: interruptedResult,
										model: [
											{
												role: "toolResult",
												toolCallId: input.callId,
												toolName,
												isError: true,
												content: interruptedResult.content[0]?.text ?? "",
											},
										],
									}),
									searchText: interruptedResult.content[0]?.text ?? "",
								});
							}
						} else {
							ops.push({
								_tag: "TransitionTask",
								taskId: target.id,
								expectedStatus: ["running"],
								status: "running",
								phase: target.phase,
								abortRequested: true,
								updatedMs: nowMs,
							});
						}

						ops.push({
							_tag: "RecordEvent",
							atMs: nowMs,
							kind: "stop_tool",
							detailJson: JSON.stringify({
								requestId: input.requestId,
								taskId: target.id,
								callId: input.callId,
							}),
						});

						const stopCommitted = yield* journal
							.commitBatch(ops, (applied) => {
								for (const out of applied.outcomes) {
									if (out._tag === "AppendEntry") return out.entryId;
								}
								return stopContext.existingEntryId ?? 0;
							})
							.pipe(Effect.mapError(mapJournalError));

						if (stopCommitted._tag === "PartialPrefix") {
							if (
								stopCommitted.acceptedCount === 0 &&
								(stopCommitted.reason.code === "stale_task_state" ||
									stopCommitted.reason.code === "missing_task")
							) {
								continue;
							}
							return yield* Effect.fail(
								new RunnerError({
									code: "storage_failed",
									message: `Failed to commit stopTool: ${stopCommitted.reason.message}`,
								}),
							);
						}

						if (!wasRunning) {
							if (
								stopCommitted.value > 0 &&
								stopContext.existingEntryId === undefined &&
								interruptedResultPayload !== undefined
							) {
								const stampedResult = {
									...interruptedResultPayload,
									resultEntryId: stopCommitted.value,
								};
								const stampedCheckpoint = {
									...cp,
									resultEntryId: stopCommitted.value,
								};
								const stampCommitted = yield* journal
									.commitBatch(
										[
											{
												_tag: "TransitionTask",
												taskId: target.id,
												expectedStatus: ["aborted"],
												status: "aborted",
												phase: "finish",
												checkpointJson: JSON.stringify(stampedCheckpoint),
												resultJson: JSON.stringify(stampedResult),
												updatedMs: nowMs,
											},
										],
										() => undefined,
									)
									.pipe(Effect.mapError(mapJournalError));
								if (
									stampCommitted._tag === "PartialPrefix" &&
									stampCommitted.reason.code !== "stale_task_state"
								) {
									return yield* Effect.fail(
										new RunnerError({
											code: "storage_failed",
											message: `Failed to stamp stopTool result entry: ${stampCommitted.reason.message}`,
										}),
									);
								}
							}
							for (const waitingTurn of stopContext.waitingTurns) {
								const wakeCommitted = yield* journal
									.commitBatch(
										[
											{
												_tag: "TransitionTask",
												taskId: waitingTurn.id,
												expectedStatus: ["sleeping"],
												status: "queued",
												phase: waitingTurn.phase,
												wakeAtMs: null,
												wakeKey: null,
												updatedMs: nowMs,
											},
										],
										() => undefined,
									)
									.pipe(Effect.mapError(mapJournalError));
								if (
									wakeCommitted._tag === "PartialPrefix" &&
									wakeCommitted.reason.code !== "stale_task_state"
								) {
									return yield* Effect.fail(
										new RunnerError({
											code: "storage_failed",
											message: `Failed to wake turn after stopTool: ${wakeCommitted.reason.message}`,
										}),
									);
								}
							}
						}

						const activeToolFibers = yield* Ref.get(activeToolFibersRef);
						const fiber = activeToolFibers.get(input.callId);
						if (fiber !== undefined) {
							yield* Fiber.interrupt(fiber);
						}

						yield* refreshLiveView();
						return { stopped: true };
					}

					return { stopped: false };
				}),
			);

		const runPending: ThreadEngineService["runPending"] = () =>
			runSemaphore.withPermit(
				Effect.gen(function* () {
					let totalTurnsExecuted = 0;
					let lastOutcome: RunOutcomeKind | undefined;
					let answerEntryId: number | undefined;

					for (;;) {
						const isClosed = yield* Ref.get(closedRef);
						if (isClosed) break;

						const staleSleepingTurns = yield* journal
							.read((tx) => {
								const sleepingTurns = tx.all<ThreadTaskRow>(
									"SELECT * FROM thread_tasks WHERE kind = ? AND status = 'sleeping' AND wake_at_ms IS NULL AND wake_key LIKE 'wait_tool:%' ORDER BY id ASC",
									TURN_TASK_KIND,
								);
								const readyToWake: ThreadTaskRow[] = [];
								for (const turn of sleepingTurns) {
									const waitedId = Number((turn.wake_key ?? "").slice("wait_tool:".length));
									const waitedChild = Number.isSafeInteger(waitedId)
										? tx.getTask(waitedId)
										: undefined;
									if (waitedChild?.status !== "parked") {
										readyToWake.push(turn);
									}
								}
								return readyToWake;
							})
							.pipe(Effect.mapError(mapJournalError));

						if (staleSleepingTurns.length > 0) {
							const wakeNowMs = yield* Clock.currentTimeMillis;
							yield* journal
								.commitBatch(
									staleSleepingTurns.map((turn) => ({
										_tag: "TransitionTask" as const,
										taskId: turn.id,
										expectedStatus: "sleeping" as const,
										status: "queued" as const,
										phase: turn.phase,
										wakeAtMs: null,
										wakeKey: null,
										updatedMs: wakeNowMs,
									})),
									() => undefined,
								)
								.pipe(Effect.mapError(mapJournalError));
						}

						const selectionMs = yield* Clock.currentTimeMillis;
						const nextTask = yield* journal
							.read((tx) =>
								tx.get<ThreadTaskRow>(
									`SELECT * FROM thread_tasks
									WHERE kind = ? AND (status IN ('queued', 'running') OR (status = 'sleeping' AND wake_at_ms IS NOT NULL AND wake_at_ms <= ?))
									ORDER BY id ASC
									LIMIT 1`,
									TURN_TASK_KIND,
									selectionMs,
								),
							)
							.pipe(Effect.mapError(mapJournalError));

						if (!nextTask) {
							if (lastOutcome !== "aborted" && lastOutcome !== "interrupted") {
								const strandedConvId = yield* journal
									.read((tx) => {
										const candidates = tx.all<ThreadSubmissionRow>(
											"SELECT * FROM thread_submissions WHERE status = 'queued' AND kind != 'passive_write' ORDER BY id ASC",
										);
										const watermarkByConv = new Map<number, number>();
										for (const sub of candidates) {
											const activeTurn = tx.get<ThreadTaskRow>(
												"SELECT * FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') LIMIT 1",
												sub.conversation_id,
												TURN_TASK_KIND,
											);
											if (activeTurn) continue;
											let keepWatermarkRecordId = watermarkByConv.get(sub.conversation_id);
											if (keepWatermarkRecordId === undefined) {
												keepWatermarkRecordId = findKeepWatermarkRecordId(tx, sub.conversation_id);
												watermarkByConv.set(sub.conversation_id, keepWatermarkRecordId);
											}
											if (keepWatermarkRecordId > 0 && sub.id <= keepWatermarkRecordId) {
												continue;
											}
											return sub.conversation_id as ConversationId;
										}
										return undefined;
									})
									.pipe(Effect.mapError(mapJournalError));
								if (strandedConvId !== undefined) {
									const promoted = yield* promoteQueuedSubmission(strandedConvId, {
										respectAbortedKeepWatermark: true,
									});
									if (promoted.started) {
										continue;
									}
								}
							}
							break;
						}

						const turnFiber = yield* Effect.forkChild(scheduler.stepTurnTask(nextTask.id));
						yield* Ref.set(activeTurnFiberRef, turnFiber);

						const exit = yield* Fiber.await(turnFiber).pipe(
							Effect.ensuring(Ref.set(activeTurnFiberRef, undefined)),
						);

						if (Exit.isFailure(exit)) {
							if (Cause.hasInterruptsOnly(exit.cause)) {
								yield* finalizeInterruptedTurnTask(nextTask.id);
								lastOutcome = "aborted";
								break;
							}
							return yield* Effect.failCause(exit.cause);
						}

						const stepResult = exit.value;
						totalTurnsExecuted += stepResult.turnsExecuted;
						if (stepResult.outcome !== undefined) {
							lastOutcome = stepResult.outcome;
						}
						if (stepResult.answerEntryId !== undefined) {
							answerEntryId = stepResult.answerEntryId;
						}
					}

					yield* refreshLiveView();
					return {
						turnsExecuted: totalTurnsExecuted,
						...(lastOutcome !== undefined ? { lastOutcome } : {}),
						...(answerEntryId !== undefined ? { answerEntryId } : {}),
					};
				}),
			);

		const close: ThreadEngineService["close"] = Effect.gen(function* () {
			const alreadyClosed = yield* Ref.getAndSet(closedRef, true);
			if (alreadyClosed) return;

			const toolFibers = yield* Ref.get(activeToolFibersRef);
			for (const fiber of toolFibers.values()) {
				yield* Fiber.interrupt(fiber);
			}
			const activeTurnFiber = yield* Ref.get(activeTurnFiberRef);
			if (activeTurnFiber !== undefined) {
				yield* Fiber.interrupt(activeTurnFiber);
			}
			yield* Queue.shutdown(mutationQueue);
			yield* Fiber.interrupt(consumerFiber);
			const remainingWaiters = Array.from(pendingMutations);
			pendingMutations.clear();
			for (const failClosed of remainingWaiters) {
				yield* failClosed;
			}
		});

		yield* Effect.addFinalizer(() => close);

		const withdraw: ThreadEngineService["withdraw"] = (input) =>
			enqueueMutation(
				Effect.gen(function* () {
					const row = yield* journal
						.read((tx) =>
							tx.get<ThreadSubmissionRow>(
								"SELECT * FROM thread_submissions WHERE request_id = ? ORDER BY id DESC LIMIT 1",
								input.requestId,
							),
						)
						.pipe(Effect.mapError(mapJournalError));
					if (!row) return { status: "unknown" };
					if (row.status !== "queued") return { status: row.status, submissionId: row.id };
					const nowMs = yield* Clock.currentTimeMillis;
					const committed = yield* journal
						.commitBatch(
							[
								{
									_tag: "SettleSubmissions",
									submissionIds: [row.id],
									expectedStatus: ["queued"],
									status: "aborted",
									settledMs: nowMs,
									outcomeJson: JSON.stringify({ outcome: "withdrawn" }),
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapJournalError));
					if (committed._tag === "PartialPrefix") {
						if (
							committed.reason.code === "stale_submission_state" ||
							committed.reason.code === "missing_submission"
						) {
							const latest = yield* journal
								.read((tx) =>
									tx.get<ThreadSubmissionRow>(
										"SELECT * FROM thread_submissions WHERE id = ?",
										row.id,
									),
								)
								.pipe(Effect.mapError(mapJournalError));
							if (!latest) return { status: "unknown" };
							return { status: latest.status, submissionId: latest.id };
						}
						return yield* Effect.fail(
							new RunnerError({
								code: "storage_failed",
								message: `Failed to withdraw submission: ${committed.reason.message}`,
							}),
						);
					}
					yield* refreshLiveView();
					return { status: "withdrawn", submissionId: row.id };
				}),
			);

		const startQueued: ThreadEngineService["startQueued"] = (input) =>
			enqueueMutation(promoteQueuedSubmission(input.conversationId));

		const compact: ThreadEngineService["compact"] = (input) =>
			enqueueMutation(
				Effect.gen(function* () {
					const state = yield* journal
						.read((tx) => {
							const convId = input.conversationId ?? tx.getMeta().active_conversation_id;
							return {
								convId,
								busy:
									tx.get(
										"SELECT 1 FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') LIMIT 1",
										convId,
										TURN_TASK_KIND,
									) !== undefined ||
									tx.get(
										"SELECT 1 FROM thread_submissions WHERE conversation_id = ? AND status = 'queued' LIMIT 1",
										convId,
									) !== undefined,
							};
						})
						.pipe(Effect.mapError(mapJournalError));
					if (state.busy) return { status: "busy" as const };
					const nowMs = yield* Clock.currentTimeMillis;
					const turnInput: TurnTaskInput = {
						conversationId: state.convId as ConversationId,
						compact: input.mode,
						...(turnDefaults.model !== undefined ? { model: turnDefaults.model } : {}),
						...(turnDefaults.thinkingLevel !== undefined
							? { thinkingLevel: turnDefaults.thinkingLevel }
							: {}),
						...(deps.instructions !== undefined ? { instructions: deps.instructions } : {}),
						maxTurns: 1,
					};
					const committed = yield* journal
						.commitBatch(
							[
								{
									_tag: "UpsertTask",
									conversationId: state.convId,
									kind: TURN_TASK_KIND,
									definitionVersion: TURN_DEFINITION_VERSION,
									status: "queued",
									phase: "prepare",
									inputJson: JSON.stringify(turnInput),
									checkpointJson: JSON.stringify({ phase: "prepare", attempt: 1 }),
									memoJson: JSON.stringify({ turnsExecuted: 0 }),
									createdMs: nowMs,
									updatedMs: nowMs,
								},
							],
							(applied) => applied.outcomes.find((out) => out._tag === "UpsertTask")?.taskId,
						)
						.pipe(Effect.mapError(mapJournalError));
					if (committed._tag === "PartialPrefix")
						return yield* new RunnerError({
							code: "storage_failed",
							message: `Compaction could not be queued: ${committed.reason.message}`,
						});
					yield* refreshLiveView();
					return {
						status: "queued" as const,
						...(committed.value !== undefined ? { taskId: committed.value } : {}),
					};
				}),
			);

		const configure: ThreadEngineService["configure"] = (input) =>
			Effect.sync(() => {
				turnDefaults = {
					...turnDefaults,
					...(input.model !== undefined ? { model: input.model } : {}),
					...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
				};
				if (input.codemode !== undefined) {
					codemodeEnabled = input.codemode.enabled;
				}
			});

		return {
			deliver,
			deliverBatch,
			runPending,
			answerInteraction,
			interrupt,
			stopTool,
			withdraw,
			startQueued,
			compact,
			configure,
			getLiveState: () => livePublisher.currentState(),
			subscribeLive: () => livePublisher.subscribe(),
			close,
		};
	});
}

export function ThreadEngineLive(
	config: ThreadEngineConfig = {},
): Layer.Layer<ThreadEngine, RunnerError, ThreadJournal | InferenceProvider | ToolRegistry> {
	return Layer.effect(
		ThreadEngine,
		Effect.gen(function* () {
			const journal = yield* ThreadJournal;
			const provider = yield* InferenceProvider;
			const tools = yield* ToolRegistry;
			const optLivePublisher = yield* Effect.serviceOption(LiveViewPublisher);
			const optHookRegistry = yield* Effect.serviceOption(RunnerHookRegistry);

			const liveViewPublisher =
				config.liveViewPublisher ??
				(Option.isSome(optLivePublisher) ? optLivePublisher.value : undefined);
			const hooks =
				config.hooks ?? (Option.isSome(optHookRegistry) ? optHookRegistry.value : undefined);

			return yield* makeThreadEngine({
				...config,
				journal,
				provider,
				tools,
				...(liveViewPublisher !== undefined ? { liveViewPublisher } : {}),
				...(hooks !== undefined ? { hooks } : {}),
			});
		}),
	);
}

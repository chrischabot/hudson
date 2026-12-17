import {
	type CodeModeError,
	type CodeModeNestedCall,
	type CodeModeRunRequest,
	type CodeModeRunResult,
	type CodeModeRuntimeService,
	ToolExecutionError,
	type ToolExecutionResult,
	type ToolReplayClass,
} from "@hudson/agent/types";
import { derivePolicyEffectKey } from "@hudson/policy/effect";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { ConversationId, InteractionId, ThreadId } from "@hudson/protocol/ids";
import type { StorageFailure } from "@hudson/store/errors";
import type {
	CommitBatchResult,
	JournalOp,
	ThreadInteractionRow,
	ThreadJournalService,
	ThreadTaskRow,
} from "@hudson/store/journal";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { RunnerError, type ToolTaskCheckpoint } from "./types.ts";

const CODEMODE_JOURNAL_SCHEMA_VERSION = 1;
const MAX_NESTED_SEARCH_TEXT_CHARS = 4_096;

type NestedCallDurableState = "executing" | "parked" | "held" | "interrupted" | "settled";

interface NestedCallTaskInput {
	readonly v: 1;
	readonly runId: string;
	readonly callId: string;
	readonly parentCallId?: string;
	readonly toolName: string;
	readonly args: Record<string, unknown>;
	readonly replayClass: ToolReplayClass;
	readonly effectKey: string;
	readonly payloadDigest: string;
	readonly wait: boolean;
}

interface NestedCallTaskCheckpoint extends ToolTaskCheckpoint {
	readonly v: 1;
	readonly runId: string;
	readonly effectKey: string;
	readonly state: NestedCallDurableState;
	readonly deliveryOrder?: number;
	readonly resultEntryId?: number;
	readonly heldReason?: string;
	readonly heldWakeKey?: string;
	readonly wait: boolean;
}

interface NestedCallSettledRecord {
	readonly v: 1;
	readonly runId: string;
	readonly callId: string;
	readonly parentCallId?: string;
	readonly toolName: string;
	readonly replayClass: ToolReplayClass;
	readonly effectKey: string;
	readonly deliveryOrder: number;
	readonly state: "settled" | "interrupted";
	readonly result: ToolExecutionResult;
	readonly resultEntryId?: number;
}

interface PersistedNestedCallRecord {
	readonly taskId: number;
	readonly status: ThreadTaskRow["status"];
	readonly phase: string;
	readonly restartCount: number;
	readonly input: NestedCallTaskInput;
	readonly checkpoint: NestedCallTaskCheckpoint;
	readonly settled?: NestedCallSettledRecord;
	readonly memo?: Record<string, unknown>;
	readonly createdMs: number;
	readonly updatedMs: number;
}

interface LoadedCodeModeRunJournal {
	readonly runId: string;
	readonly conversationId: number;
	readonly parentTaskId: number;
	readonly settledInDeliveryOrder: readonly PersistedNestedCallRecord[];
	readonly unresolvedCalls: readonly PersistedNestedCallRecord[];
	readonly parkedCalls: readonly PersistedNestedCallRecord[];
	readonly heldCalls: readonly PersistedNestedCallRecord[];
	readonly byCallId: ReadonlyMap<string, PersistedNestedCallRecord>;
	readonly nextDeliveryOrder: number;
}

interface NestedCallParkSpec {
	readonly interactionId: InteractionId;
	readonly kind: string;
	readonly audience: string;
	readonly urgency: string;
	readonly payload: Record<string, unknown>;
	readonly questionDigest?: string;
	readonly defaultValue?: string | null;
	readonly expiresMs?: number | null;
	readonly remindMs?: number | null;
	readonly wait?: boolean;
}

export type NestedCallExecutionOutcome =
	| { readonly _tag: "Result"; readonly result: ToolExecutionResult }
	| { readonly _tag: "Park"; readonly park: NestedCallParkSpec }
	| { readonly _tag: "Hold"; readonly reason: string; readonly wakeAtMs?: number };

interface NestedCallExecuteContext {
	readonly runId: string;
	readonly taskId: number;
	readonly call: CodeModeNestedCall;
	readonly effectKey: string;
	readonly replayClass: ToolReplayClass;
	readonly isRecovery: boolean;
	readonly restartCount: number;
	readonly memo?: Record<string, unknown>;
	readonly publishedPartialOutput?: string;
	readonly interactionResolution?: Record<string, unknown>;
	readonly publishPartial: (output: string) => Effect.Effect<void, RunnerError>;
}

interface NestedCallDispatchHooks {
	readonly onAfterIntentCommit?: (info: {
		readonly runId: string;
		readonly taskId: number;
		readonly callId: string;
		readonly toolName: string;
		readonly effectKey: string;
		readonly replayClass: ToolReplayClass;
	}) => Effect.Effect<void>;
	readonly onBeforeResultCommit?: (info: {
		readonly runId: string;
		readonly taskId: number;
		readonly callId: string;
		readonly toolName: string;
		readonly effectKey: string;
		readonly result: ToolExecutionResult;
	}) => Effect.Effect<void>;
}

type NestedKeyedRecoveryOutcome =
	| { readonly _tag: "Settled"; readonly result: ToolExecutionResult }
	| { readonly _tag: "Unsent" }
	| { readonly _tag: "Unknown"; readonly reason?: string };

interface NestedCallDispatchRequest {
	readonly call: CodeModeNestedCall;
	readonly replayClass: ToolReplayClass;
	readonly execute: (
		ctx: NestedCallExecuteContext,
	) => Effect.Effect<NestedCallExecutionOutcome | ToolExecutionResult, ToolExecutionError>;
	readonly recoverKeyedEffect?: (
		effectKey: string,
		record: PersistedNestedCallRecord,
	) => Effect.Effect<NestedKeyedRecoveryOutcome, ToolExecutionError>;
	readonly reconcile?: (
		effectKey: string,
		record: PersistedNestedCallRecord,
	) => Effect.Effect<Option.Option<ToolExecutionResult>, ToolExecutionError>;
	readonly reattachNestedCall?: (
		effectKey: string,
		record: PersistedNestedCallRecord,
	) => Effect.Effect<Option.Option<ToolExecutionResult>, ToolExecutionError>;
	readonly hooks?: NestedCallDispatchHooks;
}

interface NestedCallReplayOutcome {
	readonly taskId: number;
	readonly callId: string;
	readonly toolName: string;
	readonly effectKey: string;
	readonly replayClass: ToolReplayClass;
	readonly state: NestedCallDurableState;
	readonly replayed: boolean;
	readonly reconciled: boolean;
	readonly deliveryOrder?: number;
	readonly resultEntryId?: number;
	readonly interactionId?: InteractionId;
	readonly result: ToolExecutionResult;
}

interface CodeModeJournalSession {
	readonly threadId: ThreadId;
	readonly conversationId: ConversationId;
	readonly parentTaskId: number;
	readonly parentCallId?: string;
	readonly runId: string;
	readonly journal: ThreadJournalService;
	readonly settledInDeliveryOrder: () => readonly PersistedNestedCallRecord[];
	readonly getRecord: (callId: string) => PersistedNestedCallRecord | undefined;
	readonly replayOrExecute: (
		request: NestedCallDispatchRequest,
	) => Effect.Effect<NestedCallReplayOutcome, RunnerError>;
	readonly parkNestedCall: (
		callId: string,
		park: NestedCallParkSpec,
	) => Effect.Effect<
		{ readonly taskId: number; readonly interactionId: InteractionId },
		RunnerError
	>;
	readonly holdNestedCall: (
		callId: string,
		reason: string,
		wakeAtMs?: number,
	) => Effect.Effect<{ readonly taskId: number; readonly wakeKey: string }, RunnerError>;
	readonly interruptNestedCall: (
		callId: string,
		reason?: string,
	) => Effect.Effect<NestedCallReplayOutcome, RunnerError>;
	readonly createInvokeTool: (options: {
		readonly resolveReplayClass: (call: CodeModeNestedCall) => ToolReplayClass;
		readonly execute: NestedCallDispatchRequest["execute"];
		readonly recoverKeyedEffect?: NestedCallDispatchRequest["recoverKeyedEffect"];
		readonly reconcile?: NestedCallDispatchRequest["reconcile"];
		readonly reattachNestedCall?: NestedCallDispatchRequest["reattachNestedCall"];
		readonly hooks?: NestedCallDispatchHooks;
	}) => (call: CodeModeNestedCall) => Effect.Effect<ToolExecutionResult, ToolExecutionError>;
}

interface OpenCodeModeJournalOptions {
	readonly threadId: ThreadId;
	readonly conversationId: ConversationId;
	readonly parentTaskId: number;
	readonly parentCallId?: string;
	readonly runId: string;
	readonly journal: ThreadJournalService;
}

function mapStoreFailure(error: StorageFailure): RunnerError {
	switch (error._tag) {
		case "FenceSupersededError":
			return new RunnerError({ code: "fence_lost", message: error.message });
		case "LockHeldError":
		case "BusyBeforeBeginError":
			return new RunnerError({ code: "busy", message: error.message });
		default:
			return new RunnerError({ code: "storage_failed", message: error.message });
	}
}

function assertCommitted<A>(
	result: CommitBatchResult<A>,
	operationLabel: string,
): Effect.Effect<{ readonly batchSeq: number; readonly value: A }, RunnerError> {
	if (result._tag === "Committed") {
		return Effect.succeed({ batchSeq: result.batchSeq, value: result.value });
	}
	return Effect.fail(
		new RunnerError({
			code: "storage_failed",
			message: `CodeMode journal commit refused during ${operationLabel}: ${result.reason.code} (${result.reason.message})`,
		}),
	);
}

function safeJsonParseObject(raw: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function safeCanonicalDigest(value: unknown): string {
	try {
		return sha256Hex(canonicalJson(value as never));
	} catch {
		return sha256Hex(JSON.stringify(value));
	}
}

function deriveNestedCallEffectKey(params: {
	readonly threadId: ThreadId;
	readonly parentTaskId: number;
	readonly runId: string;
	readonly callId: string;
	readonly toolName: string;
	readonly args: Record<string, unknown>;
}): { readonly effectKey: string; readonly payloadDigest: string } {
	const payloadDigest = safeCanonicalDigest({
		runId: params.runId,
		callId: params.callId,
		toolName: params.toolName,
		args: params.args,
	});
	const effectKey = derivePolicyEffectKey(
		params.threadId,
		`${params.parentTaskId}:${params.runId}:${params.callId}`,
		payloadDigest,
	);
	return { effectKey, payloadDigest };
}

function extractBoundedSearchText(result: ToolExecutionResult): string {
	const parts: string[] = [];
	let total = 0;
	for (const block of result.content) {
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			const remaining = MAX_NESTED_SEARCH_TEXT_CHARS - total;
			if (remaining <= 0) break;
			const slice = block.text.length > remaining ? block.text.slice(0, remaining) : block.text;
			parts.push(slice);
			total += slice.length;
		}
	}
	return parts.join("\n");
}

function interruptedNestedResult(
	record: PersistedNestedCallRecord,
	options: {
		readonly code?: "keyed_recovery_unknown" | "reattach_lost";
		readonly partialOutput?: string | undefined;
		readonly reason?: string | undefined;
	} = {},
): ToolExecutionResult {
	const { callId, toolName, replayClass, effectKey } = record.input;
	const partialOutput = options.partialOutput ?? record.checkpoint.publishedPartialOutput;
	const reason =
		options.reason ??
		(options.code === "keyed_recovery_unknown"
			? `Nested keyed call "${callId}" (${toolName}, effectKey=${effectKey}) could not be confirmed unsent or settled after crash (keyed_recovery_unknown) and was not re-executed.`
			: options.code === "reattach_lost"
				? `Nested reattachable call "${callId}" (${toolName}) could not reattach after recovery (reattach_lost) and was not re-executed.`
				: `Nested call "${callId}" (${toolName}, replayClass=${replayClass}) was interrupted before settlement and was not re-executed.`);
	return {
		content: [
			{
				type: "text",
				text: partialOutput
					? `${reason}\n\nPartial output before interruption:\n${partialOutput}`
					: reason,
			},
		],
		isError: true,
		structured: {
			status: "interrupted",
			...(options.code !== undefined ? { code: options.code } : {}),
			callId,
			toolName,
			replayClass,
			effectKey,
			reexecuted: false,
			...(partialOutput !== undefined ? { partialOutput } : {}),
		},
	};
}

function isDeniedInteractionResolution(resolution: Record<string, unknown> | undefined): boolean {
	if (!resolution) return false;
	if (resolution.approved === false || resolution.allowed === false) return true;
	if (resolution.decision === "deny" || resolution.decision === "decline") return true;
	if (
		resolution.action === "deny" ||
		resolution.action === "decline" ||
		resolution.action === "cancel"
	) {
		return true;
	}
	return false;
}

function pendingNestedResult(
	record: PersistedNestedCallRecord,
	pending: { readonly interactionId: InteractionId } | { readonly reason: string },
): ToolExecutionResult {
	const { callId, toolName, effectKey } = record.input;
	const parked = "interactionId" in pending;
	return {
		content: [
			{
				type: "text",
				text: parked
					? `Nested call "${callId}" (${toolName}) is parked awaiting interaction "${pending.interactionId}".`
					: `Nested call "${callId}" (${toolName}) is held: ${pending.reason}`,
			},
		],
		isError: false,
		structured: { status: parked ? "parked" : "held", callId, toolName, ...pending, effectKey },
	};
}

function parsePersistedTaskRow(
	row: ThreadTaskRow,
	targetRunId: string,
): PersistedNestedCallRecord | undefined {
	if (row.kind !== "hudson.tool") return undefined;
	const rawInput = safeJsonParseObject(row.input_json);
	if (!rawInput || rawInput.runId !== targetRunId) return undefined;
	if (
		typeof rawInput.callId !== "string" ||
		typeof rawInput.toolName !== "string" ||
		typeof rawInput.replayClass !== "string" ||
		typeof rawInput.effectKey !== "string"
	) {
		return undefined;
	}

	const rawCheckpoint = safeJsonParseObject(row.checkpoint_json);
	if (!rawCheckpoint) return undefined;

	const input: NestedCallTaskInput = {
		v: CODEMODE_JOURNAL_SCHEMA_VERSION,
		runId: targetRunId,
		callId: rawInput.callId,
		...(typeof rawInput.parentCallId === "string" ? { parentCallId: rawInput.parentCallId } : {}),
		toolName: rawInput.toolName,
		args:
			rawInput.args !== null && typeof rawInput.args === "object" && !Array.isArray(rawInput.args)
				? (rawInput.args as Record<string, unknown>)
				: {},
		replayClass: rawInput.replayClass as ToolReplayClass,
		effectKey: rawInput.effectKey,
		payloadDigest: typeof rawInput.payloadDigest === "string" ? rawInput.payloadDigest : "",
		wait: rawInput.wait !== false,
	};

	const checkpointState: NestedCallDurableState =
		rawCheckpoint.state === "parked" ||
		rawCheckpoint.state === "held" ||
		rawCheckpoint.state === "interrupted" ||
		rawCheckpoint.state === "settled"
			? rawCheckpoint.state
			: row.status === "parked"
				? "parked"
				: row.status === "aborted"
					? "interrupted"
					: row.status === "completed" || row.status === "failed"
						? "settled"
						: "executing";

	const checkpoint: NestedCallTaskCheckpoint = {
		v: CODEMODE_JOURNAL_SCHEMA_VERSION,
		runId: targetRunId,
		callId: input.callId,
		...(input.parentCallId !== undefined ? { parentCallId: input.parentCallId } : {}),
		toolName: input.toolName,
		finalArgs:
			rawCheckpoint.finalArgs !== null &&
			typeof rawCheckpoint.finalArgs === "object" &&
			!Array.isArray(rawCheckpoint.finalArgs)
				? (rawCheckpoint.finalArgs as Record<string, unknown>)
				: input.args,
		replayClass: input.replayClass,
		intentCommitted: rawCheckpoint.intentCommitted === true,
		effectKey: input.effectKey,
		state: checkpointState,
		wait: input.wait,
		...(typeof rawCheckpoint.publishedPartialOutput === "string"
			? { publishedPartialOutput: rawCheckpoint.publishedPartialOutput }
			: {}),
		...(typeof rawCheckpoint.interactionId === "string"
			? { interactionId: rawCheckpoint.interactionId as InteractionId }
			: {}),
		...(typeof rawCheckpoint.deliveryOrder === "number"
			? { deliveryOrder: rawCheckpoint.deliveryOrder }
			: {}),
		...(typeof rawCheckpoint.resultEntryId === "number"
			? { resultEntryId: rawCheckpoint.resultEntryId }
			: {}),
		...(typeof rawCheckpoint.heldReason === "string"
			? { heldReason: rawCheckpoint.heldReason }
			: {}),
		...(typeof rawCheckpoint.heldWakeKey === "string"
			? { heldWakeKey: rawCheckpoint.heldWakeKey }
			: {}),
	};

	let settled: NestedCallSettledRecord | undefined;
	if (row.result_json !== null) {
		const rawResult = safeJsonParseObject(row.result_json);
		if (rawResult && rawResult.result !== null && typeof rawResult.result === "object") {
			settled = {
				v: CODEMODE_JOURNAL_SCHEMA_VERSION,
				runId: targetRunId,
				callId: input.callId,
				...(input.parentCallId !== undefined ? { parentCallId: input.parentCallId } : {}),
				toolName: input.toolName,
				replayClass: input.replayClass,
				effectKey: input.effectKey,
				deliveryOrder:
					typeof rawResult.deliveryOrder === "number"
						? rawResult.deliveryOrder
						: (checkpoint.deliveryOrder ?? row.id),
				state: rawResult.state === "interrupted" ? "interrupted" : "settled",
				result: rawResult.result as ToolExecutionResult,
				...(typeof rawResult.resultEntryId === "number"
					? { resultEntryId: rawResult.resultEntryId }
					: {}),
			};
		}
	}

	const memo = row.memo_json !== null ? safeJsonParseObject(row.memo_json) : undefined;

	return {
		taskId: row.id,
		status: row.status,
		phase: row.phase,
		restartCount: row.restart_count,
		input,
		checkpoint,
		...(settled !== undefined ? { settled } : {}),
		...(memo !== undefined ? { memo } : {}),
		createdMs: row.created_ms,
		updatedMs: row.updated_ms,
	};
}

function loadCodeModeRunJournal(options: {
	readonly journal: ThreadJournalService;
	readonly conversationId: ConversationId;
	readonly parentTaskId: number;
	readonly runId: string;
}): Effect.Effect<LoadedCodeModeRunJournal, RunnerError> {
	return options.journal
		.read((tx) => {
			const rows = tx.all<ThreadTaskRow>(
				"SELECT * FROM thread_tasks WHERE owner_task_id = ? AND kind = 'hudson.tool' ORDER BY id ASC",
				options.parentTaskId,
			);
			const byCallId = new Map<string, PersistedNestedCallRecord>();
			const settledList: PersistedNestedCallRecord[] = [];
			const unresolvedCalls: PersistedNestedCallRecord[] = [];
			const parkedCalls: PersistedNestedCallRecord[] = [];
			const heldCalls: PersistedNestedCallRecord[] = [];
			let maxDeliveryOrder = 0;

			for (const row of rows) {
				if (row.conversation_id !== Number(options.conversationId)) continue;
				const parsed = parsePersistedTaskRow(row, options.runId);
				if (!parsed) continue;
				byCallId.set(parsed.input.callId, parsed);

				if (parsed.settled !== undefined) {
					settledList.push(parsed);
					if (parsed.settled.deliveryOrder > maxDeliveryOrder) {
						maxDeliveryOrder = parsed.settled.deliveryOrder;
					}
				} else if (parsed.status === "parked") {
					parkedCalls.push(parsed);
				} else if (parsed.status === "sleeping" && parsed.checkpoint.state === "held") {
					heldCalls.push(parsed);
				} else {
					unresolvedCalls.push(parsed);
				}
			}

			settledList.sort((left, right) => {
				const lOrder = left.settled?.deliveryOrder ?? Number.MAX_SAFE_INTEGER;
				const rOrder = right.settled?.deliveryOrder ?? Number.MAX_SAFE_INTEGER;
				if (lOrder !== rOrder) return lOrder - rOrder;
				if (left.updatedMs !== right.updatedMs) return left.updatedMs - right.updatedMs;
				return left.taskId - right.taskId;
			});

			return {
				runId: options.runId,
				conversationId: Number(options.conversationId),
				parentTaskId: options.parentTaskId,
				settledInDeliveryOrder: settledList,
				unresolvedCalls,
				parkedCalls,
				heldCalls,
				byCallId,
				nextDeliveryOrder: maxDeliveryOrder + 1,
			};
		})
		.pipe(Effect.mapError(mapStoreFailure));
}

function normalizeExecutionOutcome(
	value: NestedCallExecutionOutcome | ToolExecutionResult,
): NestedCallExecutionOutcome {
	if (
		"_tag" in value &&
		(value._tag === "Result" || value._tag === "Park" || value._tag === "Hold")
	) {
		return value;
	}
	return { _tag: "Result", result: value };
}

function toolErrorToResult(error: ToolExecutionError): ToolExecutionResult {
	return {
		content: [
			{
				type: "text",
				text: `${error.toolName} failed (${error.code}): ${error.message}`,
			},
		],
		isError: true,
		structured: {
			code: error.code,
			toolName: error.toolName,
			message: error.message,
			...(error.partialOutput !== undefined ? { partialOutput: error.partialOutput } : {}),
		},
	};
}

export function openCodeModeJournalSession(
	options: OpenCodeModeJournalOptions,
): Effect.Effect<CodeModeJournalSession, RunnerError> {
	return Effect.gen(function* () {
		const loaded = yield* loadCodeModeRunJournal({
			journal: options.journal,
			conversationId: options.conversationId,
			parentTaskId: options.parentTaskId,
			runId: options.runId,
		});

		const commitSemaphore = yield* Semaphore.make(1);
		const records = new Map<string, PersistedNestedCallRecord>(loaded.byCallId);
		const settledOrder: PersistedNestedCallRecord[] = [...loaded.settledInDeliveryOrder];
		const replaySequence = loaded.settledInDeliveryOrder.map((r) => r.input.callId);
		const replayIndexByCallId = new Map<string, number>(
			replaySequence.map((id, idx) => [id, idx] as const),
		);
		const replayGates = yield* Effect.forEach(replaySequence, () => Deferred.make<void>());
		if (replayGates.length > 0) {
			yield* Deferred.succeed(replayGates[0] as Deferred.Deferred<void>, undefined);
		}
		let replayCursor = 0;
		let nextDeliveryOrder = loaded.nextDeliveryOrder;
		const convNum = Number(options.conversationId);

		const commitSettledResult = (params: {
			readonly record: PersistedNestedCallRecord;
			readonly result: ToolExecutionResult;
			readonly state: "settled" | "interrupted";
			readonly finalStatus: "completed" | "failed" | "aborted";
			readonly memo?: Record<string, unknown>;
			readonly hooks?: NestedCallDispatchHooks;
		}): Effect.Effect<
			{
				readonly record: PersistedNestedCallRecord;
				readonly deliveryOrder: number;
				readonly resultEntryId: number;
			},
			RunnerError
		> =>
			commitSemaphore.withPermit(
				Effect.gen(function* () {
					if (params.hooks?.onBeforeResultCommit) {
						yield* params.hooks.onBeforeResultCommit({
							runId: options.runId,
							taskId: params.record.taskId,
							callId: params.record.input.callId,
							toolName: params.record.input.toolName,
							effectKey: params.record.input.effectKey,
							result: params.result,
						});
					}

					const nowMs = yield* Clock.currentTimeMillis;
					const deliveryOrder = nextDeliveryOrder;

					const settledPayload: NestedCallSettledRecord = {
						v: CODEMODE_JOURNAL_SCHEMA_VERSION,
						runId: options.runId,
						callId: params.record.input.callId,
						...(params.record.input.parentCallId !== undefined
							? { parentCallId: params.record.input.parentCallId }
							: {}),
						toolName: params.record.input.toolName,
						replayClass: params.record.input.replayClass,
						effectKey: params.record.input.effectKey,
						deliveryOrder,
						state: params.state,
						result: params.result,
					};

					const nextCheckpoint: NestedCallTaskCheckpoint = {
						...params.record.checkpoint,
						state: params.state,
						deliveryOrder,
					};

					const entryPayloadJson = JSON.stringify({
						v: CODEMODE_JOURNAL_SCHEMA_VERSION,
						runId: options.runId,
						callId: params.record.input.callId,
						...(params.record.input.parentCallId !== undefined
							? { parentCallId: params.record.input.parentCallId }
							: {}),
						toolName: params.record.input.toolName,
						replayClass: params.record.input.replayClass,
						effectKey: params.record.input.effectKey,
						deliveryOrder,
						state: params.state,
						isError: params.result.isError === true,
						result: params.result,
					});

					const ops: readonly JournalOp[] = [
						{
							_tag: "AppendEntry",
							conversationId: convNum,
							kind: "tool_result",
							byTaskId: params.record.taskId,
							createdMs: nowMs,
							payloadJson: entryPayloadJson,
							searchText: extractBoundedSearchText(params.result),
						},
						{
							_tag: "TransitionTask",
							taskId: params.record.taskId,
							status: params.finalStatus,
							phase: "finish",
							wakeAtMs: null,
							wakeKey: null,
							checkpointJson: JSON.stringify(nextCheckpoint),
							...(params.memo !== undefined ? { memoJson: JSON.stringify(params.memo) } : {}),
							resultJson: JSON.stringify(settledPayload),
							updatedMs: nowMs,
						},
					];

					// invariant(03-hudson-durable-engine-effect-v4-architecture §5.2): commit settled tool_result entry and terminal thread_tasks transition atomically before delivering reply to QuickJS.
					const batchResult = yield* options.journal
						.commitBatch(ops, (applied) => {
							const first = applied.outcomes[0];
							return first && first._tag === "AppendEntry" ? first.entryId : 0;
						})
						.pipe(Effect.mapError(mapStoreFailure));

					const committed = yield* assertCommitted(batchResult, "commitSettledResult");
					nextDeliveryOrder += 1;

					const updatedSettled: NestedCallSettledRecord = {
						...settledPayload,
						resultEntryId: committed.value,
					};
					const updatedRecord: PersistedNestedCallRecord = {
						...params.record,
						status: params.finalStatus,
						phase: "finish",
						checkpoint: {
							...nextCheckpoint,
							resultEntryId: committed.value,
						},
						settled: updatedSettled,
						...(params.memo !== undefined ? { memo: params.memo } : {}),
						updatedMs: nowMs,
					};

					records.set(updatedRecord.input.callId, updatedRecord);
					settledOrder.push(updatedRecord);
					return {
						record: updatedRecord,
						deliveryOrder,
						resultEntryId: committed.value,
					};
				}),
			);

		const commitIntent = (
			call: CodeModeNestedCall,
			replayClass: ToolReplayClass,
		): Effect.Effect<PersistedNestedCallRecord, RunnerError> =>
			commitSemaphore.withPermit(
				Effect.gen(function* () {
					const existing = records.get(call.callId);
					if (existing) return existing;

					const nowMs = yield* Clock.currentTimeMillis;
					const { effectKey, payloadDigest } = deriveNestedCallEffectKey({
						threadId: options.threadId,
						parentTaskId: options.parentTaskId,
						runId: options.runId,
						callId: call.callId,
						toolName: call.toolName,
						args: call.args,
					});

					const input: NestedCallTaskInput = {
						v: CODEMODE_JOURNAL_SCHEMA_VERSION,
						runId: options.runId,
						callId: call.callId,
						...(options.parentCallId !== undefined ? { parentCallId: options.parentCallId } : {}),
						toolName: call.toolName,
						args: call.args,
						replayClass,
						effectKey,
						payloadDigest,
						wait: call.wait,
					};

					const checkpoint: NestedCallTaskCheckpoint = {
						v: CODEMODE_JOURNAL_SCHEMA_VERSION,
						runId: options.runId,
						callId: call.callId,
						...(options.parentCallId !== undefined ? { parentCallId: options.parentCallId } : {}),
						toolName: call.toolName,
						finalArgs: call.args,
						replayClass,
						intentCommitted: true,
						effectKey,
						state: "executing",
						wait: call.wait,
					};

					// invariant(03-hudson-durable-engine-effect-v4-architecture §5.2): commit nested hudson.tool intent with intentCommitted=true before invoking any external/tool side effect.
					const batchResult = yield* options.journal
						.commitBatch(
							[
								{
									_tag: "UpsertTask",
									conversationId: convNum,
									ownerTaskId: options.parentTaskId,
									kind: "hudson.tool",
									status: "running",
									phase: "execute",
									background: !call.wait,
									inputJson: JSON.stringify(input),
									checkpointJson: JSON.stringify(checkpoint),
									createdMs: nowMs,
									updatedMs: nowMs,
								},
							],
							(applied) => {
								const first = applied.outcomes[0];
								return first && first._tag === "UpsertTask" ? first.taskId : 0;
							},
						)
						.pipe(Effect.mapError(mapStoreFailure));

					const committed = yield* assertCommitted(batchResult, "commitNestedCallIntent");
					const created: PersistedNestedCallRecord = {
						taskId: committed.value,
						status: "running",
						phase: "execute",
						restartCount: 0,
						input,
						checkpoint,
						createdMs: nowMs,
						updatedMs: nowMs,
					};
					records.set(call.callId, created);
					return created;
				}),
			);

		const publishPartialFor = (callId: string, output: string): Effect.Effect<void, RunnerError> =>
			commitSemaphore.withPermit(
				Effect.gen(function* () {
					const current = records.get(callId);
					if (!current || current.settled !== undefined) return;
					const nowMs = yield* Clock.currentTimeMillis;
					const nextCheckpoint: NestedCallTaskCheckpoint = {
						...current.checkpoint,
						publishedPartialOutput: output,
					};
					const batchResult = yield* options.journal
						.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId: current.taskId,
									status: current.status,
									phase: current.phase,
									checkpointJson: JSON.stringify(nextCheckpoint),
									updatedMs: nowMs,
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapStoreFailure));
					yield* assertCommitted(batchResult, "publishPartial");
					records.set(callId, {
						...current,
						checkpoint: nextCheckpoint,
						updatedMs: nowMs,
					});
				}),
			);

		const parkNestedCallInternal = (
			callId: string,
			park: NestedCallParkSpec,
		): Effect.Effect<
			{ readonly taskId: number; readonly interactionId: InteractionId },
			RunnerError
		> =>
			commitSemaphore.withPermit(
				Effect.gen(function* () {
					const current = records.get(callId);
					if (!current) {
						return yield* Effect.fail(
							new RunnerError({
								code: "invalid_phase",
								message: `Cannot park unknown nested call "${callId}"`,
							}),
						);
					}
					const nowMs = yield* Clock.currentTimeMillis;
					const payloadJson = JSON.stringify(park.payload);
					const payloadDigest = safeCanonicalDigest(park.payload);
					const questionDigest = park.questionDigest ?? payloadDigest;
					const nextCheckpoint: NestedCallTaskCheckpoint = {
						...current.checkpoint,
						state: "parked",
						interactionId: park.interactionId,
					};

					const batchResult = yield* options.journal
						.commitBatch(
							[
								{
									_tag: "ParkToolWithInteraction",
									taskId: current.taskId,
									phase: "parked",
									checkpointJson: JSON.stringify(nextCheckpoint),
									updatedMs: nowMs,
									interaction: {
										id: park.interactionId,
										conversationId: convNum,
										kind: park.kind,
										audience: park.audience,
										toolCallId: callId,
										wait: park.wait ?? true,
										urgency: park.urgency,
										payloadJson,
										payloadDigest,
										questionDigest,
										...(park.defaultValue !== undefined ? { defaultValue: park.defaultValue } : {}),
										createdMs: nowMs,
										...(park.expiresMs !== undefined ? { expiresMs: park.expiresMs } : {}),
										...(park.remindMs !== undefined ? { remindMs: park.remindMs } : {}),
									},
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapStoreFailure));
					yield* assertCommitted(batchResult, "parkNestedCall");

					records.set(callId, {
						...current,
						status: "parked",
						phase: "parked",
						checkpoint: nextCheckpoint,
						updatedMs: nowMs,
					});
					return { taskId: current.taskId, interactionId: park.interactionId };
				}),
			);

		const holdNestedCallInternal = (
			callId: string,
			reason: string,
			wakeAtMs?: number,
		): Effect.Effect<{ readonly taskId: number; readonly wakeKey: string }, RunnerError> =>
			commitSemaphore.withPermit(
				Effect.gen(function* () {
					const current = records.get(callId);
					if (!current) {
						return yield* Effect.fail(
							new RunnerError({
								code: "invalid_phase",
								message: `Cannot hold unknown nested call "${callId}"`,
							}),
						);
					}
					const nowMs = yield* Clock.currentTimeMillis;
					const wakeKey = `codemode:hold:${options.runId}:${callId}`;
					const nextCheckpoint: NestedCallTaskCheckpoint = {
						...current.checkpoint,
						state: "held",
						heldReason: reason,
						heldWakeKey: wakeKey,
					};

					const batchResult = yield* options.journal
						.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId: current.taskId,
									status: "sleeping",
									phase: "execute",
									wakeKey,
									...(wakeAtMs !== undefined ? { wakeAtMs } : {}),
									checkpointJson: JSON.stringify(nextCheckpoint),
									updatedMs: nowMs,
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapStoreFailure));
					yield* assertCommitted(batchResult, "holdNestedCall");

					records.set(callId, {
						...current,
						status: "sleeping",
						phase: "execute",
						checkpoint: nextCheckpoint,
						updatedMs: nowMs,
					});
					return { taskId: current.taskId, wakeKey };
				}),
			);

		const markRestartAttempt = (
			record: PersistedNestedCallRecord,
			memo?: Record<string, unknown>,
		): Effect.Effect<PersistedNestedCallRecord, RunnerError> =>
			commitSemaphore.withPermit(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const nextRestartCount = record.restartCount + 1;
					const nextCheckpoint: NestedCallTaskCheckpoint = {
						...record.checkpoint,
						state: "executing",
					};
					const batchResult = yield* options.journal
						.commitBatch(
							[
								{
									_tag: "TransitionTask",
									taskId: record.taskId,
									status: "running",
									phase: "execute",
									wakeAtMs: null,
									wakeKey: null,
									restartCount: nextRestartCount,
									checkpointJson: JSON.stringify(nextCheckpoint),
									...(memo !== undefined ? { memoJson: JSON.stringify(memo) } : {}),
									updatedMs: nowMs,
								},
							],
							() => undefined,
						)
						.pipe(Effect.mapError(mapStoreFailure));
					yield* assertCommitted(batchResult, "markRestartAttempt");
					const updated: PersistedNestedCallRecord = {
						...record,
						status: "running",
						phase: "execute",
						restartCount: nextRestartCount,
						checkpoint: nextCheckpoint,
						...(memo !== undefined ? { memo } : {}),
						updatedMs: nowMs,
					};
					records.set(record.input.callId, updated);
					return updated;
				}),
			);

		const runAndSettle = (params: {
			readonly record: PersistedNestedCallRecord;
			readonly call: CodeModeNestedCall;
			readonly isRecovery: boolean;
			readonly interactionResolution?: Record<string, unknown>;
			readonly request: NestedCallDispatchRequest;
		}): Effect.Effect<NestedCallReplayOutcome, RunnerError> =>
			Effect.gen(function* () {
				const execCtx: NestedCallExecuteContext = {
					runId: options.runId,
					taskId: params.record.taskId,
					call: params.call,
					effectKey: params.record.input.effectKey,
					replayClass: params.record.input.replayClass,
					isRecovery: params.isRecovery,
					restartCount: params.record.restartCount,
					...(params.record.memo !== undefined ? { memo: params.record.memo } : {}),
					...(params.record.checkpoint.publishedPartialOutput !== undefined
						? { publishedPartialOutput: params.record.checkpoint.publishedPartialOutput }
						: {}),
					...(params.interactionResolution !== undefined
						? { interactionResolution: params.interactionResolution }
						: {}),
					publishPartial: (output) => publishPartialFor(params.record.input.callId, output),
				};

				const execExit = yield* Effect.exit(params.request.execute(execCtx));
				const latestRecord = records.get(params.record.input.callId) ?? params.record;

				if (Exit.isFailure(execExit)) {
					const found = Cause.findError(execExit.cause);
					if (Result.isFailure(found)) {
						// invariant(03-hudson-durable-engine-effect-v4-architecture §5.2): propagate defects and fiber interrupts without committing a synthetic settlement so crash recovery observes the unresolved in-flight intent.
						return yield* Effect.failCause(found.failure);
					}
					const err = found.success;
					if (err.code === "aborted") {
						const synthesized = interruptedNestedResult(latestRecord, {
							partialOutput: err.partialOutput,
						});
						const committed = yield* commitSettledResult({
							record: latestRecord,
							result: synthesized,
							state: "interrupted",
							finalStatus: "aborted",
							...(params.request.hooks !== undefined ? { hooks: params.request.hooks } : {}),
						});
						return {
							taskId: committed.record.taskId,
							callId: committed.record.input.callId,
							toolName: committed.record.input.toolName,
							effectKey: committed.record.input.effectKey,
							replayClass: committed.record.input.replayClass,
							state: "interrupted",
							replayed: false,
							reconciled: false,
							deliveryOrder: committed.deliveryOrder,
							resultEntryId: committed.resultEntryId,
							result: synthesized,
						};
					}

					const errorResult = toolErrorToResult(err);
					const committed = yield* commitSettledResult({
						record: latestRecord,
						result: errorResult,
						state: "settled",
						finalStatus: "failed",
						...(params.request.hooks !== undefined ? { hooks: params.request.hooks } : {}),
					});
					return {
						taskId: committed.record.taskId,
						callId: committed.record.input.callId,
						toolName: committed.record.input.toolName,
						effectKey: committed.record.input.effectKey,
						replayClass: committed.record.input.replayClass,
						state: "settled",
						replayed: false,
						reconciled: false,
						deliveryOrder: committed.deliveryOrder,
						resultEntryId: committed.resultEntryId,
						result: errorResult,
					};
				}

				const outcome = normalizeExecutionOutcome(execExit.value);
				switch (outcome._tag) {
					case "Park": {
						const parked = yield* parkNestedCallInternal(latestRecord.input.callId, outcome.park);
						const parkedResult = pendingNestedResult(latestRecord, {
							interactionId: parked.interactionId,
						});
						return {
							taskId: parked.taskId,
							callId: latestRecord.input.callId,
							toolName: latestRecord.input.toolName,
							effectKey: latestRecord.input.effectKey,
							replayClass: latestRecord.input.replayClass,
							state: "parked",
							replayed: false,
							reconciled: false,
							interactionId: parked.interactionId,
							result: parkedResult,
						};
					}
					case "Hold": {
						const held = yield* holdNestedCallInternal(
							latestRecord.input.callId,
							outcome.reason,
							outcome.wakeAtMs,
						);
						const heldResult = pendingNestedResult(latestRecord, { reason: outcome.reason });
						return {
							taskId: held.taskId,
							callId: latestRecord.input.callId,
							toolName: latestRecord.input.toolName,
							effectKey: latestRecord.input.effectKey,
							replayClass: latestRecord.input.replayClass,
							state: "held",
							replayed: false,
							reconciled: false,
							result: heldResult,
						};
					}
					case "Result": {
						const committed = yield* commitSettledResult({
							record: latestRecord,
							result: outcome.result,
							state: "settled",
							finalStatus: outcome.result.isError ? "failed" : "completed",
							...(params.request.hooks !== undefined ? { hooks: params.request.hooks } : {}),
						});
						return {
							taskId: committed.record.taskId,
							callId: committed.record.input.callId,
							toolName: committed.record.input.toolName,
							effectKey: committed.record.input.effectKey,
							replayClass: committed.record.input.replayClass,
							state: "settled",
							replayed: false,
							reconciled: false,
							deliveryOrder: committed.deliveryOrder,
							resultEntryId: committed.resultEntryId,
							result: outcome.result,
						};
					}
				}
			});

		const replayOrExecute = (
			request: NestedCallDispatchRequest,
		): Effect.Effect<NestedCallReplayOutcome, RunnerError> =>
			Effect.gen(function* () {
				const existing = records.get(request.call.callId);

				if (existing) {
					if (existing.input.toolName !== request.call.toolName) {
						return yield* Effect.fail(
							new RunnerError({
								code: "invalid_phase",
								message: `Nested call "${request.call.callId}" replay mismatch: journal recorded "${existing.input.toolName}" but VM requested "${request.call.toolName}"`,
							}),
						);
					}

					const { payloadDigest: requestedDigest } = deriveNestedCallEffectKey({
						threadId: options.threadId,
						parentTaskId: options.parentTaskId,
						runId: options.runId,
						callId: request.call.callId,
						toolName: request.call.toolName,
						args: request.call.args,
					});
					if (
						existing.input.payloadDigest.length > 0 &&
						existing.input.payloadDigest !== requestedDigest
					) {
						return yield* Effect.fail(
							new RunnerError({
								code: "invalid_phase",
								message: `Nested call "${request.call.callId}" payloadDigest mismatch on replay (recorded ${existing.input.payloadDigest}, requested ${requestedDigest})`,
							}),
						);
					}

					if (existing.settled !== undefined) {
						const expectedIdx = replayIndexByCallId.get(existing.input.callId);
						if (expectedIdx !== undefined) {
							if (expectedIdx > replayCursor) {
								if (request.call.wait !== false) {
									return yield* Effect.fail(
										new RunnerError({
											code: "invalid_phase",
											message: `Nested call "${existing.input.callId}" replayed out of deliveryOrder: expected "${replaySequence[replayCursor] ?? "unknown"}" before "${existing.input.callId}"`,
										}),
									);
								}
								const gate = replayGates[expectedIdx];
								if (gate !== undefined) {
									yield* Deferred.await(gate);
								}
							}
							if (expectedIdx === replayCursor) {
								replayCursor += 1;
								const nextGate = replayGates[replayCursor];
								if (nextGate !== undefined) {
									yield* Deferred.succeed(nextGate, undefined);
								}
							}
						}
						return {
							taskId: existing.taskId,
							callId: existing.input.callId,
							toolName: existing.input.toolName,
							effectKey: existing.input.effectKey,
							replayClass: existing.input.replayClass,
							state: existing.settled.state,
							replayed: true,
							reconciled: false,
							deliveryOrder: existing.settled.deliveryOrder,
							...(existing.settled.resultEntryId !== undefined
								? { resultEntryId: existing.settled.resultEntryId }
								: {}),
							result: existing.settled.result,
						};
					}

					const hasParkedInteraction =
						existing.status === "parked" ||
						((existing.checkpoint.state === "parked" || existing.phase === "parked") &&
							existing.checkpoint.interactionId !== undefined);

					if (hasParkedInteraction) {
						const interactionId = existing.checkpoint.interactionId;
						const interaction: ThreadInteractionRow | undefined =
							interactionId !== undefined
								? yield* options.journal
										.read((tx) => tx.getInteraction(interactionId))
										.pipe(Effect.mapError(mapStoreFailure))
								: undefined;

						if (!interaction || interaction.status === "open") {
							const id = (interactionId ?? "int_unknown") as InteractionId;
							return {
								taskId: existing.taskId,
								callId: existing.input.callId,
								toolName: existing.input.toolName,
								effectKey: existing.input.effectKey,
								replayClass: existing.input.replayClass,
								state: "parked",
								replayed: false,
								reconciled: false,
								interactionId: id,
								result: pendingNestedResult(existing, { interactionId: id }),
							};
						}

						if (interaction.status === "cancelled" || interaction.status === "expired") {
							const cancelledResult: ToolExecutionResult = {
								content: [
									{
										type: "text",
										text: `Interaction "${interaction.id}" ${interaction.status}; nested call "${existing.input.callId}" (${existing.input.toolName}) was not executed.`,
									},
								],
								isError: true,
								structured: {
									status: interaction.status,
									code: interaction.status,
									interactionId: interaction.id,
									callId: existing.input.callId,
									toolName: existing.input.toolName,
									effectKey: existing.input.effectKey,
									reexecuted: false,
								},
							};
							const committed = yield* commitSettledResult({
								record: existing,
								result: cancelledResult,
								state: "interrupted",
								finalStatus: "aborted",
								...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
							});
							return {
								taskId: committed.record.taskId,
								callId: committed.record.input.callId,
								toolName: committed.record.input.toolName,
								effectKey: committed.record.input.effectKey,
								replayClass: committed.record.input.replayClass,
								state: "interrupted",
								replayed: false,
								reconciled: false,
								deliveryOrder: committed.deliveryOrder,
								resultEntryId: committed.resultEntryId,
								result: cancelledResult,
							};
						}

						const parsedResolution =
							interaction.resolution_json !== null
								? safeJsonParseObject(interaction.resolution_json)
								: undefined;

						if (isDeniedInteractionResolution(parsedResolution)) {
							const reason =
								typeof parsedResolution?.reason === "string"
									? parsedResolution.reason
									: `Interaction "${interaction.id}" denied nested call "${existing.input.callId}" (${existing.input.toolName}).`;
							const deniedResult: ToolExecutionResult = {
								content: [{ type: "text", text: reason }],
								isError: true,
								structured: {
									status: "denied",
									code: "denied",
									interactionId: interaction.id,
									callId: existing.input.callId,
									toolName: existing.input.toolName,
									effectKey: existing.input.effectKey,
									reexecuted: false,
									...(parsedResolution !== undefined ? { resolution: parsedResolution } : {}),
								},
							};
							const committed = yield* commitSettledResult({
								record: existing,
								result: deniedResult,
								state: "settled",
								finalStatus: "failed",
								...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
							});
							return {
								taskId: committed.record.taskId,
								callId: committed.record.input.callId,
								toolName: committed.record.input.toolName,
								effectKey: committed.record.input.effectKey,
								replayClass: committed.record.input.replayClass,
								state: "settled",
								replayed: false,
								reconciled: false,
								deliveryOrder: committed.deliveryOrder,
								resultEntryId: committed.resultEntryId,
								result: deniedResult,
							};
						}

						const interactionMemo: Record<string, unknown> = {
							...(existing.memo ?? {}),
							interactionId: interaction.id,
							interactionStatus: interaction.status,
							...(parsedResolution !== undefined ? { resolution: parsedResolution } : {}),
						};
						const resumed = yield* markRestartAttempt(existing, interactionMemo);
						return yield* runAndSettle({
							record: resumed,
							call: request.call,
							isRecovery: true,
							...(parsedResolution !== undefined
								? { interactionResolution: parsedResolution }
								: {}),
							request,
						});
					}

					if (existing.status === "sleeping" && existing.checkpoint.state === "held") {
						if (request.reconcile) {
							const probeExit = yield* Effect.exit(
								request.reconcile(existing.input.effectKey, existing),
							);
							if (Exit.isSuccess(probeExit) && Option.isSome(probeExit.value)) {
								const reconciledResult = probeExit.value.value;
								const committed = yield* commitSettledResult({
									record: existing,
									result: reconciledResult,
									state: "settled",
									finalStatus: reconciledResult.isError ? "failed" : "completed",
									...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
								});
								return {
									taskId: committed.record.taskId,
									callId: committed.record.input.callId,
									toolName: committed.record.input.toolName,
									effectKey: committed.record.input.effectKey,
									replayClass: committed.record.input.replayClass,
									state: "settled",
									replayed: false,
									reconciled: true,
									deliveryOrder: committed.deliveryOrder,
									resultEntryId: committed.resultEntryId,
									result: reconciledResult,
								};
							}
						}
						const reason = existing.checkpoint.heldReason ?? "awaiting_external_settlement";
						return {
							taskId: existing.taskId,
							callId: existing.input.callId,
							toolName: existing.input.toolName,
							effectKey: existing.input.effectKey,
							replayClass: existing.input.replayClass,
							state: "held",
							replayed: false,
							reconciled: false,
							result: pendingNestedResult(existing, { reason }),
						};
					}

					if (existing.input.replayClass === "unrepeatable") {
						if (request.reconcile) {
							const probeExit = yield* Effect.exit(
								request.reconcile(existing.input.effectKey, existing),
							);
							if (Exit.isSuccess(probeExit) && Option.isSome(probeExit.value)) {
								const reconciledResult = probeExit.value.value;
								const committed = yield* commitSettledResult({
									record: existing,
									result: reconciledResult,
									state: "settled",
									finalStatus: reconciledResult.isError ? "failed" : "completed",
									...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
								});
								return {
									taskId: committed.record.taskId,
									callId: committed.record.input.callId,
									toolName: committed.record.input.toolName,
									effectKey: committed.record.input.effectKey,
									replayClass: committed.record.input.replayClass,
									state: "settled",
									replayed: false,
									reconciled: true,
									deliveryOrder: committed.deliveryOrder,
									resultEntryId: committed.resultEntryId,
									result: reconciledResult,
								};
							}
						}
						// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2, §5.2): never blind-replay an unresolved unrepeatable nested call across a crash; commit synthesized interrupted result with preserved partial output.
						const interruptedResult = interruptedNestedResult(existing);
						const committed = yield* commitSettledResult({
							record: existing,
							result: interruptedResult,
							state: "interrupted",
							finalStatus: "aborted",
							...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
						});
						return {
							taskId: committed.record.taskId,
							callId: committed.record.input.callId,
							toolName: committed.record.input.toolName,
							effectKey: committed.record.input.effectKey,
							replayClass: committed.record.input.replayClass,
							state: "interrupted",
							replayed: false,
							reconciled: false,
							deliveryOrder: committed.deliveryOrder,
							resultEntryId: committed.resultEntryId,
							result: interruptedResult,
						};
					}

					if (existing.input.replayClass === "reattachable") {
						const reattachHandler = request.reattachNestedCall ?? request.reconcile;
						if (reattachHandler !== undefined) {
							const probeExit = yield* Effect.exit(
								reattachHandler(existing.input.effectKey, existing),
							);
							if (Exit.isSuccess(probeExit) && Option.isSome(probeExit.value)) {
								const reattachedResult = probeExit.value.value;
								const committed = yield* commitSettledResult({
									record: existing,
									result: reattachedResult,
									state: "settled",
									finalStatus: reattachedResult.isError ? "failed" : "completed",
									...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
								});
								return {
									taskId: committed.record.taskId,
									callId: committed.record.input.callId,
									toolName: committed.record.input.toolName,
									effectKey: committed.record.input.effectKey,
									replayClass: committed.record.input.replayClass,
									state: "settled",
									replayed: false,
									reconciled: true,
									deliveryOrder: committed.deliveryOrder,
									resultEntryId: committed.resultEntryId,
									result: reattachedResult,
								};
							}
						}
						// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2, §5.2): never blindly re-execute an in-flight reattachable nested call after crash; synthesize reattach_lost when reattachment is unavailable.
						const lostResult = interruptedNestedResult(existing, { code: "reattach_lost" });
						const committed = yield* commitSettledResult({
							record: existing,
							result: lostResult,
							state: "interrupted",
							finalStatus: "aborted",
							...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
						});
						return {
							taskId: committed.record.taskId,
							callId: committed.record.input.callId,
							toolName: committed.record.input.toolName,
							effectKey: committed.record.input.effectKey,
							replayClass: committed.record.input.replayClass,
							state: "interrupted",
							replayed: false,
							reconciled: false,
							deliveryOrder: committed.deliveryOrder,
							resultEntryId: committed.resultEntryId,
							result: lostResult,
						};
					}

					if (existing.input.replayClass === "keyed") {
						if (request.recoverKeyedEffect !== undefined) {
							const probeExit = yield* Effect.exit(
								request.recoverKeyedEffect(existing.input.effectKey, existing),
							);
							if (Exit.isSuccess(probeExit)) {
								if (probeExit.value._tag === "Settled") {
									const reconciledResult = probeExit.value.result;
									const committed = yield* commitSettledResult({
										record: existing,
										result: reconciledResult,
										state: "settled",
										finalStatus: reconciledResult.isError ? "failed" : "completed",
										...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
									});
									return {
										taskId: committed.record.taskId,
										callId: committed.record.input.callId,
										toolName: committed.record.input.toolName,
										effectKey: committed.record.input.effectKey,
										replayClass: committed.record.input.replayClass,
										state: "settled",
										replayed: false,
										reconciled: true,
										deliveryOrder: committed.deliveryOrder,
										resultEntryId: committed.resultEntryId,
										result: reconciledResult,
									};
								}
								if (probeExit.value._tag === "Unsent") {
									const restarted = yield* markRestartAttempt(existing);
									return yield* runAndSettle({
										record: restarted,
										call: request.call,
										isRecovery: true,
										request,
									});
								}
								const unknownResult = interruptedNestedResult(existing, {
									code: "keyed_recovery_unknown",
									reason: probeExit.value.reason,
								});
								const committed = yield* commitSettledResult({
									record: existing,
									result: unknownResult,
									state: "interrupted",
									finalStatus: "aborted",
									...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
								});
								return {
									taskId: committed.record.taskId,
									callId: committed.record.input.callId,
									toolName: committed.record.input.toolName,
									effectKey: committed.record.input.effectKey,
									replayClass: committed.record.input.replayClass,
									state: "interrupted",
									replayed: false,
									reconciled: false,
									deliveryOrder: committed.deliveryOrder,
									resultEntryId: committed.resultEntryId,
									result: unknownResult,
								};
							}
							const failedProbeResult = interruptedNestedResult(existing, {
								code: "keyed_recovery_unknown",
								reason: `Keyed recovery probe failed for nested call "${existing.input.callId}" (${existing.input.toolName}, effectKey=${existing.input.effectKey}); call was not re-executed.`,
							});
							const committed = yield* commitSettledResult({
								record: existing,
								result: failedProbeResult,
								state: "interrupted",
								finalStatus: "aborted",
								...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
							});
							return {
								taskId: committed.record.taskId,
								callId: committed.record.input.callId,
								toolName: committed.record.input.toolName,
								effectKey: committed.record.input.effectKey,
								replayClass: committed.record.input.replayClass,
								state: "interrupted",
								replayed: false,
								reconciled: false,
								deliveryOrder: committed.deliveryOrder,
								resultEntryId: committed.resultEntryId,
								result: failedProbeResult,
							};
						}
						if (request.reconcile !== undefined) {
							const probeExit = yield* Effect.exit(
								request.reconcile(existing.input.effectKey, existing),
							);
							if (Exit.isSuccess(probeExit) && Option.isSome(probeExit.value)) {
								const reconciledResult = probeExit.value.value;
								const committed = yield* commitSettledResult({
									record: existing,
									result: reconciledResult,
									state: "settled",
									finalStatus: reconciledResult.isError ? "failed" : "completed",
									...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
								});
								return {
									taskId: committed.record.taskId,
									callId: committed.record.input.callId,
									toolName: committed.record.input.toolName,
									effectKey: committed.record.input.effectKey,
									replayClass: committed.record.input.replayClass,
									state: "settled",
									replayed: false,
									reconciled: true,
									deliveryOrder: committed.deliveryOrder,
									resultEntryId: committed.resultEntryId,
									result: reconciledResult,
								};
							}
						}
						// invariant(02-keyed-effect-recovery): never blind-replay an unresolved keyed nested call after crash without confirmed unsent status from recoverKeyedEffect.
						const unknownResult = interruptedNestedResult(existing, {
							code: "keyed_recovery_unknown",
						});
						const committed = yield* commitSettledResult({
							record: existing,
							result: unknownResult,
							state: "interrupted",
							finalStatus: "aborted",
							...(request.hooks !== undefined ? { hooks: request.hooks } : {}),
						});
						return {
							taskId: committed.record.taskId,
							callId: committed.record.input.callId,
							toolName: committed.record.input.toolName,
							effectKey: committed.record.input.effectKey,
							replayClass: committed.record.input.replayClass,
							state: "interrupted",
							replayed: false,
							reconciled: false,
							deliveryOrder: committed.deliveryOrder,
							resultEntryId: committed.resultEntryId,
							result: unknownResult,
						};
					}

					const restarted = yield* markRestartAttempt(existing);
					return yield* runAndSettle({
						record: restarted,
						call: request.call,
						isRecovery: true,
						request,
					});
				}

				const committedIntent = yield* commitIntent(request.call, request.replayClass);
				if (request.hooks?.onAfterIntentCommit) {
					yield* request.hooks.onAfterIntentCommit({
						runId: options.runId,
						taskId: committedIntent.taskId,
						callId: committedIntent.input.callId,
						toolName: committedIntent.input.toolName,
						effectKey: committedIntent.input.effectKey,
						replayClass: committedIntent.input.replayClass,
					});
				}

				return yield* runAndSettle({
					record: committedIntent,
					call: request.call,
					isRecovery: false,
					request,
				});
			});

		const interruptNestedCall = (
			callId: string,
			reason?: string,
		): Effect.Effect<NestedCallReplayOutcome, RunnerError> =>
			Effect.gen(function* () {
				const existing = records.get(callId);
				if (!existing) {
					return yield* Effect.fail(
						new RunnerError({
							code: "invalid_phase",
							message: `Cannot interrupt unknown nested call "${callId}"`,
						}),
					);
				}
				if (existing.settled !== undefined) {
					return {
						taskId: existing.taskId,
						callId: existing.input.callId,
						toolName: existing.input.toolName,
						effectKey: existing.input.effectKey,
						replayClass: existing.input.replayClass,
						state: existing.settled.state,
						replayed: true,
						reconciled: false,
						deliveryOrder: existing.settled.deliveryOrder,
						...(existing.settled.resultEntryId !== undefined
							? { resultEntryId: existing.settled.resultEntryId }
							: {}),
						result: existing.settled.result,
					};
				}

				const synthesized = interruptedNestedResult(existing, { reason });
				const committed = yield* commitSettledResult({
					record: existing,
					result: synthesized,
					state: "interrupted",
					finalStatus: "aborted",
				});
				return {
					taskId: committed.record.taskId,
					callId: committed.record.input.callId,
					toolName: committed.record.input.toolName,
					effectKey: committed.record.input.effectKey,
					replayClass: committed.record.input.replayClass,
					state: "interrupted",
					replayed: false,
					reconciled: false,
					deliveryOrder: committed.deliveryOrder,
					resultEntryId: committed.resultEntryId,
					result: synthesized,
				};
			});

		const createInvokeTool: CodeModeJournalSession["createInvokeTool"] =
			(bridgeOptions) => (call) =>
				replayOrExecute({
					call,
					replayClass: bridgeOptions.resolveReplayClass(call),
					execute: bridgeOptions.execute,
					...(bridgeOptions.recoverKeyedEffect !== undefined
						? { recoverKeyedEffect: bridgeOptions.recoverKeyedEffect }
						: {}),
					...(bridgeOptions.reconcile !== undefined ? { reconcile: bridgeOptions.reconcile } : {}),
					...(bridgeOptions.reattachNestedCall !== undefined
						? { reattachNestedCall: bridgeOptions.reattachNestedCall }
						: {}),
					...(bridgeOptions.hooks !== undefined ? { hooks: bridgeOptions.hooks } : {}),
				}).pipe(
					Effect.map((outcome) => outcome.result),
					Effect.mapError(
						(error) =>
							new ToolExecutionError({
								code: error.code === "aborted" ? "aborted" : "failed",
								toolName: call.toolName,
								message: error.message,
							}),
					),
				);

		return {
			threadId: options.threadId,
			conversationId: options.conversationId,
			parentTaskId: options.parentTaskId,
			...(options.parentCallId !== undefined ? { parentCallId: options.parentCallId } : {}),
			runId: options.runId,
			journal: options.journal,
			settledInDeliveryOrder: () => [...settledOrder],
			getRecord: (callId) => records.get(callId),
			replayOrExecute,
			parkNestedCall: parkNestedCallInternal,
			holdNestedCall: holdNestedCallInternal,
			interruptNestedCall,
			createInvokeTool,
		};
	});
}

export function runDurableCodeMode(options: {
	readonly runtime: CodeModeRuntimeService;
	readonly session: CodeModeJournalSession;
	readonly request: Omit<CodeModeRunRequest, "runId" | "invokeTool">;
	readonly resolveReplayClass: (call: CodeModeNestedCall) => ToolReplayClass;
	readonly execute: NestedCallDispatchRequest["execute"];
	readonly recoverKeyedEffect?: NestedCallDispatchRequest["recoverKeyedEffect"];
	readonly reconcile?: NestedCallDispatchRequest["reconcile"];
	readonly reattachNestedCall?: NestedCallDispatchRequest["reattachNestedCall"];
	readonly hooks?: NestedCallDispatchHooks;
}): Effect.Effect<CodeModeRunResult, CodeModeError, Scope.Scope> {
	const invokeTool = options.session.createInvokeTool({
		resolveReplayClass: options.resolveReplayClass,
		execute: options.execute,
		...(options.recoverKeyedEffect !== undefined
			? { recoverKeyedEffect: options.recoverKeyedEffect }
			: {}),
		...(options.reconcile !== undefined ? { reconcile: options.reconcile } : {}),
		...(options.reattachNestedCall !== undefined
			? { reattachNestedCall: options.reattachNestedCall }
			: {}),
		...(options.hooks !== undefined ? { hooks: options.hooks } : {}),
	});

	return options.runtime.execute({
		...options.request,
		runId: options.session.runId,
		invokeTool,
	});
}

import type { ConversationId } from "@hudson/protocol/ids";
import type { ThreadEntryRow, ThreadTaskRow } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type {
	RunnerError,
	TurnAfterToolsCheckpoint,
	TurnToolSlot,
	TurnToolsCheckpoint,
} from "../types.ts";
import { isRecord, mapJournalError, parseJsonObject } from "./parsing.ts";
import {
	TOOL_TASK_KIND,
	type TurnExecutionResult,
	type TurnRunMemo,
	type TurnSchedulerContext,
} from "./types.ts";

export function stepToolsPhase(
	ctx: TurnSchedulerContext,
	input: {
		readonly conversationId: ConversationId;
		readonly task: ThreadTaskRow;
		readonly activeTaskId: number;
		readonly checkpoint: TurnToolsCheckpoint;
		readonly memo: TurnRunMemo;
	},
): Effect.Effect<TurnExecutionResult | undefined, RunnerError> {
	return Effect.gen(function* () {
		const { deps, emitLive } = ctx;
		const { conversationId, task, activeTaskId, checkpoint, memo } = input;

		const expectedAssistantEntryId = checkpoint.assistantEntryId;
		const reconciled = yield* deps.journal
			.read((tx) => {
				const childTasks = tx.all<ThreadTaskRow>(
					"SELECT * FROM thread_tasks WHERE owner_task_id = ? AND kind = ? ORDER BY id ASC",
					activeTaskId,
					TOOL_TASK_KIND,
				);
				const latestAssistant = tx.get<{ readonly id: number }>(
					"SELECT id FROM thread_entries WHERE conversation_id = ? AND by_task_id = ? AND kind = 'assistant' ORDER BY id DESC LIMIT 1",
					conversationId,
					activeTaskId,
				);
				return {
					childTasks,
					assistantEntryId:
						expectedAssistantEntryId > 0 ? expectedAssistantEntryId : (latestAssistant?.id ?? 0),
				};
			})
			.pipe(Effect.mapError(mapJournalError));

		const childByCallId = new Map<string, ThreadTaskRow>();
		for (const child of reconciled.childTasks) {
			const childCp = parseJsonObject(child.checkpoint_json);
			if (typeof childCp.callId === "string") {
				childByCallId.set(childCp.callId, child);
			}
		}

		const existingToolResultByTaskId = yield* deps.journal
			.read((tx) => {
				const map = new Map<
					number,
					{
						readonly entryId: number;
						readonly interrupted: boolean;
						readonly isError: boolean;
					}
				>();
				for (const child of reconciled.childTasks) {
					if (
						child.status === "completed" ||
						child.status === "failed" ||
						child.status === "aborted"
					) {
						const parsedRes = parseJsonObject(child.result_json);
						const parsedCp = parseJsonObject(child.checkpoint_json);
						const storedEntryId =
							typeof parsedRes.resultEntryId === "number" && parsedRes.resultEntryId > 0
								? parsedRes.resultEntryId
								: typeof parsedCp.resultEntryId === "number" && parsedCp.resultEntryId > 0
									? parsedCp.resultEntryId
									: undefined;
						const entryRow =
							storedEntryId !== undefined
								? tx.get<ThreadEntryRow>("SELECT * FROM thread_entries WHERE id = ?", storedEntryId)
								: tx.get<ThreadEntryRow>(
										"SELECT * FROM thread_entries WHERE conversation_id = ? AND by_task_id = ? AND kind = 'tool_result' ORDER BY id DESC LIMIT 1",
										conversationId,
										child.id,
									);
						if (entryRow) {
							const entryPayload = parseJsonObject(entryRow.payload_json);
							map.set(child.id, {
								entryId: entryRow.id,
								interrupted:
									child.status === "aborted" ||
									parsedRes.interrupted === true ||
									entryPayload.interrupted === true,
								isError:
									child.status === "failed" ||
									entryPayload.isError === true ||
									(isRecord(parsedRes.result) && parsedRes.result.isError === true),
							});
						}
					}
				}
				return map;
			})
			.pipe(Effect.mapError(mapJournalError));

		const updatedSlots: TurnToolSlot[] = [];
		const parkedTaskIds: number[] = [];
		const completedCallIds: string[] = [];
		const pendingCallIds: string[] = [];

		for (const slot of checkpoint.slots) {
			const child =
				(slot.taskId !== undefined
					? reconciled.childTasks.find((c) => c.id === slot.taskId)
					: undefined) ?? childByCallId.get(slot.callId);

			if (!child) {
				updatedSlots.push(slot);
				if (
					slot.status === "completed" ||
					slot.status === "failed" ||
					slot.status === "interrupted"
				) {
					completedCallIds.push(slot.callId);
				} else {
					pendingCallIds.push(slot.callId);
				}
				continue;
			}

			const alreadySettled = existingToolResultByTaskId.get(child.id);
			if (alreadySettled !== undefined) {
				completedCallIds.push(slot.callId);
				updatedSlots.push({
					...slot,
					taskId: child.id,
					status: alreadySettled.interrupted
						? "interrupted"
						: alreadySettled.isError
							? "failed"
							: "completed",
					resultEntryId: alreadySettled.entryId,
				});
				continue;
			}

			const runOutcome = deps.executeToolSlot
				? yield* deps.executeToolSlot(child.id, slot.callId)
				: yield* deps.toolRunner.executeToolTask(child.id);

			if (runOutcome.kind === "parked") {
				parkedTaskIds.push(child.id);
				pendingCallIds.push(slot.callId);
				updatedSlots.push({
					...slot,
					taskId: child.id,
					status: "parked",
				});
			} else {
				completedCallIds.push(slot.callId);
				updatedSlots.push({
					...slot,
					taskId: child.id,
					status: runOutcome.interrupted
						? "interrupted"
						: runOutcome.result.isError
							? "failed"
							: "completed",
					resultEntryId: runOutcome.resultEntryId,
				});
			}
		}

		const toolNowMs = yield* Clock.currentTimeMillis;

		if (parkedTaskIds.length > 0) {
			const stillParkedIds = yield* deps.journal
				.read((tx) => {
					const remaining: number[] = [];
					for (const parkedId of parkedTaskIds) {
						const row = tx.getTask(parkedId);
						if (row?.status === "parked") {
							remaining.push(parkedId);
						}
					}
					return remaining;
				})
				.pipe(Effect.mapError(mapJournalError));

			const parkedToolsCheckpoint: TurnToolsCheckpoint = {
				phase: "tools",
				assistantEntryId: reconciled.assistantEntryId,
				toolTaskIds: updatedSlots.flatMap((s) => (s.taskId !== undefined ? [s.taskId] : [])),
				pendingCallIds,
				slots: updatedSlots,
			};

			if (stillParkedIds.length < parkedTaskIds.length) {
				yield* deps.journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: task.id,
								status: "running",
								phase: "tools",
								wakeAtMs: null,
								wakeKey: null,
								checkpointJson: JSON.stringify(parkedToolsCheckpoint),
								updatedMs: toolNowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));
				return undefined;
			}

			const firstParkedTaskId = stillParkedIds[0] as number;
			// invariant(03-hudson-durable-engine-effect-v4-architecture §4.1): verify waited tool is still parked inside the sleeping transition transaction so concurrent approval answers never lose a wake-up.
			const sleepCommit = yield* deps.journal
				.commitBatch(
					[
						{
							_tag: "TransitionTask",
							taskId: task.id,
							status: "sleeping",
							phase: "tools",
							wakeAtMs: null,
							wakeKey: `wait_tool:${firstParkedTaskId}`,
							checkpointJson: JSON.stringify(parkedToolsCheckpoint),
							updatedMs: toolNowMs,
						},
					],
					(applied) => {
						const childRow = applied.read.getTask(firstParkedTaskId);
						return childRow?.status === "parked";
					},
				)
				.pipe(Effect.mapError(mapJournalError));

			if (sleepCommit._tag === "Committed" && !sleepCommit.value) {
				yield* deps.journal
					.commitBatch(
						[
							{
								_tag: "TransitionTask",
								taskId: task.id,
								status: "running",
								phase: "tools",
								wakeAtMs: null,
								wakeKey: null,
								checkpointJson: JSON.stringify(parkedToolsCheckpoint),
								updatedMs: toolNowMs,
							},
						],
						() => undefined,
					)
					.pipe(Effect.mapError(mapJournalError));
				return undefined;
			}

			yield* emitLive({
				conversationId,
				taskId: task.id,
				streaming: false,
				retrying: false,
				compacting: false,
				activeToolCount: stillParkedIds.length,
				partialText: "",
				partialThinking: "",
			});

			return {
				taskId: task.id,
				status: "parked",
				turnsExecuted: memo.turnsExecuted,
			};
		}

		// invariant(03-hudson-durable-engine-effect-v4-architecture §4.2): commit the completed tool round transition to afterTools atomically BEFORE firing afterTools crash cut so cut 10 never repeats the completed round.
		const afterToolsCheckpoint: TurnAfterToolsCheckpoint = {
			phase: "afterTools",
			assistantEntryId: reconciled.assistantEntryId,
			completedCallIds,
			hookTaskIds: [],
		};
		yield* deps.journal
			.commitBatch(
				[
					{
						_tag: "TransitionTask",
						taskId: task.id,
						status: "running",
						phase: "afterTools",
						wakeAtMs: null,
						wakeKey: null,
						checkpointJson: JSON.stringify(afterToolsCheckpoint),
						updatedMs: toolNowMs,
					},
				],
				() => undefined,
			)
			.pipe(Effect.mapError(mapJournalError));

		yield* emitLive({
			conversationId,
			taskId: task.id,
			streaming: false,
			retrying: false,
			compacting: false,
			activeToolCount: 0,
			partialText: "",
			partialThinking: "",
			partialViews: [],
		});
		return undefined;
	});
}

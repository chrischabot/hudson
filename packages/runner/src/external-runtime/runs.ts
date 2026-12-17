import type {
	DocumentForkMode,
	DocumentHistoryMode,
	JournalOp,
	SubmissionStatus,
	ThreadEntryRow,
	ThreadJournalService,
	ThreadReadTx,
	ThreadSubmissionRow,
} from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { terminateProcessGroup } from "../external-drivers.ts";
import { transitionHandoffState } from "../handoff.ts";
import { RunnerError } from "../types.ts";
import {
	type EndExternalRunOptions,
	EXTERNAL_INBOX_DOC_KIND,
	EXTERNAL_RUN_TASK_KIND,
	type ExternalInboxDocState,
	type ExternalInboxItem,
	type ExternalRunOutcome,
	HARNESS_DOC_KIND,
	HARNESS_SESSION_DOC_KIND,
	type HarnessDocState,
	type HarnessSessionDocState,
	type RecoverExternalRunsOptions,
} from "./types.ts";

export function readConversationDoc<T>(
	tx: ThreadReadTx,
	conversationId: number,
	kind: string,
	fallback: T,
): T {
	const snap = tx.getDocumentAsOf(
		{
			kind,
			scopeKind: "conversation",
			ownerId: conversationId,
			isFamily: false,
		},
		Number.MAX_SAFE_INTEGER,
	);
	const raw = snap?.deltaRevisions.at(-1)?.payload_json ?? snap?.baseRevision?.payload_json;
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export function buildUpsertDocumentOp(
	tx: ThreadReadTx,
	conversationId: number,
	kind: string,
	historyMode: DocumentHistoryMode,
	forkMode: DocumentForkMode,
	payload: unknown,
): JournalOp {
	const existing = tx.getOpenDocument({
		kind,
		scopeKind: "conversation",
		ownerId: conversationId,
		isFamily: false,
	});
	const payloadJson = JSON.stringify(payload);
	if (!existing) {
		return {
			_tag: "CreateDocument",
			kind,
			definitionVersion: 1,
			scopeKind: "conversation",
			ownerId: conversationId,
			isFamily: false,
			historyMode,
			forkMode,
			initialPayloadJson: payloadJson,
		};
	}
	return {
		_tag: "WriteDocRevision",
		documentId: existing.id,
		definitionVersion: 1,
		revKind: "base",
		payloadJson,
	};
}

export function mapJournalError(prefix: string) {
	return (error: { readonly message: string }): RunnerError =>
		new RunnerError({
			code: "storage_failed",
			message: `${prefix}: ${error.message}`,
		});
}

export function listOpenSubmissions(
	tx: ThreadReadTx,
	conversationId: number,
): readonly ThreadSubmissionRow[] {
	return tx.all<ThreadSubmissionRow>(
		"SELECT * FROM thread_submissions WHERE conversation_id = ? AND status IN ('queued', 'placed') ORDER BY id ASC",
		conversationId,
	);
}

export function getSubmissionById(
	tx: ThreadReadTx,
	submissionId: number,
): ThreadSubmissionRow | undefined {
	return tx.get<ThreadSubmissionRow>("SELECT * FROM thread_submissions WHERE id = ?", submissionId);
}

export function endExternalRun(
	journal: ThreadJournalService,
	conversationId: number,
	taskId: number,
	outcome: ExternalRunOutcome,
	options?: EndExternalRunOptions,
): Effect.Effect<void, RunnerError> {
	return Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const snapshot = yield* journal
			.read((tx) => {
				const task = tx.getTask(taskId);
				const inbox = readConversationDoc<ExternalInboxDocState>(
					tx,
					conversationId,
					EXTERNAL_INBOX_DOC_KIND,
					{ items: [] },
				);
				const session = readConversationDoc<HarnessSessionDocState>(
					tx,
					conversationId,
					HARNESS_SESSION_DOC_KIND,
					{ hostId: "" },
				);
				const openSubs = listOpenSubmissions(tx, conversationId);
				const inboxDoc = tx.getOpenDocument({
					kind: EXTERNAL_INBOX_DOC_KIND,
					scopeKind: "conversation",
					ownerId: conversationId,
					isFamily: false,
				});
				const sessionDoc = tx.getOpenDocument({
					kind: HARNESS_SESSION_DOC_KIND,
					scopeKind: "conversation",
					ownerId: conversationId,
					isFamily: false,
				});
				const existingRunEndNotice = tx.get<{ readonly id: number }>(
					`SELECT id FROM thread_entries
					 WHERE conversation_id = ? AND by_task_id = ? AND kind = 'notice'
					   AND payload_json LIKE '%"hudson.run_end"%'
					 LIMIT 1`,
					conversationId,
					taskId,
				);
				return {
					task,
					inbox,
					session,
					openSubs,
					inboxDoc,
					sessionDoc,
					hasRunEndNotice: existingRunEndNotice !== undefined,
				};
			})
			.pipe(Effect.mapError(mapJournalError("Failed reading external run state")));

		const ops: JournalOp[] = [];
		const taskStatus =
			outcome === "answered"
				? ("completed" as const)
				: outcome === "aborted" || outcome === "interrupted"
					? ("aborted" as const)
					: ("failed" as const);

		if (
			snapshot.task &&
			snapshot.task.status !== "completed" &&
			snapshot.task.status !== "failed" &&
			snapshot.task.status !== "aborted"
		) {
			ops.push({
				_tag: "TransitionTask",
				taskId,
				status: taskStatus,
				phase: "finish",
				resultJson: JSON.stringify({
					outcome,
					turns: options?.turns ?? 0,
					...(options?.answerEntryId !== undefined ? { answerEntryId: options.answerEntryId } : {}),
					...(options?.detail ? { detail: options.detail } : {}),
				}),
				updatedMs: now,
			});
		}

		let triggerSubmissionId = 0;
		if (snapshot.task) {
			try {
				const parsed = JSON.parse(snapshot.task.input_json) as Record<string, unknown>;
				if (typeof parsed.triggerSubmissionId === "number") {
					triggerSubmissionId = parsed.triggerSubmissionId;
				}
			} catch {}
		}

		const keptItems: ExternalInboxItem[] = [];
		const withdrawSubmissionIds: number[] = [];
		if (outcome === "aborted" || outcome === "interrupted") {
			for (const item of snapshot.inbox.items) {
				if (options?.forceWithdrawAll !== true && item.onAbort === "keep") {
					keptItems.push(item);
				} else {
					withdrawSubmissionIds.push(item.submissionId);
				}
			}
			const nextInbox: ExternalInboxDocState = { items: keptItems };
			ops.push(
				snapshot.inboxDoc
					? {
							_tag: "WriteDocRevision",
							documentId: snapshot.inboxDoc.id,
							definitionVersion: 1,
							revKind: "base",
							payloadJson: JSON.stringify(nextInbox),
						}
					: {
							_tag: "CreateDocument",
							kind: EXTERNAL_INBOX_DOC_KIND,
							definitionVersion: 1,
							scopeKind: "conversation",
							ownerId: conversationId,
							isFamily: false,
							historyMode: "latest",
							forkMode: "initial",
							initialPayloadJson: JSON.stringify(nextInbox),
						},
			);
		} else if (
			triggerSubmissionId > 0 &&
			snapshot.inbox.items.some((item) => item.submissionId === triggerSubmissionId)
		) {
			const remainingInbox: ExternalInboxDocState = {
				items: snapshot.inbox.items.filter((item) => item.submissionId !== triggerSubmissionId),
			};
			ops.push(
				snapshot.inboxDoc
					? {
							_tag: "WriteDocRevision",
							documentId: snapshot.inboxDoc.id,
							definitionVersion: 1,
							revKind: "base",
							payloadJson: JSON.stringify(remainingInbox),
						}
					: {
							_tag: "CreateDocument",
							kind: EXTERNAL_INBOX_DOC_KIND,
							definitionVersion: 1,
							scopeKind: "conversation",
							ownerId: conversationId,
							isFamily: false,
							historyMode: "latest",
							forkMode: "initial",
							initialPayloadJson: JSON.stringify(remainingInbox),
						},
			);
		}

		const keptIdSet = new Set(keptItems.map((item) => item.submissionId));
		const withdrawIdSet = new Set(withdrawSubmissionIds);
		const settleIds: number[] = [];
		for (const sub of snapshot.openSubs) {
			if (keptIdSet.has(sub.id)) continue;
			if (
				sub.status === "placed" ||
				sub.id === triggerSubmissionId ||
				withdrawIdSet.has(sub.id) ||
				(options?.forceWithdrawAll === true && sub.status === "queued")
			) {
				settleIds.push(sub.id);
			}
		}
		for (const id of withdrawSubmissionIds) {
			if (!settleIds.includes(id)) settleIds.push(id);
		}

		if (settleIds.length > 0) {
			const nextSubStatus: Exclude<SubmissionStatus, "queued"> =
				outcome === "answered" ? "settled" : "aborted";
			ops.push({
				_tag: "SettleSubmissions",
				submissionIds: settleIds,
				status: nextSubStatus,
				...(options?.answerEntryId !== undefined
					? { settledAnswerEntryId: options.answerEntryId }
					: {}),
				outcomeJson: JSON.stringify({
					outcome,
					...(options?.detail ? { detail: options.detail } : {}),
				}),
				settledMs: now,
			});
		}

		if (snapshot.session.activeProcess !== undefined) {
			const { activeProcess: _dropped, ...restSession } = snapshot.session;
			ops.push(
				snapshot.sessionDoc
					? {
							_tag: "WriteDocRevision",
							documentId: snapshot.sessionDoc.id,
							definitionVersion: 1,
							revKind: "base",
							payloadJson: JSON.stringify(restSession),
						}
					: {
							_tag: "CreateDocument",
							kind: HARNESS_SESSION_DOC_KIND,
							definitionVersion: 1,
							scopeKind: "conversation",
							ownerId: conversationId,
							isFamily: false,
							historyMode: "latest",
							forkMode: "initial",
							initialPayloadJson: JSON.stringify(restSession),
						},
			);
		}

		if (options?.emitRunEndEntry !== false && !snapshot.hasRunEndNotice) {
			ops.push({
				_tag: "AppendEntry",
				conversationId,
				kind: "notice",
				byTaskId: taskId,
				createdMs: now,
				payloadJson: JSON.stringify({
					kind: "hudson.run_end",
					outcome,
					turns: options?.turns ?? 0,
					...(options?.answerEntryId !== undefined ? { answerEntryId: options.answerEntryId } : {}),
					...(options?.checkpointId ? { checkpointId: options.checkpointId } : {}),
					...(options?.detail ? { detail: options.detail } : {}),
					endedAt: now,
				}),
			});
		}

		if (ops.length > 0) {
			yield* journal
				.commitBatch(ops, () => undefined)
				.pipe(Effect.mapError(mapJournalError("Failed committing external run end")));
		}
	});
}

export function extractEntryRecoveryText(entry: ThreadEntryRow): string {
	try {
		const parsed: unknown = JSON.parse(entry.payload_json);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
		const record = parsed as Record<string, unknown>;
		if (typeof record.text === "string" && record.text.length > 0) return record.text;
		if (Array.isArray(record.model) && record.model.length > 0) {
			const first = record.model[0] as Record<string, unknown> | undefined;
			if (typeof first?.content === "string") return first.content;
			if (Array.isArray(first?.content)) {
				return first.content
					.filter(
						(part): part is { readonly type: "text"; readonly text: string } =>
							Boolean(part) &&
							typeof part === "object" &&
							(part as Record<string, unknown>).type === "text" &&
							typeof (part as Record<string, unknown>).text === "string",
					)
					.map((part) => part.text)
					.join("\n");
			}
		}
		return "";
	} catch {
		return "";
	}
}

export function reconstructInboxItemFromSubmission(sub: ThreadSubmissionRow): ExternalInboxItem {
	let text = "";
	let whenBusy: "steer" | "follow_up" = "follow_up";
	let onAbort: "keep" | "withdraw" = "withdraw";
	let humanVerified = false;
	let mission: string | undefined;
	try {
		const parsed = JSON.parse(sub.payload_json) as Record<string, unknown>;
		if (typeof parsed.text === "string") text = parsed.text;
		if (parsed.whenBusy === "steer" || parsed.whenBusy === "follow_up") {
			whenBusy = parsed.whenBusy;
		}
		if (parsed.onAbort === "keep" || parsed.onAbort === "withdraw") {
			onAbort = parsed.onAbort;
		}
		if (parsed.humanVerified === true) {
			humanVerified = true;
		}
		if (typeof parsed.mission === "string") mission = parsed.mission;
	} catch {
		// invariant(02 §2.1): tolerate malformed submission payload JSON when rescuing queued external submissions.
	}
	return {
		submissionId: sub.id,
		requestId: sub.request_id,
		...(sub.placed_entry_id !== null ? { entryId: sub.placed_entry_id } : {}),
		kind: whenBusy === "steer" || sub.kind === "steer" ? "steer" : "input",
		whenBusy,
		onAbort,
		content: text,
		humanVerified,
		...(mission ? { mission } : {}),
		createdAt: sub.created_ms,
	};
}

export function recoverExternalRuns(
	journal: ThreadJournalService,
	options?: RecoverExternalRunsOptions,
): Effect.Effect<number, RunnerError> {
	return Effect.gen(function* () {
		const hasHandle = options?.hasActiveHandle ?? (() => false);
		const now = yield* Clock.currentTimeMillis;
		const snapshot = yield* journal
			.read((tx) => {
				const tasks = tx.listTasks();
				const openSubs = tx.all<ThreadSubmissionRow>(
					"SELECT * FROM thread_submissions WHERE status IN ('queued', 'placed') ORDER BY id ASC",
				);
				return { tasks, openSubs };
			})
			.pipe(Effect.mapError(mapJournalError("Failed listing tasks for recovery")));

		const externalTasks = snapshot.tasks.filter((t) => t.kind === EXTERNAL_RUN_TASK_KIND);
		const conversationIds = new Set<number>([
			...externalTasks.map((t) => t.conversation_id),
			...snapshot.openSubs.map((s) => s.conversation_id),
		]);
		let recovered = 0;

		for (const conversationId of conversationIds) {
			const session = yield* journal
				.read((tx) =>
					readConversationDoc<HarnessSessionDocState>(
						tx,
						conversationId,
						HARNESS_SESSION_DOC_KIND,
						{ hostId: "" },
					),
				)
				.pipe(Effect.mapError(mapJournalError("Failed reading harness session for recovery")));

			if (session.activeProcess && !hasHandle(conversationId)) {
				yield* terminateProcessGroup(session.activeProcess, {
					graceMs: 2_000,
					...(options?.expectedBootId ? { expectedBootId: options.expectedBootId } : {}),
					...(options?.probe ? { probe: options.probe } : {}),
				}).pipe(Effect.ignore);
			}

			const pendingHandoff = session.handoff?.state === "pending" && !hasHandle(conversationId);
			const staleProcess = session.activeProcess !== undefined && !hasHandle(conversationId);

			if (pendingHandoff || staleProcess) {
				const nextHandoff =
					pendingHandoff && session.handoff
						? yield* transitionHandoffState(session.handoff, "uncertain")
						: session.handoff;
				const { activeProcess: _dropped, ...restSession } = session;
				const updatedSession: HarnessSessionDocState = {
					...restSession,
					...(nextHandoff ? { handoff: nextHandoff } : {}),
					...(!staleProcess && session.activeProcess
						? { activeProcess: session.activeProcess }
						: {}),
				};
				const docOp = yield* journal
					.read((tx) =>
						buildUpsertDocumentOp(
							tx,
							conversationId,
							HARNESS_SESSION_DOC_KIND,
							"latest",
							"initial",
							updatedSession,
						),
					)
					.pipe(Effect.mapError(mapJournalError("Failed reading session doc for recovery")));
				yield* journal
					.commitBatch([docOp], () => undefined)
					.pipe(Effect.mapError(mapJournalError("Failed updating session doc during recovery")));
			}

			const convTasks = externalTasks.filter((t) => t.conversation_id === conversationId);
			for (const task of convTasks) {
				const isTerminal =
					task.status === "completed" || task.status === "failed" || task.status === "aborted";
				if (!isTerminal && !hasHandle(conversationId, task.id)) {
					yield* endExternalRun(journal, conversationId, task.id, "interrupted", {
						detail: "Recovered external harness run after runner restart",
						...(options?.emitRunEndEntry !== undefined
							? { emitRunEndEntry: options.emitRunEndEntry }
							: {}),
					});
					recovered += 1;
				}
			}

			if (!hasHandle(conversationId)) {
				const orphanRecovery = yield* journal
					.read((tx) => {
						const harnessDoc = readConversationDoc<HarnessDocState>(
							tx,
							conversationId,
							HARNESS_DOC_KIND,
							{ harness: "native" },
						);
						if (harnessDoc.harness === "native") return undefined;
						const stillActive = tx
							.listTasks({ conversationId })
							.some(
								(t) =>
									t.kind === EXTERNAL_RUN_TASK_KIND &&
									t.status !== "completed" &&
									t.status !== "failed" &&
									t.status !== "aborted",
							);
						if (stillActive) return undefined;
						const openForConv = listOpenSubmissions(tx, conversationId);
						const openById = new Map(openForConv.map((s) => [s.id, s]));
						const inbox = readConversationDoc<ExternalInboxDocState>(
							tx,
							conversationId,
							EXTERNAL_INBOX_DOC_KIND,
							{ items: [] },
						);
						const mergedItems: ExternalInboxItem[] = [];
						const existingIds = new Set<number>();
						for (const item of inbox.items) {
							const sub = openById.get(item.submissionId);
							if (sub) {
								mergedItems.push(item);
								existingIds.add(item.submissionId);
							}
						}
						for (const sub of openForConv) {
							if (sub.status !== "queued") continue;
							if (!existingIds.has(sub.id)) {
								mergedItems.push(reconstructInboxItemFromSubmission(sub));
								existingIds.add(sub.id);
							}
						}
						if (mergedItems.length === 0) return undefined;
						const firstItem = mergedItems[0];
						const firstSub = firstItem ? openById.get(firstItem.submissionId) : undefined;
						if (!firstItem || !firstSub) return undefined;
						return {
							inboxOp: buildUpsertDocumentOp(
								tx,
								conversationId,
								EXTERNAL_INBOX_DOC_KIND,
								"latest",
								"initial",
								{ items: mergedItems } satisfies ExternalInboxDocState,
							),
							firstSub,
							humanVerified: firstItem.humanVerified,
							mission: firstItem.mission,
						};
					})
					.pipe(Effect.mapError(mapJournalError("Failed checking orphaned queued submissions")));

				if (orphanRecovery?.firstSub) {
					yield* journal
						.commitBatch(
							[
								orphanRecovery.inboxOp,
								{
									_tag: "UpsertTask",
									conversationId,
									kind: EXTERNAL_RUN_TASK_KIND,
									definitionVersion: 1,
									status: "queued",
									phase: "prepare",
									background: false,
									inputJson: JSON.stringify({
										conversationId,
										triggerEntryId: orphanRecovery.firstSub.placed_entry_id ?? 0,
										triggerSubmissionId: orphanRecovery.firstSub.id,
										humanVerified: orphanRecovery.humanVerified,
										...(orphanRecovery.mission ? { mission: orphanRecovery.mission } : {}),
									}),
									checkpointJson: JSON.stringify({ phase: "prepare", turns: 0 }),
									createdMs: now,
									updatedMs: now,
								},
							],
							() => undefined,
						)
						.pipe(
							Effect.mapError(mapJournalError("Failed re-queuing orphaned external submission")),
						);
					recovered += 1;
				}
			}
		}

		return recovered;
	});
}

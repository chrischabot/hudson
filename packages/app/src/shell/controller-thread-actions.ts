import { computeDraftConflictSignature, makeSyntheticThreadKey } from "@hudson/client";
import type { ComposerWhenBusy } from "@hudson/elements";
import type { SspMethodName } from "@hudson/protocol/ssp";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import {
	buildContinuePacket,
	buildForkPacket,
	buildInterruptPacket,
	buildRegeneratePacket,
	buildRewindPacket,
	type DurableIntentCommitResult,
} from "@hudson/ui-logic";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import type { ThreadActionKind, ThreadViewData, TranscriptRowAction } from "../workspace-views.ts";
import type { ShellControllerRuntime } from "./controller-context.ts";
import { createThreadManage, MANAGE_ACTIONS } from "./controller-thread-manage.ts";
import {
	buildStrictThreadSubmitPayload,
	createUniqueToken,
	decodeStrictSspParams,
	extractRowEntryId,
	normalizeSspDigestId,
	normalizeSspUlidId,
	normalizeThreadCreatePayload,
	resolveThreadTargetEntryId,
	resolveTurnOpenerEntryId,
} from "./ssp-helpers.ts";
import { createThreadViewData, whenBusyFor } from "./workspace-defaults.ts";

export function createControllerThreadActions(runtime: ShellControllerRuntime) {
	const {
		scope,
		options,
		persistence,
		outbox,
		receipts,
		toaster,
		state,
		internalProjections,
		threadRuns,
		notify,
		nextIntentId,
		fetchThreadPage,
		flushOutbox,
		saveComposerDraft,
	} = runtime;
	const manage = createThreadManage(runtime);
	const submitLock = Semaphore.makeUnsafe(1);

	const submitComposer = (threadId: string, whenBusy: ComposerWhenBusy) =>
		Effect.gen(function* () {
			const thread = state.workspace.threads[threadId];
			const text = (thread?.composerDraft ?? "").trim();
			const attachments = (thread?.composerAttachments ?? []).filter((att) => att.state === "done");
			if (
				(text.length === 0 && attachments.length === 0) ||
				(thread?.composerAttachments ?? []).some((att) => att.state !== "done")
			) {
				return null;
			}
			const hostId = normalizeSspDigestId(
				"host_",
				thread?.hostId ?? state.workspace.settings.hostId,
			);
			if (threadId === "_new_") {
				const localId = `local_${createUniqueToken()}`;
				const existingDraft = yield* persistence.getDraft(scope, "_new_");
				const draftRev = Math.max(existingDraft?.revision ?? 0, state.actionSeq) + 1;
				state.actionSeq = draftRev;
				const conflictSig = computeDraftConflictSignature({
					revision: draftRev,
					text,
					attachments: [],
				});
				yield* persistence.putDraft({
					accountId: scope.accountId,
					principalId: scope.principalId,
					threadKey: "_new_",
					text,
					revision: draftRev,
					departureGeneration: 0,
					attachmentsJson: "[]",
					reviewCommentsJson: "[]",
					conflictSignature: conflictSig,
					updatedAt: state.workspace.nowMs,
				});
				const createPayload = yield* normalizeThreadCreatePayload({ title: text.slice(0, 80) });
				const dependentSubmitPayload = yield* buildStrictThreadSubmitPayload({
					threadId: localId,
					text,
					whenBusy,
					attachments,
					speed: thread?.composerSpeed,
				});
				const { commit } = yield* persistence.withTransaction(
					Effect.gen(function* () {
						const first = yield* receipts.submitFirstThreadDraft({
							clientIntentId: nextIntentId("first-thread"),
							hostId,
							localId,
							draftThreadKey: "_new_",
							draftRevision: draftRev,
							expectedConflictSignature: conflictSig,
							payload: createPayload,
							foreground: {
								windowId: options.windowId ?? "win-1",
								routeHref: state.historySnap.current.parsed.pathname,
								draftRevision: draftRev,
							},
						});
						yield* receipts.submitDurableIntent({
							clientIntentId: nextIntentId("first-thread-submit"),
							hostId,
							threadId: null,
							localId,
							operationKind: "thread.message",
							targetKey: makeSyntheticThreadKey(null, localId),
							payload: dependentSubmitPayload,
						});
						return first;
					}),
				);
				const currentNew =
					state.workspace.threads._new_ ??
					createThreadViewData({
						threadId: "_new_",
						hostId,
						title: "Start a new thread",
						rows: [],
						composerWhenBusy: whenBusyFor(state.workspace.settings),
					});
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						_new_: {
							...currentNew,
							composerDraft: "",
							composerAttachments: [],
							composerSpeed: undefined,
							lastReceipt: commit.receipt,
							lastReceiptStatus: commit.receipt.status,
							lastActionError: undefined,
						},
					},
				};
				notify();
				yield* flushOutbox;
				return commit;
			}
			const confirmedObjective = options.confirmObjective?.(threadId, text);
			if (confirmedObjective === null) return null;
			const sent = state.workspace.threads[threadId];
			if (sent !== undefined) {
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						[threadId]: {
							...sent,
							composerDraft: "",
							composerAttachments: [],
							composerSpeed: undefined,
						},
					},
				};
				notify();
			}
			const restoreDraft = Effect.sync(() => {
				const cur = state.workspace.threads[threadId];
				if (cur === undefined) return;
				const typed = cur.composerDraft.trim();
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						[threadId]: {
							...cur,
							composerDraft: typed ? `${text}\n${cur.composerDraft}` : text,
							composerAttachments: [...attachments, ...cur.composerAttachments],
						},
					},
				};
				notify();
			});
			const decision = options.captureDecision?.(threadId, text);
			const attempt = decision && options.onDecisionSave ? mintUuidv7Sync() : undefined;
			if (attempt) options.onDecisionSave?.(attempt, undefined);
			const commit = yield* buildStrictThreadSubmitPayload({
				threadId,
				text,
				whenBusy,
				attachments,
				speed: thread?.composerSpeed,
			}).pipe(
				Effect.flatMap((strictPayload) =>
					receipts.submitDurableIntent({
						...(attempt ? { requestIdOverride: attempt } : {}),
						clientIntentId: nextIntentId(`thread-submit-${threadId}`),
						hostId,
						threadId,
						operationKind: decision ? "interaction.answer" : "thread.message",
						targetKey: decision ? threadId : `thread.submit:${threadId}`,
						payload: {
							...strictPayload,
							...(decision ? { decision } : {}),
							...(confirmedObjective ? { confirmedObjective } : {}),
						},
					}),
				),
				submitLock.withPermit,
				Effect.tapCause(() =>
					Effect.andThen(
						Effect.sync(() => {
							if (attempt) options.onDecisionSave?.(attempt, null);
						}),
						restoreDraft,
					),
				),
			);
			if (attempt) options.onDecisionSave?.(attempt, commit.requestId);
			const wasRunning = state.workspace.threads[threadId]?.running === true;
			const queuedItem =
				!decision && wasRunning
					? {
							requestId: commit.requestId,
							mode: whenBusy,
							text,
							attachments: [...attachments],
							author: { kind: "owner" as const, deviceId: options.windowId ?? "local" },
							status: "queued" as const,
							at: state.workspace.nowMs,
						}
					: undefined;
			if (state.workspace.threads[threadId] !== undefined) {
				const cur = state.workspace.threads[threadId];
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						[threadId]: {
							...cur,
							...(queuedItem !== undefined
								? {
										composerQueuedInputs: [
											...cur.composerQueuedInputs.filter(
												(item) => item.requestId !== queuedItem.requestId,
											),
											queuedItem,
										],
									}
								: {}),
							lastReceipt: commit.receipt,
							lastReceiptStatus: commit.receipt.status,
							lastActionError: undefined,
						},
					},
				};
				notify();
				yield* runtime.refreshUiReceipts();
			}
			yield* saveComposerDraft(threadId, state.workspace.threads[threadId]?.composerDraft ?? "");
			yield* flushOutbox;
			if (
				!decision &&
				queuedItem === undefined &&
				state.workspace.threads[threadId] !== undefined
			) {
				const stillQueued = (yield* outbox
					.listPending()
					.pipe(Effect.catch(() => Effect.succeed([])))).some(
					(rec) => rec.requestId === commit.requestId && rec.status === "queued",
				);
				if (stillQueued) {
					const cur = state.workspace.threads[threadId];
					state.workspace = {
						...state.workspace,
						threads: {
							...state.workspace.threads,
							[threadId]: {
								...cur,
								composerQueuedInputs: [
									...cur.composerQueuedInputs.filter((item) => item.requestId !== commit.requestId),
									{
										requestId: commit.requestId,
										mode: whenBusy,
										text,
										attachments: [...attachments],
										author: { kind: "owner" as const, deviceId: options.windowId ?? "local" },
										status: "queued" as const,
										at: state.workspace.nowMs,
									},
								],
							},
						},
					};
					notify();
				}
			}
			return commit;
		});

	const pageThread = (threadId: string, direction: "earlier" | "later") =>
		Effect.gen(function* () {
			const projection = internalProjections.get(threadId);
			if (projection === undefined) return;
			const snap = projection.getSnapshotSync();
			const size = projection.windowSize;
			const start =
				direction === "earlier"
					? Math.max(1, snap.windowStartEntryId - size)
					: snap.windowEndEntryId + 1;
			const range = { startEntryId: start, endEntryId: start + size - 1 };
			const loaded = yield* Effect.exit(fetchThreadPage(snap.hostId, threadId, range));
			const thread = state.workspace.threads[threadId];
			if (Exit.isFailure(loaded)) {
				if (thread !== undefined) {
					state.workspace = {
						...state.workspace,
						threads: {
							...state.workspace.threads,
							[threadId]: {
								...thread,
								lastActionError: "The host could not load this part of the thread.",
							},
						},
					};
					notify();
				}
				return;
			}
			const next = yield* projection.setWindow(range.startEntryId, range.endEntryId);
			if (direction === "later" && !next.hasLater) yield* projection.setWindow(null, null);
		});

	const runThreadAction = (
		threadId: string,
		action: ThreadActionKind,
		actionOptions?: {
			readonly entryId?: number;
			readonly rowKey?: string;
			readonly confirmed?: boolean;
			readonly restoreFiles?: boolean;
			readonly continueFromHere?: true;
			readonly conversationId?: number;
		},
	): Effect.Effect<DurableIntentCommitResult | null, unknown> =>
		Effect.gen(function* () {
			if (MANAGE_ACTIONS.has(action)) {
				yield* manage.manageThread(threadId, action, actionOptions?.confirmed === true);
				return null;
			}
			const thread = state.workspace.threads[threadId];
			if (thread === undefined) return null;
			const setThread = (patch: Partial<ThreadViewData>) => {
				const current = state.workspace.threads[threadId];
				if (current === undefined) return;
				state.workspace = {
					...state.workspace,
					threads: { ...state.workspace.threads, [threadId]: { ...current, ...patch } },
				};
				notify();
			};
			const hostId = normalizeSspDigestId("host_", thread.hostId);
			const sspThreadId = normalizeSspUlidId("thr_", thread.threadId);
			const run = threadRuns.get(threadId) ?? { user: 0, end: 0, failedEnd: 0 };
			const room = state.workspace.project.roomBinding;
			const forkSource =
				room?.thread !== threadId
					? thread.title.trim() && !thread.title.startsWith("thr_")
						? thread.title
						: "Conversation"
					: room.scope.startsWith("acct_")
						? "Chief of staff"
						: state.workspace.project.projectName?.trim() || "Project room";
			const forkTitle = `${forkSource} (fork)`;
			const conversationId =
				actionOptions?.conversationId !== undefined &&
				Number.isSafeInteger(actionOptions.conversationId) &&
				actionOptions.conversationId > 0
					? actionOptions.conversationId
					: undefined;
			const entryId =
				actionOptions?.entryId ??
				(action === "fork"
					? resolveThreadTargetEntryId(thread, actionOptions?.rowKey)
					: resolveTurnOpenerEntryId(thread, actionOptions?.rowKey));
			if ((action === "regenerate" || action === "rewind") && actionOptions?.confirmed !== true) {
				setThread({
					pendingAction: {
						kind: action,
						entryId,
						...(actionOptions?.restoreFiles === true ? { restoreFiles: true } : {}),
						label:
							action === "rewind"
								? actionOptions?.restoreFiles === true
									? "Restore files and rewind to this checkpoint?"
									: "Rewind to before this message?"
								: "Replace this answer with a new one?",
					},
				});
				return null;
			}
			const packet: Effect.Effect<
				{ readonly method: SspMethodName; readonly params: unknown },
				unknown
			> =
				action === "regenerate"
					? buildRegeneratePacket({
							hostId,
							threadId: sspThreadId,
							...(conversationId !== undefined ? { conversationId } : {}),
							targetOpenerEntryId: entryId,
							turnOpenedByInput: true,
							turnSettled: !thread.running,
							threadRunning: thread.running,
							activeBranchReady: true,
						})
					: action === "rewind"
						? buildRewindPacket({
								hostId,
								threadId: sspThreadId,
								...(conversationId !== undefined ? { conversationId } : {}),
								entryId,
								checkpointMode: actionOptions?.restoreFiles
									? "workspace_and_conversation"
									: "conversation_only",
								...(actionOptions?.continueFromHere === true
									? { continueFromHere: true as const }
									: {}),
								expectedHistoryGeneration: thread.historyGeneration,
								threadRunning: thread.running,
							})
						: action === "fork"
							? buildForkPacket({
									hostId,
									threadId: sspThreadId,
									entryId,
									title: forkTitle,
									workspace: "shared",
								})
							: action === "interrupt"
								? buildInterruptPacket({
										hostId,
										threadId: sspThreadId,
										runId: run.user,
										queuePolicy: "keep",
									})
								: buildContinuePacket({
										hostId,
										threadId: sspThreadId,
										lastFailedRunId: String(run.failedEnd || run.end),
										stopReason: "recoverable_failure",
										threadRunning: thread.running,
										isNewestRun: true,
									});
			const builtExit = yield* Effect.exit(
				packet.pipe(
					Effect.flatMap((pkt) =>
						Effect.map(decodeStrictSspParams(pkt.method, pkt.params), (params) => ({
							method: pkt.method,
							params,
						})),
					),
				),
			);
			if (Exit.isFailure(builtExit)) {
				const error = Cause.squash(builtExit.cause);
				setThread({
					pendingAction: undefined,
					lastActionError: error instanceof Error ? error.message : String(error),
				});
				return null;
			}
			const built = builtExit.value;
			const commit = yield* receipts.submitDurableIntent({
				clientIntentId: nextIntentId(`thread-action-${action}-${threadId}`),
				hostId,
				threadId,
				operationKind: action === "interrupt" ? "thread.interrupt" : "mutation",
				targetKey: `${built.method}:${threadId}`,
				payload: built.params,
			});
			setThread({
				pendingAction: undefined,
				lastReceipt: commit.receipt,
				lastReceiptStatus: commit.receipt.status,
				lastActionError: undefined,
			});
			yield* flushOutbox;
			const settledReceipt = yield* persistence.getUiReceipt(
				scope,
				commit.receipt.operationKind,
				commit.receipt.targetKey,
				commit.requestId,
			);
			if (settledReceipt !== null) {
				let detail: Record<string, unknown> = {};
				if (settledReceipt.detailJson) {
					try {
						const parsed = JSON.parse(settledReceipt.detailJson) as unknown;
						if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
							detail = parsed as Record<string, unknown>;
						}
					} catch {}
				}
				if (settledReceipt.status === "rejected") {
					setThread({
						lastReceipt: settledReceipt,
						lastReceiptStatus: settledReceipt.status,
						lastActionError:
							typeof detail.reason === "string" ? detail.reason : "Action was refused by host.",
					});
				} else if (settledReceipt.status === "applied") {
					setThread({
						lastReceipt: settledReceipt,
						lastReceiptStatus: settledReceipt.status,
						lastActionError: undefined,
						...(typeof detail.conversationId === "number"
							? { conversationId: String(detail.conversationId) }
							: {}),
					});
					const ctrl = runtime.getController();
					if (
						(action === "rewind" && actionOptions?.continueFromHere !== true) ||
						action === "regenerate"
					) {
						const projection = internalProjections.get(threadId);
						const headEntryId = Math.max(0, entryId - 1);
						if (projection !== undefined) {
							const nextSnap = yield* projection.rewindTo(headEntryId);
							runtime.applyReconciledThreadRows(threadId, nextSnap.rows, {
								conversationId:
									typeof detail.conversationId === "number"
										? String(detail.conversationId)
										: nextSnap.conversationId,
								historyGeneration: nextSnap.historyGeneration,
							});
							let lastUser = 0;
							for (const row of nextSnap.rows) {
								if (row.kind === "user" && row.entryId !== undefined && row.entryId > lastUser) {
									lastUser = row.entryId;
								}
							}
							threadRuns.set(threadId, { user: lastUser, end: lastUser, failedEnd: 0 });
						}
						if (action === "rewind" && typeof detail.text === "string" && detail.text.length > 0) {
							const latest = state.workspace.threads[threadId];
							if (latest !== undefined && latest.composerDraft.length === 0) {
								setThread({ composerDraft: detail.text });
							}
						}
						if (action === "regenerate") {
							const reloaded = yield* Effect.exit(
								fetchThreadPage(hostId, threadId, { startEntryId: 1, endEntryId: 200 }),
							);
							if (Exit.isSuccess(reloaded) && reloaded.value.length > 0) {
								yield* ctrl.ingestThreadEntries(threadId, reloaded.value);
							}
						}
					} else if (
						action === "fork" &&
						typeof detail.thread === "string" &&
						detail.thread.length > 0
					) {
						const forkedId = detail.thread;
						if (state.workspace.threads[forkedId] === undefined) {
							state.workspace = {
								...state.workspace,
								threads: {
									...state.workspace.threads,
									[forkedId]: createThreadViewData({
										threadId: forkedId,
										hostId: thread.hostId,
										title: forkTitle,
										rows: [],
										composerWhenBusy: whenBusyFor(state.workspace.settings),
									}),
								},
							};
							notify();
						}
						const forkedEntries = yield* Effect.exit(
							fetchThreadPage(hostId, forkedId, { startEntryId: 1, endEntryId: 200 }),
						);
						if (Exit.isSuccess(forkedEntries) && forkedEntries.value.length > 0) {
							yield* ctrl.ingestThreadEntries(forkedId, forkedEntries.value);
						}
						yield* ctrl.navigate(`/t/${forkedId}`);
					}
				}
			}
			return commit;
		});

	const confirmThreadAction = (threadId: string, confirmed: boolean) =>
		Effect.gen(function* () {
			const thread = state.workspace.threads[threadId];
			const pending = thread?.pendingAction;
			if (thread === undefined || pending === undefined) return null;
			if (!confirmed) {
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						[threadId]: { ...thread, pendingAction: undefined },
					},
				};
				notify();
				return null;
			}
			return yield* runThreadAction(threadId, pending.kind, {
				entryId: pending.entryId,
				confirmed: true,
				...(pending.restoreFiles === true ? { restoreFiles: true } : {}),
			});
		});

	const handleTranscriptAction = (threadId: string, action: TranscriptRowAction) =>
		Effect.gen(function* () {
			const thread = state.workspace.threads[threadId];
			if (thread === undefined) return;
			const ctrl = runtime.getController();
			switch (action.kind) {
				case "copy": {
					yield* Effect.tryPromise(() =>
						globalThis.navigator?.clipboard
							? globalThis.navigator.clipboard.writeText(action.text)
							: Promise.resolve(),
					).pipe(Effect.ignore);
					yield* toaster.add({
						id: `copy:${action.rowKey}:${++state.actionSeq}`,
						title: "Copied answer",
						type: "default",
						timeout: 2500,
						priority: "low",
					});
					return;
				}
				case "copy-code": {
					const copied = yield* Effect.tryPromise(() =>
						globalThis.navigator?.clipboard
							? globalThis.navigator.clipboard.writeText(action.code)
							: Promise.reject(new Error("Clipboard unavailable")),
					).pipe(
						Effect.as(true),
						Effect.orElseSucceed(() => false),
					);
					yield* toaster.add({
						id: `copy-code:${++state.actionSeq}`,
						title: copied ? "Copied code" : "Couldn't copy code",
						...(copied ? {} : { description: "The browser blocked clipboard access." }),
						type: copied ? "default" : "error",
						timeout: 2500,
						priority: "low",
					});
					return;
				}
				case "regenerate":
				case "fork":
				case "rewind":
				case "continue":
					yield* runThreadAction(threadId, action.kind, { rowKey: action.rowKey });
					return;
				case "retry": {
					const row = thread.rows.find((item) => item.key === action.rowKey);
					if (row?.kind !== "user" || row.text.trim().length === 0) return;
					ctrl.updateWorkspace((prev) => {
						const current = prev.threads[threadId];
						if (current === undefined) return prev;
						return {
							...prev,
							threads: { ...prev.threads, [threadId]: { ...current, composerDraft: row.text } },
						};
					});
					yield* submitComposer(threadId, "steer");
					return;
				}
				case "branch": {
					const entryId = resolveTurnOpenerEntryId(thread, action.rowKey);
					yield* runThreadAction(threadId, "rewind", {
						entryId,
						confirmed: true,
						continueFromHere: true,
					});
					return;
				}
				case "load-gap":
					yield* pageThread(threadId, "earlier");
					return;
				case "restore": {
					const idx = thread.rows.findIndex(
						(item) => item.kind === "notice" && item.checkpointId === action.checkpointId,
					);
					if (idx < 0) return;
					let entryId: number | undefined;
					for (let i = idx; i >= 0; i -= 1) {
						const candidate = thread.rows[i];
						if (candidate?.kind === "user" && candidate.entryId !== undefined) {
							entryId = candidate.entryId;
							break;
						}
					}
					if (entryId === undefined) {
						const row = thread.rows[idx];
						entryId = row !== undefined ? extractRowEntryId(row) : undefined;
					}
					if (entryId === undefined) return;
					yield* runThreadAction(threadId, "rewind", {
						entryId,
						restoreFiles: true,
					});
					return;
				}
				case "suggested-reply": {
					if (action.reply.trim().length === 0) return;
					ctrl.updateWorkspace((prev) => {
						const current = prev.threads[threadId];
						if (current === undefined) return prev;
						return {
							...prev,
							threads: {
								...prev.threads,
								[threadId]: { ...current, composerDraft: action.reply },
							},
						};
					});
					yield* submitComposer(threadId, "steer");
					return;
				}
			}
		});

	const archiveThreads = (threadIds: readonly string[], archive: boolean) =>
		Effect.gen(function* () {
			const ids = threadIds.length > 0 || archive ? threadIds : state.lastArchived;
			if (archive) state.lastArchived = [...threadIds];
			const method = archive ? "thread.archive" : "thread.unarchive";
			for (const threadId of ids) {
				const summary = state.workspace.directory.threads.get(threadId);
				const hostId = normalizeSspDigestId(
					"host_",
					summary?.hostId ?? state.workspace.settings.hostId,
				);
				const params = yield* decodeStrictSspParams(method, {
					threadId: normalizeSspUlidId("thr_", threadId),
				});
				yield* receipts.submitDurableIntent({
					clientIntentId: nextIntentId(`${method}-${threadId}`),
					hostId,
					threadId,
					operationKind: "mutation",
					targetKey: `${method}:${threadId}`,
					payload: params,
				});
			}
			state.workspace = {
				...state.workspace,
				directory: {
					...state.workspace.directory,
					threads: new Map(
						[...state.workspace.directory.threads].map(([id, summary]) => [
							id,
							ids.includes(id) ? { ...summary, lifecycle: archive ? "archived" : "live" } : summary,
						]),
					),
				},
				selectedThreadIds: archive ? new Set() : state.workspace.selectedThreadIds,
				undoAvailable: archive && ids.length > 0,
			};
			notify();
			yield* flushOutbox;
		});

	return {
		submitComposer,
		pageThread,
		renameThread: manage.renameThread,
		answerThreadApproval: manage.answerApproval,
		runThreadAction,
		confirmThreadAction,
		handleTranscriptAction,
		archiveThreads,
	};
}

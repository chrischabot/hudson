import { computeDraftConflictSignature, makeSyntheticThreadKey } from "@hudson/client";
import type { ComposerWhenBusy } from "@hudson/elements";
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
	const ensureThread = (id: string, hostId: string, title: string) => {
		if (state.workspace.threads[id] !== undefined) return;
		state.workspace = {
			...state.workspace,
			threads: {
				...state.workspace.threads,
				[id]: createThreadViewData({
					threadId: id,
					hostId,
					title,
					rows: [],
					composerWhenBusy: whenBusyFor(state.workspace.settings),
				}),
			},
		};
		notify();
	};
	const patchThread = (id: string, fn: (t: ThreadViewData) => ThreadViewData) => {
		const cur = state.workspace.threads[id];
		if (!cur) return;
		state.workspace = {
			...state.workspace,
			threads: { ...state.workspace.threads, [id]: fn(cur) },
		};
		notify();
	};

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
				const foregroundToken = {
					windowId: options.windowId ?? "win-1",
					routeHref: state.historySnap.current.parsed.pathname,
					draftRevision: draftRev,
				};
				yield* receipts.setForeground(foregroundToken);
				const { commit, tracked } = yield* persistence.withTransaction(
					Effect.gen(function* () {
						const first = yield* receipts.submitFirstThreadDraft({
							clientIntentId: nextIntentId("first-thread"),
							hostId,
							localId,
							draftThreadKey: "_new_",
							draftRevision: draftRev,
							expectedConflictSignature: conflictSig,
							payload: createPayload,
							foreground: foregroundToken,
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
				ensureThread("_new_", hostId, "Start a new thread");
				patchThread("_new_", (cur) => ({
					...cur,
					composerDraft: "",
					composerAttachments: [],
					composerSpeed: undefined,
					lastReceipt: commit.receipt,
					lastReceiptStatus: commit.receipt.status,
					lastActionError: undefined,
				}));
				yield* flushOutbox;
				const outcome = yield* runtime
					.getController()
					.resolveFirstThreadOutcome(tracked, commit.requestId, commit.receipt.targetKey);
				if (outcome?.action === "navigate")
					ensureThread(outcome.createdId, hostId, text.slice(0, 80));
				return commit;
			}
			const confirmedObjective = options.confirmObjective?.(threadId, text);
			if (confirmedObjective === null) return null;
			patchThread(threadId, (t) => ({
				...t,
				composerDraft: "",
				composerAttachments: [],
				composerSpeed: undefined,
			}));
			const restoreDraft = Effect.sync(() =>
				patchThread(threadId, (cur) => ({
					...cur,
					composerDraft: cur.composerDraft.trim() ? `${text}\n${cur.composerDraft}` : text,
					composerAttachments: [...attachments, ...cur.composerAttachments],
				})),
			);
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
			const makeQueuedItem = () => ({
				requestId: commit.requestId,
				mode: whenBusy,
				text,
				attachments: [...attachments],
				author: { kind: "owner" as const, deviceId: options.windowId ?? "local" },
				status: "queued" as const,
				at: state.workspace.nowMs,
			});
			const appendQueued = (cur: ThreadViewData, q: ReturnType<typeof makeQueuedItem>) => [
				...cur.composerQueuedInputs.filter((item) => item.requestId !== q.requestId),
				q,
			];
			const wasRunning = state.workspace.threads[threadId]?.running === true;
			const queuedItem = !decision && wasRunning ? makeQueuedItem() : undefined;
			if (state.workspace.threads[threadId] !== undefined) {
				patchThread(threadId, (cur) => ({
					...cur,
					...(queuedItem !== undefined
						? { composerQueuedInputs: appendQueued(cur, queuedItem) }
						: {}),
					lastReceipt: commit.receipt,
					lastReceiptStatus: commit.receipt.status,
					lastActionError: undefined,
				}));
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
					patchThread(threadId, (cur) => ({
						...cur,
						composerQueuedInputs: appendQueued(cur, makeQueuedItem()),
					}));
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
			if (Exit.isFailure(loaded)) {
				patchThread(threadId, (t) => ({
					...t,
					lastActionError: "The host could not load this part of the thread.",
				}));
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
			const setThread = (patch: Partial<ThreadViewData>) =>
				patchThread(threadId, (current) => ({ ...current, ...patch }));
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
			const basePkt = {
				hostId,
				threadId: sspThreadId,
				...(conversationId !== undefined ? { conversationId } : {}),
			};
			const pktEff: Effect.Effect<
				{
					readonly method: Parameters<typeof decodeStrictSspParams>[0];
					readonly params: unknown;
				},
				unknown,
				never
			> =
				action === "regenerate"
					? buildRegeneratePacket({
							...basePkt,
							targetOpenerEntryId: entryId,
							turnOpenedByInput: true,
							turnSettled: !thread.running,
							threadRunning: thread.running,
							activeBranchReady: true,
						})
					: action === "rewind"
						? buildRewindPacket({
								...basePkt,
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
									...basePkt,
									entryId,
									title: forkTitle,
									workspace: "shared",
								})
							: action === "interrupt"
								? buildInterruptPacket({
										...basePkt,
										runId: run.user,
										queuePolicy: "keep",
									})
								: buildContinuePacket({
										...basePkt,
										lastFailedRunId: String(run.failedEnd || run.end),
										stopReason: "recoverable_failure",
										threadRunning: thread.running,
										isNewestRun: true,
									});
			const builtExit = yield* Effect.exit(
				Effect.flatMap(pktEff, (pkt) =>
					Effect.map(decodeStrictSspParams(pkt.method, pkt.params), (params) => ({
						method: pkt.method,
						params,
					})),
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
			const setReceipt = (
				r: typeof commit.receipt,
				lastActionError: string | undefined,
				extra?: Partial<ThreadViewData>,
			) =>
				setThread({
					lastReceipt: r,
					lastReceiptStatus: r.status,
					lastActionError,
					...extra,
				});
			setReceipt(commit.receipt, undefined, { pendingAction: undefined });
			yield* flushOutbox;
			const settledReceipt = yield* persistence.getUiReceipt(
				scope,
				commit.receipt.operationKind,
				commit.receipt.targetKey,
				commit.requestId,
			);
			if (settledReceipt !== null) {
				let detail: Record<string, unknown> = {};
				try {
					const parsed = settledReceipt.detailJson
						? (JSON.parse(settledReceipt.detailJson) as unknown)
						: null;
					if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
						detail = parsed as Record<string, unknown>;
					}
				} catch {}
				if (settledReceipt.status === "rejected") {
					setReceipt(
						settledReceipt,
						typeof detail.reason === "string" ? detail.reason : "Action was refused by host.",
					);
				} else if (settledReceipt.status === "applied") {
					setReceipt(
						settledReceipt,
						undefined,
						typeof detail.conversationId === "number"
							? { conversationId: String(detail.conversationId) }
							: undefined,
					);
					const ctrl = runtime.getController();
					const reloadEntries = (targetId: string) =>
						Effect.gen(function* () {
							const entries = yield* Effect.exit(
								fetchThreadPage(hostId, targetId, { startEntryId: 1, endEntryId: 200 }),
							);
							if (Exit.isSuccess(entries) && entries.value.length > 0) {
								yield* ctrl.ingestThreadEntries(targetId, entries.value);
							}
						});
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
						if (
							action === "rewind" &&
							typeof detail.text === "string" &&
							detail.text.length > 0 &&
							state.workspace.threads[threadId]?.composerDraft.length === 0
						) {
							setThread({ composerDraft: detail.text });
						}
						if (action === "regenerate") yield* reloadEntries(threadId);
					} else if (
						action === "fork" &&
						typeof detail.thread === "string" &&
						detail.thread.length > 0
					) {
						const forkedId = detail.thread;
						ensureThread(forkedId, thread.hostId, forkTitle);
						yield* reloadEntries(forkedId);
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
				patchThread(threadId, (t) => ({ ...t, pendingAction: undefined }));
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
			switch (action.kind) {
				case "copy":
				case "copy-code": {
					const isCopy = action.kind === "copy";
					const copied = yield* Effect.tryPromise(
						() =>
							globalThis.navigator?.clipboard?.writeText(isCopy ? action.text : action.code) ??
							Promise.reject(),
					).pipe(
						Effect.as(true),
						Effect.orElseSucceed(() => isCopy),
					);
					yield* toaster.add({
						id: isCopy
							? `copy:${action.rowKey}:${++state.actionSeq}`
							: `copy-code:${++state.actionSeq}`,
						title: isCopy ? "Copied answer" : copied ? "Copied code" : "Couldn't copy code",
						...(!isCopy && !copied ? { description: "The browser blocked clipboard access." } : {}),
						type: isCopy || copied ? "default" : "error",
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
				case "retry":
				case "suggested-reply": {
					const draft =
						action.kind === "retry"
							? (() => {
									const row = thread.rows.find((item) => item.key === action.rowKey);
									return row?.kind === "user" ? row.text : "";
								})()
							: action.reply;
					if (draft.trim().length === 0) return;
					patchThread(threadId, (t) => ({ ...t, composerDraft: draft }));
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
					const userRow = thread.rows
						.slice(0, idx + 1)
						.findLast((c) => c.kind === "user" && c.entryId !== undefined);
					const row = thread.rows[idx];
					const entryId =
						userRow?.kind === "user" ? userRow.entryId : row ? extractRowEntryId(row) : undefined;
					if (entryId === undefined) return;
					yield* runThreadAction(threadId, "rewind", { entryId, restoreFiles: true });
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

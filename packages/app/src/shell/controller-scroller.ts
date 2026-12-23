import type { TranscriptEntry } from "@hudson/client";
import type { TranscriptRow } from "@hudson/shared/conversation";
import { createMessageScrollerController, widthBucketFor } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
	createLiveThreadProjection,
	type LiveThreadProjection,
	type LiveThreadProjectionSnapshot,
	reconcileTranscriptRows,
} from "../runtime.ts";
import { type ThreadViewData, threadScrollerRows } from "../workspace-views.ts";
import type { ShellControllerRuntime } from "./controller-context.ts";
import { isLiveThreadProjection } from "./layout-helpers.ts";
import type { ScrollerChange } from "./types.ts";
import { createThreadViewData, whenBusyFor } from "./workspace-defaults.ts";

function sameScrollerRenderWindow(
	a: ThreadViewData["scrollerSnapshot"],
	b: ThreadViewData["scrollerSnapshot"],
): boolean {
	if (
		a.mode !== b.mode ||
		a.beforeSpacerPx !== b.beforeSpacerPx ||
		a.afterSpacerPx !== b.afterSpacerPx ||
		a.renderedIndices.length !== b.renderedIndices.length ||
		a.gapSpacers.length !== b.gapSpacers.length
	) {
		return false;
	}
	for (let i = 0; i < a.renderedIndices.length; i += 1) {
		if (a.renderedIndices[i] !== b.renderedIndices[i]) return false;
	}
	for (let i = 0; i < a.gapSpacers.length; i += 1) {
		const ga = a.gapSpacers[i];
		const gb = b.gapSpacers[i];
		if (
			ga === undefined ||
			gb === undefined ||
			ga.afterRowIndex !== gb.afterRowIndex ||
			ga.beforeRowIndex !== gb.beforeRowIndex ||
			ga.heightPx !== gb.heightPx
		) {
			return false;
		}
	}
	return true;
}

function isJumpToLatestVisible(snap: ThreadViewData["scrollerSnapshot"]): boolean {
	return (
		snap.anchorMode !== "following-bottom" &&
		snap.totalHeightPx - snap.viewportHeightPx - snap.scrollTop > 48
	);
}

export function createControllerScroller(runtime: ShellControllerRuntime) {
	const {
		scope,
		controllerScope,
		state,
		internalProjections,
		threadRuns,
		notify,
		fetchThreadPage,
	} = runtime;

	const scrollers = new WeakMap<
		ThreadViewData["scrollerSnapshot"],
		ReturnType<typeof createMessageScrollerController>
	>();

	const scrollerFor = (thread: ThreadViewData) => {
		let scroller = scrollers.get(thread.scrollerSnapshot);
		if (!scroller) {
			scroller = createMessageScrollerController({
				mode: thread.scrollerSnapshot.mode,
				rows: threadScrollerRows(thread.rows),
				viewportHeightPx: thread.scrollerSnapshot.viewportHeightPx,
				containerWidthPx: thread.widthBucket,
				datasetGeneration: thread.historyGeneration,
				fontScale: thread.fontScale,
			});
			scrollers.set(thread.scrollerSnapshot, scroller);
		}
		return scroller;
	};

	const applyReconciledThreadRows = (
		threadId: string,
		nextRows: readonly TranscriptRow[],
		meta?: { readonly conversationId?: string; readonly historyGeneration?: number },
	) => {
		const existing = state.workspace.threads[threadId];
		if (existing === undefined) {
			const created = createThreadViewData({
				threadId,
				composerWhenBusy: whenBusyFor(state.workspace.settings),
				conversationId: meta?.conversationId ?? "conv_1",
				historyGeneration: meta?.historyGeneration ?? 1,
				title: `Thread ${threadId}`,
				rows: nextRows,
			});
			state.workspace = {
				...state.workspace,
				threads: {
					...state.workspace.threads,
					[threadId]: created,
				},
			};
			notify();
			return;
		}
		const { rows: reconciledRows, changedKeys } = reconcileTranscriptRows(existing.rows, nextRows);
		const keysChanged =
			existing.rows.length !== reconciledRows.length ||
			existing.rows.some((row, idx) => row.key !== reconciledRows[idx]?.key);
		const genChanged =
			meta?.historyGeneration !== undefined &&
			meta.historyGeneration !== existing.historyGeneration;
		if (changedKeys.length === 0 && !keysChanged && !genChanged) {
			return;
		}
		let collapsedToolGroups = existing.collapsedToolGroups;
		if (collapsedToolGroups !== undefined) {
			const previousGroups = new Set(
				existing.rows.flatMap((row) => (row.kind === "tool-group" ? [row.groupId] : [])),
			);
			const addedCollapsed = reconciledRows.flatMap((row) =>
				row.kind === "tool-group" && row.collapsed && !previousGroups.has(row.groupId)
					? [row.groupId]
					: [],
			);
			if (addedCollapsed.length > 0) {
				collapsedToolGroups = new Set([...collapsedToolGroups, ...addedCollapsed]);
			}
		}
		const scroller = scrollerFor(existing);
		const nextScrollerSnapshot =
			keysChanged || genChanged
				? scroller.setRows(threadScrollerRows(reconciledRows), {
						datasetGeneration: meta?.historyGeneration ?? existing.historyGeneration,
					})
				: existing.scrollerSnapshot;
		scrollers.set(nextScrollerSnapshot, scroller);
		state.workspace = {
			...state.workspace,
			threads: {
				...state.workspace.threads,
				[threadId]: {
					...existing,
					...(meta?.conversationId !== undefined ? { conversationId: meta.conversationId } : {}),
					...(meta?.historyGeneration !== undefined
						? { historyGeneration: meta.historyGeneration }
						: {}),
					rows: reconciledRows,
					...(collapsedToolGroups !== undefined ? { collapsedToolGroups } : {}),
					scrollerSnapshot: nextScrollerSnapshot,
				},
			},
		};
		notify();
	};

	const bindThreadProjection = (
		threadId: string,
		source: LiveThreadProjection | Stream.Stream<LiveThreadProjectionSnapshot>,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const stream = isLiveThreadProjection(source) ? source.changes : source;
			if (isLiveThreadProjection(source)) {
				internalProjections.set(threadId, source);
				const snap = source.getSnapshotSync();
				applyReconciledThreadRows(threadId, snap.rows, {
					conversationId: snap.conversationId,
					historyGeneration: snap.historyGeneration,
				});
				const unsub = source.subscribe((nextSnap) => {
					applyReconciledThreadRows(threadId, nextSnap.rows, {
						conversationId: nextSnap.conversationId,
						historyGeneration: nextSnap.historyGeneration,
					});
				});
				yield* Scope.addFinalizer(controllerScope, Effect.sync(unsub));
			}
			yield* Stream.runForEach(stream, (snap) =>
				Effect.sync(() => {
					applyReconciledThreadRows(threadId, snap.rows, {
						conversationId: snap.conversationId,
						historyGeneration: snap.historyGeneration,
					});
				}),
			).pipe(Effect.forkIn(controllerScope));
		});

	return {
		applyReconciledThreadRows,
		bindThreadProjection,
		updateScroller: (threadId: string, change: ScrollerChange) => {
			const thread = state.workspace.threads[threadId];
			if (!thread) return;
			const scroller = scrollerFor(thread);
			let snapshot = thread.scrollerSnapshot;
			let shouldNotify = true;
			switch (change.kind) {
				case "geometry": {
					if (change.width <= 0 || change.height <= 0) return;
					const resized =
						thread.widthBucket !== change.width || snapshot.viewportHeightPx !== change.height;
					let changed = false;
					for (const size of change.sizes) {
						const key = {
							datasetGeneration: thread.historyGeneration,
							rowKey: size.key,
							rowRevision: 0,
							containerWidthBucket: widthBucketFor(change.width),
							fontScale: thread.fontScale,
						};
						if (scroller.heightCache.get(key) !== size.height) {
							scroller.heightCache.set(key, size.height);
							changed = true;
						}
					}
					if (!changed && !resized) return;
					const prevSnapshot = snapshot;
					snapshot = scroller.resizeViewport(change.height, change.width, thread.fontScale);
					const onlyLiveTail = change.sizes.every((size) => size.key === "hudson:live-tail");
					if (
						!resized &&
						onlyLiveTail &&
						prevSnapshot.anchorMode === "following-bottom" &&
						snapshot.anchorMode === "following-bottom" &&
						sameScrollerRenderWindow(prevSnapshot, snapshot)
					) {
						shouldNotify = false;
					}
					break;
				}
				case "interrupt":
					if (!scroller.interruptByUserInput(change.input, change.key)) return;
					snapshot = scroller.snapshot();
					break;
				case "scroll": {
					if (snapshot.anchorMode === "following-bottom") return;
					const prevSnapshot = snapshot;
					snapshot = scroller.onUserScroll(change.top);
					if (
						prevSnapshot.anchorMode === snapshot.anchorMode &&
						prevSnapshot.automatedWritesHalted === snapshot.automatedWritesHalted &&
						isJumpToLatestVisible(prevSnapshot) === isJumpToLatestVisible(snapshot) &&
						sameScrollerRenderWindow(prevSnapshot, snapshot)
					) {
						shouldNotify = false;
					}
					break;
				}
				case "bottom":
					snapshot = scroller.resumeBottomFollow();
					break;
			}
			scrollers.set(snapshot, scroller);
			state.workspace = {
				...state.workspace,
				threads: {
					...state.workspace.threads,
					[threadId]: {
						...thread,
						widthBucket: change.kind === "geometry" ? change.width : thread.widthBucket,
						scrollerSnapshot: snapshot,
					},
				},
			};
			if (shouldNotify) notify();
		},
		invalidateSettledRow: (threadId: string, rowKey: string, nextRow: TranscriptRow) => {
			const thread = state.workspace.threads[threadId];
			if (thread === undefined) return;
			const idx = thread.rows.findIndex((r) => r.key === rowKey);
			if (idx < 0) return;
			const nextRows = [...thread.rows];
			nextRows[idx] = nextRow;
			state.workspace = {
				...state.workspace,
				threads: {
					...state.workspace.threads,
					[threadId]: {
						...thread,
						rows: nextRows,
					},
				},
			};
			notify();
		},
		reconcileThreadRows: (threadId: string, nextRows: readonly TranscriptRow[]) => {
			applyReconciledThreadRows(threadId, nextRows);
		},
		ingestThreadEntries: (
			threadId: string,
			entries: readonly TranscriptEntry[],
			options?: { readonly firstEntryId?: number | undefined },
		) =>
			Effect.gen(function* () {
				let projection = internalProjections.get(threadId);
				if (projection === undefined) {
					const existing = state.workspace.threads[threadId];
					const hostId = existing?.hostId ?? state.workspace.settings.hostId;
					projection = yield* createLiveThreadProjection({
						accountId: scope.accountId,
						hostId,
						threadId,
						conversationId: existing?.conversationId ?? "conv_1",
						historyGeneration: existing?.historyGeneration ?? 1,
						loadEntries: (range) =>
							fetchThreadPage(hostId, threadId, range).pipe(Effect.orElseSucceed(() => [])),
					});
					yield* bindThreadProjection(threadId, projection);
				}
				const run = threadRuns.get(threadId) ?? { user: 0, end: 0, failedEnd: 0 };
				const settled = entries.map((entry) => {
					if (entry.kind === "user") run.user = Math.max(run.user, entry.entryId);
					if (entry.kind !== "hudson.run_end") return entry;
					if (entry.entryId > run.end) {
						run.end = entry.entryId;
						run.failedEnd = entry.outcome === "failed" ? entry.entryId : 0;
					}
					return entry.openerEntryId === 0 ? { ...entry, openerEntryId: run.user } : entry;
				});
				threadRuns.set(threadId, run);
				const result = yield* projection.ingest(settled, options);
				applyReconciledThreadRows(threadId, result.snapshot.rows, {
					conversationId: result.snapshot.conversationId,
					historyGeneration: result.snapshot.historyGeneration,
				});
				const ingested = state.workspace.threads[threadId];
				if (ingested !== undefined && ingested.running !== run.user > run.end) {
					state.workspace = {
						...state.workspace,
						threads: {
							...state.workspace.threads,
							[threadId]: { ...ingested, running: run.user > run.end },
						},
					};
					notify();
				}
				return result.impactedKeys;
			}),
	};
}

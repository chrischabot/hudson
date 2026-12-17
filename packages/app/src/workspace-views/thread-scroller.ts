import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import { ConversationRowView } from "@hudson/elements";
import type { TranscriptRow } from "@hudson/shared/conversation";
import type { ScrollerRowDescriptor } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { RenderSettledRowLazyOptions, ScrollerGeometry } from "./types.ts";

const settledRowLazyOptionsCache = new WeakMap<
	TranscriptRow,
	RenderSettledRowLazyOptions<unknown>[]
>();

function sameSettledRowLazyOptions(
	a: RenderSettledRowLazyOptions<unknown>,
	b: RenderSettledRowLazyOptions<unknown>,
): boolean {
	return (
		a.wrapperKey === b.wrapperKey &&
		a.row === b.row &&
		a.selected === b.selected &&
		a.theme === b.theme &&
		a.widthBucket === b.widthBucket &&
		a.fontScale === b.fontScale &&
		a.collapsedToolGroups === b.collapsedToolGroups &&
		a.expandedToolOutputs === b.expandedToolOutputs &&
		a.highlightedBlocks === b.highlightedBlocks &&
		a.sandboxOrigin === b.sandboxOrigin &&
		a.htmlControllers === b.htmlControllers &&
		a.mcpAppControllers === b.mcpAppControllers &&
		a.callbacks === b.callbacks &&
		a.threadId === b.threadId &&
		a.toggleToolGroup === b.toggleToolGroup &&
		a.toggleToolOutput === b.toggleToolOutput &&
		a.instrumentation === b.instrumentation &&
		a.elements === b.elements &&
		a.bodySource === b.bodySource &&
		a.page === b.page &&
		a.rowAction === b.rowAction
	);
}

export function resolveSettledRowLazyOptions<Msg>(
	candidate: RenderSettledRowLazyOptions<Msg>,
): RenderSettledRowLazyOptions<Msg> {
	const cached = settledRowLazyOptionsCache.get(candidate.row);
	const candidateUnknown = candidate as RenderSettledRowLazyOptions<unknown>;
	if (cached !== undefined) {
		for (const entry of cached) {
			if (sameSettledRowLazyOptions(entry, candidateUnknown)) {
				return entry as RenderSettledRowLazyOptions<Msg>;
			}
		}
		if (cached.length >= 4) {
			cached.shift();
		}
		cached.push(candidateUnknown);
		return candidate;
	}
	settledRowLazyOptionsCache.set(candidate.row, [candidateUnknown]);
	return candidate;
}

export function renderSettledRowLazy<Msg>(
	h: Html.H<Msg>,
	options: RenderSettledRowLazyOptions<Msg>,
) {
	const {
		wrapperKey,
		row,
		selected,
		theme,
		widthBucket,
		fontScale,
		collapsedToolGroups,
		expandedToolOutputs,
		highlightedBlocks,
		sandboxOrigin,
		htmlControllers,
		mcpAppControllers,
		callbacks,
		threadId,
		toggleToolGroup,
		toggleToolOutput,
		instrumentation,
		elements,
		bodySource,
		page,
		rowAction,
	} = options;
	instrumentation?.recordRowView(row.key);
	return h.div
		.key(wrapperKey)
		.attrs({
			"data-slot": "settled-row-wrapper",
			"data-row-key": row.key,
			"data-selected": selected ? "true" : "false",
			"data-width-bucket": String(widthBucket),
			"data-font-scale": String(fontScale),
		})
		.children(
			ConversationRowView(h, {
				row,
				theme,
				collapsedToolGroups,
				expandedToolOutputs,
				highlightedBlocks,
				sandboxOrigin,
				htmlControllers,
				mcpAppControllers,
				bodySource,
				callbacks: {
					...(rowAction
						? {
								onCopyAnswer: (rowKey, text) => rowAction(threadId, { kind: "copy", rowKey, text }),
								onRegenerate: (rowKey) => rowAction(threadId, { kind: "regenerate", rowKey }),
								onFork: (rowKey) => rowAction(threadId, { kind: "fork", rowKey }),
								onRewind: (rowKey) => rowAction(threadId, { kind: "rewind", rowKey }),
								onContinue: (rowKey) => rowAction(threadId, { kind: "continue", rowKey }),
								onRetryUserRow: (rowKey) => rowAction(threadId, { kind: "retry", rowKey }),
								onSwitchBranch: (rowKey, index) =>
									rowAction(threadId, { kind: "branch", rowKey, index }),
								onLoadGap: (rowKey) => rowAction(threadId, { kind: "load-gap", rowKey }),
								onRestoreCheckpoint: (checkpointId) =>
									rowAction(threadId, { kind: "restore", checkpointId }),
								onSuggestedReply: (reply) =>
									rowAction(threadId, { kind: "suggested-reply", reply }),
								markdown: {
									onCopyCode: (code) => rowAction(threadId, { kind: "copy-code", code }),
								},
							}
						: {}),
					...callbacks,
					...(page
						? {
								onLoadEarlier: () => page(threadId, "earlier"),
								onLoadLater: () => page(threadId, "later"),
							}
						: {}),
					onToggleToolGroup: toggleToolGroup
						? (groupId) => toggleToolGroup(threadId, groupId)
						: callbacks?.onToggleToolGroup,
					onToggleToolOutput: toggleToolOutput
						? (stepKey) => toggleToolOutput(threadId, stepKey)
						: callbacks?.onToggleToolOutput,
					onUiSpecAction: elements
						? (callId, action, params) =>
								elements(threadId, { _tag: "UiSpecAction", callId, action, params })
						: callbacks?.onUiSpecAction,
					onOpenLog: elements
						? (stepKey, text, title) =>
								elements(threadId, { _tag: "DockOpen", kind: "log", key: stepKey, title, text })
						: callbacks?.onOpenLog,
					onOpenDiff: elements
						? (stepKey, text, title) =>
								elements(threadId, { _tag: "DockOpen", kind: "diff", key: stepKey, title, text })
						: callbacks?.onOpenDiff,
				},
			}),
		);
}

const liveTailHeightKey = "hudson:live-tail";

export const ThreadGeometryMount = Mount.makeStream(
	"HudsonThreadGeometry",
	{ args: {} },
	(node: HTMLElement) =>
		Stream.callback<ScrollerGeometry>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const viewport = node.querySelector<HTMLElement>(
						'[data-slot="message-scroller-viewport"]',
					);
					const win = node.ownerDocument.defaultView;
					if (!viewport || !win?.ResizeObserver) return () => {};
					const measured = new WeakMap<Element, { top: number; height: number }>();
					let extent = -1;
					const layout = (resized?: ReadonlyMap<Element, number>) => {
						const previousTop = viewport.scrollTop;
						const viewportHeight = viewport.clientHeight;
						const following = node.dataset.anchorMode === "following-bottom";
						const cells = Array.from(viewport.children).flatMap((cell) => {
							if (!(cell instanceof win.HTMLElement)) return [];
							const previous = measured.get(cell);
							const height =
								resized?.get(cell) ?? previous?.height ?? cell.getBoundingClientRect().height;
							return [{ cell, previous, height }];
						});
						let readerTop: number | undefined;
						let top = 0;
						for (const { cell, previous, height } of cells) {
							if (
								!following &&
								readerTop === undefined &&
								previous &&
								previous.top + previous.height > previousTop &&
								previous.top < previousTop + viewportHeight
							) {
								readerTop = top + previousTop - previous.top;
							}
							if (previous?.top !== top) cell.style.translate = `0 ${top}px`;
							if (previous?.top !== top || previous.height !== height)
								measured.set(cell, { top, height });
							top += height;
						}
						if (extent !== top) {
							extent = top;
							viewport.style.setProperty("--transcript-height", `${top}px`);
						}
						const nextTop = following ? Math.max(0, top - viewportHeight) : readerTop;
						if (nextTop !== undefined && Math.abs(previousTop - nextTop) > 0.5)
							viewport.scrollTop = nextTop;
					};
					const observer = new win.ResizeObserver((entries) => {
						const width = viewport.clientWidth;
						const height = viewport.clientHeight;
						const resized = new Map(
							entries.map((entry) => [
								entry.target,
								entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height,
							]),
						);
						layout(resized);
						const sizes = entries.flatMap((entry) => {
							const cell = entry.target;
							const rowKey = cell.getAttribute("data-positioned-row");
							const key =
								rowKey !== null
									? `settled:${rowKey}`
									: cell.getAttribute("data-slot") === "thread-live-tail"
										? liveTailHeightKey
										: null;
							return key === null ? [] : [{ key, height: resized.get(cell) ?? 0 }];
						});
						Queue.offerUnsafe(queue, {
							width,
							height,
							sizes,
						});
					});
					const observeItem = (item: Node) => {
						if (item instanceof win.HTMLElement) observer.observe(item, { box: "border-box" });
					};
					viewport.dataset.measuredTranscript = "";
					observer.observe(viewport);
					viewport.childNodes.forEach(observeItem);
					layout();
					const mutations = new win.MutationObserver((records) => {
						for (const record of records) {
							record.removedNodes.forEach((item) => {
								if (item instanceof win.Element) {
									observer.unobserve(item);
									measured.delete(item);
								}
							});
							record.addedNodes.forEach(observeItem);
						}
						layout();
					});
					mutations.observe(viewport, { childList: true });
					return () => {
						delete viewport.dataset.measuredTranscript;
						viewport.style.removeProperty("--transcript-height");
						for (const cell of viewport.children)
							if (cell instanceof win.HTMLElement) cell.style.removeProperty("translate");
						observer.disconnect();
						mutations.disconnect();
					};
				}),
				(release) => Effect.sync(release),
			),
		),
);

export function threadScrollerRows(
	rows: readonly TranscriptRow[],
): readonly ScrollerRowDescriptor[] {
	return [
		...rows.map((row) => ({ key: `settled:${row.key}`, revision: 0 })),
		{ key: liveTailHeightKey, revision: 0, pinned: true, estimatedHeightPx: 0 },
	];
}

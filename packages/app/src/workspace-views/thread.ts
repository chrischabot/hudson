import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import { type CompletionItem, ComposerSurface, ThreadSearchBar } from "@hudson/elements";
import { RunningWorkIndicator } from "@hudson/elements/conversation";
import type { ReplySpeed } from "@hudson/protocol/model-roles";
import {
	Badge,
	Banner,
	Button,
	Empty,
	type IconName,
	MessageScrollerMount,
	QuestionnaireView,
	renderIcon,
	type ThemeMode,
} from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { defaultVoiceState, type ElementsEvent } from "../elements-actions.ts";
import { decisionDockSlot } from "../inbox/slot.ts";
import {
	encodeLiveTailKey,
	LiveTailLeafComponent,
	type RowRenderInstrumentation,
} from "../runtime.ts";
import { hostDisplayName } from "./hosts.ts";
import { renderB1Placeholder } from "./placeholder.ts";
import { renderThreadApproval } from "./thread-approval.ts";
import { manageMenuItems, renameForm } from "./thread-manage.ts";
import {
	renderSettledRowLazy,
	resolveSettledRowLazyOptions,
	ThreadGeometryMount,
} from "./thread-scroller.ts";
import type {
	AppWorkspaceData,
	ThreadActionKind,
	ThreadViewData,
	WorkspaceViewCallbacks,
} from "./types.ts";
import { renderThreadViewer } from "./viewer.ts";
import { wayBack } from "./way-back.ts";

const THREAD_ACTIONS_SPEC: readonly {
	readonly kind: ThreadActionKind;
	readonly label: string;
	readonly icon: IconName;
}[] = [
	{ kind: "regenerate", label: "Regenerate", icon: "refresh" },
	{ kind: "rewind", label: "Rewind", icon: "rotate-ccw" },
	{ kind: "fork", label: "Fork", icon: "git-branch" },
	{ kind: "interrupt", label: "Interrupt", icon: "stop" },
	{ kind: "continue", label: "Continue", icon: "arrow-right" },
];

const threadActionAvailable = (thread: ThreadViewData, kind: ThreadActionKind) => {
	const answers = thread.rows.filter((row) => row.kind === "response");
	switch (kind) {
		case "interrupt":
			return thread.running;
		case "regenerate":
			return !thread.running && answers.length > 0;
		case "continue":
			return !thread.running && answers.at(-1)?.stop?.canContinue === true;
		case "rewind":
		case "fork":
			return thread.rows.some((row) => row.kind === "user" || row.kind === "response");
	}
};

const roomCommands: readonly CompletionItem[] = [
	["dispatch", "Send a task out as a mission. Add @ and a computer to choose where it runs."],
	["direct", "Let the Chief do a small task itself for two minutes, without a mission."],
].map(([name, description]) => ({
	id: `command:${name}`,
	kind: "command",
	label: `/${name}`,
	insertText: `/${name}`,
	description,
}));

export function composerMentions(
	data: AppWorkspaceData,
	hostId: string,
): readonly CompletionItem[] {
	const hosts = new Set<string>([hostId]);
	for (const host of data.directory.hosts.values()) hosts.add(host.hostId);
	for (const item of data.hosts) hosts.add(item.host.hostId);
	return [...hosts].map((id) => ({
		id: `mention:${id}`,
		kind: "mention",
		label: hostDisplayName(data, id),
		insertText: `@${id}`,
		description: "Run it on this computer",
	}));
}

let quoteMod: typeof import("@hudson/elements/quote-selection") | undefined;
const loadQuoteMod = (cb: (m: typeof import("@hudson/elements/quote-selection")) => void) => {
	if (quoteMod) cb(quoteMod);
	else
		void import("@hudson/elements/quote-selection").then((m) => {
			quoteMod = m;
			cb(m);
		});
};

const ThreadQuoteMount = Mount.makeStream(
	"HudsonThreadQuoteMount",
	{ args: {} },
	(node: HTMLElement) =>
		Stream.callback<string>((queue) => {
			const abort = new AbortController();
			node.ownerDocument.addEventListener(
				"keydown",
				(ev) => {
					if (
						node.dataset.quoteEnabled !== "true" ||
						!(ev.metaKey || ev.ctrlKey) ||
						ev.shiftKey ||
						ev.altKey ||
						ev.key.toLowerCase() !== "e"
					)
						return;
					ev.preventDefault();
					loadQuoteMod((m) => {
						const q = m.extractSelectionQuote(node);
						if (q) Queue.offerUnsafe(queue, m.formatQuotedSnippet(q));
					});
				},
				{ signal: abort.signal },
			);
			return Effect.addFinalizer(() => Effect.sync(() => abort.abort()));
		}),
);

const ChatFindHighlightMount = Mount.make(
	"HudsonChatFind",
	{ args: { q: Schema.String, i: Schema.Number } },
	(node: HTMLElement, args, changes) => {
		const el =
			node.parentElement?.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]') ??
			node;
		const sync = (next: typeof args) =>
			!next.q.trim()
				? quoteMod?.applyChatFindHighlights(el, "", 0)
				: loadQuoteMod((m) => m.applyChatFindHighlights(el, next.q, next.i));
		return Effect.acquireUseRelease(
			Effect.sync(() => sync(args)),
			() => Stream.runForEach(changes, (next) => Effect.sync(() => sync(next))),
			() => Effect.sync(() => quoteMod?.applyChatFindHighlights(el, "", 0)),
		).pipe(Effect.as(Component.noop));
	},
);

function renderThreadComposer<Msg>(
	h: Html.H<Msg>,
	threadId: string,
	thread: ThreadViewData | undefined,
	callbacks: WorkspaceViewCallbacks<Msg>,
	mentions: readonly CompletionItem[] = [],
	room = false,
	replySpeed?: ReplySpeed,
	agentName = "Hudson",
) {
	const value = thread?.composerDraft ?? "";
	const caret = Math.min(thread?.composerCaret ?? value.length, value.length);
	const elements = (event: ElementsEvent) => callbacks.onElements?.(threadId, event);
	const fast = (thread?.composerSpeed ?? replySpeed) === "fast";
	const toggleFast = elements({ _tag: "ComposerUi", speed: fast ? "standard" : "fast" });
	const files = (source: "picker" | "drop" | "paste") => (list: readonly File[]) =>
		elements({ _tag: "ComposerFiles", files: [...list], source });
	return ComposerSurface(h, {
		value,
		caret,
		placeholder:
			threadId === "_new_"
				? "Describe a task or ask a question…"
				: room
					? "Ask for anything, or type / for commands…"
					: `Reply to ${agentName}…`,
		busy: thread?.running ?? false,
		whenBusy: thread?.composerWhenBusy ?? "steer",
		tabToQueueEnabled: true,
		attachments: thread?.composerAttachments ?? [],
		queuedInputs: thread?.composerQueuedInputs ?? [],
		voice: thread?.composerVoice ?? defaultVoiceState,
		dropActive: thread?.composerDropActive === true,
		...(replySpeed && toggleFast ? { fast: { on: fast, toggle: toggleFast } } : {}),
		completionItems: room ? [...roomCommands, ...mentions] : [],
		...(thread?.composerCompletionDismissed === value ? { completionOpen: false } : {}),
		activeCompletionIndex: thread?.composerCompletionIndex ?? 0,
		onChange: (next, nextCaret) => callbacks.onComposerChange(threadId, next, nextCaret),
		onSubmit: (mode) => callbacks.onComposerSubmit(threadId, mode),
		onQueueTurn: callbacks.onComposerSubmit(threadId, "followUp"),
		onStopRun: callbacks.onComposerStop(threadId),
		onSetWhenBusy: (mode) => callbacks.onComposerWhenBusy(threadId, mode),
		onSelectCompletion: (_item, next, nextCaret) =>
			callbacks.onComposerChange(threadId, next, nextCaret),
		onCompletionIndexChange: (index) => elements({ _tag: "ComposerUi", completionIndex: index }),
		onDismissCompletion: elements({ _tag: "ComposerUi", completionDismissed: value }),
		onPasteText: (text) =>
			callbacks.onComposerChange(
				threadId,
				value.slice(0, caret) + text + value.slice(caret),
				caret + text.length,
			),
		onPasteFiles: files("paste"),
		onDropFiles: files("drop"),
		onAttachFiles: files("picker"),
		onDragActiveChange: (active) => elements({ _tag: "ComposerUi", dropActive: active }),
		onRemoveAttachment: (id) => elements({ _tag: "ComposerAttachmentOp", id, op: "remove" }),
		onRetryAttachment: (id) => elements({ _tag: "ComposerAttachmentOp", id, op: "retry" }),
		...(callbacks.onElements !== undefined
			? (() => {
					const qOp =
						(op: "edit" | "send_now" | "withdraw") =>
						(requestId: string): Msg =>
							callbacks.onElements?.(threadId, { _tag: "ComposerQueueOp", requestId, op }) as Msg;
					return {
						onEditQueued: qOp("edit"),
						onSendQueuedNow: qOp("send_now"),
						onWithdrawQueued: qOp("withdraw"),
					};
				})()
			: {}),
		onToggleVoice: elements({ _tag: "ComposerVoice", op: "toggle" }),
		onGrantVoiceCloudConsent: elements({ _tag: "ComposerVoice", op: "consent" }),
	});
}

export function ThreadScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly scopeKey: string;
		readonly threadId: string;
		readonly hostId?: string;
		readonly hostName?: string;
		readonly headerTitle?: string;
		readonly returnHref?: string | undefined;
		readonly whiteboardAvailable?: boolean | undefined;
		readonly headerActions?: readonly View.Input<Msg>[];
		readonly menuExtras?: readonly View.Input<Msg>[];
		readonly room?: boolean;
		readonly replySpeed?: ReplySpeed | undefined;
		readonly agentName?: string;
		readonly intro?: { readonly title: string; readonly description: string };
		readonly bannerContent?: View.Input<Msg>;
		readonly thread?: ThreadViewData;
		readonly theme: ThemeMode;
		readonly hydrated: boolean;
		readonly viewerHostId?: string;
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
		readonly instrumentation?: RowRenderInstrumentation;
		readonly mentions?: readonly CompletionItem[];
		readonly manage?: { readonly pinned: boolean; readonly archived: boolean };
		readonly decisionDock?: Parameters<typeof decisionDockSlot<Msg>>[1];
	},
) {
	if (!options.hydrated) {
		return renderB1Placeholder(h, "thread", options.threadId);
	}
	const thread = options.thread;
	if (
		thread === undefined ||
		(options.threadId === "_new_" &&
			thread.rows.length === 0 &&
			!thread.lastReceiptStatus &&
			!thread.lastActionError &&
			!thread.composerDraftConflict)
	) {
		if (options.threadId === "_new_") {
			return h.section
				.attrs({
					"data-slot": "thread-screen",
					"data-thread-id": "_new_",
					"data-host-id": options.hostId ?? "host_local",
					"data-new-thread": "true",
					"data-running": "false",
				})
				.children(
					h.header
						.attr("data-slot", "thread-header")
						.children(h.h1.attr("data-slot", "thread-title").children("New thread")),
					h.div.attr("data-slot", "new-thread-context").children(
						renderIcon(h, "host"),
						h.span.children(options.hostName ?? options.hostId ?? "This computer"),
						Button(h, {
							variant: "ghost",
							size: "sm",
							icon: "chevron-right",
							ariaLabel: "View hosts",
							onPress: options.callbacks.onNavigate("/hosts"),
						}),
					),
					renderThreadComposer(
						h,
						"_new_",
						thread,
						options.callbacks,
						options.mentions,
						false,
						options.replySpeed,
					),
				);
		}
		return Empty(h, {
			icon: "thread",
			title: "Thread unavailable",
			description: "Choose another thread or check the host connection.",
			action: Button(h, {
				variant: "outline",
				children: "View hosts",
				onPress: options.callbacks.onNavigate("/hosts"),
			}),
		});
	}

	const snap = thread.scrollerSnapshot;
	const availableActions = THREAD_ACTIONS_SPEC.filter((spec) =>
		threadActionAvailable(thread, spec.kind),
	);
	const afterRowsPx =
		snap.gapSpacers.find((gap) => gap.beforeRowIndex === thread.rows.length)?.heightPx ??
		snap.afterSpacerPx;
	const tailKey = encodeLiveTailKey({
		scopeKey: options.scopeKey,
		threadId: thread.threadId,
		conversationId: thread.conversationId,
		historyGeneration: thread.historyGeneration,
	});

	return h.section
		.attrs({
			"data-slot": "thread-screen",
			"data-thread-id": thread.threadId,
			"data-host-id": options.hostId ?? thread.hostId,
			"data-running": thread.running ? "true" : "false",
			"data-quote-enabled": String(options.hydrated),
			...(thread.threadId === "_new_" ? { "data-new-thread": "true" } : {}),
			...(thread.lastReceiptStatus !== undefined
				? { "data-receipt-status": thread.lastReceiptStatus }
				: {}),
		})
		.onMount(
			ThreadQuoteMount({}).pipe(
				Mount.map((prefix) => {
					const draft = thread.composerDraft ?? "";
					return options.callbacks.onComposerChange(
						thread.threadId,
						`${prefix}${draft}`,
						prefix.length + draft.length,
					);
				}),
			),
		)
		.children(
			h.header.attr("data-slot", "thread-header").children(
				wayBack(h, options.returnHref, options.callbacks),
				h.h1
					.attr("data-slot", "thread-title")
					.children(
						options.headerTitle ??
							(thread.threadId === "_new_"
								? "New thread"
								: thread.title.trim() && !thread.title.startsWith("thr_")
									? thread.title
									: "Conversation"),
					),
				thread.running ? h.span.attr("data-slot", "running-status").children("Running") : null,
				RunningWorkIndicator(h, thread.running ? 1 : 0),
				thread.lastReceiptStatus !== undefined
					? Badge(h, {
							variant: "outline",
							children: `${thread.lastReceiptStatus[0]?.toUpperCase()}${thread.lastReceiptStatus.slice(1)}`,
						}).attrs({
							"data-slot": "thread-receipt-badge",
							"data-status": thread.lastReceiptStatus,
						})
					: null,
				thread.threadId !== "_new_"
					? h.div.attr("data-slot", "thread-controls").children(
							options.whiteboardAvailable && options.hydrated && options.thread
								? h.button
										.attrs({
											type: "button",
											"data-whiteboard-open": thread.threadId,
											"aria-label": "Whiteboard",
											title: "Open whiteboard and voice",
										})
										.children(
											h.svg
												.attrs({
													viewBox: "0 0 24 24",
													width: "17",
													height: "17",
													fill: "none",
													stroke: "currentColor",
													"stroke-width": "1.8",
													"stroke-linecap": "round",
													"stroke-linejoin": "round",
													"aria-hidden": "true",
												})
												.children(
													h.path.attr("d", "M3 4h18v13H3z M12 17v4m-4 0h8 M7 12l3-3 3 3 4-5"),
												),
											h.span.children("Whiteboard"),
										)
								: null,
							...(options.headerActions ?? []),
							options.callbacks.onSessionDetails
								? Button(h, {
										variant: "ghost",
										size: "icon",
										icon: "panel-right",
										ariaLabel: "Session details",
										onPress: options.callbacks.onSessionDetails(),
									}).attr("title", "Session details")
								: null,
							h.button
								.attrs({
									type: "button",
									"aria-label": "More thread actions",
									title: "More actions",
									popovertarget: "thread-action-menu",
									"data-slot": "thread-menu-trigger",
								})
								.children(renderIcon(h, "more-horizontal")),
							h.div
								.attrs({
									id: "thread-action-menu",
									popover: "auto",
									role: "group",
									"aria-label": "Thread actions",
									"data-slot": "thread-action-menu",
								})
								.children(
									...(options.menuExtras && options.menuExtras.length > 0
										? [
												...options.menuExtras,
												availableActions.length > 0
													? h.div.attrs({ "data-slot": "menu-separator", role: "separator" })
													: null,
											]
										: []),
									availableActions.map((spec) =>
										h.button
											.attrs({
												type: "button",
												"data-slot": "menu-action-item",
												popovertarget: "thread-action-menu",
												popovertargetaction: "hide",
											})
											.on("click", () =>
												options.callbacks.onThreadAction(thread.threadId, spec.kind),
											)
											.children(
												renderIcon(h, spec.icon, { size: 15 }),
												h.span.children(spec.label),
											),
									),
									options.manage
										? manageMenuItems(h, thread, options.manage, options.callbacks, {
												separated:
													availableActions.length > 0 || (options.menuExtras?.length ?? 0) > 0,
											})
										: null,
								),
							options.manage ? renameForm(h, thread, options.callbacks) : null,
						)
					: null,
			),
			options.bannerContent ?? null,
			thread.lastActionError !== undefined
				? Banner(h, {
						tone: "destructive",
						title: "Action failed",
						description: thread.lastActionError,
					})
				: null,
			thread.pendingAction !== undefined
				? Banner(h, {
						tone: "warning",
						title: thread.pendingAction.label,
						description:
							thread.pendingAction.kind === "delete"
								? "The conversation and its history are removed from this computer. This cannot be undone."
								: "This cannot be undone.",
						action: h.div.attr("data-slot", "thread-action-confirm").children(
							Button(h, {
								variant: "destructive",
								size: "sm",
								onPress: options.callbacks.onThreadActionConfirm(thread.threadId, true),
								children: thread.pendingAction.kind === "delete" ? "Delete" : "Confirm",
							}),
							Button(h, {
								variant: "ghost",
								size: "sm",
								onPress: options.callbacks.onThreadActionConfirm(thread.threadId, false),
								children: "Cancel",
							}),
						),
					})
				: null,
			thread.searchOpen
				? h.div
						.attr("data-slot", "thread-search-host")
						.onMount(ChatFindHighlightMount({ q: thread.searchQuery, i: thread.searchActiveIndex }))
						.children(
							ThreadSearchBar(h, {
								query: thread.searchQuery,
								hits: thread.searchHits,
								activeIndex: thread.searchActiveIndex,
								onQueryChange: (q) => options.callbacks.onThreadSearchChange(thread.threadId, q),
								onNext: options.callbacks.onThreadSearchStep(thread.threadId, "next"),
								onPrev: options.callbacks.onThreadSearchStep(thread.threadId, "prev"),
								onClose: options.callbacks.onThreadSearchClose(thread.threadId),
							}),
						)
				: null,
			options.intro !== undefined && thread.rows.length === 0 && !thread.running
				? Empty(h, {
						icon: "thread",
						title: options.intro.title,
						description: options.intro.description,
					}).attr("data-room-intro", "true")
				: null,
			h.div
				.attrs({
					"data-slot": "message-scroller",
					"data-mode": snap.mode,
					"data-anchor-mode": snap.anchorMode,
				})
				.onMount(
					ThreadGeometryMount({}).pipe(
						Mount.map(
							(geometry) =>
								options.callbacks.onScrollerGeometry?.(thread.threadId, geometry) ?? Component.noop,
						),
					),
				)
				.children(
					h.div
						.attrs({
							"data-slot": "message-scroller-viewport",
							role: "log",
							"aria-live": "polite",
							tabindex: "0",
						})
						.onMount(
							MessageScrollerMount({
								scrollTop:
									snap.anchorMode === "following-bottom" ? Number.MAX_SAFE_INTEGER : snap.scrollTop,
								automatedWritesHalted: snap.automatedWritesHalted,
								automatedWriteCount: snap.automatedWriteCount,
							}).pipe(
								Mount.map((event) =>
									event._tag === "UserInterrupt"
										? options.callbacks.onScrollerInterrupt(thread.threadId, event.kind, event.key)
										: options.callbacks.onScrollerScroll(thread.threadId, event.scrollTop),
								),
							),
						)
						.children(
							snap.beforeSpacerPx > 0
								? h.div
										.key("spacer:before")
										.attrs({ "data-slot": "message-scroller-spacer-before", "aria-hidden": "true" })
										.style({ height: `${snap.beforeSpacerPx}px` })
								: null,
							snap.renderedIndices.map((idx) => {
								const row = thread.rows[idx];
								if (row === undefined) return null;
								const selected = thread.selectedRowKey === row.key;
								return h.div
									.key(row.key)
									.attrs({ "data-positioned-row": row.key, "data-row-index": String(idx) })
									.children(
										h.div
											.attrs({
												"data-slot": "message-scroller-item",
												"data-row-key": row.key,
											})
											.children(
												h.lazy(
													renderSettledRowLazy,
													resolveSettledRowLazyOptions({
														wrapperKey: `settled:${row.key}`,
														row,
														selected,
														theme: options.theme,
														widthBucket: thread.widthBucket,
														fontScale: thread.fontScale,
														collapsedToolGroups: thread.collapsedToolGroups,
														expandedToolOutputs: thread.expandedToolOutputs,
														highlightedBlocks: thread.highlightedBlocks,
														sandboxOrigin: thread.sandboxOrigin,
														htmlControllers: thread.htmlControllers,
														mcpAppControllers: thread.mcpAppControllers,
														callbacks: options.callbacks.conversationRowCallbacks,
														threadId: thread.threadId,
														toggleToolGroup: options.callbacks.onToggleToolGroup,
														toggleToolOutput: options.callbacks.onToggleToolOutput,
														instrumentation: options.instrumentation,
														elements: options.callbacks.onElements,
														bodySource: thread.hostId,
														page: options.callbacks.onPageThread,
														rowAction: options.callbacks.onTranscriptAction,
													}),
												) as View.Content<Msg, never>,
											),
									);
							}),
							afterRowsPx > 0
								? h.div
										.key("spacer:after")
										.attrs({ "data-slot": "message-scroller-spacer-after", "aria-hidden": "true" })
										.style({ height: `${afterRowsPx}px` })
								: null,
							h.div
								.key(tailKey)
								.attrs({ "data-slot": "thread-live-tail" })
								.children(
									LiveTailLeafComponent(h, {
										key: `live-tail:${tailKey}`,
										props: {
											tailKey,
											theme: options.theme,
											hydrated: options.hydrated,
										},
									}),
								),
						),
					snap.anchorMode !== "following-bottom" &&
						snap.totalHeightPx - snap.viewportHeightPx - snap.scrollTop > 48
						? Button(h, {
								variant: "outline",
								size: "icon",
								icon: "arrow-down",
								ariaLabel: "Jump to latest",
								onPress: options.callbacks.onJumpToBottom(thread.threadId),
							}).attrs({ "data-slot": "jump-to-latest", title: "Jump to latest" })
						: null,
				),
			thread.activeViewer !== undefined
				? h.div.attr("data-slot", "thread-inline-viewer").children(
						renderThreadViewer(h, thread.activeViewer, options.theme, {
							threadId: thread.threadId,
							...(options.viewerHostId !== undefined ? { viewerHostId: options.viewerHostId } : {}),
							callbacks: options.callbacks,
						}),
					)
				: null,
			renderThreadApproval(h, thread, options.callbacks),
			thread.questionnaire !== undefined
				? h.div
						.attrs({
							"data-slot": "thread-questionnaire-host",
							...(thread.questionnaire.receiptStatus !== undefined
								? { "data-receipt-status": thread.questionnaire.receiptStatus }
								: {}),
						})
						.children(
							QuestionnaireView(h, {
								key: `thread-q-${thread.questionnaire.interactionId}`,
								questions: thread.questionnaire.questions,
								stepIndex: thread.questionnaire.stepIndex,
								answers: thread.questionnaire.answers,
								error: thread.questionnaire.error,
								submitting: thread.questionnaire.submitting,
								onSelectSingle: (qId, val) =>
									options.callbacks.onQuestionnaireSingle(
										thread.questionnaire?.interactionId ?? "",
										qId,
										val,
									),
								onChangeMulti: (qId, vals) =>
									options.callbacks.onQuestionnaireMulti(
										thread.questionnaire?.interactionId ?? "",
										qId,
										vals,
									),
								onChangeText: (qId, val) =>
									options.callbacks.onQuestionnaireText(
										thread.questionnaire?.interactionId ?? "",
										qId,
										val,
									),
								onPreviousStep: options.callbacks.onQuestionnaireStep(
									thread.questionnaire.interactionId,
									-1,
								),
								onNextStep: options.callbacks.onQuestionnaireStep(
									thread.questionnaire.interactionId,
									1,
								),
								onSubmit: options.callbacks.onQuestionnaireSubmit(
									thread.questionnaire.interactionId,
								),
							}),
						)
				: null,
			thread.composerDraftConflict !== undefined
				? Banner(h, {
						tone: "warning",
						title: "Draft updated elsewhere",
						description: thread.composerDraftConflict,
					})
				: null,
			options.room === true && options.decisionDock
				? decisionDockSlot(h, options.decisionDock)
				: null,
			renderThreadComposer(
				h,
				thread.threadId,
				thread,
				options.callbacks,
				options.mentions,
				options.room === true,
				options.replySpeed,
				options.agentName,
			),
		);
}

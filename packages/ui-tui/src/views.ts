import type { OpenTui } from "@effect/ui-opentui";
import type {
	AttentionItemRecord,
	DirectorySnapshot,
	NeedsYouGroup,
	StoredUiReceiptRecord,
} from "@hudson/client";
import { buildDirectoryList, rowName, sortAndGroupNeedsYou } from "@hudson/client";
import type {
	HostReach,
	ThreadStatus,
	ThreadSummary,
	TranscriptRow,
} from "@hudson/shared/conversation";
import type {
	CommandPaletteState,
	HostHistorySnapshot,
	ModalReceiptProjection,
	ShellLayoutSnapshot,
} from "@hudson/ui-logic";
import { projectReceiptForModal } from "@hudson/ui-logic";
import type { TuiLeaseState } from "./lease.ts";
import type { TuiTerminalDimensions } from "./terminal-lifecycle.ts";
import {
	describeTranscriptRow,
	TUI_HELP_ROWS,
	tuiStatusLine,
	tuiThreadTitle,
} from "./view-text.ts";

export const TUI_PALETTE = {
	bg: "#191919",
	panelBg: "#262626",
	border: "#3d3d3d",
	heading: "#eeeeee",
	accent: "#8ebeff",
	text: "#eeeeee",
	muted: "#b3b3b3",
	warning: "#f0c674",
	danger: "#ff9898",
} as const;

export type TuiActivePane = "directory" | "main" | "composer" | "dock" | "palette";

export interface TuiPendingInteraction {
	readonly id: string;
	readonly revision: number;
	readonly threadId: string;
	readonly title: string;
}

export interface TuiLiveTailViewState {
	readonly threadId: string;
	readonly text: string;
	readonly streaming: boolean;
	readonly chunkCount: number;
}

export interface TuiDirectoryRowViewModel {
	readonly threadId: string;
	readonly hostId: string;
	readonly hostName: string;
	readonly projectName: string | undefined;
	readonly title: string;
	readonly rowName: string;
	readonly status: ThreadStatus;
	readonly pinned: boolean;
	readonly active: boolean;
}

export interface HudsonTuiViewState {
	readonly revision: number;
	readonly dimensions: TuiTerminalDimensions;
	readonly layout: ShellLayoutSnapshot;
	readonly history: HostHistorySnapshot;
	readonly lease: TuiLeaseState;
	readonly directory: DirectorySnapshot;
	readonly reachByHost: ReadonlyMap<string, HostReach>;
	readonly directoryOrder: "activity" | "host";
	readonly activeThreadId: string | null;
	readonly activePane: TuiActivePane;
	readonly nowMs: number;
	readonly transcriptRows: readonly TranscriptRow[];
	readonly liveTail: TuiLiveTailViewState | null;
	readonly interactions: readonly TuiPendingInteraction[];
	readonly composerText: string;
	readonly pendingOutboxCount: number;
	readonly latestReceipt: StoredUiReceiptRecord | null;
	readonly palette: CommandPaletteState;
	readonly selectedNeedsYouIndex: number;
	readonly helpOpen: boolean;
	readonly paletteIndex: number;
	readonly newThreadDraft: boolean;
	readonly hiddenNeedsYouIds: ReadonlySet<string>;
	readonly statusNotice: string | null;
}

export interface HudsonTuiViewCallbacks<Msg> {
	readonly onSelectThread: (threadId: string) => Msg;
	readonly onComposerInput: (value: string) => Msg;
	readonly onComposerSubmit: (value: string) => Msg;
	readonly onPaletteInput: (value: string) => Msg;
	readonly onPaletteClose: () => Msg;
	readonly onHelpClose: () => Msg;
}

export interface HudsonTuiViewProps<Msg> {
	readonly state: HudsonTuiViewState;
	readonly callbacks: HudsonTuiViewCallbacks<Msg>;
}

export function fitText(text: string, maxCols: number): string {
	const safeMax = Math.max(1, Math.floor(maxCols));
	const singleLine = text.replace(/\r?\n/gu, " ");
	if (singleLine.length <= safeMax) return singleLine;
	if (safeMax <= 1) return singleLine.slice(0, 1);
	return `${singleLine.slice(0, safeMax - 1)}…`;
}

export function buildTuiDirectoryRows(options: {
	readonly directory: DirectorySnapshot;
	readonly reachByHost: ReadonlyMap<string, HostReach>;
	readonly order: "activity" | "host";
	readonly nowMs: number;
	readonly activeThreadId: string | null;
	readonly archived?: boolean | undefined;
}): readonly TuiDirectoryRowViewModel[] {
	const { model, statusByThread } = buildDirectoryList(options.directory, {
		order: options.order,
		workspace: null,
		archived: options.archived ?? false,
		reachByHost: options.reachByHost,
		nowMs: options.nowMs,
	});
	const out: TuiDirectoryRowViewModel[] = [];
	const pushThread = (threadId: string, pinned: boolean) => {
		const thread: ThreadSummary | undefined = options.directory.threads.get(threadId);
		const status: ThreadStatus | undefined = statusByThread.get(threadId);
		if (!thread || !status) return;
		const hostName = options.directory.hosts.get(thread.hostId)?.name ?? thread.hostId;
		const projectName =
			thread.container.kind === "project"
				? options.directory.projects.get(thread.container.projectId)?.name
				: undefined;
		const accessibleName = rowName(thread, status, hostName, projectName);
		out.push({
			threadId: thread.threadId,
			hostId: thread.hostId,
			hostName,
			projectName,
			title: tuiThreadTitle(thread),
			rowName: accessibleName,
			status,
			pinned,
			active: options.activeThreadId === thread.threadId,
		});
	};

	for (const id of model.pinned) {
		pushThread(id, true);
	}
	for (const group of model.groups) {
		for (const id of group.rows) {
			pushThread(id, false);
		}
	}
	return out;
}

export function renderTuiDirectoryView<Msg>(
	h: OpenTui.H<Msg>,
	options: {
		readonly rows: readonly TuiDirectoryRowViewModel[];
		readonly widthCols: number;
		readonly heightRows: number;
		readonly focused: boolean;
		readonly order: "activity" | "host";
		readonly onSelectThread: (threadId: string) => Msg;
	},
) {
	const innerCols = Math.max(8, options.widthCols - 4);

	return h.box
		.style({
			border: true,
			borderColor: options.focused ? TUI_PALETTE.heading : TUI_PALETTE.border,
			flexDirection: "column",
			width: Math.max(12, options.widthCols),
			height: Math.max(3, options.heightRows),
		})
		.title(fitText(`Threads (${options.order})`, innerCols))
		.children(
			h.scrollbox
				.style({ width: innerCols, height: Math.max(1, options.heightRows - 2), scrollX: false })
				.children(
					options.rows.length === 0
						? h.text
								.style({ fg: TUI_PALETTE.muted })
								.children(fitText("No active threads", innerCols))
						: options.rows.map((row) => {
								const marker = row.active ? ">" : row.pinned ? "*" : " ";
								const label = fitText(
									`${marker} ${row.title}${row.status.status === "idle" ? "" : ` · ${row.status.label}`}`,
									innerCols,
								);
								return h.box
									.key(`dir:${row.threadId}`)
									.style({ width: innerCols, height: 1 })
									.on("mousedown", options.onSelectThread(row.threadId))
									.children(
										h.text
											.style({
												fg: row.active ? TUI_PALETTE.heading : TUI_PALETTE.text,
											})
											.children(label),
									);
							}),
				),
		);
}

export function renderTuiThreadView<Msg>(
	h: OpenTui.H<Msg>,
	options: {
		readonly thread: ThreadSummary | undefined;
		readonly newThreadDraft: boolean;
		readonly rows: readonly TranscriptRow[];
		readonly liveTail: TuiLiveTailViewState | null;
		readonly interactions: readonly TuiPendingInteraction[];
		readonly dockFocused: boolean;
		readonly composerText: string;
		readonly latestReceipt: ModalReceiptProjection | null;
		readonly widthCols: number;
		readonly heightRows: number;
		readonly composerFocused: boolean;
		readonly readOnly: boolean;
		readonly onComposerInput: (value: string) => Msg;
		readonly onComposerSubmit: (value: string) => Msg;
	},
) {
	const innerCols = Math.max(10, options.widthCols - 4);
	const composerHeight = Math.min(3, Math.max(1, options.heightRows - 3));
	const pending = options.interactions[0];
	const dockHeight = pending ? 1 : 0;
	const transcriptHeight = Math.max(1, options.heightRows - composerHeight - dockHeight - 2);
	const title = options.thread
		? tuiThreadTitle(options.thread)
		: options.newThreadDraft
			? "New thread"
			: "Conversation";

	const receiptLabel = ["rejected", "failed", "conflict"].includes(
		options.latestReceipt?.status ?? "",
	)
		? " (your last message was not delivered)"
		: "";
	const composerPlaceholder = options.readOnly ? "Queue a message…" : "Message Hudson…";

	return h.box
		.style({
			border: true,
			borderColor: TUI_PALETTE.border,
			flexDirection: "column",
			width: Math.max(12, options.widthCols),
			height: Math.max(4, options.heightRows),
		})
		.title(fitText(`${title}${receiptLabel}`, innerCols))
		.children(
			h.scrollbox
				.style({
					flexDirection: "column",
					width: innerCols,
					height: transcriptHeight,
					stickyScroll: true,
					stickyStart: "bottom",
					scrollX: false,
				})
				.children(
					options.rows.length === 0 && !options.liveTail
						? h.text
								.style({ fg: TUI_PALETTE.muted })
								.children(
									fitText(
										options.newThreadDraft
											? "Type your first message and press Enter to start the thread."
											: options.thread
												? "No messages yet. Type one below and press Enter."
												: "Pick a thread with Alt+↑↓ or press Ctrl+N to start a new one.",
										innerCols,
									),
								)
						: options.rows.flatMap((row) => {
								const summary = describeTranscriptRow(row);
								if (!summary.body) return [];
								return h.text
									.key(`tr:${row.key}`)
									.style({ fg: TUI_PALETTE[summary.tone], width: innerCols, wrapMode: "word" })
									.children(`${summary.prefix}  ${summary.body}`);
							}),
					options.liveTail
						? h.text
								.key(`tail:${options.liveTail.threadId}`)
								.style({ fg: TUI_PALETTE.accent, width: innerCols, wrapMode: "word" })
								.children(`[LIVE${options.liveTail.streaming ? "*" : ""}] ${options.liveTail.text}`)
						: false,
				),
			pending
				? h.text
						.key(`dock:${pending.id}`)
						.style({ fg: options.dockFocused ? TUI_PALETTE.warning : TUI_PALETTE.muted })
						.children(
							fitText(
								`Approval needed: ${pending.title}  [1 allow · 2 deny]${options.interactions.length > 1 ? ` +${options.interactions.length - 1}` : ""}`,
								innerCols,
							),
						)
				: false,
			composerHeight >= 3
				? h.box
						.style({
							border: true,
							borderColor: options.composerFocused ? TUI_PALETTE.accent : TUI_PALETTE.border,
							width: innerCols,
							height: 3,
						})
						.children(
							h.input
								.style({ width: Math.max(4, innerCols - 2) })
								.placeholder(fitText(composerPlaceholder, Math.max(4, innerCols - 2)))
								.value(options.composerText)
								.focused(options.composerFocused)
								.on("input", ({ value }) => options.onComposerInput(value))
								.on("enter", ({ value }) => options.onComposerSubmit(value)),
						)
				: h.text
						.style({ fg: TUI_PALETTE.accent })
						.children(fitText(`> ${options.composerText || composerPlaceholder}`, innerCols)),
		);
}

export function renderTuiNeedsYouView<Msg>(
	h: OpenTui.H<Msg>,
	options: {
		readonly groups: readonly NeedsYouGroup[];
		readonly selectedIndex: number;
		readonly widthCols: number;
		readonly heightRows: number;
	},
) {
	const innerCols = Math.max(10, options.widthCols - 4);
	const flatItems: readonly { readonly group: string; readonly item: AttentionItemRecord }[] =
		options.groups.flatMap((group) => group.items.map((item) => ({ group: group.label, item })));
	const clampedIndex =
		flatItems.length === 0 ? 0 : Math.max(0, Math.min(flatItems.length - 1, options.selectedIndex));
	const selected = flatItems[clampedIndex];
	const maxListRows = Math.max(1, options.heightRows - 5);

	return h.box
		.style({
			border: true,
			borderColor: TUI_PALETTE.heading,
			flexDirection: "column",
			width: Math.max(12, options.widthCols),
			height: Math.max(4, options.heightRows),
		})
		.title(fitText(`Needs you (${flatItems.length})`, innerCols))
		.children(
			flatItems.length === 0
				? h.text
						.style({ fg: TUI_PALETTE.accent })
						.children(fitText("You’re all caught up.", innerCols))
				: [
						...flatItems.slice(0, maxListRows).map((entry, idx) =>
							h.text
								.key(`ny:${entry.item.itemId}`)
								.style({
									fg: idx === clampedIndex ? TUI_PALETTE.heading : TUI_PALETTE.text,
								})
								.children(
									fitText(
										`${idx === clampedIndex ? ">" : " "} ${entry.group}: ${entry.item.title}`,
										innerCols,
									),
								),
						),
						selected
							? h.text
									.key("ny-salver-card")
									.style({ fg: TUI_PALETTE.muted })
									.children(fitText(`${selected.item.title} · ${selected.item.urgency}`, innerCols))
							: false,
					],
		);
}

export function renderTuiHelpView<Msg>(
	h: OpenTui.H<Msg>,
	options: {
		readonly widthCols: number;
		readonly heightRows: number;
		readonly onClose: () => Msg;
	},
) {
	const innerCols = Math.max(10, options.widthCols - 4);
	const keyCols = Math.max(...TUI_HELP_ROWS.map(([key]) => key.length)) + 2;
	return h.box
		.style({
			border: true,
			borderColor: TUI_PALETTE.heading,
			flexDirection: "column",
			width: Math.max(12, options.widthCols),
			height: Math.max(4, options.heightRows),
		})
		.title(fitText("Keys and commands (Esc close)", innerCols))
		.children(
			...TUI_HELP_ROWS.map(([key, meaning], index) =>
				h.text
					.key(`help:${index}`)
					.style({ fg: key ? TUI_PALETTE.text : TUI_PALETTE.muted, width: innerCols })
					.children(fitText(key ? `${key.padEnd(keyCols)}${meaning}` : meaning, innerCols)),
			),
			h.box
				.key("help-close")
				.style({ width: innerCols, height: 1 })
				.on("mousedown", options.onClose())
				.children(
					h.text.style({ fg: TUI_PALETTE.muted }).children(fitText("[Esc Close]", innerCols)),
				),
		);
}

export function renderTuiPaletteOverlay<Msg>(
	h: OpenTui.H<Msg>,
	options: {
		readonly palette: CommandPaletteState;
		readonly selectedIndex: number;
		readonly widthCols: number;
		readonly heightRows: number;
		readonly onPaletteInput: (value: string) => Msg;
		readonly onPaletteClose: () => Msg;
	},
) {
	const innerCols = Math.max(10, options.widthCols - 4);
	const flatItems = options.palette.groups.flatMap((g) =>
		g.items.map((item) => ({ kind: g.kind, item })),
	);
	const maxItems = Math.max(1, options.heightRows - 5);
	const selected = Math.max(0, Math.min(flatItems.length - 1, options.selectedIndex));
	const first = Math.max(0, Math.min(flatItems.length - maxItems, selected - maxItems + 1));

	return h.box
		.style({
			border: true,
			borderColor: TUI_PALETTE.heading,
			flexDirection: "column",
			width: Math.max(12, options.widthCols),
			height: Math.max(4, options.heightRows),
		})
		.title(fitText(`Search (${flatItems.length})`, innerCols))
		.children(
			h.input
				.style({ width: innerCols })
				.placeholder(fitText("Type > for commands or search Hudson...", innerCols))
				.value(options.palette.input)
				.focused(true)
				.on("input", ({ value }) => options.onPaletteInput(value)),
			flatItems.length === 0
				? h.text.style({ fg: TUI_PALETTE.muted }).children(fitText("No matching items.", innerCols))
				: flatItems.slice(first, first + maxItems).map((entry, offset) =>
						h.text
							.key(`pal:${entry.kind}:${entry.item.id}`)
							.style({
								fg: first + offset === selected ? TUI_PALETTE.heading : TUI_PALETTE.text,
								...(first + offset === selected ? { bg: TUI_PALETTE.panelBg } : {}),
							})
							.children(
								fitText(
									`${first + offset === selected ? ">" : " "} [${entry.kind}] ${entry.item.title}${entry.item.shortcut ? ` (${entry.item.shortcut})` : ""}`,
									innerCols,
								),
							),
					),
			h.box
				.key("pal-close")
				.style({ width: innerCols, height: 1 })
				.on("mousedown", options.onPaletteClose())
				.children(
					h.text
						.style({ fg: TUI_PALETTE.muted })
						.children(fitText("↑↓ choose · Enter open · Esc close", innerCols)),
				),
		);
}

export function renderTuiStatusBar<Msg>(
	h: OpenTui.H<Msg>,
	options: {
		readonly state: HudsonTuiViewState;
		readonly widthCols: number;
	},
) {
	const { state, widthCols } = options;
	const line = fitText(
		tuiStatusLine(state.lease, state.pendingOutboxCount, state.statusNotice),
		widthCols,
	);
	return h.box
		.style({
			width: Math.max(1, widthCols),
			height: 1,
		})
		.children(
			h.text
				.style({
					fg: state.lease.role === "leader" ? TUI_PALETTE.accent : TUI_PALETTE.warning,
				})
				.children(line),
		);
}

export function HudsonTuiView<Msg>(h: OpenTui.H<Msg>, props: HudsonTuiViewProps<Msg>) {
	const { state, callbacks } = props;
	const totalCols = Math.max(20, state.dimensions.cols);
	const totalRows = Math.max(6, state.dimensions.rows);
	const headerHeight = 1;
	const statusHeight = 1;
	const bodyHeight = Math.max(4, totalRows - headerHeight - statusHeight);

	const directoryRows = buildTuiDirectoryRows({
		directory: state.directory,
		reachByHost: state.reachByHost,
		order: state.directoryOrder,
		nowMs: state.nowMs,
		activeThreadId: state.activeThreadId,
	});
	const needsYouGroups = sortAndGroupNeedsYou(
		Array.from(state.directory.attention.values()),
		state.directory.projects,
		state.hiddenNeedsYouIds,
	);
	const needsYouCount = needsYouGroups.reduce((sum, g) => sum + g.items.length, 0);
	const activeThread = state.activeThreadId
		? state.directory.threads.get(state.activeThreadId)
		: undefined;
	const latestReceiptProjection = state.latestReceipt
		? projectReceiptForModal(state.latestReceipt)
		: null;
	const pathname = state.history.current.parsed.pathname;
	const isCompact = state.layout.widthClass === "compact";
	const isWide = state.layout.widthClass === "wide";

	const headerText = fitText(
		`Hudson    Threads ${directoryRows.length}    Needs you ${needsYouCount}`,
		totalCols,
	);

	const renderPrimaryContent = (paneCols: number, paneRows: number) => {
		if (state.palette.open) {
			return renderTuiPaletteOverlay(h, {
				palette: state.palette,
				selectedIndex: state.paletteIndex,
				widthCols: paneCols,
				heightRows: paneRows,
				onPaletteInput: callbacks.onPaletteInput,
				onPaletteClose: callbacks.onPaletteClose,
			});
		}
		if (state.helpOpen) {
			return renderTuiHelpView(h, {
				widthCols: paneCols,
				heightRows: paneRows,
				onClose: callbacks.onHelpClose,
			});
		}
		if (pathname === "/needs-you") {
			return renderTuiNeedsYouView(h, {
				groups: needsYouGroups,
				selectedIndex: state.selectedNeedsYouIndex,
				widthCols: paneCols,
				heightRows: paneRows,
			});
		}
		return renderTuiThreadView(h, {
			thread: activeThread,
			newThreadDraft: state.newThreadDraft,
			rows: state.transcriptRows,
			liveTail: state.liveTail,
			interactions: state.interactions,
			dockFocused: state.activePane === "dock",
			composerText: state.composerText,
			latestReceipt: latestReceiptProjection,
			widthCols: paneCols,
			heightRows: paneRows,
			composerFocused: state.activePane === "composer",
			readOnly: state.lease.readOnly,
			onComposerInput: callbacks.onComposerInput,
			onComposerSubmit: callbacks.onComposerSubmit,
		});
	};

	const renderBody = () => {
		if (isCompact) {
			const showDirOnly =
				!state.palette.open &&
				!state.helpOpen &&
				state.activePane === "directory" &&
				pathname === "/";
			return h.box.style({ flexDirection: "row", width: totalCols, height: bodyHeight }).children(
				showDirOnly
					? renderTuiDirectoryView(h, {
							rows: directoryRows,
							widthCols: totalCols,
							heightRows: bodyHeight,
							focused: true,
							order: state.directoryOrder,
							onSelectThread: callbacks.onSelectThread,
						})
					: renderPrimaryContent(totalCols, bodyHeight),
			);
		}
		const sidebarCols = isWide
			? Math.max(24, Math.min(40, Math.floor(totalCols * 0.25)))
			: Math.max(22, Math.min(36, Math.floor(totalCols * 0.32)));
		const mainCols = Math.max(24, totalCols - sidebarCols);
		return h.box.style({ flexDirection: "row", width: totalCols, height: bodyHeight }).children(
			renderTuiDirectoryView(h, {
				rows: directoryRows,
				widthCols: sidebarCols,
				heightRows: bodyHeight,
				focused: state.activePane === "directory",
				order: state.directoryOrder,
				onSelectThread: callbacks.onSelectThread,
			}),
			renderPrimaryContent(mainCols, bodyHeight),
		);
	};

	return h.box
		.style({
			flexDirection: "column",
			width: totalCols,
			height: totalRows,
		})
		.children(
			h.box
				.style({ width: totalCols, height: headerHeight })
				.children(h.text.style({ fg: TUI_PALETTE.heading }).children(headerText)),
			renderBody(),
			renderTuiStatusBar(h, { state, widthCols: totalCols }),
		);
}

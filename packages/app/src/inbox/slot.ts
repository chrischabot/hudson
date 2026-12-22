import type * as Html from "@effect/ui/html/Html";
import { SkeletonRow, type ThemeMode } from "@hudson/ui";
import type { AgentPickerView } from "../agents/view.ts";
import type { documentView } from "../document/view.ts";
import type { ReviewView } from "../review/view.ts";
import type { boardView } from "../studio/view.ts";
import type { DecisionDockView } from "./decision-dock.ts";
import type { InboxBesideView } from "./detail-view.ts";
import type { InboxScreenView } from "./list-view.ts";

type InboxScreen = typeof InboxScreenView;

let loaded: InboxScreen | undefined;
let review: typeof ReviewView | undefined;
let picker: typeof AgentPickerView | undefined;
let besideView: typeof InboxBesideView | undefined;
let board: typeof boardView | undefined;
let plan: typeof documentView | undefined;
let dockView: typeof DecisionDockView | undefined;

export const provideInboxScreen = (
	screen: InboxScreen,
	preview: typeof ReviewView,
	agents: typeof AgentPickerView,
	beside: typeof InboxBesideView,
	studio: typeof boardView,
	document: typeof documentView,
	dock?: typeof DecisionDockView,
) => {
	loaded = screen;
	review = preview;
	picker = agents;
	besideView = beside;
	board = studio;
	plan = document;
	dockView = dock;
};

export const decisionDockSlot = <Msg>(
	h: Html.H<Msg>,
	options: Parameters<typeof DecisionDockView<Msg>>[1] | null,
) => (options === null ? null : (dockView?.(h, options) ?? null));

export const reviewSlot = <Msg>(
	h: Html.H<Msg>,
	options: Parameters<typeof ReviewView<Msg>>[1] | null,
) => (options === null ? null : (review?.(h, options).key("hudson-review") ?? null));

export const pickerSlot = <Msg>(
	h: Html.H<Msg>,
	options: Parameters<typeof AgentPickerView<Msg>>[1] | null,
) => (options === null ? null : (picker?.(h, options).key("hudson-agent-picker") ?? null));

export const besideSlot = <Msg>(
	h: Html.H<Msg>,
	{ data, emit }: Pick<Parameters<typeof InboxBesideView<Msg>>[1], "data" | "emit">,
) => {
	const { beside, detail } = data;
	return beside === null || detail?.itemId !== beside
		? null
		: (besideView?.(h, { data, detail, emit }) ?? null);
};

export const planSlot = <Msg>(
	h: Html.H<Msg>,
	{ data, emit }: Pick<Parameters<typeof InboxBesideView<Msg>>[1], "data" | "emit">,
	theme: ThemeMode,
) =>
	data.document === null
		? null
		: (plan?.(h, data.document, { emit, theme, nowMs: data.nowMs }) ?? null);

export const boardSlot = <Msg>(
	h: Html.H<Msg>,
	threadId: string,
	{ data, emit }: Pick<Parameters<typeof InboxBesideView<Msg>>[1], "data" | "emit">,
) => (data.board?.threadId === threadId ? (board?.(h, data.board, emit) ?? null) : null);

export const inboxSlot = <Msg>(
	h: Html.H<Msg>,
	options: Parameters<typeof InboxScreenView<Msg>>[1],
) =>
	loaded?.(h, options) ??
	h.section
		.attrs({ "data-slot": "inbox-waiting-room", "data-b1-placeholder": "true" })
		.children(h.h1.children("Inbox"), SkeletonRow(h, { lines: 3, showAvatar: true }));

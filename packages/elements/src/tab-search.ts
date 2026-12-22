import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import { renderIcon } from "@hudson/ui/icons";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { makeFocusCoordinator } from "./focus-coordinator.ts";

export const RECENTLY_CLOSED_CAP = 20;

export type TabSearchMode = "tabs" | "quick-open";

export interface RecentlyClosedTab {
	readonly id: string;
	readonly title: string;
	readonly subtitle?: string | undefined;
	readonly closedAtMs?: number | undefined;
}

export interface TabSearchItem {
	readonly id: string;
	readonly title: string;
	readonly subtitle?: string | undefined;
	readonly kind: "open" | "closed" | "file";
	readonly path?: string | undefined;
	readonly active?: boolean | undefined;
}

export function pushRecentlyClosedTab(
	history: readonly RecentlyClosedTab[],
	tab: RecentlyClosedTab,
	cap: number = RECENTLY_CLOSED_CAP,
): readonly RecentlyClosedTab[] {
	const deduped = history.filter((item) => item.id !== tab.id);
	return [tab, ...deduped].slice(0, Math.max(1, cap));
}

export function fuzzyMatchScore(query: string, target: string): number {
	const q = query.trim().toLowerCase();
	if (q.length === 0) return 1;
	const t = target.toLowerCase();
	const exactIdx = t.indexOf(q);
	if (exactIdx === 0) return 200 - Math.min(80, t.length);
	if (exactIdx > 0) return 120 - exactIdx - Math.min(40, t.length);
	let qi = 0;
	let score = 0;
	let prevMatch = -2;
	for (let ti = 0; ti < t.length && qi < q.length; ti++) {
		if (t[ti] === q[qi]) {
			const boundary =
				ti === 0 ||
				t[ti - 1] === "/" ||
				t[ti - 1] === "-" ||
				t[ti - 1] === "_" ||
				t[ti - 1] === " ";
			score += (ti === prevMatch + 1 ? 6 : 2) + (boundary ? 5 : 0);
			prevMatch = ti;
			qi++;
		}
	}
	return qi === q.length ? score : -1;
}

export function filterTabSearchItems(
	query: string,
	mode: TabSearchMode,
	openItems: readonly TabSearchItem[],
	recentlyClosed: readonly RecentlyClosedTab[],
	files: readonly TabSearchItem[],
): readonly TabSearchItem[] {
	const pool: readonly TabSearchItem[] =
		mode === "quick-open"
			? files
			: [
					...openItems,
					...recentlyClosed.slice(0, RECENTLY_CLOSED_CAP).map((c) => ({
						id: c.id,
						title: c.title,
						subtitle: c.subtitle ?? "Recently closed",
						kind: "closed" as const,
					})),
				];
	const trimmed = query.trim();
	if (trimmed.length === 0) return pool;
	return pool
		.map((item) => {
			const hay = `${item.title} ${item.path ?? ""} ${item.subtitle ?? ""}`;
			return { item, score: fuzzyMatchScore(trimmed, hay) };
		})
		.filter((entry) => entry.score >= 0)
		.sort((a, b) => b.score - a.score)
		.map((entry) => entry.item);
}

const TabSearchFocusMount = Mount.make(
	"HudsonTabSearchFocus",
	{ args: { open: Schema.Boolean } },
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			const focus = yield* makeFocusCoordinator();
			const focusInput = (isOpen: boolean) =>
				isOpen
					? focus.focusNow(() =>
							node.querySelector<HTMLInputElement>('input[data-slot="tab-search-input"]'),
						)
					: focus.cancel;
			yield* focusInput(args.open);
			yield* Stream.runForEach(changes, (next) => focusInput(next.open));
			return Component.noop;
		}),
);

export function TabSearchModal<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly open: boolean;
		readonly mode: TabSearchMode;
		readonly query: string;
		readonly selectedIndex: number;
		readonly items: readonly TabSearchItem[];
		readonly onQueryChange: (query: string) => Msg;
		readonly onSelectItem: (item: TabSearchItem) => Msg;
		readonly onMoveSelection: (delta: number) => Msg;
		readonly onModeChange?: ((mode: TabSearchMode) => Msg) | undefined;
		readonly onClose: Msg;
	},
) {
	if (!props.open) return null;
	const clampedIdx =
		props.items.length === 0
			? 0
			: Math.max(0, Math.min(props.items.length - 1, props.selectedIndex));
	const activeItem = props.items[clampedIdx];
	const placeholder =
		props.mode === "quick-open"
			? "Quick open file (Cmd+P)…"
			: "Search open & recently closed tabs (Cmd+Shift+A)…";

	return h.div
		.attrs({
			"data-slot": "tab-search-backdrop",
			"data-mode": props.mode,
			role: "dialog",
			"aria-modal": "true",
			"aria-label": props.mode === "quick-open" ? "Quick Open" : "Tab Search",
		})
		.style({
			position: "fixed",
			inset: "0",
			zIndex: "80",
			display: "flex",
			alignItems: "flex-start",
			justifyContent: "center",
			paddingTop: "12vh",
			background: "rgba(15, 23, 42, 0.24)",
		})
		.on("click", () => props.onClose)
		.onMount(TabSearchFocusMount({ open: props.open }))
		.children(
			h.div
				.attrs({ "data-slot": "tab-search-modal", "data-mode": props.mode })
				.style({
					width: "min(560px, 92vw)",
					background: "var(--mc-surface, #ffffff)",
					border: "1px solid var(--mc-line, #e5e5e7)",
					borderRadius: "10px",
					boxShadow: "0 16px 40px rgba(15, 23, 42, 0.16)",
					overflow: "hidden",
				})
				.on("click", () => undefined)
				.children(
					h.div
						.attrs({ "data-slot": "tab-search-header" })
						.style({
							display: "flex",
							alignItems: "center",
							gap: "8px",
							padding: "10px 12px",
							borderBottom: "1px solid var(--mc-line, #e5e5e7)",
						})
						.children(
							renderIcon(h, props.mode === "quick-open" ? "file" : "search", { size: 15 }),
							h.input
								.attrs({
									type: "text",
									"data-slot": "tab-search-input",
									value: props.query,
									placeholder,
									"aria-label": placeholder,
								})
								.style({
									flex: "1",
									border: "none",
									outline: "none",
									background: "transparent",
									fontSize: "13px",
									color: "var(--mc-ink, #17171a)",
								})
								.on("input", ({ value }) => props.onQueryChange(value))
								.on("keydown", (ev) => {
									if (ev.key === "Escape") return props.onClose;
									if (ev.key === "ArrowDown") return props.onMoveSelection(1);
									if (ev.key === "ArrowUp") return props.onMoveSelection(-1);
									if (ev.key === "Enter" && activeItem) return props.onSelectItem(activeItem);
									return undefined;
								}),
							props.onModeChange
								? h.div
										.attrs({ "data-slot": "tab-search-mode-switch" })
										.style({ display: "flex", gap: "4px" })
										.children(
											h.button
												.attrs({
													type: "button",
													"data-slot": "tab-search-mode",
													"data-active": String(props.mode === "tabs"),
												})
												.on("click", () => props.onModeChange?.("tabs"))
												.children("Tabs"),
											h.button
												.attrs({
													type: "button",
													"data-slot": "tab-search-mode",
													"data-active": String(props.mode === "quick-open"),
												})
												.on("click", () => props.onModeChange?.("quick-open"))
												.children("Files"),
										)
								: null,
						),
					h.div
						.attrs({ "data-slot": "tab-search-list", role: "listbox" })
						.style({ maxHeight: "320px", overflowY: "auto", padding: "6px" })
						.children(
							props.items.length === 0
								? h.div
										.attrs({ "data-slot": "tab-search-empty" })
										.style({
											padding: "18px 12px",
											fontSize: "12px",
											color: "var(--mc-muted, #6c7078)",
										})
										.children("No matching items.")
								: props.items.map((item, idx) =>
										h.button
											.key(`${item.kind}:${item.id}`)
											.attrs({
												type: "button",
												role: "option",
												"aria-selected": `${idx === clampedIdx}`,
												"data-slot": "tab-search-row",
												"data-kind": item.kind,
												"data-selected": String(idx === clampedIdx),
											})
											.style({
												width: "100%",
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												gap: "8px",
												padding: "7px 10px",
												borderRadius: "6px",
												border: "none",
												textAlign: "left",
												cursor: "pointer",
												background:
													idx === clampedIdx
														? "var(--mc-hover, rgba(36, 88, 198, 0.08))"
														: "transparent",
											})
											.on("click", () => props.onSelectItem(item))
											.children(
												h.span
													.attrs({ "data-slot": "tab-search-title" })
													.style({ fontSize: "13px", fontWeight: item.active ? "600" : "500" })
													.children(item.title),
												h.span
													.attrs({ "data-slot": "tab-search-meta" })
													.style({ fontSize: "11px", color: "var(--mc-muted, #6c7078)" })
													.children(
														item.kind === "closed"
															? "Closed"
															: item.kind === "file"
																? (item.path ?? "File")
																: (item.subtitle ?? "Open"),
													),
											),
									),
						),
				),
		);
}

export function renderWorkspaceTabSearch<Msg>(
	h: Html.H<Msg>,
	opts: {
		readonly open: boolean;
		readonly mode: TabSearchMode;
		readonly query: string;
		readonly selectedIndex: number;
		readonly directoryOrder: readonly string[];
		readonly getThread: (
			id: string,
		) => { readonly threadId: string; readonly title: string } | undefined;
		readonly currentThreadId?: string | undefined;
		readonly currentTitle: string;
		readonly recentlyClosed: readonly RecentlyClosedTab[];
		readonly files: readonly TabSearchItem[];
		readonly onQueryChange: (query: string) => Msg;
		readonly onSelectItem: (item: TabSearchItem) => Msg;
		readonly onMoveSelection: (delta: number) => Msg;
		readonly onModeChange?: ((mode: TabSearchMode) => Msg) | undefined;
		readonly onClose: Msg;
	},
) {
	const openTabs: TabSearchItem[] = opts.directoryOrder.flatMap((id) => {
		const t = opts.getThread(id);
		return t
			? [
					{
						id: t.threadId,
						title: t.title || "Untitled",
						kind: "open" as const,
						active: t.threadId === opts.currentThreadId,
					},
				]
			: [];
	});
	const closed = pushRecentlyClosedTab(opts.recentlyClosed, {
		id: "__current__",
		title: opts.currentTitle,
	}).filter((t) => t.id !== "__current__");
	return TabSearchModal(h, {
		open: opts.open,
		mode: opts.mode,
		query: opts.query,
		selectedIndex: opts.selectedIndex,
		items: filterTabSearchItems(opts.query, opts.mode, openTabs, closed, opts.files),
		onQueryChange: opts.onQueryChange,
		onSelectItem: opts.onSelectItem,
		onMoveSelection: opts.onMoveSelection,
		onModeChange: opts.onModeChange,
		onClose: opts.onClose,
	});
}

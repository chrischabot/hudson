import type * as Html from "@effect/ui/html/Html";
import type {
	SessionImportCandidate,
	SessionImportSourceError,
} from "@hudson/protocol/ssp/onboarding";
import { Badge, Banner, Button, Card, Input } from "@hudson/ui";

export interface OnboardingImportState {
	readonly loading?: boolean;
	readonly importing?: boolean;
	readonly progress?: number;
	readonly candidates: readonly SessionImportCandidate[];
	readonly selectedIds: readonly string[];
	readonly showAll?: boolean;
	readonly cursorQuery?: string;
	readonly cursorPage?: number;
	readonly errors?: readonly SessionImportSourceError[];
	readonly importedCount?: number;
}

const PRECHECK_LIMIT = 6;
const CURSOR_PAGE_SIZE = 100;

export function defaultSelectedImportIds(
	candidates: readonly SessionImportCandidate[],
): readonly string[] {
	return candidates
		.filter((c) => c.source === "claude_code" || c.source === "codex")
		.slice(0, PRECHECK_LIMIT)
		.map((c) => c.clientThreadId);
}

export function OnboardingImportPanel<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly state: OnboardingImportState;
		readonly onToggleCandidate: (clientThreadId: string, checked: boolean) => Msg;
		readonly onToggleShowAll: (showAll: boolean) => Msg;
		readonly onStartImport: (items: readonly SessionImportCandidate[]) => Msg;
		readonly onCursorQueryChange: (query: string) => Msg;
		readonly onCursorPageChange: (page: number) => Msg;
	},
) {
	const recent = options.state.candidates.filter(
		(c) => c.source === "claude_code" || c.source === "codex",
	);
	const cursorAll = options.state.candidates.filter((c) => c.source === "cursor");
	const cursorErrors = (options.state.errors ?? []).filter((e) => e.source === "cursor");
	if (
		recent.length === 0 &&
		cursorAll.length === 0 &&
		cursorErrors.length === 0 &&
		!options.state.loading
	) {
		return null;
	}
	const selectedSet = new Set(options.state.selectedIds);
	const visibleRecent = options.state.showAll ? recent : recent.slice(0, PRECHECK_LIMIT);
	const selectedItems = recent.filter((c) => selectedSet.has(c.clientThreadId));
	const cursorQuery = (options.state.cursorQuery ?? "").trim().toLowerCase();
	const filteredCursor = cursorQuery
		? cursorAll.filter((c) => c.title.toLowerCase().includes(cursorQuery))
		: cursorAll;
	const cursorPage = Math.max(0, options.state.cursorPage ?? 0);
	const pagedCursor = filteredCursor.slice(
		cursorPage * CURSOR_PAGE_SIZE,
		(cursorPage + 1) * CURSOR_PAGE_SIZE,
	);
	const progressPct = Math.max(0, Math.min(100, Math.round((options.state.progress ?? 0) * 100)));

	return h.div.attr("data-slot", "onboarding-import-panel").children(
		h.div.attrs({ "data-slot": "onboarding-or-divider", role: "separator" }).children("OR"),
		recent.length > 0 || options.state.loading
			? Card(h, {
					title: "Import recent sessions",
					description:
						"Bring active Claude Code or Codex sessions into Hudson without duplicating threads.",
					children: [
						options.state.loading
							? h.div
									.attrs({ "data-slot": "import-skeleton", "aria-busy": "true" })
									.children(
										h.span.attr("data-slot", "import-skeleton-row"),
										h.span.attr("data-slot", "import-skeleton-row"),
										h.span.attr("data-slot", "import-skeleton-row"),
									)
							: h.ul.attr("data-slot", "import-candidate-list").children(
									visibleRecent.map((c) =>
										h.li.key(c.clientThreadId).children(
											h.label.attr("data-slot", "setting-row").children(
												h.input
													.attrs({
														type: "checkbox",
														"data-import-candidate": c.clientThreadId,
														...(selectedSet.has(c.clientThreadId) ? { checked: "" } : {}),
													})
													.on("change", () =>
														options.onToggleCandidate(
															c.clientThreadId,
															!selectedSet.has(c.clientThreadId),
														),
													),
												h.span.children(c.title),
												Badge(h, {
													variant: "outline",
													children: c.source === "claude_code" ? "Claude Code" : "Codex",
												}),
											),
										),
									),
								),
						recent.length > PRECHECK_LIMIT
							? Button(h, {
									variant: "ghost",
									size: "sm",
									onPress: options.onToggleShowAll(!options.state.showAll),
									children: options.state.showAll ? "Show fewer" : `Show all ${recent.length}`,
								})
							: null,
						options.state.importing
							? h.div
									.attrs({
										role: "progressbar",
										"aria-valuemin": "0",
										"aria-valuemax": "100",
										"aria-valuenow": String(progressPct),
										"data-slot": "import-progress",
										style: `--progress: ${progressPct}%`,
									})
									.children(`${progressPct}%`)
							: null,
						options.state.importedCount !== undefined && options.state.importedCount > 0
							? h.p
									.attrs({ role: "status", "data-slot": "import-status" })
									.children(`Imported ${options.state.importedCount} session(s).`)
							: null,
					],
					footer: Button(h, {
						variant: "secondary",
						size: "sm",
						disabled: options.state.importing || selectedItems.length === 0,
						onPress: options.onStartImport(selectedItems),
						children: options.state.importing
							? "Importing…"
							: `Import ${selectedItems.length} selected`,
					}).attr("data-import-submit", "true"),
				})
			: null,
		cursorAll.length > 0 || cursorErrors.length > 0
			? h.details.attr("data-slot", "cursor-import-disclosure").children(
					h.summary.children(`Import a Cursor session (${cursorAll.length})`),
					cursorErrors.map((err, idx) =>
						Banner(h, {
							tone: "destructive",
							title: "Cursor database error",
							description: err.message,
						}).key(String(idx)),
					),
					Input(h, {
						type: "search",
						ariaLabel: "Search Cursor sessions",
						placeholder: "Search Cursor sessions…",
						value: options.state.cursorQuery ?? "",
						onUpdate: options.onCursorQueryChange,
					}),
					h.ul.attr("data-slot", "cursor-session-list").children(
						pagedCursor.map((c) =>
							h.li.key(c.clientThreadId).children(
								Button(h, {
									variant: "ghost",
									size: "sm",
									onPress: options.onStartImport([c]),
									children: c.title,
								}),
							),
						),
					),
					filteredCursor.length > CURSOR_PAGE_SIZE
						? h.div.attr("data-slot", "drawer-pagination").children(
								cursorPage > 0
									? Button(h, {
											variant: "outline",
											size: "sm",
											onPress: options.onCursorPageChange(cursorPage - 1),
											children: "Previous 100",
										})
									: null,
								(cursorPage + 1) * CURSOR_PAGE_SIZE < filteredCursor.length
									? Button(h, {
											variant: "outline",
											size: "sm",
											onPress: options.onCursorPageChange(cursorPage + 1),
											children: "Next 100",
										})
									: null,
							)
						: null,
				)
			: null,
	);
}

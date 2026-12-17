import type * as Html from "@effect/ui/html/Html";
import { type IconName, renderIcon } from "@hudson/ui";
import type {
	AppWorkspaceData,
	ThreadActionKind,
	ThreadViewData,
	WorkspaceViewCallbacks,
} from "./types.ts";

export const RENAME_POPOVER = "thread-rename-popover";

export const manageState = (data: AppWorkspaceData, threadId: string) => {
	const summary = data.directory.threads.get(threadId);
	return {
		pinned: (summary?.pinnedAt ?? null) !== null,
		archived: summary?.lifecycle === "archived",
	};
};

export function manageMenuItems<Msg>(
	h: Html.H<Msg>,
	thread: ThreadViewData,
	state: { readonly pinned: boolean; readonly archived: boolean },
	callbacks: WorkspaceViewCallbacks<Msg>,
	layout: { readonly separated: boolean },
) {
	const item = (icon: IconName, label: string, kind: ThreadActionKind) =>
		h.button
			.attrs({
				type: "button",
				"data-slot": "menu-action-item",
				"data-manage": kind,
				popovertarget: "thread-action-menu",
				popovertargetaction: "hide",
			})
			.on("click", () => callbacks.onThreadAction(thread.threadId, kind))
			.children(renderIcon(h, icon, { size: 15 }), h.span.children(label));
	return [
		layout.separated ? h.div.attrs({ "data-slot": "menu-separator", role: "separator" }) : null,
		item("thread", "Rename…", "rename"),
		item("pin", state.pinned ? "Unpin" : "Pin to top", "pin"),
		item("inbox", state.archived ? "Restore from archive" : "Archive", "archive"),
		item("arrow-down", "Export", "export"),
		h.div.attrs({ "data-slot": "menu-separator", role: "separator" }),
		item("trash", "Delete…", "delete").attr("data-variant", "destructive"),
	];
}

export function renameForm<Msg>(
	h: Html.H<Msg>,
	thread: ThreadViewData,
	callbacks: WorkspaceViewCallbacks<Msg>,
) {
	return h.form
		.attrs({
			id: RENAME_POPOVER,
			popover: "auto",
			"aria-label": "Rename thread",
			"data-slot": "thread-rename-popover",
		})
		.on("submit", ({ fields }) => callbacks.onThreadRename(thread.threadId, fields.title ?? ""))
		.children(
			h.label
				.attrs({ "data-slot": "thread-rename-label", for: `${RENAME_POPOVER}-input` })
				.children("Thread name"),
			h.input.attrs({
				id: `${RENAME_POPOVER}-input`,
				name: "title",
				type: "text",
				required: "",
				maxlength: "200",
				autocomplete: "off",
				value: thread.title.startsWith("thr_") ? "" : thread.title,
				"data-slot": "input",
			}),
			h.div.attr("data-slot", "thread-rename-actions").children(
				h.button
					.attrs({
						type: "button",
						"data-slot": "button",
						"data-variant": "ghost",
						"data-size": "sm",
						popovertarget: RENAME_POPOVER,
						popovertargetaction: "hide",
					})
					.children("Cancel"),
				h.button
					.attrs({
						type: "submit",
						"data-slot": "button",
						"data-variant": "default",
						"data-size": "sm",
					})
					.children("Save"),
			),
		);
}

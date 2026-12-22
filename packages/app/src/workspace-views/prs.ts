import type * as Html from "@effect/ui/html/Html";
import { Button, Empty } from "@hudson/ui";
import type { AppWorkspaceData, WorkspaceViewCallbacks } from "./types.ts";

export function PrsWorkbenchScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly data: AppWorkspaceData;
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
	},
) {
	const items = Array.from(options.data.deliverablesByThread?.entries() ?? []).flatMap(
		([threadId, chips]) =>
			chips.filter((chip) => chip.kind === "pr").map((chip) => ({ threadId, chip })),
	);
	return h.section.attrs({ "data-slot": "pr-workbench", "aria-label": "Pull requests" }).children(
		h.header.attr("data-slot", "pr-workbench-header").children(
			h.h1.children("Pull requests"),
			Button(h, {
				variant: "ghost",
				size: "sm",
				onPress: options.callbacks.onNavigate("/needs-you"),
				children: "Inbox",
			}),
		),
		items.length === 0
			? Empty(h, {
					icon: "git-branch",
					title: "No open pull requests",
					description: "Pull requests linked to your project threads appear here.",
				})
			: h.ul.attr("data-slot", "pr-workbench-list").children(
					items.map(({ threadId, chip }) =>
						h.li
							.key(`${threadId}:${chip.id}`)
							.attr("data-slot", "pr-workbench-item")
							.children(
								Button(h, {
									variant: "ghost",
									icon: "git-branch",
									onPress: options.callbacks.onNavigate(
										chip.href ?? `/t/${encodeURIComponent(threadId)}`,
									),
									children: chip.status ? `${chip.label} · ${chip.status}` : chip.label,
								}),
							),
					),
				),
	);
}

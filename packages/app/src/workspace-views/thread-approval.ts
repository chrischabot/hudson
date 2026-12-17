import type * as Html from "@effect/ui/html/Html";
import { Button, renderIcon } from "@hudson/ui";
import type { ThreadViewData, WorkspaceViewCallbacks } from "./types.ts";

export function renderThreadApproval<Msg>(
	h: Html.H<Msg>,
	thread: ThreadViewData,
	callbacks: WorkspaceViewCallbacks<Msg>,
) {
	const approval = thread.approval;
	if (approval === undefined) return null;
	const command = approval.tool === "exec_command";
	const busy = approval.submitting === true;
	const answer = (decision: "allow_once" | "deny") =>
		callbacks.onThreadApproval(thread.threadId, approval.interactionId, decision);
	return h.section
		.attrs({
			"data-slot": "thread-approval-host",
			role: "region",
			"aria-label": "Hudson needs your permission",
			...(busy ? { "aria-busy": "true" } : {}),
		})
		.children(
			h.div
				.attr("data-slot", "thread-approval-header")
				.children(
					renderIcon(h, "shield", { size: 16 }),
					h.strong.children(command ? "Run this command?" : "Allow this action?"),
				),
			h.p
				.attr("data-slot", "thread-approval-reason")
				.children("Hudson is waiting for you before it goes on."),
			h.pre
				.attr("data-slot", "thread-approval-detail")
				.children(h.code.children(approval.detail ?? approval.title)),
			approval.error !== undefined
				? h.p
						.attrs({ "data-slot": "thread-approval-error", role: "alert" })
						.children(approval.error)
				: null,
			h.div.attr("data-slot", "thread-approval-actions").children(
				Button(h, {
					variant: "outline",
					size: "sm",
					disabled: busy,
					onPress: answer("deny"),
					children: "Deny",
				}),
				Button(h, {
					variant: "default",
					size: "sm",
					disabled: busy,
					onPress: answer("allow_once"),
					children: command ? "Run it" : "Allow",
				}),
			),
		);
}

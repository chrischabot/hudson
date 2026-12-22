import type * as Html from "@effect/ui/html/Html";
import { Button, renderIcon } from "@hudson/ui";
import type { ThreadViewData, WorkspaceViewCallbacks } from "./types.ts";

export function renderThreadApproval<Msg>(
	h: Html.H<Msg>,
	thread: ThreadViewData,
	callbacks: WorkspaceViewCallbacks<Msg>,
) {
	const a = thread.approval;
	if (!a) return null;
	const cmd = a.tool === "exec_command";
	const busy = a.submitting === true;
	const truncated = (a as { readonly textBytes?: number | null }).textBytes != null;
	const answer = (d: "allow_once" | "deny") =>
		callbacks.onThreadApproval(thread.threadId, a.interactionId, d);
	return h.section
		.attrs({
			"data-slot": "thread-approval-host",
			...(truncated ? { "data-truncated-approval": "true" } : {}),
			role: "region",
			"aria-label": "Hudson needs your permission",
			...(busy ? { "aria-busy": "true" } : {}),
		})
		.children(
			h.div
				.attr("data-slot", "thread-approval-header")
				.children(
					renderIcon(h, "shield", { size: 16 }),
					h.strong.children(cmd ? "Run this command?" : "Allow this action?"),
				),
			h.p
				.attr("data-slot", "thread-approval-reason")
				.children("Hudson is waiting for you before it goes on."),
			h.pre
				.attr("data-slot", "thread-approval-detail")
				.children(h.code.children(a.detail ?? a.title)),
			a.error !== undefined
				? h.p.attrs({ "data-slot": "thread-approval-error", role: "alert" }).children(a.error)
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
					disabled: busy || truncated,
					onPress: answer("allow_once"),
					children: cmd ? "Run it" : "Allow",
				}),
			),
		);
}

import type * as Html from "@effect/ui/html/Html";
import { renderIcon } from "@hudson/ui";
import type { AppWorkspaceData, WorkspaceViewCallbacks } from "../workspace-views/types.ts";

// invariant(mission-control-12): a chat with Hudson keeps the choice in its menu. A chat with another agent names that agent in its header, and the name is the control.
export function threadAgentControls<Msg>(
	h: Html.H<Msg>,
	{ threadAgent }: AppWorkspaceData,
	threadId: string,
	{ onInbox }: Pick<WorkspaceViewCallbacks<Msg>, "onInbox">,
) {
	if (threadAgent?.threadId !== threadId) return {};
	const own = threadAgent.harness === "native";
	const named = own ? {} : { agentName: threadAgent.name, replySpeed: undefined };
	if (threadAgent.fixed) return named;
	const open = onInbox({ kind: "agents", id: "thread" });
	return own
		? {
				menuExtras: [
					h.button
						.attrs({
							type: "button",
							"data-slot": "menu-action-item",
							popovertarget: "thread-action-menu",
							popovertargetaction: "hide",
						})
						.on("click", () => open)
						.children(renderIcon(h, "user", { size: 15 }), h.span.children("Switch agent…")),
				],
			}
		: {
				...named,
				headerActions: [
					h.button
						.attrs({
							type: "button",
							"data-slot": "thread-agent",
							"data-agent-anchor": "thread",
							"aria-haspopup": "dialog",
							"aria-label": `${threadAgent.name}. Switch agent`,
						})
						.on("click", () => open)
						.children(threadAgent.name, renderIcon(h, "chevron-down", { size: 14 })),
				],
			};
}

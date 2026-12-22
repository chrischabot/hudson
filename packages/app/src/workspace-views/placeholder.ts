import type * as Html from "@effect/ui/html/Html";
import { SkeletonRow } from "@hudson/ui";
import type { AppWorkspaceData, HostScreensView, HostScreenTarget } from "./types.ts";

export const hostDisplayName = (
	data: Pick<AppWorkspaceData, "directory" | "hosts" | "settings">,
	hostId: string,
) =>
	data.directory.hosts.get(hostId)?.name ??
	data.hosts.find((item) => item.host.hostId === hostId)?.host.name ??
	(hostId === "host_local" || hostId === data.settings.hostId
		? "This computer"
		: "Another computer");

export function liveScreen<Msg>(
	h: Html.H<Msg>,
	target: HostScreenTarget,
	live: unknown,
	hostScreensRenderer?: HostScreensView,
) {
	return hostScreensRenderer?.replaces(target)
		? hostScreensRenderer.render(h, target, live)
		: h.p
				.attrs({ role: "status", "data-slot": "host-screen-loading" })
				.children("Loading from the host…");
}

export function renderB1Placeholder<Msg>(h: Html.H<Msg>, surface: string, handle?: string) {
	return h.section
		.attrs({
			"data-slot": "b1-ssr-placeholder",
			"data-b1-placeholder": "true",
			"data-surface": surface,
			...(handle !== undefined ? { "data-handle": handle } : {}),
		})
		.children(SkeletonRow(h, { lines: 3, showAvatar: true }));
}

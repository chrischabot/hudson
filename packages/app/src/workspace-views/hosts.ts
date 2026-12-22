import type * as Html from "@effect/ui/html/Html";
import { Badge, Button, Card, Empty } from "@hudson/ui";
import { hostDisplayName, liveScreen, renderB1Placeholder } from "./placeholder.ts";
import type { HostScreenItem, WorkspaceViewCallbacks } from "./types.ts";

export { hostDisplayName, liveScreen };

export function HostsScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly hosts: readonly HostScreenItem[];
		readonly activeHostId?: string;
		readonly hydrated: boolean;
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
	},
) {
	if (!options.hydrated) {
		return renderB1Placeholder(h, "hosts", options.activeHostId);
	}
	const filtered =
		options.activeHostId !== undefined
			? options.hosts.filter((item) => item.host.hostId === options.activeHostId)
			: options.hosts;

	return h.section
		.attrs({
			"data-slot": "hosts-screen",
			...(options.activeHostId !== undefined ? { "data-host-id": options.activeHostId } : {}),
		})
		.children(
			h.header.attr("data-slot", "index-header").children(
				h.h1.children(
					options.activeHostId !== undefined ? (filtered[0]?.host.name ?? "Host") : "Hosts",
				),
				Button(h, {
					size: "sm",
					icon: "plus",
					children: "Pair a device",
					onPress: options.callbacks.onNavigate("/pair"),
				}),
				Button(h, {
					variant: "secondary",
					size: "sm",
					icon: "radio",
					children: "Team sharing",
					onPress: options.callbacks.onTeamSharingEvent
						? options.callbacks.onTeamSharingEvent({ kind: "open" })
						: options.callbacks.onNavigate("/hosts#team-sharing"),
				}).attr("data-slot", "team-sharing-trigger"),
				options.callbacks.onAccountHalt !== undefined &&
					options.activeHostId === undefined &&
					filtered.length > 0
					? Button(h, {
							variant: "destructive",
							size: "sm",
							onPress: options.callbacks.onAccountHalt(!filtered.every((item) => item.halted)),
							children: filtered.every((item) => item.halted)
								? "Resume everything"
								: "Hold everything",
						}).attr("data-slot", "account-halt")
					: null,
			),
			filtered.length === 0
				? Empty(h, { icon: "host", title: "No hosts connected" })
				: h.div.attr("data-slot", "hosts-grid").children(
						filtered.map((item) =>
							h.div.key(item.host.hostId).children(
								Card(h, {
									title: item.host.name,
									description: `${item.host.kind} · v${item.host.version}`,
									headerExtra: h.div.attr("data-slot", "host-badges").children(
										Badge(h, {
											variant: item.reach === "reachable" ? "default" : "destructive",
											children: item.reach === "reachable" ? "Connected" : item.reach,
										}),
										item.directCarrier !== null
											? Badge(h, { variant: "secondary", children: item.directCarrier })
											: Badge(h, { variant: "outline", children: "Via relay" }),
										item.lastReceiptStatus !== undefined
											? Badge(h, {
													variant: "secondary",
													children: `${item.lastReceiptStatus}`,
												}).attr("data-slot", "host-receipt-badge")
											: null,
									),
									footer: Button(h, {
										variant: "destructive",
										size: "sm",
										onPress: options.callbacks.onHostHalt(item.host.hostId),
										children: item.halted ? "Resume" : "Halt",
									}),
								}),
							),
						),
					),
		);
}

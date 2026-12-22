import type * as Html from "@effect/ui/html/Html";
import { Banner, Button, Card, Input } from "@hudson/ui";
import type { PairViewData, WorkspaceViewCallbacks } from "./types.ts";

export function roomLinkTarget(raw: string): URL | undefined {
	const url = URL.parse(raw.trim());
	if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
	if (url.username || url.password) return undefined;
	return new URLSearchParams(url.hash.slice(1)).get("room") ? url : undefined;
}

export function PairScreenView<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly pair: PairViewData;
		readonly hydrated?: boolean;
		readonly callbacks: WorkspaceViewCallbacks<Msg>;
	},
) {
	const hydrated = options.hydrated ?? true;
	const link = hydrated ? options.pair.link : "";
	const valid = hydrated && roomLinkTarget(link) !== undefined;
	const error =
		options.pair.error ??
		(hydrated && link.trim().length > 0 && !valid
			? "Paste the full room link, including the part after #room=."
			: undefined);
	return h.section
		.attrs({
			"data-slot": "pair-screen",
			"data-link-valid": valid ? "true" : "false",
			...(!hydrated ? { "data-b1-placeholder": "true" } : {}),
		})
		.children(
			Card(h, {
				title: "Pair this device",
				description:
					"Run `hudson project open --no-browser` on your host and paste the room link it prints, or open that link on this device.",
				children: [
					Input(h, {
						value: link,
						placeholder: "https://…#room=…",
						ariaLabel: "Room link",
						onUpdate: options.callbacks.onPairLinkChange,
					}),
					error !== undefined
						? Banner(h, {
								tone: "destructive",
								title: "This is not a room link",
								description: error,
							}).attr("data-slot", "pair-error")
						: null,
				],
				footer: Button(h, {
					variant: "default",
					disabled: !valid,
					onPress: options.callbacks.onPairSubmit(link),
					children: "Open room",
				}),
			}),
		);
}

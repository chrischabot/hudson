import type * as Html from "@effect/ui/html/Html";
import { Badge } from "@hudson/ui";

type CreativeSurfaceMode = "board" | "whiteboard" | "split";

export function creativeCanvasBar<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly mode: CreativeSurfaceMode;
		readonly itemCount: number;
		readonly zoomPct?: number | undefined;
		readonly statusLabel?: string | undefined;
		readonly onModeSelect?: ((mode: CreativeSurfaceMode) => Msg) | undefined;
	},
) {
	return h.div
		.attrs({
			"data-slot": "creative-canvas-bar",
			"data-canvas-mode": props.mode,
		})
		.style({ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" })
		.children(
			h.div
				.style({ display: "inline-flex", alignItems: "center", gap: "6px" })
				.children(
					Badge(h, { variant: "outline", children: "Creative Canvas" }),
					h.span
						.attrs({ "data-slot": "creative-canvas-count" })
						.children(`${props.itemCount} items`),
					props.zoomPct !== undefined
						? h.span.attrs({ "data-slot": "creative-canvas-zoom" }).children(`${props.zoomPct}%`)
						: null,
					props.statusLabel
						? h.span.attrs({ "data-slot": "creative-canvas-status" }).children(props.statusLabel)
						: null,
				),
			props.onModeSelect
				? h.div
						.attrs({
							"data-slot": "creative-canvas-modes",
							role: "group",
							"aria-label": "Canvas mode",
						})
						.style({ display: "inline-flex", gap: "4px" })
						.children(
							(["board", "whiteboard", "split"] as const).map((m) =>
								h.button
									.key(m)
									.attrs({
										type: "button",
										"data-slot": "creative-canvas-mode",
										"data-mode": m,
										"aria-pressed": `${props.mode === m}`,
									})
									.on("click", () => props.onModeSelect?.(m))
									.children(m === "board" ? "Board" : m === "whiteboard" ? "Whiteboard" : "Both"),
							),
						)
				: null,
		);
}

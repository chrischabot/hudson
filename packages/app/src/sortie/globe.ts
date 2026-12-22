import type * as Html from "@effect/ui/html/Html";
import type { SortieHostNode, SortieMode, SortieNodeStatus, SortieRouteArc } from "./types.ts";

export interface ProjectedGlobePoint {
	readonly x: number;
	readonly y: number;
	readonly z: number;
	readonly visible: boolean;
}

const DEG_TO_RAD = Math.PI / 180;

export function projectGlobePoint(
	latDeg: number,
	lonDeg: number,
	yawRad: number,
	pitchRad: number,
	radius: number,
	cx = 160,
	cy = 120,
): ProjectedGlobePoint {
	const lat = latDeg * DEG_TO_RAD;
	const lon = lonDeg * DEG_TO_RAD + yawRad;
	const cosLat = Math.cos(lat);
	const x0 = cosLat * Math.sin(lon);
	const y0 = Math.sin(lat);
	const z0 = cosLat * Math.cos(lon);
	const cosPitch = Math.cos(pitchRad);
	const sinPitch = Math.sin(pitchRad);
	const y1 = y0 * cosPitch - z0 * sinPitch;
	const z1 = y0 * sinPitch + z0 * cosPitch;
	return {
		x: Number((cx + x0 * radius).toFixed(2)),
		y: Number((cy - y1 * radius).toFixed(2)),
		z: Number(z1.toFixed(4)),
		visible: z1 >= -0.05,
	};
}

function nodeColor(status: SortieNodeStatus): string {
	switch (status) {
		case "running":
			return "var(--status-info, #38bdf8)";
		case "waiting":
			return "var(--status-warning, #f0c674)";
		case "failed":
			return "var(--destructive, #ff9898)";
		case "offline":
			return "var(--muted-foreground, #8a8a8a)";
		case "idle":
			return "var(--status-success, #90c79f)";
	}
}

export function renderFleetGlobe<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly nodes: readonly SortieHostNode[];
		readonly arcs: readonly SortieRouteArc[];
		readonly yawRad: number;
		readonly pitchRad: number;
		readonly mode: SortieMode;
		readonly selectedHostId: string | null;
		readonly onSelectNode: (hostId: string) => Msg;
		readonly ariaLabel: string;
	},
) {
	const cx = 160;
	const cy = 120;
	const radius = 94;
	const projected = new Map<string, ProjectedGlobePoint>();
	for (const node of options.nodes) {
		projected.set(
			node.hostId,
			projectGlobePoint(node.latDeg, node.lonDeg, options.yawRad, options.pitchRad, radius, cx, cy),
		);
	}

	const parallels = [-45, 0, 45].map((lat) => {
		const pts: string[] = [];
		for (let lon = -180; lon <= 180; lon += 15) {
			const p = projectGlobePoint(lat, lon, options.yawRad, options.pitchRad, radius, cx, cy);
			if (p.visible) pts.push(`${pts.length === 0 ? "M" : "L"}${p.x} ${p.y}`);
		}
		return pts.join(" ");
	});

	const meridians = [-120, -60, 0, 60, 120].map((lon) => {
		const pts: string[] = [];
		for (let lat = -85; lat <= 85; lat += 10) {
			const p = projectGlobePoint(lat, lon, options.yawRad, options.pitchRad, radius, cx, cy);
			if (p.visible) pts.push(`${pts.length === 0 ? "M" : "L"}${p.x} ${p.y}`);
		}
		return pts.join(" ");
	});

	return h.div
		.attrs({
			"data-slot": "sortie-fleet-globe",
			"data-sortie-mode": options.mode,
		})
		.children(
			h.svg
				.attrs({
					viewBox: "0 0 320 240",
					width: "320",
					height: "240",
					role: "img",
					"aria-label": options.ariaLabel,
				})
				.children(
					h.circle.attrs({
						cx: String(cx),
						cy: String(cy),
						r: String(radius),
						fill: "none",
						stroke: "var(--border, #3d3d3d)",
						"stroke-width": "1.2",
					}),
					...parallels
						.filter((d) => d.length > 0)
						.map((d, idx) =>
							h.path.key(`lat-${idx}`).attrs({
								d,
								fill: "none",
								stroke: "var(--border, #3d3d3d)",
								"stroke-opacity": "0.45",
								"stroke-width": "0.75",
							}),
						),
					...meridians
						.filter((d) => d.length > 0)
						.map((d, idx) =>
							h.path.key(`lon-${idx}`).attrs({
								d,
								fill: "none",
								stroke: "var(--border, #3d3d3d)",
								"stroke-opacity": "0.35",
								"stroke-width": "0.75",
							}),
						),
					...options.arcs.map((arc) => {
						const from = projected.get(arc.fromHostId);
						const to = projected.get(arc.toHostId);
						if (!from || !to || (!from.visible && !to.visible)) return null;
						const mx = Number(((from.x + to.x) / 2).toFixed(2));
						const my = Number((Math.min(from.y, to.y) - 18).toFixed(2));
						return h.path.key(arc.id).attrs({
							d: `M${from.x} ${from.y} Q${mx} ${my} ${to.x} ${to.y}`,
							fill: "none",
							stroke: arc.active ? "var(--brand-baize, #38bdf8)" : "var(--muted-foreground, #777)",
							"stroke-width": arc.active ? "1.6" : "0.9",
							"stroke-dasharray": arc.carrier === "hub" ? "3 3" : "",
							"stroke-opacity": options.mode === "calm" ? "0.45" : "0.85",
						});
					}),
					...options.nodes.map((node) => {
						const p = projected.get(node.hostId);
						if (!p) return null;
						const selected = options.selectedHostId === node.hostId;
						const fill = nodeColor(node.status);
						return h.g
							.key(node.hostId)
							.attrs({
								"data-globe-node": node.hostId,
								"data-status": node.status,
								opacity: p.visible ? "1" : "0.28",
								style: "cursor:pointer",
							})
							.on("click", () => options.onSelectNode(node.hostId))
							.children(
								selected
									? h.circle.attrs({
											cx: String(p.x),
											cy: String(p.y),
											r: "9",
											fill: "none",
											stroke: fill,
											"stroke-width": "1.2",
										})
									: null,
								h.circle.attrs({
									cx: String(p.x),
									cy: String(p.y),
									r: node.status === "running" ? "5" : "4",
									fill,
								}),
								h.svgText
									.attrs({
										x: String(p.x + 8),
										y: String(p.y + 3),
										fill: "var(--foreground, #eee)",
										"font-size": "10",
										"font-family": "var(--font-mono, monospace)",
									})
									.children(node.label),
							);
					}),
				),
		);
}

import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { STAGE_KINDS, type StageKind } from "@hudson/protocol/agents";
import type { ChartKind, TeamProposalCardProps, UiTone } from "@hudson/shared/ui-catalog";
import { Badge, Button, Card } from "./primitives.ts";

const GAP_MAP: Readonly<Record<string, string>> = {
	none: "0",
	xs: "0.25rem",
	sm: "0.5rem",
	md: "0.75rem",
	lg: "1.25rem",
};
const FLEX_MAP: Readonly<Record<string, string>> = {
	start: "flex-start",
	center: "center",
	end: "flex-end",
	stretch: "stretch",
	between: "space-between",
};

export function UiStack<Msg, R = never>(
	h: Html.H<Msg>,
	props: {
		readonly direction?: "vertical" | "horizontal" | undefined;
		readonly gap?: "none" | "xs" | "sm" | "md" | "lg" | undefined;
		readonly align?: "start" | "center" | "end" | "stretch" | undefined;
		readonly justify?: "start" | "center" | "end" | "between" | undefined;
		readonly wrap?: boolean | undefined;
		readonly children: View.Content<Msg, R> | readonly View.Content<Msg, R>[];
	},
) {
	const dir = props.direction ?? "vertical";
	return h.div
		.attrs({ "data-slot": "ui-stack", "data-direction": dir })
		.style({
			display: "flex",
			flexDirection: dir === "horizontal" ? "row" : "column",
			gap: GAP_MAP[props.gap ?? "md"] ?? "0.75rem",
			alignItems: FLEX_MAP[props.align ?? "stretch"] ?? "stretch",
			justifyContent: FLEX_MAP[props.justify ?? "start"] ?? "flex-start",
			...(props.wrap ? { flexWrap: "wrap" } : {}),
		})
		.children(props.children);
}

export function UiGrid<Msg, R = never>(
	h: Html.H<Msg>,
	props: {
		readonly columns?: 1 | 2 | 3 | 4 | undefined;
		readonly gap?: "none" | "xs" | "sm" | "md" | "lg" | undefined;
		readonly children: View.Content<Msg, R> | readonly View.Content<Msg, R>[];
	},
) {
	const columns = props.columns ?? 2;
	return h.div
		.attrs({ "data-slot": "ui-grid", "data-columns": String(columns) })
		.style({
			display: "grid",
			gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
			gap: GAP_MAP[props.gap ?? "md"] ?? "0.75rem",
		})
		.children(props.children);
}

export function UiHeading<Msg>(
	h: Html.H<Msg>,
	props: { readonly text: string; readonly level?: 1 | 2 | 3 | undefined },
) {
	return (props.level === 1 ? h.h1 : props.level === 3 ? h.h3 : h.h2)
		.attr("data-slot", "ui-heading")
		.children(props.text);
}

export function UiText<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly text: string;
		readonly tone?: UiTone | undefined;
		readonly size?: "xs" | "sm" | "base" | undefined;
		readonly mono?: boolean | undefined;
	},
) {
	return h.p
		.attrs({
			"data-slot": "ui-text",
			"data-tone": props.tone ?? "default",
			"data-size": props.size ?? "base",
			...(props.mono === true ? { "data-mono": "true" } : {}),
		})
		.children(props.text);
}

export function UiMetric<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly label: string;
		readonly value: string | number;
		readonly delta?: string | undefined;
		readonly trend?: "up" | "down" | "neutral" | undefined;
		readonly detail?: string | undefined;
	},
) {
	return h.div
		.attrs({
			"data-slot": "ui-metric",
			...(props.trend !== undefined ? { "data-trend": props.trend } : {}),
		})
		.children(
			h.span.attr("data-slot", "ui-metric-label").children(props.label),
			h.strong
				.attrs({ "data-slot": "ui-metric-value", "data-tabular": "true" })
				.children(String(props.value)),
			props.delta !== undefined
				? h.span
						.attrs({
							"data-slot": "ui-metric-delta",
							"data-trend": props.trend ?? "neutral",
							"data-tabular": "true",
						})
						.children(props.delta)
				: null,
			props.detail !== undefined
				? h.p.attr("data-slot", "ui-metric-detail").children(props.detail)
				: null,
		);
}

export function UiKeyValueList<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly items: readonly {
			readonly label: string;
			readonly value: string | number | boolean;
			readonly mono?: boolean | undefined;
			readonly badge?: string | undefined;
		}[];
		readonly compact?: boolean | undefined;
	},
) {
	return h.dl
		.attrs({
			"data-slot": "ui-key-value-list",
			...(props.compact === true ? { "data-compact": "true" } : {}),
		})
		.children(
			props.items.map((item) =>
				h.div.attr("data-slot", "ui-key-value-row").children(
					h.dt.attr("data-slot", "ui-key-value-label").children(item.label),
					h.dd
						.attrs({
							"data-slot": "ui-key-value-value",
							...(item.mono === true ? { "data-mono": "true" } : {}),
						})
						.children(
							String(item.value),
							item.badge !== undefined
								? Badge(h, { variant: "outline", children: item.badge })
								: null,
						),
				),
			),
		);
}

export function UiCodeBlock<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly code: string;
		readonly language?: string | undefined;
		readonly title?: string | undefined;
		readonly onCopy?: Msg | undefined;
	},
) {
	return h.figure
		.attrs({
			"data-slot": "ui-code-block",
			...(props.language !== undefined ? { "data-language": props.language } : {}),
		})
		.children(
			props.title !== undefined || props.language !== undefined || props.onCopy !== undefined
				? h.figcaption.attr("data-slot", "ui-code-block-header").children(
						props.title !== undefined ? h.span.children(props.title) : null,
						props.language !== undefined
							? Badge(h, { variant: "outline", children: props.language })
							: null,
						props.onCopy !== undefined
							? Button(h, {
									variant: "ghost",
									size: "sm",
									icon: "copy",
									onPress: props.onCopy,
									children: "Copy",
								})
							: null,
					)
				: null,
			h.pre.attr("data-slot", "code-block-content").children(h.code.children(props.code)),
		);
}

export function UiChart<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly kind: ChartKind;
		readonly title?: string | undefined;
		readonly unit?: string | undefined;
		readonly height?: number | undefined;
		readonly data: readonly {
			readonly label: string;
			readonly value: number;
			readonly series?: string | undefined;
		}[];
	},
) {
	const height = Math.max(120, Math.min(480, props.height ?? 180));
	const [width, pad] = [320, 16];
	const [plotW, plotH] = [width - pad * 2, height - pad * 2];
	const maxVal = Math.max(1, ...props.data.map((d) => Math.abs(d.value)));
	const count = Math.max(1, props.data.length);
	const points = props.data.map((datum, idx) => ({
		x: count === 1 ? pad + plotW / 2 : pad + (idx / (count - 1)) * plotW,
		y: pad + plotH - (Math.max(0, datum.value) / maxVal) * plotH,
		datum,
	}));
	const fixed = (n: number) => n.toFixed(1);
	const polylinePoints = points.map((pt) => `${fixed(pt.x)},${fixed(pt.y)}`).join(" ");
	const baseY = fixed(pad + plotH);
	const areaPath =
		points.length > 0
			? `M ${fixed(points[0]?.x ?? pad)} ${baseY} ${points.map((pt) => `L ${fixed(pt.x)} ${fixed(pt.y)}`).join(" ")} L ${fixed(points[points.length - 1]?.x ?? pad)} ${baseY} Z`
			: "";

	const chartNodes =
		props.kind === "bar"
			? props.data.map((datum, idx) => {
					const step = plotW / count;
					const barW = Math.max(6, step * 0.65);
					const barH = (Math.max(0, datum.value) / maxVal) * plotH;
					return h.rect.attrs({
						x: fixed(pad + idx * step + (step - barW) / 2),
						y: fixed(pad + plotH - barH),
						width: fixed(barW),
						height: fixed(Math.max(1, barH)),
						rx: "2",
						fill: "var(--chart-1)",
						"data-slot": "ui-chart-bar",
						"data-label": datum.label,
					});
				})
			: [
					props.kind === "area" && areaPath.length > 0
						? h.path.attrs({
								d: areaPath,
								fill: "var(--chart-1)",
								"fill-opacity": "0.2",
								"data-slot": "ui-chart-area",
							})
						: null,
					h.polyline.attrs({
						points: polylinePoints,
						fill: "none",
						stroke: "var(--chart-1)",
						"stroke-width": "2",
						"data-slot": "ui-chart-line",
					}),
				];

	return h.figure.attrs({ "data-slot": "ui-chart", "data-chart-kind": props.kind }).children(
		props.title !== undefined
			? h.figcaption.attr("data-slot", "ui-chart-title").children(props.title)
			: null,
		h.svg
			.attrs({
				role: "img",
				"aria-label": props.title ?? `${props.kind} chart`,
				viewBox: `0 0 ${width} ${height}`,
				width: String(width),
				height: String(height),
				"data-slot": "ui-chart-svg",
			})
			.children(chartNodes),
		h.ul
			.attr("data-slot", "ui-chart-legend")
			.children(
				props.data.map((d) =>
					h.li
						.attrs({ "data-slot": "ui-chart-datum", "data-tabular": "true" })
						.children(
							h.span.children(d.label),
							h.span.children(
								props.unit !== undefined ? `${d.value} ${props.unit}` : String(d.value),
							),
						),
				),
			),
	);
}

export function UiStageTrack<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly stages: readonly {
			readonly label: string;
			readonly state: "done" | "current" | "pending" | "failed" | "cancelled";
			readonly detail?: string | undefined;
		}[];
		readonly compact?: boolean | undefined;
	},
) {
	return h.ol
		.attrs({ "data-slot": "ui-stage-track", ...(props.compact ? { "data-compact": "true" } : {}) })
		.children(
			props.stages.map((stage) =>
				h.li
					.attrs({
						"data-slot": "ui-stage-item",
						"data-state": stage.state,
						...(stage.state === "current" ? { "aria-current": "step" } : {}),
					})
					.children(
						h.span.attr("data-slot", "ui-stage-label").children(stage.label),
						stage.detail !== undefined
							? h.span.attr("data-slot", "ui-stage-detail").children(stage.detail)
							: null,
					),
			),
		);
}

export function UiTimeSpanBar<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly startLabel: string;
		readonly endLabel: string;
		readonly blocks: readonly {
			readonly label: string;
			readonly startPct: number;
			readonly widthPct: number;
			readonly tone?: "default" | "brass" | "baize" | "muted" | undefined;
		}[];
	},
) {
	const pct = (v: number, min: number) => `${Math.max(min, Math.min(100, v))}%`;
	return h.div.attr("data-slot", "ui-time-span-bar").children(
		h.div
			.attr("data-slot", "ui-time-span-track")
			.style({ position: "relative", height: "1.5rem", width: "100%" })
			.children(
				props.blocks.map((b) =>
					h.div
						.attrs({ "data-slot": "ui-time-span-block", "data-tone": b.tone ?? "default" })
						.style({ position: "absolute", left: pct(b.startPct, 0), width: pct(b.widthPct, 1) })
						.children(b.label),
				),
			),
		h.div
			.attr("data-slot", "ui-time-span-axis")
			.children(h.span.children(props.startLabel), h.span.children(props.endLabel)),
	);
}

export function UiEmailPreview<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly from: string;
		readonly to: readonly string[];
		readonly cc?: readonly string[] | undefined;
		readonly subject: string;
		readonly body: string;
		readonly state: "draft" | "sent" | "received";
		readonly timestamp?: string | undefined;
	},
) {
	return h.article
		.attrs({ "data-slot": "ui-email-preview", "data-email-state": props.state })
		.children(
			h.header.attr("data-slot", "ui-email-header").children(
				h.strong.children(props.subject),
				Badge(h, {
					variant: props.state === "draft" ? "warning" : "secondary",
					children: props.state,
				}),
				props.timestamp !== undefined ? h.time.children(props.timestamp) : null,
			),
			h.div
				.attr("data-slot", "ui-email-meta")
				.children(
					h.div.children(`From: ${props.from}`),
					h.div.children(`To: ${props.to.join(", ")}`),
					props.cc !== undefined && props.cc.length > 0
						? h.div.children(`Cc: ${props.cc.join(", ")}`)
						: null,
				),
			h.div.attr("data-slot", "ui-email-body").children(props.body),
		);
}

export function UiSplitBar<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly segments: readonly {
			readonly label: string;
			readonly value: number;
			readonly displayValue?: string | undefined;
			readonly tone?: UiTone | undefined;
		}[];
		readonly caption?: string | undefined;
	},
) {
	const total = Math.max(
		1,
		props.segments.reduce((acc, seg) => acc + Math.max(0, seg.value), 0),
	);
	return h.figure.attr("data-slot", "ui-split-bar").children(
		h.div
			.attr("data-slot", "ui-split-bar-track")
			.style({ display: "flex", width: "100%", overflow: "hidden" })
			.children(
				props.segments.map((seg) =>
					h.div
						.attrs({
							"data-slot": "ui-split-bar-segment",
							"data-tone": seg.tone ?? "default",
							"aria-label": `${seg.label}: ${seg.displayValue ?? seg.value}`,
						})
						.style({ width: `${((Math.max(0, seg.value) / total) * 100).toFixed(2)}%` }),
				),
			),
		h.ul
			.attr("data-slot", "ui-split-bar-legend")
			.children(
				props.segments.map((seg) =>
					h.li
						.attrs({ "data-slot": "ui-split-bar-item", "data-tabular": "true" })
						.children(`${seg.label}: ${seg.displayValue ?? seg.value}`),
				),
			),
		props.caption !== undefined
			? h.figcaption.attr("data-slot", "ui-split-bar-caption").children(props.caption)
			: null,
	);
}

export function UiGauge<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly label?: string | undefined;
		readonly value: number;
		readonly min?: number | undefined;
		readonly max?: number | undefined;
		readonly valueLabel?: string | undefined;
		readonly leftLabel?: string | undefined;
		readonly rightLabel?: string | undefined;
		readonly zones?: number | undefined;
		readonly tone?: "default" | "brass" | "baize" | "destructive" | undefined;
	},
) {
	const min = props.min ?? 0;
	const max = props.max !== undefined && props.max > min ? props.max : min + 100;
	const clamped = Math.max(min, Math.min(max, props.value));
	const c = Math.PI * 52;
	const dash = `${(((clamped - min) / (max - min)) * c).toFixed(1)} ${c.toFixed(1)}`;
	const arc = {
		d: "M 12 64 A 52 52 0 0 1 116 64",
		fill: "none",
		"stroke-width": "8",
		"stroke-linecap": "round",
	};
	return h.div
		.attrs({
			"data-slot": "ui-gauge",
			"data-tone": props.tone ?? "default",
			"data-zones": String(Math.max(2, Math.min(6, props.zones ?? 3))),
			role: "meter",
			"aria-valuemin": String(min),
			"aria-valuemax": String(max),
			"aria-valuenow": String(clamped),
			...(props.label !== undefined ? { "aria-label": props.label } : {}),
			...(props.valueLabel !== undefined ? { "aria-valuetext": props.valueLabel } : {}),
		})
		.children(
			props.label !== undefined
				? h.span.attr("data-slot", "ui-gauge-label").children(props.label)
				: null,
			h.svg
				.attrs({
					viewBox: "0 0 128 72",
					width: "128",
					height: "72",
					"aria-hidden": "true",
					"data-slot": "ui-gauge-svg",
				})
				.children(
					h.path.attrs({ ...arc, stroke: "var(--muted)" }),
					h.path.attrs({
						...arc,
						stroke: "var(--brand-baize)",
						"stroke-dasharray": dash,
						"data-slot": "ui-gauge-arc",
					}),
				),
			h.strong
				.attrs({ "data-slot": "ui-gauge-value", "data-tabular": "true" })
				.children(props.valueLabel ?? String(clamped)),
			props.leftLabel !== undefined || props.rightLabel !== undefined
				? h.div
						.attr("data-slot", "ui-gauge-bounds")
						.children(
							h.span.children(props.leftLabel ?? String(min)),
							h.span.children(props.rightLabel ?? String(max)),
						)
				: null,
		);
}

export function UiCheckGrid<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly columns?: number | undefined;
		readonly headers?: readonly string[] | undefined;
		readonly cells: readonly {
			readonly state: "done" | "missed" | "quiet" | "active";
			readonly label?: string | undefined;
		}[];
		readonly caption?: string | undefined;
	},
) {
	const columns = Math.max(1, Math.min(14, props.columns ?? 7));
	const gridStyle = { display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` };
	return h.figure.attr("data-slot", "ui-check-grid").children(
		props.headers !== undefined && props.headers.length > 0
			? h.div
					.attr("data-slot", "ui-check-grid-headers")
					.style(gridStyle)
					.children(props.headers.map((header) => h.span.children(header)))
			: null,
		h.div
			.attr("data-slot", "ui-check-grid-cells")
			.style(gridStyle)
			.children(
				props.cells.map((cell) =>
					h.span
						.attrs({
							"data-slot": "ui-check-grid-cell",
							"data-state": cell.state,
							...(cell.label !== undefined ? { "aria-label": `${cell.label}: ${cell.state}` } : {}),
						})
						.children(cell.label ?? ""),
				),
			),
		props.caption !== undefined
			? h.figcaption.attr("data-slot", "ui-check-grid-caption").children(props.caption)
			: null,
	);
}

export function UiComparisonCard<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly options: readonly {
			readonly label: string;
			readonly title: string;
			readonly subtitle?: string | undefined;
			readonly price?: string | undefined;
			readonly recommended?: boolean | undefined;
			readonly highlights?: readonly string[] | undefined;
			readonly terms?: string | undefined;
		}[];
		readonly footnote?: string | undefined;
	},
) {
	return h.div.attr("data-slot", "ui-comparison-card").children(
		h.div
			.attr("data-slot", "ui-comparison-grid")
			.style({
				display: "grid",
				gridTemplateColumns: `repeat(${props.options.length}, minmax(0, 1fr))`,
				gap: "0.75rem",
			})
			.children(
				props.options.map((opt) =>
					Card(h, {
						surface: opt.recommended === true ? "salver" : "default",
						size: "sm",
						title: opt.title,
						description: opt.subtitle,
						children: h.div
							.attr("data-slot", "ui-comparison-option")
							.children(
								Badge(h, { variant: opt.recommended ? "warning" : "outline", children: opt.label }),
								opt.price !== undefined
									? h.strong.attr("data-tabular", "true").children(opt.price)
									: null,
								opt.highlights?.length
									? h.ul.children(opt.highlights.map((item) => h.li.children(item)))
									: null,
								opt.terms !== undefined ? h.small.children(opt.terms) : null,
							),
					}),
				),
			),
		props.footnote !== undefined
			? h.p.attr("data-slot", "ui-comparison-footnote").children(props.footnote)
			: null,
	);
}

export function UiProvenanceFooter<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly source: string;
		readonly checkedAt?: string | undefined;
		readonly note?: string | undefined;
	},
) {
	return h.footer
		.attr("data-slot", "ui-provenance-footer")
		.children(
			h.span.attr("data-slot", "ui-provenance-source").children(props.source),
			props.checkedAt !== undefined
				? h.time.attr("data-slot", "ui-provenance-checked-at").children(props.checkedAt)
				: null,
			props.note !== undefined
				? h.span.attr("data-slot", "ui-provenance-note").children(props.note)
				: null,
		);
}

export interface UiTeamProposalCardProps<Msg> {
	readonly proposal: TeamProposalCardProps;
	readonly customRoleDraft?: string | undefined;
	readonly onChangeName?: ((name: string) => Msg) | undefined;
	readonly onChangeBaseBranch?: ((branch: string) => Msg) | undefined;
	readonly onChangeRoleStage?: ((roleId: string, stage: StageKind) => Msg) | undefined;
	readonly onPickRoleAgent?: ((roleId: string) => Msg) | undefined;
	readonly onRemoveRole?: ((roleId: string) => Msg) | undefined;
	readonly onCustomRoleDraft?: ((value: string) => Msg) | undefined;
	readonly onAddCustomRole?: ((slug: string) => Msg) | undefined;
	readonly onLaunch?: Msg | undefined;
}

export function UiTeamProposalCard<Msg>(h: Html.H<Msg>, props: UiTeamProposalCardProps<Msg>) {
	const { proposal } = props;
	const disabled = proposal.launchDisabled === true || proposal.launched === true;
	const badge = (text: string | false, variant: "outline" | "secondary" = "outline") =>
		text ? Badge(h, { variant, children: text }) : null;
	const tf = (slot: string, label: string, val: string, fn?: (v: string) => Msg, ph?: string) =>
		fn
			? h.input
					.attrs({
						type: "text",
						"data-slot": slot,
						"aria-label": label,
						...(ph ? { placeholder: ph } : {}),
					})
					.value(val)
					.on("input", ({ value }) => fn(value))
			: null;
	const slotBtn = (
		slot: string,
		variant: "default" | "secondary" | "outline" | "ghost",
		children: string,
		onPress?: Msg,
	) =>
		Button(h, {
			variant,
			size: slot === "team-proposal-launch" ? "default" : "sm",
			disabled,
			...(onPress !== undefined ? { onPress } : {}),
			children,
		}).attrs({ "data-slot": slot });
	let section = h.section.attrs({
		"data-slot": "team-proposal-card",
		"data-proposal-id": proposal.proposalId,
		...(proposal.launched ? { "data-launched": "true" } : {}),
	});
	if (props.onLaunch !== undefined && !disabled) {
		section = section.on("keydown", (ev: unknown) => {
			const e = ev as {
				metaKey?: boolean;
				ctrlKey?: boolean;
				key?: string;
				preventDefault?: () => void;
			};
			if (!(e.metaKey || e.ctrlKey) || e.key !== "Enter") return undefined;
			e.preventDefault?.();
			return props.onLaunch;
		});
	}
	return section.children(
		Card(h, {
			surface: "salver",
			size: "default",
			title: proposal.name,
			description: proposal.goal,
			children: [
				h.div
					.attr("data-slot", "team-proposal-meta")
					.children(
						tf("team-proposal-name", "Project name", proposal.name, props.onChangeName),
						props.onChangeBaseBranch
							? tf(
									"team-proposal-base-branch",
									"Base branch",
									proposal.baseBranch ?? "",
									props.onChangeBaseBranch,
									"Base branch (e.g. main)",
								)
							: badge(Boolean(proposal.baseBranch) && `base: ${proposal.baseBranch ?? ""}`),
						badge(proposal.autoCaptain && "Captain included", "secondary"),
					),
				h.ul.attr("data-slot", "team-proposal-roles").children(
					proposal.roles.map((role) =>
						h.li
							.key(role.id)
							.attrs({
								"data-slot": "team-proposal-role",
								"data-role-id": role.roleId,
								...(role.custom ? { "data-custom-role": "true" } : {}),
							})
							.children(
								h.div
									.attr("data-slot", "team-proposal-role-title")
									.children(
										h.strong.children(role.title),
										badge(role.custom && role.roleId),
										badge(role.readOnly && "read-only", "secondary"),
										badge(role.ownedPaths.length > 0 && role.ownedPaths.join(", ")),
									),
								props.onChangeRoleStage
									? h.select
											.attrs({
												"data-slot": "team-proposal-stage",
												"aria-label": `Stage for ${role.title}`,
											})
											.on("change", ({ value }) =>
												props.onChangeRoleStage?.(role.id, value as StageKind),
											)
											.children(
												STAGE_KINDS.map((k) =>
													h.option
														.attrs({ value: k, ...(k === role.stage ? { selected: "" } : {}) })
														.children(k),
												),
											)
									: Badge(h, { variant: "outline", children: role.stage }),
								slotBtn(
									"team-proposal-pick-agent",
									"outline",
									`${role.harness} · ${role.model}`,
									props.onPickRoleAgent?.(role.id),
								).attr("data-agent-anchor", `proposal-role-${role.id}`),
								props.onRemoveRole && proposal.roles.length > 1
									? slotBtn(
											"team-proposal-remove-role",
											"ghost",
											"Remove",
											props.onRemoveRole(role.id),
										)
									: null,
							),
					),
				),
				props.onAddCustomRole
					? h.div.attr("data-slot", "team-proposal-custom-bar").children(
							tf(
								"team-proposal-custom-input",
								"Custom role slug",
								props.customRoleDraft ?? "",
								(v) => props.onCustomRoleDraft?.(v) as Msg,
								"Add custom:<slug> role",
							),
							slotBtn(
								"team-proposal-add-custom",
								"secondary",
								"Add custom role",
								props.onAddCustomRole(props.customRoleDraft ?? ""),
							),
						)
					: null,
				h.div
					.attr("data-slot", "team-proposal-actions")
					.children(
						slotBtn(
							"team-proposal-launch",
							"default",
							proposal.launched ? "Launched" : "Launch Team (⌘⏎)",
							props.onLaunch,
						),
					),
			],
		}),
	);
}

export const TeamProposalCard = UiTeamProposalCard;

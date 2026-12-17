import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import type { ChartKind, UiTone } from "@hudson/shared/ui-catalog";
import { Badge, Button, Card } from "./primitives.ts";

const GAP_MAP: Readonly<Record<string, string>> = {
	none: "0",
	xs: "0.25rem",
	sm: "0.5rem",
	md: "0.75rem",
	lg: "1.25rem",
};

const ALIGN_MAP: Readonly<Record<string, string>> = {
	start: "flex-start",
	center: "center",
	end: "flex-end",
	stretch: "stretch",
};

const JUSTIFY_MAP: Readonly<Record<string, string>> = {
	start: "flex-start",
	center: "center",
	end: "flex-end",
	between: "space-between",
};

interface UiStackProps<Msg, R = never> {
	readonly direction?: "vertical" | "horizontal" | undefined;
	readonly gap?: "none" | "xs" | "sm" | "md" | "lg" | undefined;
	readonly align?: "start" | "center" | "end" | "stretch" | undefined;
	readonly justify?: "start" | "center" | "end" | "between" | undefined;
	readonly wrap?: boolean | undefined;
	readonly children: View.Content<Msg, R> | readonly View.Content<Msg, R>[];
}

export function UiStack<Msg, R = never>(h: Html.H<Msg>, props: UiStackProps<Msg, R>) {
	const dir = props.direction ?? "vertical";
	return h.div
		.attrs({ "data-slot": "ui-stack", "data-direction": dir })
		.style({
			display: "flex",
			flexDirection: dir === "horizontal" ? "row" : "column",
			gap: GAP_MAP[props.gap ?? "md"] ?? "0.75rem",
			alignItems: ALIGN_MAP[props.align ?? "stretch"] ?? "stretch",
			justifyContent: JUSTIFY_MAP[props.justify ?? "start"] ?? "flex-start",
			...(props.wrap === true ? { flexWrap: "wrap" } : {}),
		})
		.children(props.children);
}

interface UiGridProps<Msg, R = never> {
	readonly columns?: 1 | 2 | 3 | 4 | undefined;
	readonly gap?: "none" | "xs" | "sm" | "md" | "lg" | undefined;
	readonly children: View.Content<Msg, R> | readonly View.Content<Msg, R>[];
}

export function UiGrid<Msg, R = never>(h: Html.H<Msg>, props: UiGridProps<Msg, R>) {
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

interface UiHeadingProps {
	readonly text: string;
	readonly level?: 1 | 2 | 3 | undefined;
}

export function UiHeading<Msg>(h: Html.H<Msg>, props: UiHeadingProps) {
	const level = props.level ?? 2;
	if (level === 1) return h.h1.attr("data-slot", "ui-heading").children(props.text);
	if (level === 3) return h.h3.attr("data-slot", "ui-heading").children(props.text);
	return h.h2.attr("data-slot", "ui-heading").children(props.text);
}

interface UiTextProps {
	readonly text: string;
	readonly tone?: UiTone | undefined;
	readonly size?: "xs" | "sm" | "base" | undefined;
	readonly mono?: boolean | undefined;
}

export function UiText<Msg>(h: Html.H<Msg>, props: UiTextProps) {
	return h.p
		.attrs({
			"data-slot": "ui-text",
			"data-tone": props.tone ?? "default",
			"data-size": props.size ?? "base",
			...(props.mono === true ? { "data-mono": "true" } : {}),
		})
		.children(props.text);
}

interface UiMetricProps {
	readonly label: string;
	readonly value: string | number;
	readonly delta?: string | undefined;
	readonly trend?: "up" | "down" | "neutral" | undefined;
	readonly detail?: string | undefined;
}

export function UiMetric<Msg>(h: Html.H<Msg>, props: UiMetricProps) {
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

interface UiKeyValueItem {
	readonly label: string;
	readonly value: string | number | boolean;
	readonly mono?: boolean | undefined;
	readonly badge?: string | undefined;
}

interface UiKeyValueListProps {
	readonly items: readonly UiKeyValueItem[];
	readonly compact?: boolean | undefined;
}

export function UiKeyValueList<Msg>(h: Html.H<Msg>, props: UiKeyValueListProps) {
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

interface UiCodeBlockProps<Msg> {
	readonly code: string;
	readonly language?: string | undefined;
	readonly title?: string | undefined;
	readonly onCopy?: Msg | undefined;
}

export function UiCodeBlock<Msg>(h: Html.H<Msg>, props: UiCodeBlockProps<Msg>) {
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

interface UiChartDatum {
	readonly label: string;
	readonly value: number;
	readonly series?: string | undefined;
}

interface UiChartProps {
	readonly kind: ChartKind;
	readonly title?: string | undefined;
	readonly unit?: string | undefined;
	readonly height?: number | undefined;
	readonly data: readonly UiChartDatum[];
}

export function UiChart<Msg>(h: Html.H<Msg>, props: UiChartProps) {
	const height = Math.max(120, Math.min(480, props.height ?? 180));
	const width = 320;
	const padX = 16;
	const padY = 16;
	const plotW = width - padX * 2;
	const plotH = height - padY * 2;
	const maxVal = Math.max(1, ...props.data.map((d) => Math.abs(d.value)));
	const count = Math.max(1, props.data.length);
	const points = props.data.map((datum, idx) => {
		const x = count === 1 ? padX + plotW / 2 : padX + (idx / (count - 1)) * plotW;
		const clamped = Math.max(0, datum.value) / maxVal;
		const y = padY + plotH - clamped * plotH;
		return { x, y, datum };
	});
	const polylinePoints = points.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
	const areaPath =
		points.length > 0
			? `M ${points[0]?.x.toFixed(1) ?? padX} ${(padY + plotH).toFixed(1)} ${points
					.map((pt) => `L ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
					.join(
						" ",
					)} L ${points[points.length - 1]?.x.toFixed(1) ?? padX} ${(padY + plotH).toFixed(1)} Z`
			: "";

	const chartNodes =
		props.kind === "bar"
			? props.data.map((datum, idx) => {
					const step = plotW / count;
					const barW = Math.max(6, step * 0.65);
					const barH = (Math.max(0, datum.value) / maxVal) * plotH;
					const x = padX + idx * step + (step - barW) / 2;
					const y = padY + plotH - barH;
					return h.rect.attrs({
						x: x.toFixed(1),
						y: y.toFixed(1),
						width: barW.toFixed(1),
						height: Math.max(1, barH).toFixed(1),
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
				props.data.map((datum) =>
					h.li
						.attrs({ "data-slot": "ui-chart-datum", "data-tabular": "true" })
						.children(
							h.span.children(datum.label),
							h.span.children(
								props.unit !== undefined ? `${datum.value} ${props.unit}` : String(datum.value),
							),
						),
				),
			),
	);
}

interface UiStageTrackItem {
	readonly label: string;
	readonly state: "done" | "current" | "pending" | "failed" | "cancelled";
	readonly detail?: string | undefined;
}

interface UiStageTrackProps {
	readonly stages: readonly UiStageTrackItem[];
	readonly compact?: boolean | undefined;
}

export function UiStageTrack<Msg>(h: Html.H<Msg>, props: UiStageTrackProps) {
	return h.ol
		.attrs({
			"data-slot": "ui-stage-track",
			...(props.compact === true ? { "data-compact": "true" } : {}),
		})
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

interface UiTimeSpanBlock {
	readonly label: string;
	readonly startPct: number;
	readonly widthPct: number;
	readonly tone?: "default" | "brass" | "baize" | "muted" | undefined;
}

interface UiTimeSpanBarProps {
	readonly startLabel: string;
	readonly endLabel: string;
	readonly blocks: readonly UiTimeSpanBlock[];
}

export function UiTimeSpanBar<Msg>(h: Html.H<Msg>, props: UiTimeSpanBarProps) {
	return h.div.attr("data-slot", "ui-time-span-bar").children(
		h.div
			.attr("data-slot", "ui-time-span-track")
			.style({ position: "relative", height: "1.5rem", width: "100%" })
			.children(
				props.blocks.map((block) =>
					h.div
						.attrs({
							"data-slot": "ui-time-span-block",
							"data-tone": block.tone ?? "default",
						})
						.style({
							position: "absolute",
							left: `${Math.max(0, Math.min(100, block.startPct))}%`,
							width: `${Math.max(1, Math.min(100, block.widthPct))}%`,
						})
						.children(block.label),
				),
			),
		h.div
			.attr("data-slot", "ui-time-span-axis")
			.children(h.span.children(props.startLabel), h.span.children(props.endLabel)),
	);
}

interface UiEmailPreviewProps {
	readonly from: string;
	readonly to: readonly string[];
	readonly cc?: readonly string[] | undefined;
	readonly subject: string;
	readonly body: string;
	readonly state: "draft" | "sent" | "received";
	readonly timestamp?: string | undefined;
}

export function UiEmailPreview<Msg>(h: Html.H<Msg>, props: UiEmailPreviewProps) {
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

interface UiSplitBarSegment {
	readonly label: string;
	readonly value: number;
	readonly displayValue?: string | undefined;
	readonly tone?: UiTone | undefined;
}

interface UiSplitBarProps {
	readonly segments: readonly UiSplitBarSegment[];
	readonly caption?: string | undefined;
}

export function UiSplitBar<Msg>(h: Html.H<Msg>, props: UiSplitBarProps) {
	const total = Math.max(
		1,
		props.segments.reduce((acc, seg) => acc + Math.max(0, seg.value), 0),
	);
	return h.figure.attr("data-slot", "ui-split-bar").children(
		h.div
			.attr("data-slot", "ui-split-bar-track")
			.style({ display: "flex", width: "100%", overflow: "hidden" })
			.children(
				props.segments.map((seg) => {
					const pct = (Math.max(0, seg.value) / total) * 100;
					return h.div
						.attrs({
							"data-slot": "ui-split-bar-segment",
							"data-tone": seg.tone ?? "default",
							"aria-label": `${seg.label}: ${seg.displayValue ?? seg.value}`,
						})
						.style({ width: `${pct.toFixed(2)}%` });
				}),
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

interface UiGaugeProps {
	readonly label?: string | undefined;
	readonly value: number;
	readonly min?: number | undefined;
	readonly max?: number | undefined;
	readonly valueLabel?: string | undefined;
	readonly leftLabel?: string | undefined;
	readonly rightLabel?: string | undefined;
	readonly zones?: number | undefined;
	readonly tone?: "default" | "brass" | "baize" | "destructive" | undefined;
}

export function UiGauge<Msg>(h: Html.H<Msg>, props: UiGaugeProps) {
	const min = props.min ?? 0;
	const max = props.max !== undefined && props.max > min ? props.max : min + 100;
	const clamped = Math.max(min, Math.min(max, props.value));
	const ratio = (clamped - min) / (max - min);
	const zones = Math.max(2, Math.min(6, props.zones ?? 3));
	const radius = 52;
	const circumference = Math.PI * radius;
	const dash = `${(ratio * circumference).toFixed(1)} ${circumference.toFixed(1)}`;
	return h.div
		.attrs({
			"data-slot": "ui-gauge",
			"data-tone": props.tone ?? "default",
			"data-zones": String(zones),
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
					h.path.attrs({
						d: "M 12 64 A 52 52 0 0 1 116 64",
						fill: "none",
						stroke: "var(--muted)",
						"stroke-width": "8",
						"stroke-linecap": "round",
					}),
					h.path.attrs({
						d: "M 12 64 A 52 52 0 0 1 116 64",
						fill: "none",
						stroke: "var(--brand-baize)",
						"stroke-width": "8",
						"stroke-linecap": "round",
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

interface UiCheckGridCell {
	readonly state: "done" | "missed" | "quiet" | "active";
	readonly label?: string | undefined;
}

interface UiCheckGridProps {
	readonly columns?: number | undefined;
	readonly headers?: readonly string[] | undefined;
	readonly cells: readonly UiCheckGridCell[];
	readonly caption?: string | undefined;
}

export function UiCheckGrid<Msg>(h: Html.H<Msg>, props: UiCheckGridProps) {
	const columns = Math.max(1, Math.min(14, props.columns ?? 7));
	return h.figure.attr("data-slot", "ui-check-grid").children(
		props.headers !== undefined && props.headers.length > 0
			? h.div
					.attr("data-slot", "ui-check-grid-headers")
					.style({ display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` })
					.children(props.headers.map((header) => h.span.children(header)))
			: null,
		h.div
			.attr("data-slot", "ui-check-grid-cells")
			.style({ display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` })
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

interface UiComparisonOption {
	readonly label: string;
	readonly title: string;
	readonly subtitle?: string | undefined;
	readonly price?: string | undefined;
	readonly recommended?: boolean | undefined;
	readonly highlights?: readonly string[] | undefined;
	readonly terms?: string | undefined;
}

interface UiComparisonCardProps {
	readonly options: readonly UiComparisonOption[];
	readonly footnote?: string | undefined;
}

export function UiComparisonCard<Msg>(h: Html.H<Msg>, props: UiComparisonCardProps) {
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
						children: h.div.attr("data-slot", "ui-comparison-option").children(
							Badge(h, {
								variant: opt.recommended === true ? "warning" : "outline",
								children: opt.label,
							}),
							opt.price !== undefined
								? h.strong.attr("data-tabular", "true").children(opt.price)
								: null,
							opt.highlights !== undefined && opt.highlights.length > 0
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

interface UiProvenanceFooterProps {
	readonly source: string;
	readonly checkedAt?: string | undefined;
	readonly note?: string | undefined;
}

export function UiProvenanceFooter<Msg>(h: Html.H<Msg>, props: UiProvenanceFooterProps) {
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

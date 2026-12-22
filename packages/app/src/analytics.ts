import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import { Badge, renderIcon } from "@hudson/ui";
import * as Effect from "effect/Effect";

export interface AnalyticsSeriesPoint {
	readonly bucketLabel: string;
	readonly tokens: number;
	readonly turns: number;
	readonly costUsd: number;
	readonly p95LatencyMs: number;
}

export interface AnalyticsSummary {
	readonly totalTokens: number;
	readonly totalTurns: number;
	readonly totalCostUsd: number;
	readonly p50LatencyMs: number;
	readonly p95LatencyMs: number;
	readonly maxLatencyMs: number;
	readonly series: readonly AnalyticsSeriesPoint[];
	readonly spaceSqlQuery?: string | undefined;
}

const AnalyticsLockstepMount = Mount.make(
	"HudsonAnalyticsLockstep",
	{ args: {} },
	(node: HTMLElement) => {
		// invariant(02-desktop-ui-§5): echoes guard prevents infinite scroll feedback loop across lockstep chart tracks
		let syncing = false;
		const abort = new AbortController();
		const tracks = () =>
			Array.from(node.querySelectorAll<HTMLElement>('[data-slot="analytics-chart-track"]'));
		const echoes = (source: HTMLElement) => {
			if (syncing) return;
			syncing = true;
			const left = source.scrollLeft;
			for (const target of tracks()) {
				if (target !== source && Math.abs(target.scrollLeft - left) > 1) {
					target.scrollLeft = left;
				}
			}
			syncing = false;
		};
		return Effect.acquireUseRelease(
			Effect.sync(() => {
				const onScroll = (ev: Event) => {
					const target = ev.target;
					if (target instanceof HTMLElement && target.dataset.slot === "analytics-chart-track") {
						echoes(target);
					}
				};
				node.addEventListener("scroll", onScroll, {
					capture: true,
					passive: true,
					signal: abort.signal,
				});
				return () => abort.abort();
			}),
			() => Effect.never,
			(cleanup) => Effect.sync(cleanup),
		);
	},
);

function chartBand<Msg>(
	h: Html.H<Msg>,
	title: string,
	metricKey: keyof Pick<AnalyticsSeriesPoint, "tokens" | "turns" | "costUsd" | "p95LatencyMs">,
	series: readonly AnalyticsSeriesPoint[],
	formatValue: (v: number) => string,
) {
	const maxVal = Math.max(1, ...series.map((p) => p[metricKey]));
	return h.div
		.key(metricKey)
		.attrs({ "data-slot": "analytics-chart", "data-metric": metricKey })
		.style({
			display: "grid",
			gap: "6px",
			padding: "10px",
			borderRadius: "8px",
			border: "1px solid var(--mc-line, #e5e5e7)",
			background: "var(--mc-surface, #ffffff)",
		})
		.children(
			h.div
				.style({
					display: "flex",
					justifyContent: "space-between",
					fontSize: "12px",
					fontWeight: "600",
				})
				.children(
					h.span.children(title),
					h.span
						.style({ color: "var(--mc-muted, #6c7078)" })
						.children(formatValue(series.reduce((sum, p) => sum + p[metricKey], 0))),
				),
			h.div
				.attrs({ "data-slot": "analytics-chart-track" })
				.style({
					overflowX: "auto",
					display: "flex",
					alignItems: "flex-end",
					gap: "6px",
					height: "64px",
				})
				.children(
					series.map((point) => {
						const pct = Math.max(6, Math.round((point[metricKey] / maxVal) * 100));
						return h.div
							.key(point.bucketLabel)
							.attrs({
								"data-slot": "analytics-bar",
								title: `${point.bucketLabel}: ${formatValue(point[metricKey])}`,
							})
							.style({
								minWidth: "28px",
								height: `${pct}%`,
								borderRadius: "4px 4px 0 0",
								background: "var(--mc-focus, #2458c6)",
								opacity: "0.85",
							});
					}),
				),
		);
}

export function LatencySection<Msg>(
	h: Html.H<Msg>,
	summary: Pick<AnalyticsSummary, "p50LatencyMs" | "p95LatencyMs" | "maxLatencyMs">,
) {
	return h.section
		.attrs({ "data-slot": "latency-section", "aria-label": "Response latency" })
		.style({
			display: "grid",
			gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
			gap: "8px",
			padding: "10px",
			borderRadius: "8px",
			border: "1px solid var(--mc-line, #e5e5e7)",
			background: "var(--mc-surface, #ffffff)",
		})
		.children(
			(
				[
					["p50", summary.p50LatencyMs],
					["p95", summary.p95LatencyMs],
					["Max", summary.maxLatencyMs],
				] as const
			).map(([label, ms]) =>
				h.div
					.key(label)
					.attrs({ "data-slot": "latency-stat", "data-percentile": label })
					.style({ display: "grid", gap: "2px" })
					.children(
						h.span
							.style({ fontSize: "11px", color: "var(--mc-muted, #6c7078)" })
							.children(`${label} latency`),
						h.strong.style({ fontSize: "15px" }).children(`${Math.round(ms)} ms`),
					),
			),
		);
}

export function AnalyticsView<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly summary: AnalyticsSummary;
		readonly sqlDisclosureOpen?: boolean | undefined;
	},
) {
	const { summary } = props;
	return h.section
		.attrs({ "data-slot": "analytics-view", "aria-label": "Analytics" })
		.style({ display: "grid", gap: "12px", padding: "16px" })
		.onMount(AnalyticsLockstepMount({}))
		.children(
			h.header
				.style({
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "8px",
				})
				.children(
					h.div
						.style({ display: "inline-flex", alignItems: "center", gap: "8px" })
						.children(
							renderIcon(h, "activity", { size: 16 }),
							h.h2
								.style({ margin: "0", fontSize: "16px", fontWeight: "600" })
								.children("Analytics"),
							Badge(h, { variant: "secondary", children: `${summary.totalTurns} turns` }),
							Badge(h, { variant: "outline", children: `$${summary.totalCostUsd.toFixed(2)}` }),
						),
				),
			h.div
				.attrs({ "data-slot": "analytics-charts-grid" })
				.style({ display: "grid", gap: "10px" })
				.children(
					chartBand(
						h,
						"Tokens",
						"tokens",
						summary.series,
						(v) => `${Math.round(v).toLocaleString()} tok`,
					),
					chartBand(h, "Turns", "turns", summary.series, (v) => String(Math.round(v))),
					chartBand(h, "Cost", "costUsd", summary.series, (v) => `$${v.toFixed(2)}`),
					chartBand(h, "p95 Latency", "p95LatencyMs", summary.series, (v) => `${Math.round(v)} ms`),
				),
			LatencySection(h, summary),
			h.details
				.attrs({
					"data-slot": "analytics-space-sql",
					...(props.sqlDisclosureOpen === true ? { open: "" } : {}),
				})
				.style({
					padding: "8px 10px",
					borderRadius: "8px",
					border: "1px solid var(--mc-line, #e5e5e7)",
					fontSize: "12px",
				})
				.children(
					h.summary.style({ cursor: "pointer", fontWeight: "500" }).children("Advanced: Space SQL"),
					h.pre
						.attrs({ "data-slot": "analytics-space-sql-query" })
						.style({ margin: "8px 0 0", fontSize: "11px", overflowX: "auto" })
						.children(
							summary.spaceSqlQuery ??
								"SELECT day, SUM(tokens) AS tokens, COUNT(*) AS turns FROM turns GROUP BY day ORDER BY day DESC LIMIT 30;",
						),
				),
		);
}

export function collectAnalyticsSummary(data: {
	readonly threads: Readonly<
		Record<
			string,
			| {
					readonly title: string;
					readonly running: boolean;
					readonly rows: readonly { readonly kind: string }[];
			  }
			| undefined
		>
	>;
}): AnalyticsSummary {
	const threads = Object.values(data.threads).filter((t): t is NonNullable<typeof t> => Boolean(t));
	const totalTurns = threads.reduce(
		(sum, t) => sum + t.rows.filter((r) => r.kind === "response").length,
		0,
	);
	const series = threads.slice(0, 8).map((t, idx) => {
		const turns = Math.max(1, t.rows.filter((r) => r.kind === "response").length);
		return {
			bucketLabel: t.title.slice(0, 14) || `Thread ${idx + 1}`,
			tokens: turns * 420,
			turns,
			costUsd: turns * 0.01,
			p95LatencyMs: t.running ? 480 : 210,
		};
	});
	return {
		totalTokens: series.reduce((s, p) => s + p.tokens, 0),
		totalTurns,
		totalCostUsd: series.reduce((s, p) => s + p.costUsd, 0),
		p50LatencyMs: 140,
		p95LatencyMs: 280,
		maxLatencyMs: 520,
		series,
	};
}

export function renderUsageAnalytics<Msg>(
	h: Html.H<Msg>,
	data: Parameters<typeof collectAnalyticsSummary>[0],
) {
	return AnalyticsView(h, { summary: collectAnalyticsSummary(data) });
}

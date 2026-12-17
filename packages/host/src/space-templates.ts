export type SpaceTemplate = "tracker" | "comparison" | "itinerary" | "blank";

interface SpaceStarter {
	readonly schemaSql: string;
	readonly spec: Record<string, unknown>;
}

const board = (
	children: readonly string[],
	elements: Record<string, unknown>,
	table: string,
	note: string,
) => ({
	root: "board",
	elements: {
		board: {
			type: "Stack",
			props: { direction: "vertical", gap: "md" },
			children: [...children, "footer"],
		},
		...elements,
		footer: {
			type: "ProvenanceFooter",
			props: { source: `Hudson Space · SQLite table: ${table}`, note },
		},
	},
});

const heading = (title: string, description: string) => ({
	title,
	...(description.length > 0 ? { description } : {}),
	surface: "salver",
});

export const spaceStarter = (
	template: SpaceTemplate,
	title: string,
	rawDescription: string,
): SpaceStarter => {
	const description = rawDescription.trim();
	switch (template) {
		case "tracker":
			return {
				schemaSql:
					"CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'planned', owner TEXT NOT NULL DEFAULT '', due_date TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '') STRICT",
				spec: board(
					["summary-card", "metrics-grid"],
					{
						"summary-card": {
							type: "Card",
							props: heading(title, description),
							children: ["stage-track"],
						},
						"stage-track": {
							type: "StageTrack",
							props: {
								stages: [
									{ label: "Planned", state: "done", detail: "Scope set" },
									{ label: "In progress", state: "current", detail: "Active work" },
									{ label: "Review", state: "pending", detail: "Ready to verify" },
									{ label: "Complete", state: "pending", detail: "Closed" },
								],
							},
						},
						"metrics-grid": {
							type: "Grid",
							props: { columns: 3, gap: "sm" },
							children: ["metric-tracked", "metric-active", "metric-done"],
						},
						"metric-tracked": {
							type: "Metric",
							props: { label: "Tracked items", value: 0, detail: "Add rows in items" },
						},
						"metric-active": {
							type: "Metric",
							props: { label: "In progress", value: 0, trend: "neutral" },
						},
						"metric-done": {
							type: "Metric",
							props: { label: "Completed", value: 0, trend: "up" },
						},
					},
					"items",
					"Starter tracker layout",
				),
			};
		case "comparison":
			return {
				schemaSql:
					"CREATE TABLE options (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, price TEXT NOT NULL DEFAULT '', pros TEXT NOT NULL DEFAULT '', cons TEXT NOT NULL DEFAULT '', recommended INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '') STRICT",
				spec: board(
					["compare-card"],
					{
						"compare-card": {
							type: "Card",
							props: heading(title, description),
							children: ["comparison"],
						},
						comparison: {
							type: "ComparisonCard",
							props: {
								options: [
									{
										label: "Option A",
										title: "Leading candidate",
										subtitle: "Add details in the options table",
										recommended: true,
										highlights: ["Ready for your comparison criteria"],
									},
									{
										label: "Option B",
										title: "Alternative",
										subtitle: "Ask Chief to research specs and pricing",
										highlights: ["Compare pros, cons and terms side by side"],
									},
								],
								footnote: "Backed by the options table.",
							},
						},
					},
					"options",
					"Starter comparison layout",
				),
			};
		case "itinerary":
			return {
				schemaSql:
					"CREATE TABLE stops (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, time_slot TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', confirmation TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'planned') STRICT",
				spec: board(
					["readiness-card", "timeline-card"],
					{
						"readiness-card": {
							type: "Card",
							props: heading(title, description),
							children: ["stage-track"],
						},
						"stage-track": {
							type: "StageTrack",
							props: {
								stages: [
									{ label: "Planned", state: "current", detail: "Drafting stops" },
									{ label: "Booked", state: "pending", detail: "Reservations held" },
									{ label: "Confirmed", state: "pending", detail: "Codes saved" },
									{ label: "Underway", state: "pending", detail: "In motion" },
								],
							},
						},
						"timeline-card": {
							type: "Card",
							props: { title: "Day span", description: "Schedule blocks across the day." },
							children: ["span-bar"],
						},
						"span-bar": {
							type: "TimeSpanBar",
							props: {
								startLabel: "08:00",
								endLabel: "22:00",
								blocks: [
									{ label: "Morning", startPct: 5, widthPct: 26, tone: "baize" },
									{ label: "Afternoon", startPct: 38, widthPct: 28, tone: "brass" },
									{ label: "Evening", startPct: 72, widthPct: 22, tone: "muted" },
								],
							},
						},
					},
					"stops",
					"Starter itinerary layout",
				),
			};
		case "blank":
			return {
				schemaSql:
					"CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', detail TEXT NOT NULL DEFAULT '') STRICT",
				spec: board(
					["intro-card"],
					{
						"intro-card": {
							type: "Card",
							props: {
								title,
								description: description || "A SQLite-backed board for structured rows.",
							},
							children: ["intro-text"],
						},
						"intro-text": {
							type: "Text",
							props: {
								text: "Add rows to the entries table, or ask Chief to design tables and update this board.",
								tone: "muted",
								size: "sm",
							},
						},
					},
					"entries",
					"Blank SQLite board",
				),
			};
	}
};

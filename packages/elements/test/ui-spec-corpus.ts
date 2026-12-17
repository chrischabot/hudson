export const uiSpecCorpusTypes = [
	"Stack",
	"Grid",
	"Card",
	"Separator",
	"Heading",
	"Text",
	"Metric",
	"Badge",
	"Alert",
	"KeyValueList",
	"DataTable",
	"Tabs",
	"Accordion",
	"Progress",
	"CodeBlock",
	"Chart",
	"Button",
	"Input",
	"Textarea",
	"Select",
	"Switch",
	"RadioGroup",
	"StageTrack",
	"TimeSpanBar",
	"EmailPreview",
	"SplitBar",
	"Gauge",
	"CheckGrid",
	"ComparisonCard",
	"ProvenanceFooter",
] as const;

export const uiSpecCorpus = {
	root: "page",
	state: {
		showDetails: false,
		reviewer: "",
		notes: "",
		plan: "standard",
		cadence: "weekly",
		pickedVendor: "none",
		vendors: [
			{ id: "v1", name: "Acme Movers", quote: 1240 },
			{ id: "v2", name: "Harbor Freight Lines", quote: 980 },
		],
	},
	elements: {
		page: {
			type: "Stack",
			props: { gap: "md" },
			children: [
				"title",
				"summary",
				"grid",
				"detailsToggle",
				"details",
				"vendorList",
				"picked",
				"controls",
				"personal",
				"footer",
			],
		},
		title: { type: "Heading", props: { text: "Moving plan", level: 2 } },
		summary: { type: "Text", props: { text: "Quotes gathered this week.", tone: "muted" } },
		grid: {
			type: "Grid",
			props: { columns: 3 },
			children: ["metric", "badge", "progress"],
		},
		metric: {
			type: "Metric",
			props: { label: "Cheapest quote", value: "$980", trend: "down", delta: "-21%" },
		},
		badge: { type: "Badge", props: { label: "On track", variant: "secondary" } },
		progress: {
			type: "Progress",
			props: { label: "Packing", value: 40, max: 100, detail: "4 of 10 rooms" },
		},
		detailsToggle: { type: "Switch", props: { label: "Show details", bindPath: "/showDetails" } },
		details: {
			type: "Card",
			props: { title: "Details" },
			visible: { $state: "/showDetails" },
			children: ["alert", "kv", "separator", "code"],
		},
		alert: { type: "Alert", props: { title: "Lease ends 30 June", tone: "warning" } },
		kv: {
			type: "KeyValueList",
			props: {
				items: [
					{ label: "From", value: "Oak Street" },
					{ label: "To", value: "Pier Road", badge: "new" },
				],
			},
		},
		separator: { type: "Separator" },
		code: {
			type: "CodeBlock",
			props: { code: "move --date 2026-06-30", language: "sh", title: "Command" },
		},
		vendorList: {
			type: "Stack",
			repeat: { statePath: "/vendors", key: "id" },
			children: ["vendorButton"],
		},
		vendorButton: {
			type: "Button",
			props: { label: { $template: `Pick \${name}` }, variant: "outline" },
			on: {
				press: [
					{ action: "setState", params: { statePath: "/pickedVendor", value: { $item: "/name" } } },
					{ action: "sendMessage", params: { text: { $template: `Book \${name}` } } },
				],
			},
		},
		picked: { type: "Text", props: { text: { $template: `Picked: \${/pickedVendor}` } } },
		controls: {
			type: "Card",
			props: { title: "Preferences" },
			children: [
				"reviewer",
				"reviewerEcho",
				"notes",
				"plan",
				"cadence",
				"table",
				"tabs",
				"accordion",
				"chart",
				"copy",
				"docs",
			],
		},
		reviewer: {
			type: "Input",
			props: { label: "Reviewer", bindPath: "/reviewer", placeholder: "Name" },
		},
		reviewerEcho: { type: "Text", props: { text: { $template: `Reviewer: \${/reviewer}` } } },
		notes: { type: "Textarea", props: { label: "Notes", bindPath: "/notes", rows: 3 } },
		plan: {
			type: "Select",
			props: {
				label: "Plan",
				bindPath: "/plan",
				options: [
					{ value: "standard", label: "Standard" },
					{ value: "premium", label: "Premium" },
				],
			},
		},
		cadence: {
			type: "RadioGroup",
			props: {
				label: "Cadence",
				bindPath: "/cadence",
				options: [
					{ value: "weekly", label: "Weekly" },
					{ value: "monthly", label: "Monthly" },
				],
			},
		},
		table: {
			type: "DataTable",
			props: {
				caption: "Quotes",
				searchable: true,
				sortable: true,
				copyCsv: true,
				columns: [
					{ key: "vendor", label: "Vendor" },
					{ key: "price", label: "Price", align: "right" },
				],
				rows: [
					{ vendor: "Acme Movers", price: 1240 },
					{ vendor: "Harbor Freight Lines", price: 980 },
				],
			},
		},
		tabs: {
			type: "Tabs",
			props: {
				items: [
					{ value: "plan", label: "Plan", content: "Pack the kitchen last." },
					{ value: "risks", label: "Risks", content: "Rain on moving day." },
				],
			},
		},
		accordion: {
			type: "Accordion",
			props: {
				items: [{ value: "insurance", title: "Insurance", content: "Covered up to $5,000." }],
			},
		},
		chart: {
			type: "Chart",
			props: {
				kind: "bar",
				title: "Quotes",
				data: [
					{ label: "Acme", value: 1240 },
					{ label: "Harbor", value: 980 },
				],
			},
		},
		copy: {
			type: "Button",
			props: { label: "Copy address", variant: "secondary" },
			on: { press: { action: "copyText", params: { text: "12 Pier Road" } } },
		},
		docs: {
			type: "Button",
			props: { label: "Open checklist", variant: "ghost" },
			on: { press: { action: "openUrl", params: { url: "https://example.com/checklist" } } },
		},
		personal: {
			type: "Stack",
			children: ["stages", "span", "email", "split", "gauge", "checks", "compare"],
		},
		stages: {
			type: "StageTrack",
			props: {
				stages: [
					{ label: "Quoted", state: "done" },
					{ label: "Booked", state: "current" },
					{ label: "Moved", state: "pending" },
				],
			},
		},
		span: {
			type: "TimeSpanBar",
			props: {
				startLabel: "08:00",
				endLabel: "18:00",
				blocks: [{ label: "Loading", startPct: 0, widthPct: 30 }],
			},
		},
		email: {
			type: "EmailPreview",
			props: {
				from: "owner@example.com",
				to: ["bookings@example.com"],
				subject: "Booking for 30 June",
				body: "Please confirm the slot.",
				state: "draft",
			},
		},
		split: {
			type: "SplitBar",
			props: {
				segments: [
					{ label: "Truck", value: 700 },
					{ label: "Crew", value: 280 },
				],
			},
		},
		gauge: { type: "Gauge", props: { label: "Budget used", value: 62, valueLabel: "62%" } },
		checks: {
			type: "CheckGrid",
			props: { columns: 3, cells: [{ state: "done" }, { state: "active" }, { state: "quiet" }] },
		},
		compare: {
			type: "ComparisonCard",
			props: {
				options: [
					{ label: "A", title: "Acme Movers", price: "$1,240" },
					{ label: "B", title: "Harbor Freight Lines", price: "$980", recommended: true },
				],
			},
		},
		footer: { type: "ProvenanceFooter", props: { source: "Vendor emails", checkedAt: "Today" } },
	},
} as const;

export const invalidUiSpec = {
	root: "page",
	elements: { page: { type: "Marquee", props: { text: "unsupported" } } },
} as const;

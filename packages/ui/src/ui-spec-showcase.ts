import * as Html from "@effect/ui/html/Html";
import * as UiSchema from "@effect/ui/UiSchema";
import type * as View from "@effect/ui/View";
import {
	type AlertTone,
	type BadgeVariant,
	type HudsonUiActionName,
	type HudsonUiComponentName,
	hudsonUiComponentNames,
} from "@hudson/shared/ui-catalog";
import * as Schema from "effect/Schema";
import { Sheet } from "./overlays.ts";
import {
	Accordion,
	Badge,
	Banner,
	Button,
	Card,
	Input,
	Label,
	Progress,
	RadioGroup,
	Select,
	Separator,
	Switch,
	Table,
	Tabs,
	Textarea,
} from "./primitives.ts";
import {
	UiChart,
	UiCheckGrid,
	UiCodeBlock,
	UiComparisonCard,
	UiEmailPreview,
	UiGauge,
	UiGrid,
	UiHeading,
	UiKeyValueList,
	UiMetric,
	UiProvenanceFooter,
	UiSplitBar,
	UiStack,
	UiStageTrack,
	UiText,
	UiTimeSpanBar,
} from "./ui-spec.ts";

export const HUDSON_CATALOG_COMPONENT_COUNT = hudsonUiComponentNames.length;

interface UiSpecActionPayload {
	readonly caseId: string;
	readonly action: HudsonUiActionName;
	readonly detail: string;
}

interface UiSpecInteractiveState {
	readonly activeTab: string;
	readonly openAccordions: readonly string[];
	readonly selectOpen: boolean;
	readonly selectedOption: string;
	readonly switchChecked: boolean;
	readonly radioValue: string;
	readonly inputValue: string;
	readonly textareaValue: string;
}

export const DEFAULT_UI_SPEC_INTERACTIVE_STATE: UiSpecInteractiveState = {
	activeTab: "overview",
	openAccordions: ["details"],
	selectOpen: false,
	selectedOption: "light",
	switchChecked: true,
	radioValue: "comfortable",
	inputValue: "github.com/hudson/app",
	textareaValue: "Concise update",
};

interface UiSpecCase {
	readonly id: HudsonUiComponentName;
	readonly widget: HudsonUiComponentName;
	readonly title: string;
	readonly category: "layout" | "readouts" | "composites" | "controls" | "personal";
	readonly defaultAction: HudsonUiActionName;
	readonly render: <Msg>(
		h: Html.H<Msg>,
		emit: (payload: UiSpecActionPayload) => Msg,
		state?: UiSpecInteractiveState,
	) => View.Content<Msg>;
}

const UI_SPEC_WIDGET_REGISTRY: Readonly<Record<HudsonUiComponentName, UiSpecCase>> = {
	Stack: {
		id: "Stack",
		widget: "Stack",
		title: "Stack layout container",
		category: "layout",
		defaultAction: "setState",
		render: (h) =>
			UiStack(h, {
				direction: "horizontal",
				gap: "sm",
				align: "center",
				children: [
					Badge(h, { variant: "default", children: "Primary" }),
					Badge(h, { variant: "outline", children: "Secondary" }),
				],
			}),
	},
	Grid: {
		id: "Grid",
		widget: "Grid",
		title: "Grid layout container",
		category: "layout",
		defaultAction: "setState",
		render: (h) =>
			UiGrid(h, {
				columns: 2,
				gap: "sm",
				children: [
					Card(h, { size: "sm", title: "Cell A", children: h.p.children("Column 1") }),
					Card(h, { size: "sm", title: "Cell B", children: h.p.children("Column 2") }),
				],
			}),
	},
	Card: {
		id: "Card",
		widget: "Card",
		title: "Card surface (default & salver)",
		category: "layout",
		defaultAction: "sendMessage",
		render: (h, emit) =>
			UiStack(h, {
				direction: "vertical",
				gap: "sm",
				children: [
					Card(h, {
						surface: "salver",
						title: "Approval requested",
						description: "Warm brass hairline decision card.",
						footer: Button(h, {
							variant: "default",
							size: "sm",
							onPress: emit({ caseId: "Card", action: "sendMessage", detail: "approve" }),
							children: "Confirm",
						}),
						children: h.p.children("Deploy release candidate to staging?"),
					}),
					Card(h, {
						surface: "foam",
						size: "sm",
						title: "Foam card",
						children: h.p.children("Warm idle tint"),
					}),
				],
			}),
	},
	Separator: {
		id: "Separator",
		widget: "Separator",
		title: "Horizontal separator",
		category: "layout",
		defaultAction: "setState",
		render: (h) =>
			h.div.children(
				h.span.children("Above"),
				Separator(h, { orientation: "horizontal" }),
				h.span.children("Below"),
			),
	},
	Heading: {
		id: "Heading",
		widget: "Heading",
		title: "Editorial heading",
		category: "readouts",
		defaultAction: "setState",
		render: (h) => UiHeading(h, { text: "Morning Briefing", level: 2 }),
	},
	Text: {
		id: "Text",
		widget: "Text",
		title: "Toned body text",
		category: "readouts",
		defaultAction: "setState",
		render: (h) =>
			UiText(h, { text: "All three hosts checked in cleanly.", tone: "muted", size: "sm" }),
	},
	Metric: {
		id: "Metric",
		widget: "Metric",
		title: "KPI Metric readout",
		category: "readouts",
		defaultAction: "setState",
		render: (h) =>
			UiMetric(h, {
				label: "Active threads",
				value: 14,
				delta: "+3 today",
				trend: "up",
				detail: "2 awaiting owner review",
			}),
	},
	Badge: {
		id: "Badge",
		widget: "Badge",
		title: "Status badge variants",
		category: "readouts",
		defaultAction: "setState",
		render: (h) => {
			const variants: readonly BadgeVariant[] = [
				"default",
				"secondary",
				"warning",
				"destructive",
				"outline",
			];
			return h.div.children(variants.map((variant) => Badge(h, { variant, children: variant })));
		},
	},
	Alert: {
		id: "Alert",
		widget: "Alert",
		title: "Alert status banner",
		category: "readouts",
		defaultAction: "openUrl",
		render: (h, emit) => {
			const tone: AlertTone = "warning";
			return Banner(h, {
				tone,
				title: "Approval waiting",
				description: "Release staging run requires confirmation.",
				action: Button(h, {
					variant: "outline",
					size: "sm",
					onPress: emit({
						caseId: "Alert",
						action: "openUrl",
						detail: "https://hudson.local/status",
					}),
					children: "Inspect",
				}),
			});
		},
	},
	KeyValueList: {
		id: "KeyValueList",
		widget: "KeyValueList",
		title: "Structured key-value readout",
		category: "readouts",
		defaultAction: "setState",
		render: (h) =>
			UiKeyValueList(h, {
				compact: true,
				items: [
					{ label: "Host", value: "mac-studio", mono: true, badge: "online" },
					{ label: "Latency", value: "12 ms", mono: true },
				],
			}),
	},
	DataTable: {
		id: "DataTable",
		widget: "DataTable",
		title: "DataTable with CSV copy action",
		category: "composites",
		defaultAction: "copyText",
		render: (h, emit) =>
			h.div.attr("data-slot", "ui-data-table").children(
				Table(h, {
					caption: "Active hosts",
					columns: [
						{ key: "host", label: "Host" },
						{ key: "latency", label: "Latency", align: "right", mono: true },
					],
					rows: [
						{ host: "mac-studio", latency: "12 ms" },
						{ host: "linux-dev", latency: "24 ms" },
					],
				}),
				Button(h, {
					variant: "outline",
					size: "sm",
					icon: "copy",
					onPress: emit({
						caseId: "DataTable",
						action: "copyText",
						detail: "host,latency\nmac-studio,12 ms",
					}),
					children: "Copy CSV",
				}),
			),
	},
	Tabs: {
		id: "Tabs",
		widget: "Tabs",
		title: "Tabs navigation",
		category: "composites",
		defaultAction: "setState",
		render: (h, emit, state = DEFAULT_UI_SPEC_INTERACTIVE_STATE) =>
			Tabs(h, {
				key: "spec-tabs",
				value: state.activeTab,
				items: [
					{ value: "overview", label: "Overview", content: h.p.children("Workspace summary") },
					{ value: "hosts", label: "Hosts", content: h.p.children("2 hosts online") },
				],
				onChange: (value) => emit({ caseId: "Tabs", action: "setState", detail: value }),
			}),
	},
	Accordion: {
		id: "Accordion",
		widget: "Accordion",
		title: "Accordion disclosure",
		category: "composites",
		defaultAction: "setState",
		render: (h, emit, state = DEFAULT_UI_SPEC_INTERACTIVE_STATE) =>
			Accordion(h, {
				key: "spec-accordion",
				value: state.openAccordions,
				items: [
					{ value: "details", title: "Run details", content: h.p.children("Completed in 1.2s") },
					{ value: "audit", title: "Audit trail", content: h.p.children("Verified signatures") },
				],
				onChange: (values) =>
					emit({ caseId: "Accordion", action: "setState", detail: values.join(",") }),
			}),
	},
	Progress: {
		id: "Progress",
		widget: "Progress",
		title: "Progress indicator",
		category: "readouts",
		defaultAction: "setState",
		render: (h) =>
			Progress(h, { key: "spec-progress", label: "Syncing replica", value: 64, max: 100 }),
	},
	CodeBlock: {
		id: "CodeBlock",
		widget: "CodeBlock",
		title: "CodeBlock with copy action",
		category: "readouts",
		defaultAction: "copyText",
		render: (h, emit) =>
			UiCodeBlock(h, {
				title: "check.sh",
				language: "bash",
				code: "bun scripts/check.ts",
				onCopy: emit({ caseId: "CodeBlock", action: "copyText", detail: "bun scripts/check.ts" }),
			}),
	},
	Chart: {
		id: "Chart",
		widget: "Chart",
		title: "Chart (bar / line / area)",
		category: "readouts",
		defaultAction: "setState",
		render: (h) =>
			UiChart(h, {
				kind: "bar",
				title: "Completed runs",
				unit: "runs",
				height: 160,
				data: [
					{ label: "Mon", value: 12 },
					{ label: "Tue", value: 19 },
					{ label: "Wed", value: 15 },
				],
			}),
	},
	Button: {
		id: "Button",
		widget: "Button",
		title: "Action button",
		category: "controls",
		defaultAction: "sendMessage",
		render: (h, emit) =>
			Button(h, {
				variant: "default",
				size: "default",
				onPress: emit({ caseId: "Button", action: "sendMessage", detail: "approve" }),
				children: "Approve",
			}),
	},
	Input: {
		id: "Input",
		widget: "Input",
		title: "Text input",
		category: "controls",
		defaultAction: "setState",
		render: (h, emit, state = DEFAULT_UI_SPEC_INTERACTIVE_STATE) =>
			h.div.children(
				Label(h, { htmlFor: "spec-input", children: "Repository" }),
				Input(h, {
					id: "spec-input",
					value: state.inputValue,
					onUpdate: (value) => emit({ caseId: "Input", action: "setState", detail: value }),
				}),
			),
	},
	Textarea: {
		id: "Textarea",
		widget: "Textarea",
		title: "Multiline textarea",
		category: "controls",
		defaultAction: "setState",
		render: (h, emit, state = DEFAULT_UI_SPEC_INTERACTIVE_STATE) =>
			Textarea(h, {
				value: state.textareaValue,
				rows: 3,
				ariaLabel: "Summary",
				onUpdate: (value) => emit({ caseId: "Textarea", action: "setState", detail: value }),
			}),
	},
	Select: {
		id: "Select",
		widget: "Select",
		title: "Select dropdown",
		category: "controls",
		defaultAction: "setState",
		render: (h, emit, state = DEFAULT_UI_SPEC_INTERACTIVE_STATE) =>
			Select(h, {
				key: "spec-select",
				open: state.selectOpen,
				value: state.selectedOption,
				label: "Appearance",
				options: [
					{ value: "light", label: "Starched Ivory" },
					{ value: "dark", label: "Tailcoat Black" },
				],
				onOpenChange: (open) =>
					emit({ caseId: "Select", action: "setState", detail: `open:${String(open)}` }),
				onChange: (value) => emit({ caseId: "Select", action: "setState", detail: value ?? "" }),
			}),
	},
	Switch: {
		id: "Switch",
		widget: "Switch",
		title: "Switch toggle",
		category: "controls",
		defaultAction: "setState",
		render: (h, emit, state = DEFAULT_UI_SPEC_INTERACTIVE_STATE) =>
			Switch(h, {
				checked: state.switchChecked,
				label: "Auto-follow bottom",
				description: "Keep latest streamed tokens in view.",
				onToggle: (checked) =>
					emit({ caseId: "Switch", action: "setState", detail: String(checked) }),
			}),
	},
	RadioGroup: {
		id: "RadioGroup",
		widget: "RadioGroup",
		title: "RadioGroup selector",
		category: "controls",
		defaultAction: "setState",
		render: (h, emit, state = DEFAULT_UI_SPEC_INTERACTIVE_STATE) =>
			RadioGroup(h, {
				key: "spec-radio",
				label: "Conversation width",
				value: state.radioValue,
				options: [
					{ value: "focused", label: "Focused" },
					{ value: "comfortable", label: "Comfortable" },
					{ value: "wide", label: "Wide" },
				],
				onChange: (value) => emit({ caseId: "RadioGroup", action: "setState", detail: value }),
			}),
	},
	StageTrack: {
		id: "StageTrack",
		widget: "StageTrack",
		title: "StageTrack pipeline progress",
		category: "personal",
		defaultAction: "setState",
		render: (h) =>
			UiStageTrack(h, {
				stages: [
					{ label: "Preflight", state: "done" },
					{ label: "Snapshot", state: "current", detail: "48 MB" },
					{ label: "Activate", state: "pending" },
				],
			}),
	},
	TimeSpanBar: {
		id: "TimeSpanBar",
		widget: "TimeSpanBar",
		title: "TimeSpanBar schedule blocks",
		category: "personal",
		defaultAction: "setState",
		render: (h) =>
			UiTimeSpanBar(h, {
				startLabel: "09:00",
				endLabel: "18:00",
				blocks: [
					{ label: "Build", startPct: 10, widthPct: 25, tone: "baize" },
					{ label: "Review", startPct: 50, widthPct: 20, tone: "brass" },
				],
			}),
	},
	EmailPreview: {
		id: "EmailPreview",
		widget: "EmailPreview",
		title: "EmailPreview draft card",
		category: "personal",
		defaultAction: "sendMessage",
		render: (h) =>
			UiEmailPreview(h, {
				from: "chief@hudson.local",
				to: ["owner@hudson.local"],
				subject: "Weekly digest",
				body: "All release checks passed with zero regressions.",
				state: "draft",
				timestamp: "09:15",
			}),
	},
	SplitBar: {
		id: "SplitBar",
		widget: "SplitBar",
		title: "SplitBar allocation",
		category: "personal",
		defaultAction: "setState",
		render: (h) =>
			UiSplitBar(h, {
				caption: "Host capacity split",
				segments: [
					{ label: "Mac Studio", value: 65, displayValue: "65%", tone: "baize" },
					{ label: "Linux Dev", value: 35, displayValue: "35%", tone: "brass" },
				],
			}),
	},
	Gauge: {
		id: "Gauge",
		widget: "Gauge",
		title: "Gauge meter arc",
		category: "personal",
		defaultAction: "setState",
		render: (h) =>
			UiGauge(h, {
				label: "Context budget",
				value: 42,
				min: 0,
				max: 100,
				valueLabel: "42%",
				leftLabel: "0%",
				rightLabel: "100%",
				zones: 3,
				tone: "baize",
			}),
	},
	CheckGrid: {
		id: "CheckGrid",
		widget: "CheckGrid",
		title: "CheckGrid cadence matrix",
		category: "personal",
		defaultAction: "setState",
		render: (h) =>
			UiCheckGrid(h, {
				columns: 4,
				headers: ["Mon", "Tue", "Wed", "Thu"],
				cells: [
					{ state: "done", label: "Mon" },
					{ state: "done", label: "Tue" },
					{ state: "active", label: "Wed" },
					{ state: "quiet", label: "Thu" },
				],
				caption: "Daily verification cadence",
			}),
	},
	ComparisonCard: {
		id: "ComparisonCard",
		widget: "ComparisonCard",
		title: "ComparisonCard options",
		category: "personal",
		defaultAction: "sendMessage",
		render: (h) =>
			UiComparisonCard(h, {
				options: [
					{
						label: "Recommended",
						title: "Direct transfer",
						subtitle: "Zero downtime",
						price: "12 s",
						recommended: true,
						highlights: ["Preserves worktree", "Atomic handoff"],
					},
					{
						label: "Fallback",
						title: "Cold snapshot",
						subtitle: "Archive copy",
						price: "45 s",
						highlights: ["Offline safe"],
					},
				],
				footnote: "Measured on local LAN.",
			}),
	},
	ProvenanceFooter: {
		id: "ProvenanceFooter",
		widget: "ProvenanceFooter",
		title: "ProvenanceFooter citation",
		category: "personal",
		defaultAction: "openFile",
		render: (h) =>
			UiProvenanceFooter(h, {
				source: "packages/shared/src/ui-catalog.ts",
				checkedAt: "2026-12-02",
				note: "30 catalog widgets verified",
			}),
	},
};

export const UI_SPEC_CASES: readonly UiSpecCase[] = hudsonUiComponentNames.map(
	(name) => UI_SPEC_WIDGET_REGISTRY[name],
);

const ShowcaseMessage = UiSchema.TaggedEnum({
	DispatchedAction: {
		caseId: Schema.String,
		action: Schema.String,
		detail: Schema.String,
	},
	SetSheetOpen: {
		open: Schema.Boolean,
	},
});

export const ShowcaseEvents = UiSchema.TaggedEnum({
	ForwardedAction: {
		caseId: Schema.String,
		action: Schema.String,
		detail: Schema.String,
	},
});

export const UiSpecShowcase = Html.component({
	name: "UiSpecShowcase",
	props: Schema.Struct({
		caseId: Schema.optional(Schema.String),
	}),
	model: Schema.Struct({
		lastAction: Schema.NullOr(Schema.String),
		sheetOpen: Schema.Boolean,
		activeTab: Schema.String,
		openAccordions: Schema.Array(Schema.String),
		selectOpen: Schema.Boolean,
		selectedOption: Schema.String,
		switchChecked: Schema.Boolean,
		radioValue: Schema.String,
		inputValue: Schema.String,
		textareaValue: Schema.String,
	}),
	message: ShowcaseMessage,
	events: ShowcaseEvents,
}).make({
	init: () => ({
		lastAction: null,
		sheetOpen: false,
		activeTab: DEFAULT_UI_SPEC_INTERACTIVE_STATE.activeTab,
		openAccordions: [...DEFAULT_UI_SPEC_INTERACTIVE_STATE.openAccordions],
		selectOpen: DEFAULT_UI_SPEC_INTERACTIVE_STATE.selectOpen,
		selectedOption: DEFAULT_UI_SPEC_INTERACTIVE_STATE.selectedOption,
		switchChecked: DEFAULT_UI_SPEC_INTERACTIVE_STATE.switchChecked,
		radioValue: DEFAULT_UI_SPEC_INTERACTIVE_STATE.radioValue,
		inputValue: DEFAULT_UI_SPEC_INTERACTIVE_STATE.inputValue,
		textareaValue: DEFAULT_UI_SPEC_INTERACTIVE_STATE.textareaValue,
	}),
	update: {
		DispatchedAction: ($, payload) => {
			let patch: Record<string, unknown> = {
				lastAction: `${payload.caseId}:${payload.action}:${payload.detail}`,
			};
			if (payload.caseId === "Tabs") patch = { ...patch, activeTab: payload.detail };
			if (payload.caseId === "Accordion")
				patch = {
					...patch,
					openAccordions: payload.detail.length > 0 ? payload.detail.split(",") : [],
				};
			if (payload.caseId === "Select") {
				if (payload.detail.startsWith("open:")) {
					patch = { ...patch, selectOpen: payload.detail === "open:true" };
				} else {
					patch = { ...patch, selectedOption: payload.detail, selectOpen: false };
				}
			}
			if (payload.caseId === "Switch")
				patch = { ...patch, switchChecked: payload.detail === "true" };
			if (payload.caseId === "RadioGroup") patch = { ...patch, radioValue: payload.detail };
			if (payload.caseId === "Input") patch = { ...patch, inputValue: payload.detail };
			if (payload.caseId === "Textarea") patch = { ...patch, textareaValue: payload.detail };
			return $.evolve(patch).emit(ShowcaseEvents.ForwardedAction(payload));
		},
		SetSheetOpen: ($, { open }) => $.evolve({ sheetOpen: open }),
	},
	view: (h, model) => {
		const targetId = h.props.caseId;
		const cases =
			targetId !== undefined
				? UI_SPEC_CASES.filter((entry) => entry.id === targetId)
				: UI_SPEC_CASES;
		const interactiveState: UiSpecInteractiveState = {
			activeTab: model.activeTab,
			openAccordions: model.openAccordions,
			selectOpen: model.selectOpen,
			selectedOption: model.selectedOption,
			switchChecked: model.switchChecked,
			radioValue: model.radioValue,
			inputValue: model.inputValue,
			textareaValue: model.textareaValue,
		};
		return h.main.attr("data-slot", "ui-spec-showcase").children(
			h.div
				.attrs({ "data-slot": "ui-spec-last-action", role: "status" })
				.children(model.lastAction ?? "none"),
			Sheet(h, {
				key: "spec-interactive-sheet",
				open: model.sheetOpen,
				side: "right",
				title: "Inspector sheet",
				triggerLabel: "Open sheet",
				onOpenChange: (open) => ShowcaseMessage.SetSheetOpen({ open }),
				children: h.p.children("Interactive sheet content"),
			}),
			cases.map((specCase) =>
				h.section
					.attrs({
						"data-slot": "ui-spec-case",
						"data-case-id": specCase.id,
						"data-widget": specCase.widget,
					})
					.children(
						h.h2.children(specCase.title),
						specCase.render(
							h,
							(payload) => ShowcaseMessage.DispatchedAction(payload),
							interactiveState,
						),
					),
			),
		);
	},
});

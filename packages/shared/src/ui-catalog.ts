import { ProposalRoleIdSchema, STAGE_KINDS, StageKind } from "@hudson/protocol/agents";
import type { SetupProposalV2 } from "@hudson/protocol/frontstage";
import { HarnessKindSchema, ThinkingLevelSchema } from "@hudson/protocol/harness-models";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

export const MAX_UI_SPEC_BYTES = 512 * 1024;
export const MAX_UI_SPEC_ELEMENTS = 250;
export const MAX_UI_SPEC_DEPTH = 12;
export const MAX_UI_CHILDREN_PER_ELEMENT = 100;
export const MAX_UI_REPEAT_ITEMS = 200;
export const MAX_UI_RENDERED_NODES = 1500;
export const MAX_UI_RENDERED_TEXT_BYTES = MAX_UI_SPEC_BYTES;
export const MAX_UI_TEMPLATE_PLACEHOLDERS = 64;
export const MAX_UI_ACTION_CHAIN_LENGTH = 8;
export const DEFAULT_UI_TABLE_PAGE_SIZE = 25;

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const VISIBILITY_COMPARISON_KEYS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "not"]);
const VISIBILITY_NUMERIC_KEYS = new Set(["gt", "gte", "lt", "lte"]);

export class UiSpecValidationError extends Data.TaggedError("UiSpecValidationError")<{
	readonly errors: readonly string[];
}> {}

export function isSafeStatePath(path: string): boolean {
	if (typeof path !== "string" || !path.startsWith("/") || path.length > 256) return false;
	const segments = path.slice(1).split("/");
	if (segments.length === 0 || segments.length > 16) return false;
	return segments.every((segment) => {
		const decoded = segment.replace(/~1/gu, "/").replace(/~0/gu, "~");
		return decoded.length > 0 && !FORBIDDEN_PATH_SEGMENTS.has(decoded);
	});
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export interface UiExpressionObject {
	readonly $state?: string;
	readonly $item?: string;
	readonly $index?: true;
	readonly $bindState?: string;
	readonly $bindItem?: string;
	readonly $cond?: unknown;
	readonly $then?: unknown;
	readonly $else?: unknown;
	readonly $template?: string;
	readonly [key: string]: unknown;
}

export function isExpressionObject(value: unknown): value is UiExpressionObject {
	if (!isPlainObject(value)) return false;
	return (
		"$state" in value ||
		"$item" in value ||
		"$index" in value ||
		"$bindState" in value ||
		"$bindItem" in value ||
		"$cond" in value ||
		"$template" in value
	);
}

export const UiExpressionObjectSchema = Schema.declare<UiExpressionObject>(isExpressionObject);

function dynamicProp<S extends Schema.Top>(inner: S) {
	return Schema.Union([inner, UiExpressionObjectSchema]);
}

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));
const SafeStatePathSchema = Schema.String.check(
	Schema.makeFilter((value) => (isSafeStatePath(value) ? true : "Invalid state path")),
);

export const SpacingSchema = Schema.Literals(["none", "xs", "sm", "md", "lg"]);
export const AlignSchema = Schema.Literals(["start", "center", "end", "stretch"]);
export const JustifySchema = Schema.Literals(["start", "center", "end", "between"]);
export const ToneSchema = Schema.Literals(["default", "muted", "brass", "baize", "destructive"]);
export const AlertToneSchema = Schema.Literals([
	"default",
	"info",
	"warning",
	"destructive",
	"success",
]);
export const BadgeVariantSchema = Schema.Literals([
	"default",
	"secondary",
	"warning",
	"destructive",
	"outline",
]);
export const ButtonVariantSchema = Schema.Literals([
	"default",
	"secondary",
	"outline",
	"ghost",
	"destructive",
]);
export const ButtonSizeSchema = Schema.Literals(["sm", "default"]);
export const CardSurfaceSchema = Schema.Literals(["default", "salver"]);
export const CardSizeSchema = Schema.Literals(["default", "sm"]);
export const TextSizeSchema = Schema.Literals(["xs", "sm", "base"]);
export const TrendSchema = Schema.Literals(["up", "down", "neutral"]);
export const ChartKindSchema = Schema.Literals(["bar", "line", "area"]);
export const InputTypeSchema = Schema.Literals([
	"text",
	"number",
	"email",
	"url",
	"search",
	"date",
]);
export const StageTrackStateSchema = Schema.Literals(["done", "current", "pending"]);
export const TimeSpanToneSchema = Schema.Literals(["default", "brass", "baize", "muted"]);
export const EmailStateSchema = Schema.Literals(["draft", "sent", "received"]);
export const GaugeToneSchema = Schema.Literals(["default", "brass", "baize", "destructive"]);
export const CheckGridCellStateSchema = Schema.Literals(["done", "missed", "quiet", "active"]);
const dynStr = dynamicProp(Schema.String);
const optStr = Schema.optionalKey(Schema.String);
const optDynStr = Schema.optionalKey(dynStr);
const optBool = Schema.optionalKey(Schema.Boolean);
const optFieldMeta = { bindPath: optStr, description: optStr };
const textFieldProps = {
	label: NonEmptyString,
	placeholder: optStr,
	value: optDynStr,
	...optFieldMeta,
};
const boundedArr = <S extends Schema.Top>(item: S, max: number, min = 1) =>
	Schema.Array(item).check(Schema.isMinLength(min), Schema.isMaxLength(max));
const optBoundedInt = (minimum: number, maximum: number) =>
	Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

export type BadgeVariant = Schema.Schema.Type<typeof BadgeVariantSchema>;
export type ButtonVariant = Schema.Schema.Type<typeof ButtonVariantSchema>;
export type ButtonSize = Schema.Schema.Type<typeof ButtonSizeSchema>;
export type AlertTone = Schema.Schema.Type<typeof AlertToneSchema>;
export type UiTone = Schema.Schema.Type<typeof ToneSchema>;
export type ChartKind = Schema.Schema.Type<typeof ChartKindSchema>;

const OptionItemSchema = Schema.Struct({
	value: NonEmptyString,
	label: NonEmptyString,
	description: optStr,
});

const TableColumnSchema = Schema.Struct({
	key: NonEmptyString,
	label: NonEmptyString,
	align: Schema.optionalKey(Schema.Literals(["left", "right", "center"])),
	mono: optBool,
});

const DataTableCellValueSchema = Schema.UndefinedOr(
	Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
);

const KeyValueItemSchema = Schema.Struct({
	label: NonEmptyString,
	value: dynamicProp(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
	mono: optBool,
	badge: optStr,
});

const TabItemSchema = Schema.Struct({
	value: NonEmptyString,
	label: NonEmptyString,
	content: optStr,
	elementKey: optStr,
});
const AccordionItemSchema = Schema.Struct({
	value: NonEmptyString,
	title: NonEmptyString,
	content: optStr,
	elementKey: optStr,
});
const ChartDatumSchema = Schema.Struct({
	label: NonEmptyString,
	value: Schema.Finite,
	series: optStr,
});
const StageTrackItemSchema = Schema.Struct({
	label: NonEmptyString,
	state: StageTrackStateSchema,
	detail: optStr,
});

const TimeSpanBlockSchema = Schema.Struct({
	label: NonEmptyString,
	startPct: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)),
	widthPct: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
	tone: Schema.optionalKey(TimeSpanToneSchema),
});

const SplitBarSegmentSchema = Schema.Struct({
	label: NonEmptyString,
	value: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
	displayValue: optStr,
	tone: Schema.optionalKey(ToneSchema),
});

const CheckGridCellSchema = Schema.Struct({ state: CheckGridCellStateSchema, label: optStr });

const ComparisonOptionSchema = Schema.Struct({
	label: NonEmptyString,
	title: NonEmptyString,
	subtitle: optStr,
	price: optStr,
	recommended: optBool,
	highlights: Schema.optionalKey(Schema.Array(NonEmptyString).check(Schema.isMaxLength(6))),
	terms: optStr,
});

export const hudsonUiComponentSchemas = {
	Stack: Schema.Struct({
		direction: Schema.optionalKey(Schema.Literals(["vertical", "horizontal"])),
		gap: Schema.optionalKey(SpacingSchema),
		align: Schema.optionalKey(AlignSchema),
		justify: Schema.optionalKey(JustifySchema),
		wrap: optBool,
	}),
	Grid: Schema.Struct({
		columns: Schema.optionalKey(Schema.Literals([1, 2, 3, 4])),
		gap: Schema.optionalKey(SpacingSchema),
	}),
	Card: Schema.Struct({
		title: optDynStr,
		description: optDynStr,
		surface: Schema.optionalKey(CardSurfaceSchema),
		size: Schema.optionalKey(CardSizeSchema),
	}),
	Separator: Schema.Struct({
		orientation: Schema.optionalKey(Schema.Literals(["horizontal", "vertical"])),
	}),
	Heading: Schema.Struct({ text: dynStr, level: Schema.optionalKey(Schema.Literals([1, 2, 3])) }),
	Text: Schema.Struct({
		text: dynStr,
		tone: Schema.optionalKey(ToneSchema),
		size: Schema.optionalKey(TextSizeSchema),
		mono: optBool,
	}),
	Metric: Schema.Struct({
		label: dynStr,
		value: dynamicProp(Schema.Union([Schema.String, Schema.Number])),
		delta: optDynStr,
		trend: Schema.optionalKey(TrendSchema),
		detail: optDynStr,
	}),
	Badge: Schema.Struct({ label: dynStr, variant: Schema.optionalKey(BadgeVariantSchema) }),
	Alert: Schema.Struct({
		title: dynStr,
		description: optDynStr,
		tone: Schema.optionalKey(AlertToneSchema),
	}),
	KeyValueList: Schema.Struct({
		items: Schema.Array(KeyValueItemSchema).check(Schema.isMaxLength(60)),
		compact: optBool,
	}),
	DataTable: Schema.Struct({
		caption: optStr,
		columns: boundedArr(TableColumnSchema, 20),
		rows: Schema.Array(Schema.Record(Schema.String, DataTableCellValueSchema)).check(
			Schema.isMaxLength(500),
		),
		searchable: optBool,
		sortable: optBool,
		copyCsv: optBool,
		pageSize: optBoundedInt(5, 50),
	}),
	Tabs: Schema.Struct({ defaultValue: optStr, items: boundedArr(TabItemSchema, 12) }),
	Accordion: Schema.Struct({ multiple: optBool, items: boundedArr(AccordionItemSchema, 20) }),
	Progress: Schema.Struct({
		label: optDynStr,
		value: dynamicProp(Schema.Finite),
		max: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
		detail: optDynStr,
	}),
	CodeBlock: Schema.Struct({
		code: dynStr,
		language: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
		title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
	}),
	Chart: Schema.Struct({
		kind: ChartKindSchema,
		title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
		unit: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(24))),
		height: optBoundedInt(120, 480),
		data: boundedArr(ChartDatumSchema, 120),
	}),
	Button: Schema.Struct({
		label: dynStr,
		variant: Schema.optionalKey(ButtonVariantSchema),
		size: Schema.optionalKey(ButtonSizeSchema),
		disabled: Schema.optionalKey(dynamicProp(Schema.Boolean)),
	}),
	Input: Schema.Struct({ ...textFieldProps, inputType: Schema.optionalKey(InputTypeSchema) }),
	Textarea: Schema.Struct({ ...textFieldProps, rows: optBoundedInt(2, 12) }),
	Select: Schema.Struct({ ...textFieldProps, options: boundedArr(OptionItemSchema, 50) }),
	Switch: Schema.Struct({
		label: NonEmptyString,
		checked: Schema.optionalKey(dynamicProp(Schema.Boolean)),
		...optFieldMeta,
	}),
	RadioGroup: Schema.Struct({
		label: NonEmptyString,
		options: boundedArr(OptionItemSchema, 20),
		value: optDynStr,
		...optFieldMeta,
	}),
	StageTrack: Schema.Struct({ stages: boundedArr(StageTrackItemSchema, 8, 2), compact: optBool }),
	TimeSpanBar: Schema.Struct({
		startLabel: dynStr,
		endLabel: dynStr,
		blocks: boundedArr(TimeSpanBlockSchema, 12),
	}),
	EmailPreview: Schema.Struct({
		from: dynStr,
		to: boundedArr(NonEmptyString, 20),
		cc: Schema.optionalKey(Schema.Array(NonEmptyString).check(Schema.isMaxLength(20))),
		subject: dynStr,
		body: dynStr,
		state: EmailStateSchema,
		timestamp: optDynStr,
	}),
	SplitBar: Schema.Struct({ segments: boundedArr(SplitBarSegmentSchema, 8), caption: optDynStr }),
	Gauge: Schema.Struct({
		label: optDynStr,
		value: dynamicProp(Schema.Finite),
		min: Schema.optionalKey(Schema.Finite),
		max: Schema.optionalKey(Schema.Finite),
		valueLabel: optDynStr,
		leftLabel: optDynStr,
		rightLabel: optDynStr,
		zones: optBoundedInt(2, 6),
		tone: Schema.optionalKey(GaugeToneSchema),
	}),
	CheckGrid: Schema.Struct({
		columns: optBoundedInt(1, 14),
		headers: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(14))),
		cells: boundedArr(CheckGridCellSchema, 56),
		caption: optDynStr,
	}),
	ComparisonCard: Schema.Struct({
		options: boundedArr(ComparisonOptionSchema, 4, 2),
		footnote: optDynStr,
	}),
	ProvenanceFooter: Schema.Struct({ source: dynStr, checkedAt: optDynStr, note: optDynStr }),
} as const;

const boundedString = (max: number) =>
	Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));

export const hudsonUiActionSchemas = {
	setState: Schema.Struct({ statePath: SafeStatePathSchema, value: Schema.Unknown }),
	sendMessage: Schema.Struct({ text: boundedString(8000) }),
	openFile: Schema.Struct({ path: boundedString(512) }),
	openUrl: Schema.Struct({ url: boundedString(2048) }),
	copyText: Schema.Struct({
		text: boundedString(64_000),
		label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
	}),
} as const;

export type HudsonUiComponentName = keyof typeof hudsonUiComponentSchemas;
export type HudsonUiActionName = keyof typeof hudsonUiActionSchemas;

export type HudsonUiComponentPropsMap = {
	readonly [K in HudsonUiComponentName]: Schema.Schema.Type<(typeof hudsonUiComponentSchemas)[K]>;
};

export type HudsonUiActionParamsMap = {
	readonly [K in HudsonUiActionName]: Schema.Schema.Type<(typeof hudsonUiActionSchemas)[K]>;
};

export const hudsonUiComponentNames = Object.keys(
	hudsonUiComponentSchemas,
) as readonly HudsonUiComponentName[];

export const hudsonUiActionNames = Object.keys(
	hudsonUiActionSchemas,
) as readonly HudsonUiActionName[];

export const HudsonUiComponentNameSchema = Schema.Literals(
	hudsonUiComponentNames as [HudsonUiComponentName, ...HudsonUiComponentName[]],
);

export const HudsonUiActionNameSchema = Schema.Literals(
	hudsonUiActionNames as [HudsonUiActionName, ...HudsonUiActionName[]],
);

export const HudsonUiActionBindingSchema = Schema.Struct({
	action: HudsonUiActionNameSchema,
	params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export type HudsonUiActionBinding = Schema.Schema.Type<typeof HudsonUiActionBindingSchema>;

export const HudsonUiRepeatSchema = Schema.Struct({
	statePath: SafeStatePathSchema,
	key: Schema.optionalKey(Schema.String),
});

export type HudsonUiRepeat = Schema.Schema.Type<typeof HudsonUiRepeatSchema>;

export const HudsonUiElementSchema = Schema.Struct({
	type: HudsonUiComponentNameSchema,
	props: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	children: Schema.optionalKey(Schema.Array(Schema.String)),
	slots: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
	visible: Schema.optionalKey(Schema.Unknown),
	on: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Union([HudsonUiActionBindingSchema, Schema.Array(HudsonUiActionBindingSchema)]),
		),
	),
	repeat: Schema.optionalKey(HudsonUiRepeatSchema),
});

export type HudsonUiElement = Schema.Schema.Type<typeof HudsonUiElementSchema>;

export interface HudsonUiComponentDescriptor<
	K extends HudsonUiComponentName = HudsonUiComponentName,
> {
	readonly name: K;
	readonly props: (typeof hudsonUiComponentSchemas)[K];
	readonly slots: readonly string[];
	readonly description: string;
	readonly allowedVariants?: Readonly<Record<string, readonly string[]>>;
}

export interface HudsonUiActionDescriptor<K extends HudsonUiActionName = HudsonUiActionName> {
	readonly name: K;
	readonly params: (typeof hudsonUiActionSchemas)[K];
	readonly description: string;
}

export const hudsonUiDefaultRules = [
	"Flat element map: root points to top-level key in elements.",
	"Use only declared components, props, and actions.",
	"Use semantic props (surface, tone, variant, columns); no raw styles or watch.",
] as const;

const comp = <K extends HudsonUiComponentName>(
	name: K,
	slots: readonly string[],
	description: string,
	allowedVariants?: Readonly<Record<string, readonly string[]>>,
): HudsonUiComponentDescriptor<K> => ({
	name,
	props: hudsonUiComponentSchemas[name],
	slots,
	description,
	...(allowedVariants ? { allowedVariants } : {}),
});

const COMPACT_UI_DIRS = ["vertical", "horizontal"] as const;
const COMPACT_UI_SPACES = ["none", "xs", "sm", "md", "lg"] as const;
const COMPACT_UI_ALIGNS = ["start", "center", "end", "stretch"] as const;
const COMPACT_UI_JUSTIFIES = ["start", "center", "end", "between"] as const;
const COMPACT_UI_TONES = ["default", "muted", "brass", "baize", "destructive"] as const;
const COMPACT_UI_ALERT_TONES = ["default", "info", "warning", "destructive", "success"] as const;
const COMPACT_UI_BADGES = ["default", "secondary", "warning", "destructive", "outline"] as const;
const COMPACT_UI_BUTTONS = ["default", "secondary", "outline", "ghost", "destructive"] as const;
const COMPACT_UI_GAUGE_TONES = ["default", "brass", "baize", "destructive"] as const;

export const hudsonUiCatalog: {
	readonly components: { readonly [K in HudsonUiComponentName]: HudsonUiComponentDescriptor<K> };
	readonly actions: { readonly [K in HudsonUiActionName]: HudsonUiActionDescriptor<K> };
	readonly defaultRules: readonly string[];
} = {
	components: {
		Stack: comp(
			"Stack",
			["default"],
			"Vertical or horizontal flex container for grouping child elements.",
			{
				direction: COMPACT_UI_DIRS,
				gap: COMPACT_UI_SPACES,
				align: COMPACT_UI_ALIGNS,
				justify: COMPACT_UI_JUSTIFIES,
			},
		),
		Grid: comp(
			"Grid",
			["default"],
			"Responsive 1-to-4 column grid that stacks cleanly on mobile widths.",
			{
				columns: ["1", "2", "3", "4"],
				gap: COMPACT_UI_SPACES,
			},
		),
		Card: comp(
			"Card",
			["default"],
			"Framed card container; use surface='salver' for prominent decision or summary cards.",
			{
				surface: ["default", "salver"],
				size: ["default", "sm"],
			},
		),
		Separator: comp("Separator", [], "Subtle horizontal or vertical divider between sections.", {
			orientation: ["horizontal", "vertical"],
		}),
		Heading: comp("Heading", [], "PT Serif display heading at level 1, 2, or 3.", {
			level: ["1", "2", "3"],
		}),
		Text: comp(
			"Text",
			[],
			"Body or secondary text block with optional monospace or semantic tone.",
			{
				tone: COMPACT_UI_TONES,
				size: ["xs", "sm", "base"],
			},
		),
		Metric: comp(
			"Metric",
			[],
			"KPI tile with tabular numerals, optional delta badge, trend direction, and helper note.",
			{
				trend: ["up", "down", "neutral"],
			},
		),
		Badge: comp("Badge", [], "Compact status pill.", { variant: COMPACT_UI_BADGES }),
		Alert: comp("Alert", [], "Callout banner for info, warning, success, or destructive notices.", {
			tone: COMPACT_UI_ALERT_TONES,
		}),
		KeyValueList: comp(
			"KeyValueList",
			[],
			"Structured list of label/value pairs with optional badges and monospace values.",
		),
		DataTable: comp(
			"DataTable",
			[],
			"Sortable, searchable data table with optional Copy as CSV button.",
		),
		Tabs: comp("Tabs", [], "Tabbed view switching between text or referenced elementKey panels."),
		Accordion: comp("Accordion", [], "Collapsible disclosure sections for progressive detail."),
		Progress: comp("Progress", [], "Determinate progress bar with label and optional helper note."),
		CodeBlock: comp("CodeBlock", [], "Monospace code snippet with header and copy button."),
		Chart: comp("Chart", [], "Responsive bar, line, or area chart using Hudson palette tokens.", {
			kind: ["bar", "line", "area"],
		}),
		Button: comp(
			"Button",
			[],
			"Action button bound via on.press to setState, sendMessage, openFile, openUrl, or copyText.",
			{
				variant: COMPACT_UI_BUTTONS,
				size: ["default", "sm"],
			},
		),
		Input: comp(
			"Input",
			[],
			"Single-line text, number, email, url, search, or date input bound to spec state.",
			{
				inputType: ["text", "number", "email", "url", "search", "date"],
			},
		),
		Textarea: comp("Textarea", [], "Multi-line text input bound to spec state."),
		Select: comp("Select", [], "Dropdown select input bound to spec state."),
		Switch: comp("Switch", [], "Boolean toggle switch bound to spec state."),
		RadioGroup: comp("RadioGroup", [], "Single-choice radio button group bound to spec state."),
		StageTrack: comp(
			"StageTrack",
			[],
			"Responsive 2-to-8 stage tracker rail (done, current, pending) for deliveries, repairs, returns, applications, or errands.",
			{
				state: ["done", "current", "pending"],
			},
		),
		TimeSpanBar: comp(
			"TimeSpanBar",
			[],
			"Bounded day, shift, or calendar timeline bar displaying proportional blocks between startLabel and endLabel.",
			{
				tone: ["default", "brass", "baize", "muted"],
			},
		),
		EmailPreview: comp(
			"EmailPreview",
			[],
			"Honest email card showing recipient chips, bold subject, scrollable body, and explicit draft, sent, or received badge.",
			{
				state: ["draft", "sent", "received"],
			},
		),
		SplitBar: comp(
			"SplitBar",
			[],
			"Proportional horizontal breakdown bar with legend for spend splits or proactive sent vs. held-back summaries.",
			{
				tone: COMPACT_UI_TONES,
			},
		),
		Gauge: comp(
			"Gauge",
			[],
			"Zoned level indicator with positioned marker, valueLabel, and optional left/right axis labels.",
			{
				tone: COMPACT_UI_GAUGE_TONES,
			},
		),
		CheckGrid: comp(
			"CheckGrid",
			[],
			"Compact 1-to-14 column habit, streak, or quiet-week watch matrix with done, active, missed, and quiet tiles.",
			{
				state: ["done", "missed", "quiet", "active"],
			},
		),
		ComparisonCard: comp(
			"ComparisonCard",
			[],
			"Side-by-side 2-to-4 option decision cards with brass recommended highlight, prices, highlights, terms, and footnote.",
		),
		ProvenanceFooter: comp(
			"ProvenanceFooter",
			[],
			"Quiet top-bordered metadata footer stamping source attribution, verification time, and coverage notes.",
		),
	},
	actions: {
		setState: {
			name: "setState",
			params: hudsonUiActionSchemas.setState,
			description: "Update a value inside this block's local state model at a JSON Pointer path.",
		},
		sendMessage: {
			name: "sendMessage",
			params: hudsonUiActionSchemas.sendMessage,
			description: "Submit a message back to the active Hudson thread as the owner.",
		},
		openFile: {
			name: "openFile",
			params: hudsonUiActionSchemas.openFile,
			description: "Open a workspace file path in Hudson's file inspector panel.",
		},
		openUrl: {
			name: "openUrl",
			params: hudsonUiActionSchemas.openUrl,
			description: "Open an external http:// or https:// URL via the platform link handler.",
		},
		copyText: {
			name: "copyText",
			params: hudsonUiActionSchemas.copyText,
			description: "Copy text to the clipboard.",
		},
	},
	defaultRules: hudsonUiDefaultRules,
};

export const TeamProposalCardRoleSchema = Schema.Struct({
	id: boundedString(64),
	roleId: ProposalRoleIdSchema,
	title: boundedString(80),
	stage: StageKind,
	harness: HarnessKindSchema,
	model: boundedString(120),
	effort: Schema.optionalKey(ThinkingLevelSchema),
	ownedPaths: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(
		Schema.isMaxLength(32),
	),
	readOnly: Schema.Boolean,
	custom: Schema.Boolean,
	rationale: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
});
export type TeamProposalCardRole = typeof TeamProposalCardRoleSchema.Type;

export const TeamProposalCardStageSchema = Schema.Struct({
	stage: StageKind,
	count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
	dependsOn: Schema.Array(StageKind).check(Schema.isMaxLength(STAGE_KINDS.length)),
	deliverableKind: NonEmptyString,
});
export type TeamProposalCardStage = typeof TeamProposalCardStageSchema.Type;

export const TeamProposalCardPropsSchema = Schema.Struct({
	proposalId: boundedString(120),
	name: boundedString(80),
	goal: boundedString(4096),
	baseBranch: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
	autoCaptain: Schema.Boolean,
	roles: boundedArr(TeamProposalCardRoleSchema, 24),
	stages: boundedArr(TeamProposalCardStageSchema, 12),
	launched: optBool,
	launchDisabled: optBool,
});
export type TeamProposalCardProps = typeof TeamProposalCardPropsSchema.Type;

export function validateTeamProposalCard(
	raw: unknown,
):
	| { readonly ok: true; readonly card: TeamProposalCardProps }
	| { readonly ok: false; readonly errors: readonly string[] } {
	const decoded = Schema.decodeUnknownOption(TeamProposalCardPropsSchema)(raw);
	if (decoded._tag === "None") return { ok: false, errors: ["Invalid TeamProposalCard props."] };
	const seen = new Set<string>();
	for (const role of decoded.value.roles) {
		if (seen.has(role.id)) return { ok: false, errors: [`Duplicate role id "${role.id}".`] };
		seen.add(role.id);
		if (role.readOnly && role.ownedPaths.length > 0)
			return { ok: false, errors: [`Read-only role "${role.id}" cannot own write paths.`] };
	}
	return { ok: true, card: decoded.value };
}

export function buildTeamProposalCardSpec(
	proposal: SetupProposalV2,
	proposalId: string,
): TeamProposalCardProps {
	return {
		proposalId,
		name: proposal.name,
		goal: proposal.goal,
		...(proposal.baseBranch ? { baseBranch: proposal.baseBranch } : {}),
		autoCaptain: proposal.autoCaptain ?? proposal.roles.length >= 4,
		roles: proposal.roles.map((r) => ({
			id: r.id,
			roleId: r.roleId,
			title: r.title ?? r.roleId,
			stage: r.stage,
			harness: r.harness ?? "native",
			model: r.model ?? "default",
			...(r.effort ? { effort: r.effort } : {}),
			ownedPaths: r.ownedPaths ? [...r.ownedPaths] : [],
			readOnly:
				r.readOnly ?? (r.stage === "review" || r.stage === "research" || r.stage === "verify"),
			custom: r.roleId.startsWith("custom:"),
			...(r.rationale ? { rationale: r.rationale } : {}),
		})),
		stages: proposal.stages.map((s) => ({
			stage: s.stage,
			count: s.count,
			dependsOn: [...s.dependsOn],
			deliverableKind: s.deliverableKind,
		})),
	};
}

export function buildCustomProposalRole(raw: string, index: number): TeamProposalCardRole | null {
	const slug = raw
		.trim()
		.toLowerCase()
		.replace(/^custom:/u, "")
		.replace(/[^a-z0-9_-]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 48);
	if (!slug) return null;
	return {
		id: `custom_${slug}_${index}`,
		roleId: `custom:${slug}` as TeamProposalCardRole["roleId"],
		title: slug
			.split(/[-_]+/u)
			.map((p) => p.charAt(0).toUpperCase() + p.slice(1))
			.join(" "),
		stage: "build",
		harness: "native",
		model: "default",
		ownedPaths: [],
		readOnly: false,
		custom: true,
	};
}

export interface HudsonUiCostMetrics {
	readonly bytes: number;
	readonly elements: number;
	readonly depth: number;
	readonly renderedNodes: number;
	readonly renderedTextBytes: number;
}

export type HudsonUiValidationResult =
	| {
			readonly ok: true;
			readonly spec: HudsonUiSpec;
			readonly metrics: HudsonUiCostMetrics;
	  }
	| { readonly ok: false; readonly errors: readonly string[] };

const componentNameSet = new Set<string>(hudsonUiComponentNames);
const actionNameSet = new Set<string>(hudsonUiActionNames);
const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
	return utf8Encoder.encode(value).byteLength;
}

function hasForbiddenOwnKeys(value: unknown, pathLabel: string, errors: string[], depth = 0): void {
	if (!value || typeof value !== "object") return;
	if (depth > 32) {
		errors.push(`${pathLabel}: exceeds maximum nesting depth of 32.`);
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			hasForbiddenOwnKeys(value[i], `${pathLabel}[${i}]`, errors, depth + 1);
		}
		return;
	}
	if (!isPlainObject(value)) {
		errors.push(`${pathLabel} must be a plain JSON object.`);
		return;
	}
	for (const key of Object.getOwnPropertyNames(value)) {
		if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
			errors.push(`${pathLabel}: forbidden key "${key}".`);
			continue;
		}
		hasForbiddenOwnKeys(value[key], `${pathLabel}.${key}`, errors, depth + 1);
	}
}

function isValidStrictSingleVisibilityCondition(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	const keys = Object.keys(value);
	let targetCount = 0;
	if ("$state" in value) {
		targetCount += 1;
		if (typeof value.$state !== "string" || !isSafeStatePath(value.$state)) return false;
	}
	if ("$item" in value) {
		targetCount += 1;
		if (
			typeof value.$item !== "string" ||
			(value.$item.length > 0 &&
				!isSafeStatePath(value.$item.startsWith("/") ? value.$item : `/${value.$item}`))
		) {
			return false;
		}
	}
	if ("$index" in value) {
		targetCount += 1;
		if (value.$index !== true) return false;
	}
	if (targetCount !== 1) return false;

	for (const key of keys) {
		if (key === "$state" || key === "$item" || key === "$index") continue;
		if (!VISIBILITY_COMPARISON_KEYS.has(key)) return false;
		const opVal = value[key];
		if (opVal === undefined) continue;
		if (key === "not") {
			if (opVal !== true) return false;
			continue;
		}
		if (VISIBILITY_NUMERIC_KEYS.has(key)) {
			if (typeof opVal === "number") {
				if (!Number.isFinite(opVal)) return false;
				continue;
			}
			if (
				!isPlainObject(opVal) ||
				Object.keys(opVal).length !== 1 ||
				typeof opVal.$state !== "string" ||
				!isSafeStatePath(opVal.$state)
			) {
				return false;
			}
		}
	}
	return true;
}

function isValidVisibilityCondition(value: unknown, depth = 0): boolean {
	if (depth > 16) return false;
	if (typeof value === "boolean") return true;
	if (Array.isArray(value)) {
		return value.every((entry) => isValidStrictSingleVisibilityCondition(entry));
	}
	if (!isPlainObject(value)) return false;
	const keys = Object.keys(value);
	if (keys.length === 1 && keys[0] === "$and") {
		return (
			Array.isArray(value.$and) &&
			value.$and.every((entry) => isValidVisibilityCondition(entry, depth + 1))
		);
	}
	if (keys.length === 1 && keys[0] === "$or") {
		return (
			Array.isArray(value.$or) &&
			value.$or.every((entry) => isValidVisibilityCondition(entry, depth + 1))
		);
	}
	return isValidStrictSingleVisibilityCondition(value);
}

function checkTemplatePlaceholders(
	template: string,
	pathLabel: string,
	kind: "$template" | "interpolation",
	errors: string[],
): void {
	let count = 0;
	for (const match of template.matchAll(/\$\{([^}]+)\}/gu)) {
		count += 1;
		if (count > MAX_UI_TEMPLATE_PLACEHOLDERS) {
			errors.push(
				`${pathLabel}: exceeds maximum of ${MAX_UI_TEMPLATE_PLACEHOLDERS} template placeholders.`,
			);
			return;
		}
		const rawPath = match[1];
		if (rawPath === undefined) continue;
		const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
		if (!isSafeStatePath(normalized)) {
			errors.push(`${pathLabel}: unsafe ${kind} path "${rawPath}".`);
		}
	}
}

function checkExpressionPaths(
	value: unknown,
	pathLabel: string,
	errors: string[],
	depth = 0,
): void {
	if (!value || typeof value !== "object") return;
	if (depth > 32) {
		errors.push(`${pathLabel}: exceeds maximum nesting depth of 32.`);
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			checkExpressionPaths(value[i], `${pathLabel}[${i}]`, errors, depth + 1);
		}
		return;
	}
	const record = value as Record<string, unknown>;
	if ("$state" in record) {
		if (typeof record.$state !== "string" || !isSafeStatePath(record.$state)) {
			errors.push(`${pathLabel}: unsafe $state path "${String(record.$state)}".`);
		}
	}
	if ("$bindState" in record) {
		if (typeof record.$bindState !== "string" || !isSafeStatePath(record.$bindState)) {
			errors.push(`${pathLabel}: unsafe $bindState path "${String(record.$bindState)}".`);
		}
	}
	if ("$item" in record) {
		if (
			typeof record.$item !== "string" ||
			(record.$item.length > 0 &&
				!isSafeStatePath(record.$item.startsWith("/") ? record.$item : `/${record.$item}`))
		) {
			errors.push(`${pathLabel}: unsafe $item path "${String(record.$item)}".`);
		}
	}
	if ("$bindItem" in record) {
		if (
			typeof record.$bindItem !== "string" ||
			(record.$bindItem.length > 0 &&
				!isSafeStatePath(
					record.$bindItem.startsWith("/") ? record.$bindItem : `/${record.$bindItem}`,
				))
		) {
			errors.push(`${pathLabel}: unsafe $bindItem path "${String(record.$bindItem)}".`);
		}
	}
	if ("$index" in record && record.$index !== true) {
		errors.push(`${pathLabel}: $index must be true.`);
	}
	if ("$template" in record) {
		if (typeof record.$template !== "string") {
			errors.push(`${pathLabel}: $template must be a string.`);
		} else {
			checkTemplatePlaceholders(record.$template, pathLabel, "$template", errors);
		}
	}
	if ("$cond" in record) {
		if (
			typeof record.$cond !== "boolean" &&
			(!isPlainObject(record.$cond) || Object.keys(record.$cond).length === 0)
		) {
			errors.push(`${pathLabel}: $cond must be a boolean or condition object.`);
		}
		if (!("$then" in record) || !("$else" in record)) {
			errors.push(`${pathLabel}: $cond expression requires both $then and $else.`);
		}
	}
	for (const [k, v] of Object.entries(record)) {
		if (FORBIDDEN_PATH_SEGMENTS.has(k)) {
			errors.push(`${pathLabel}: forbidden key "${k}".`);
			continue;
		}
		checkExpressionPaths(v, `${pathLabel}.${k}`, errors, depth + 1);
	}
}

function isStaticActionParams(params: Record<string, unknown>): boolean {
	for (const value of Object.values(params)) {
		if (isExpressionObject(value)) return false;
		if (typeof value === "string" && value.includes("${")) return false;
	}
	return true;
}

function validateBindings(bindings: unknown, elementKey: string, errors: string[]): void {
	if (bindings === undefined) return;
	if (!isPlainObject(bindings)) {
		errors.push(`Element "${elementKey}" on must be an object.`);
		return;
	}
	for (const [eventName, raw] of Object.entries(bindings)) {
		const list = Array.isArray(raw) ? raw : [raw];
		if (list.length > MAX_UI_ACTION_CHAIN_LENGTH) {
			errors.push(
				`Element "${elementKey}" on.${eventName} exceeds maximum action chain length of ${MAX_UI_ACTION_CHAIN_LENGTH}.`,
			);
			continue;
		}
		for (const item of list) {
			if (!isPlainObject(item) || typeof item.action !== "string") {
				errors.push(`Element "${elementKey}" on.${eventName} has malformed action binding.`);
				continue;
			}
			if (!actionNameSet.has(item.action)) {
				errors.push(
					`Element "${elementKey}" uses unsupported action "${item.action}". Allowed: ${hudsonUiActionNames.join(", ")}.`,
				);
				continue;
			}
			const actionName = item.action as HudsonUiActionName;
			const params = isPlainObject(item.params) ? item.params : {};
			checkExpressionPaths(params, `${elementKey}.on.${eventName}.params`, errors);
			for (const [paramKey, paramValue] of Object.entries(params)) {
				if (typeof paramValue === "string" && paramValue.includes("${")) {
					checkTemplatePlaceholders(
						paramValue,
						`${elementKey}.on.${eventName}.params.${paramKey}`,
						"interpolation",
						errors,
					);
				}
			}
			if (actionName === "setState") {
				const statePath = params.statePath;
				if (typeof statePath === "string" && !isSafeStatePath(statePath)) {
					errors.push(
						`Element "${elementKey}" setState action requires a safe JSON Pointer statePath.`,
					);
				} else if (
					statePath === undefined ||
					(typeof statePath !== "string" && !isExpressionObject(statePath))
				) {
					errors.push(
						`Element "${elementKey}" setState action requires a safe JSON Pointer statePath.`,
					);
				}
			}
			if (actionName === "openUrl") {
				const url = params.url;
				if (typeof url === "string") {
					let safe = false;
					try {
						const parsed = new URL(url);
						safe = parsed.protocol === "https:" || parsed.protocol === "http:";
					} catch {
						safe = false;
					}
					if (!safe) {
						errors.push(`Element "${elementKey}" openUrl requires an http:// or https:// URL.`);
					}
				}
			}
			if (isStaticActionParams(params)) {
				const actionSchema = hudsonUiActionSchemas[actionName];
				const decoded = Schema.decodeUnknownResult(actionSchema)(params);
				if (decoded._tag === "Failure") {
					errors.push(
						`Element "${elementKey}" ${actionName} params invalid: ${decoded.failure.message}`,
					);
				}
			}
		}
	}
}

function checkUniqueValues(
	items: unknown,
	elementKey: string,
	fieldName: string,
	errors: string[],
): void {
	if (!Array.isArray(items)) return;
	const seen = new Set<string>();
	for (const item of items) {
		if (!isPlainObject(item) || typeof item.value !== "string") continue;
		if (seen.has(item.value)) {
			errors.push(`Element "${elementKey}" ${fieldName} has duplicate value "${item.value}".`);
			return;
		}
		seen.add(item.value);
	}
}

function childKeys(element: Record<string, unknown>): string[] {
	return Array.isArray(element.children)
		? element.children.filter((child): child is string => typeof child === "string")
		: [];
}

function referencedElementKeys(element: Record<string, unknown>): string[] {
	return [...childKeys(element), ...nonChildReferencedKeys(element)];
}

function nonChildReferencedKeys(element: Record<string, unknown>): string[] {
	const refs: string[] = [];
	if (isPlainObject(element.slots)) {
		for (const slotKeys of Object.values(element.slots)) {
			if (!Array.isArray(slotKeys)) continue;
			for (const child of slotKeys) {
				if (typeof child === "string") refs.push(child);
			}
		}
	}
	if (
		(element.type === "Tabs" || element.type === "Accordion") &&
		isPlainObject(element.props) &&
		Array.isArray(element.props.items)
	) {
		for (const item of element.props.items) {
			if (isPlainObject(item) && typeof item.elementKey === "string") {
				refs.push(item.elementKey);
			}
		}
	}
	return refs;
}

export function readStatePointer(
	state: Record<string, unknown> | undefined,
	path: string,
): unknown {
	return state ? readPointer(state, path) : undefined;
}

function readRelativeOrAbsolutePointer(target: unknown, path: string): unknown {
	if (path === "") return target;
	return readPointer(target, path.startsWith("/") ? path : `/${path}`);
}

function readPointer(target: unknown, path: string): unknown {
	if (!isSafeStatePath(path)) return undefined;
	let current: unknown = target;
	for (const rawSegment of path.slice(1).split("/")) {
		const key = rawSegment.replace(/~1/gu, "/").replace(/~0/gu, "~");
		if (Array.isArray(current)) {
			const idx = Number(key);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
			current = current[idx];
		} else if (isPlainObject(current) && Object.hasOwn(current, key)) {
			current = current[key];
		} else {
			return undefined;
		}
	}
	return current;
}

function resolveArrayLength(value: unknown, state: Record<string, unknown> | undefined): number {
	if (Array.isArray(value)) return value.length;
	if (isPlainObject(value) && typeof value.$state === "string" && isSafeStatePath(value.$state)) {
		const resolved = readStatePointer(state, value.$state);
		if (Array.isArray(resolved)) return resolved.length;
	}
	return 0;
}

function lookupTemplatePath(
	rawPath: string,
	state: Record<string, unknown> | undefined,
	repeatItem: unknown,
): unknown {
	if (rawPath.startsWith("/")) {
		return isSafeStatePath(rawPath) ? readStatePointer(state, rawPath) : undefined;
	}
	if (!isSafeStatePath(`/${rawPath}`)) return undefined;
	if (repeatItem !== undefined) {
		const fromItem = readRelativeOrAbsolutePointer(repeatItem, rawPath);
		if (fromItem !== undefined && fromItem !== null) return fromItem;
	}
	return readStatePointer(state, `/${rawPath}`);
}

function stringifyInterpolatedValue(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "object" && Object.getPrototypeOf(value) === null) return "[object Object]";
	return String(value);
}

function measureTemplateBytes(
	template: string,
	state: Record<string, unknown> | undefined,
	repeatItem: unknown,
): number {
	let total = 0;
	let lastIndex = 0;
	let placeholderCount = 0;
	for (const match of template.matchAll(/\$\{([^}]+)\}/gu)) {
		placeholderCount += 1;
		if (placeholderCount > MAX_UI_TEMPLATE_PLACEHOLDERS) {
			return MAX_UI_RENDERED_TEXT_BYTES + 1;
		}
		const matchIndex = match.index;
		if (matchIndex > lastIndex) {
			total += utf8ByteLength(template.slice(lastIndex, matchIndex));
			if (total > MAX_UI_RENDERED_TEXT_BYTES) return MAX_UI_RENDERED_TEXT_BYTES + 1;
		}
		const rawPath = match[1];
		if (rawPath !== undefined) {
			const resolved = lookupTemplatePath(rawPath, state, repeatItem);
			const piece = stringifyInterpolatedValue(resolved);
			total += utf8ByteLength(piece);
			if (total > MAX_UI_RENDERED_TEXT_BYTES) return MAX_UI_RENDERED_TEXT_BYTES + 1;
		}
		lastIndex = matchIndex + match[0].length;
	}
	if (lastIndex < template.length) {
		total += utf8ByteLength(template.slice(lastIndex));
	}
	return Math.min(MAX_UI_RENDERED_TEXT_BYTES + 1, total);
}

function measureRenderedTextBytes(
	value: unknown,
	state: Record<string, unknown> | undefined,
	repeatItem: unknown = undefined,
	repeatIndex: number | undefined = undefined,
	depth = 0,
): number {
	if (depth > 24 || value === null || value === undefined) return 0;
	if (typeof value === "string") {
		return Math.min(MAX_UI_RENDERED_TEXT_BYTES + 1, utf8ByteLength(value));
	}
	if (typeof value === "number" || typeof value === "boolean") return String(value).length;
	const nested = (inner: unknown) =>
		measureRenderedTextBytes(inner, state, repeatItem, repeatIndex, depth + 1);
	if (isPlainObject(value)) {
		if (typeof value.$template === "string") {
			return measureTemplateBytes(value.$template, state, repeatItem);
		}
		for (const pointer of [value.$state, value.$bindState]) {
			if (typeof pointer === "string" && isSafeStatePath(pointer)) {
				return nested(readStatePointer(state, pointer));
			}
		}
		for (const pointer of [value.$item, value.$bindItem]) {
			if (typeof pointer === "string") {
				return repeatItem === undefined
					? 0
					: nested(readRelativeOrAbsolutePointer(repeatItem, pointer));
			}
		}
		if (value.$index === true) {
			return repeatIndex !== undefined ? String(repeatIndex).length : 1;
		}
		if ("$cond" in value && ("$then" in value || "$else" in value)) {
			const thenBytes = nested(value.$then);
			if (thenBytes > MAX_UI_RENDERED_TEXT_BYTES) return MAX_UI_RENDERED_TEXT_BYTES + 1;
			return Math.max(thenBytes, nested(value.$else));
		}
		value = Object.values(value);
	}
	if (Array.isArray(value)) {
		let total = 0;
		for (const item of value) {
			total += nested(item);
			if (total > MAX_UI_RENDERED_TEXT_BYTES) return MAX_UI_RENDERED_TEXT_BYTES + 1;
		}
		return total;
	}
	return 0;
}

interface TextWalkFrame {
	readonly key: string;
	readonly repeatItem: unknown;
	readonly repeatIndex: number | undefined;
	readonly depth: number;
	readonly ancestors: ReadonlySet<string>;
}

function measureSubtreeTextBytes(
	rootKeys: readonly string[],
	elements: Record<string, unknown>,
	state: Record<string, unknown> | undefined,
	repeatItem: unknown,
	repeatIndex: number | undefined,
	budgetRemaining: number,
): number {
	if (budgetRemaining < 0) return 1;
	let total = 0;
	const stack: TextWalkFrame[] = [];
	const pushAll = (keys: readonly string[], frame: Omit<TextWalkFrame, "key">) => {
		for (let i = keys.length - 1; i >= 0; i--) {
			const key = keys[i];
			if (key !== undefined) stack.push({ key, ...frame });
		}
	};
	pushAll(rootKeys, { repeatItem, repeatIndex, depth: 1, ancestors: new Set() });
	let steps = 0;
	const maxSteps = MAX_UI_RENDERED_NODES * 4;
	while (stack.length > 0) {
		steps += 1;
		if (steps > maxSteps) return budgetRemaining + 1;
		const current = stack.pop();
		if (current === undefined) break;
		if (current.depth > MAX_UI_SPEC_DEPTH || current.ancestors.has(current.key)) continue;
		const el = elements[current.key];
		if (!isPlainObject(el)) continue;

		if (isPlainObject(el.props)) {
			total += measureRenderedTextBytes(el.props, state, current.repeatItem, current.repeatIndex);
			if (total > budgetRemaining) return budgetRemaining + 1;
		}

		const ancestors = new Set(current.ancestors).add(current.key);
		const depth = current.depth + 1;
		pushAll(nonChildReferencedKeys(el), {
			repeatItem: current.repeatItem,
			repeatIndex: current.repeatIndex,
			depth,
			ancestors,
		});

		const children = childKeys(el);
		if (children.length === 0) continue;

		if (
			isPlainObject(el.repeat) &&
			typeof el.repeat.statePath === "string" &&
			isSafeStatePath(el.repeat.statePath)
		) {
			const nestedVal = readStatePointer(state, el.repeat.statePath);
			if (Array.isArray(nestedVal)) {
				const count = Math.min(nestedVal.length, MAX_UI_REPEAT_ITEMS);
				for (let idx = count - 1; idx >= 0; idx--) {
					pushAll(children, { repeatItem: nestedVal[idx], repeatIndex: idx, depth, ancestors });
				}
				continue;
			}
		}

		pushAll(children, {
			repeatItem: current.repeatItem,
			repeatIndex: current.repeatIndex,
			depth,
			ancestors,
		});
	}
	return total;
}

export function elementRenderWeight(
	type: string,
	props: Record<string, unknown> | undefined,
	state?: Record<string, unknown>,
): number {
	if (!props) return 1;
	switch (type) {
		case "DataTable": {
			const cols = Math.max(1, resolveArrayLength(props.columns, state));
			const rows = resolveArrayLength(props.rows, state);
			const pageSize =
				typeof props.pageSize === "number" && Number.isFinite(props.pageSize)
					? Math.max(5, Math.min(50, Math.trunc(props.pageSize)))
					: DEFAULT_UI_TABLE_PAGE_SIZE;
			const visibleRows = Math.min(rows, pageSize);
			return 1 + cols * visibleRows + Math.ceil(rows / 10);
		}
		case "Chart":
			return 1 + resolveArrayLength(props.data, state);
		case "KeyValueList":
		case "Tabs":
		case "Accordion":
			return 1 + resolveArrayLength(props.items, state);
		case "Select":
		case "RadioGroup":
			return 1 + resolveArrayLength(props.options, state);
		case "StageTrack":
			return 1 + resolveArrayLength(props.stages, state);
		case "TimeSpanBar":
			return 1 + resolveArrayLength(props.blocks, state);
		case "EmailPreview":
			return 1 + resolveArrayLength(props.to, state) + resolveArrayLength(props.cc, state);
		case "SplitBar":
			return 1 + resolveArrayLength(props.segments, state);
		case "Gauge": {
			const zones =
				typeof props.zones === "number" && Number.isFinite(props.zones)
					? Math.max(2, Math.min(6, Math.trunc(props.zones)))
					: 4;
			return 1 + zones;
		}
		case "CheckGrid":
			return 1 + resolveArrayLength(props.cells, state) + resolveArrayLength(props.headers, state);
		case "ComparisonCard": {
			const options = Array.isArray(props.options) ? props.options : [];
			let weight = 1 + resolveArrayLength(props.options, state);
			for (const option of options) {
				if (isPlainObject(option)) weight += resolveArrayLength(option.highlights, state);
			}
			return weight;
		}
		default:
			return 1;
	}
}

function normalizeElementRecord(entry: Record<string, unknown>): Record<string, unknown> {
	if (!isPlainObject(entry.props)) return entry;
	const props = entry.props;
	const hasVisible = "visible" in props && props.visible !== undefined;
	const hasOn = "on" in props && props.on !== undefined;
	const hasRepeat = "repeat" in props && props.repeat !== undefined;
	if (!hasVisible && !hasOn && !hasRepeat) return entry;

	const restProps: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(props)) {
		if ((k === "visible" && hasVisible) || (k === "on" && hasOn) || (k === "repeat" && hasRepeat)) {
			continue;
		}
		restProps[k] = v;
	}

	const normalized: Record<string, unknown> = { ...entry, props: restProps };
	if (hasVisible) normalized.visible = props.visible;
	if (hasOn) normalized.on = props.on;
	if (hasRepeat) normalized.repeat = props.repeat;
	return normalized;
}

function normalizeSpecRecord(raw: Record<string, unknown>): Record<string, unknown> {
	if (!isPlainObject(raw.elements)) return raw;
	const rawEntries = Object.entries(raw.elements);
	if (rawEntries.length > MAX_UI_SPEC_ELEMENTS) return raw;
	let changed = false;
	const nextElements: Record<string, unknown> = {};
	for (const [key, entry] of rawEntries) {
		if (isPlainObject(entry)) {
			const normalized = normalizeElementRecord(entry);
			if (normalized !== entry) changed = true;
			nextElements[key] = normalized;
		} else {
			nextElements[key] = entry;
		}
	}
	if (!changed) return raw;
	return { ...raw, elements: nextElements };
}

interface WalkMetrics {
	readonly height: number;
	readonly nodes: number;
	readonly textBytes: number;
}

interface WalkFrame {
	readonly key: string;
	readonly refs: readonly string[];
	nextIndex: number;
	maxChildHeight: number;
	childNodes: number;
	childTextBytes: number;
}

function walkElementGraph(
	root: string,
	elements: Record<string, unknown>,
	state: Record<string, unknown> | undefined,
	errors: string[],
): WalkMetrics {
	const memo = new Map<string, WalkMetrics>();
	const onStack = new Set<string>();
	const stack: WalkFrame[] = [];
	let depthLimitHit = false;
	let nodeLimitHit = false;
	let textLimitHit = false;
	let rootMetrics: WalkMetrics = { height: 0, nodes: 0, textBytes: 0 };

	const accumulate = (frame: WalkFrame, child: WalkMetrics) => {
		if (child.height > frame.maxChildHeight) frame.maxChildHeight = child.height;
		frame.childNodes = Math.min(MAX_UI_RENDERED_NODES + 1, frame.childNodes + child.nodes);
		frame.childTextBytes = Math.min(
			MAX_UI_RENDERED_TEXT_BYTES + 1,
			frame.childTextBytes + child.textBytes,
		);
	};

	const tryPush = (key: string): WalkMetrics | undefined => {
		if (onStack.has(key)) {
			errors.push(`Cycle detected at element "${key}".`);
			return { height: 1, nodes: 1, textBytes: 0 };
		}
		const cached = memo.get(key);
		if (cached !== undefined) return cached;
		if (!Object.hasOwn(elements, key)) {
			errors.push(`Referenced element "${key}" does not exist in spec.elements.`);
			return { height: 1, nodes: 1, textBytes: 0 };
		}
		const el = elements[key];
		if (!isPlainObject(el)) {
			return { height: 1, nodes: 1, textBytes: 0 };
		}
		if (stack.length >= MAX_UI_SPEC_DEPTH) {
			if (!depthLimitHit) {
				depthLimitHit = true;
				errors.push(`Element tree exceeds maximum nesting depth of ${MAX_UI_SPEC_DEPTH}.`);
			}
			return { height: 1, nodes: 1, textBytes: 0 };
		}
		onStack.add(key);
		stack.push({
			key,
			refs: referencedElementKeys(el),
			nextIndex: 0,
			maxChildHeight: 0,
			childNodes: 0,
			childTextBytes: 0,
		});
		return undefined;
	};

	const initial = tryPush(root);
	if (initial !== undefined) return initial;

	const maxSteps = MAX_UI_SPEC_ELEMENTS * (MAX_UI_CHILDREN_PER_ELEMENT + 4);
	let steps = 0;

	while (stack.length > 0) {
		steps += 1;
		if (steps > maxSteps) {
			if (!nodeLimitHit) {
				nodeLimitHit = true;
				errors.push(
					`Element tree exceeds maximum rendered node budget of ${MAX_UI_RENDERED_NODES}.`,
				);
			}
			break;
		}
		const frame = stack[stack.length - 1];
		if (frame === undefined) break;

		if (frame.nextIndex < frame.refs.length) {
			const refKey = frame.refs[frame.nextIndex];
			frame.nextIndex += 1;
			if (refKey === undefined) continue;
			const resolved = tryPush(refKey);
			if (resolved !== undefined) {
				accumulate(frame, resolved);
			}
			continue;
		}

		stack.pop();
		onStack.delete(frame.key);

		const el = elements[frame.key];
		let repeatFactor = 1;
		let repeatArray: readonly unknown[] | undefined;
		if (
			isPlainObject(el) &&
			isPlainObject(el.repeat) &&
			typeof el.repeat.statePath === "string" &&
			isSafeStatePath(el.repeat.statePath)
		) {
			const repeatVal = readStatePointer(state, el.repeat.statePath);
			if (Array.isArray(repeatVal)) {
				repeatArray = repeatVal;
				repeatFactor = Math.min(MAX_UI_REPEAT_ITEMS, Math.max(1, repeatVal.length));
			}
		}

		const height = 1 + frame.maxChildHeight;
		const props = isPlainObject(el) && isPlainObject(el.props) ? el.props : undefined;
		const typeName = isPlainObject(el) && typeof el.type === "string" ? el.type : "";
		const selfWeight = elementRenderWeight(typeName, props, state);
		const selfTextBytes = props ? measureRenderedTextBytes(props, state) : 0;
		const nodes = Math.min(MAX_UI_RENDERED_NODES + 1, selfWeight + frame.childNodes * repeatFactor);
		let textBytes: number;
		if (repeatArray !== undefined && isPlainObject(el)) {
			let acc = selfTextBytes;
			const children = childKeys(el);
			const itemCount = Math.min(repeatArray.length, MAX_UI_REPEAT_ITEMS);
			for (let idx = 0; idx < itemCount; idx++) {
				if (acc > MAX_UI_RENDERED_TEXT_BYTES) break;
				acc += measureSubtreeTextBytes(
					children,
					elements,
					state,
					repeatArray[idx],
					idx,
					MAX_UI_RENDERED_TEXT_BYTES - acc,
				);
			}
			const extraRefs = nonChildReferencedKeys(el);
			if (extraRefs.length > 0 && acc <= MAX_UI_RENDERED_TEXT_BYTES) {
				acc += measureSubtreeTextBytes(
					extraRefs,
					elements,
					state,
					undefined,
					undefined,
					MAX_UI_RENDERED_TEXT_BYTES - acc,
				);
			}
			textBytes = Math.min(MAX_UI_RENDERED_TEXT_BYTES + 1, acc);
		} else {
			textBytes = Math.min(MAX_UI_RENDERED_TEXT_BYTES + 1, selfTextBytes + frame.childTextBytes);
		}
		const result: WalkMetrics = { height, nodes, textBytes };
		memo.set(frame.key, result);

		if (height > MAX_UI_SPEC_DEPTH && !depthLimitHit) {
			depthLimitHit = true;
			errors.push(`Element tree exceeds maximum nesting depth of ${MAX_UI_SPEC_DEPTH}.`);
		}
		if (nodes > MAX_UI_RENDERED_NODES && !nodeLimitHit) {
			nodeLimitHit = true;
			errors.push(`Element tree exceeds maximum rendered node budget of ${MAX_UI_RENDERED_NODES}.`);
		}
		if (textBytes > MAX_UI_RENDERED_TEXT_BYTES && !textLimitHit) {
			textLimitHit = true;
			errors.push(
				`Element tree exceeds maximum rendered text byte budget of ${MAX_UI_RENDERED_TEXT_BYTES}.`,
			);
		}

		const parent = stack[stack.length - 1];
		if (parent !== undefined) {
			accumulate(parent, result);
		} else {
			rootMetrics = result;
		}
	}

	return rootMetrics;
}

export function validateHudsonUiSpec(raw: unknown): HudsonUiValidationResult {
	if (!isPlainObject(raw)) {
		return { ok: false, errors: ["spec must be a plain JSON object with root and elements."] };
	}
	let encoded: string;
	try {
		encoded = JSON.stringify(raw);
	} catch {
		return { ok: false, errors: ["spec is not JSON-serializable."] };
	}
	const bytes = utf8ByteLength(encoded);
	if (bytes > MAX_UI_SPEC_BYTES) {
		return {
			ok: false,
			errors: [`spec exceeds the ${MAX_UI_SPEC_BYTES} byte limit (${bytes} bytes).`],
		};
	}

	const errors: string[] = [];

	const root = raw.root;
	if (typeof root !== "string" || root.length === 0) {
		errors.push("spec.root must be a non-empty string.");
	}

	const rawElements = raw.elements;
	if (!isPlainObject(rawElements)) {
		errors.push("spec.elements must be a plain object mapping element keys to elements.");
		return { ok: false, errors };
	}

	const rawElementCount = Object.keys(rawElements).length;
	if (rawElementCount === 0) {
		errors.push("spec.elements must contain at least one element.");
		return { ok: false, errors };
	}
	if (rawElementCount > MAX_UI_SPEC_ELEMENTS) {
		errors.push(`spec.elements exceeds maximum of ${MAX_UI_SPEC_ELEMENTS} elements.`);
		return { ok: false, errors };
	}

	hasForbiddenOwnKeys(raw, "spec", errors);

	const normalizedSpec = normalizeSpecRecord(raw);
	const fixedElements = normalizedSpec.elements as Record<string, unknown>;
	const entries = Object.entries(fixedElements);

	if (typeof root === "string" && root.length > 0 && !Object.hasOwn(fixedElements, root)) {
		errors.push(`spec.root "${root}" does not exist in spec.elements.`);
	}

	let state: Record<string, unknown> | undefined;
	if (normalizedSpec.state !== undefined) {
		if (!isPlainObject(normalizedSpec.state)) {
			errors.push("spec.state must be a plain object when provided.");
		} else {
			state = normalizedSpec.state;
			checkExpressionPaths(state, "state", errors);
		}
	}

	for (const [key, entry] of entries) {
		if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
			errors.push(`Forbidden element key "${key}".`);
			continue;
		}
		if (!isPlainObject(entry)) {
			errors.push(`Element "${key}" must be a plain object.`);
			continue;
		}
		if (entry.children !== undefined) {
			if (!Array.isArray(entry.children)) {
				errors.push(`Element "${key}" children must be an array of element keys.`);
			} else if (entry.children.length > MAX_UI_CHILDREN_PER_ELEMENT) {
				errors.push(
					`Element "${key}" has ${entry.children.length} children, exceeding maximum of ${MAX_UI_CHILDREN_PER_ELEMENT}.`,
				);
			} else if (!entry.children.every((child) => typeof child === "string")) {
				errors.push(`Element "${key}" children must contain only string keys.`);
			} else {
				if (new Set(entry.children).size !== entry.children.length) {
					errors.push(`Element "${key}" contains duplicate child keys.`);
				}
				for (const childKey of entry.children) {
					if (!Object.hasOwn(fixedElements, childKey)) {
						errors.push(
							`Element "${key}" references child "${childKey}" which does not exist in spec.elements.`,
						);
					}
				}
			}
		}
		if (entry.slots !== undefined) {
			if (!isPlainObject(entry.slots)) {
				errors.push(`Element "${key}" slots must be a plain object.`);
			} else {
				for (const [slotName, slotChildren] of Object.entries(entry.slots)) {
					if (
						!Array.isArray(slotChildren) ||
						!slotChildren.every((child) => typeof child === "string")
					) {
						errors.push(`Element "${key}" slot "${slotName}" must contain only string keys.`);
					} else {
						for (const childKey of slotChildren) {
							if (!Object.hasOwn(fixedElements, childKey)) {
								errors.push(
									`Element "${key}" references child "${childKey}" in slot "${slotName}" which does not exist in spec.elements.`,
								);
							}
						}
					}
				}
			}
		}
		if (entry.props !== undefined && !isPlainObject(entry.props)) {
			errors.push(`Element "${key}" props must be a plain object.`);
			continue;
		}
		if (
			entry.watch !== undefined ||
			(isPlainObject(entry.props) && entry.props.watch !== undefined)
		) {
			errors.push(
				`Element "${key}" watch is not supported in Hudson UI specs; bind actions on element events (on) instead.`,
			);
		}
		if (typeof entry.type !== "string") {
			errors.push(`Element "${key}" is missing a valid type.`);
			continue;
		}
		if (!componentNameSet.has(entry.type)) {
			errors.push(
				`Element "${key}" uses unknown component "${entry.type}". Allowed: ${hudsonUiComponentNames.join(", ")}.`,
			);
			continue;
		}
		const componentType = entry.type as HudsonUiComponentName;
		const propsSchema = hudsonUiComponentSchemas[componentType];
		const rawProps = isPlainObject(entry.props) ? entry.props : {};
		const parsed = Schema.decodeUnknownResult(propsSchema)(rawProps);
		if (parsed._tag === "Failure") {
			errors.push(`Element "${key}" (${componentType}) invalid props: ${parsed.failure.message}`);
		}

		if (componentType === "Tabs" || componentType === "Accordion") {
			const items = rawProps.items;
			checkUniqueValues(items, key, "items", errors);
			if (Array.isArray(items)) {
				const seenElementKeys = new Set<string>();
				for (const item of items) {
					if (!isPlainObject(item) || typeof item.elementKey !== "string") continue;
					if (seenElementKeys.has(item.elementKey)) {
						errors.push(`Element "${key}" references duplicate elementKey "${item.elementKey}".`);
						break;
					}
					seenElementKeys.add(item.elementKey);
					if (!Object.hasOwn(fixedElements, item.elementKey)) {
						errors.push(
							`Element "${key}" references elementKey "${item.elementKey}" which does not exist in spec.elements.`,
						);
					}
				}
			}
		}
		if (componentType === "Select" || componentType === "RadioGroup") {
			checkUniqueValues(rawProps.options, key, "options", errors);
		}
		if (componentType === "Gauge") {
			const minVal = typeof rawProps.min === "number" ? rawProps.min : 0;
			const maxVal = typeof rawProps.max === "number" ? rawProps.max : 100;
			if (Number.isFinite(minVal) && Number.isFinite(maxVal) && maxVal <= minVal) {
				errors.push(
					`Element "${key}" (Gauge) requires max (${maxVal}) to be greater than min (${minVal}).`,
				);
			}
		}
		if (typeof rawProps.bindPath === "string" && !isSafeStatePath(rawProps.bindPath)) {
			errors.push(`Element "${key}" has unsafe bindPath "${rawProps.bindPath}".`);
		}
		checkExpressionPaths(rawProps, `elements.${key}.props`, errors);
		if (entry.visible !== undefined) {
			if (!isValidVisibilityCondition(entry.visible)) {
				errors.push(
					`Element "${key}" has an invalid "visible" condition: must be a boolean, condition object ($state/$item/$index), array of conditions, or $and/$or group.`,
				);
			} else {
				checkExpressionPaths(entry.visible, `elements.${key}.visible`, errors);
			}
		}
		validateBindings(entry.on, key, errors);
		if (entry.repeat !== undefined) {
			if (!Array.isArray(entry.children) || entry.children.length === 0) {
				errors.push(`Element "${key}" has "repeat" but no children.`);
			}
			if (
				!isPlainObject(entry.repeat) ||
				typeof entry.repeat.statePath !== "string" ||
				!isSafeStatePath(entry.repeat.statePath)
			) {
				errors.push(`Element "${key}" repeat.statePath is invalid or unsafe.`);
			} else {
				if (entry.repeat.key !== undefined && typeof entry.repeat.key !== "string") {
					errors.push(`Element "${key}" repeat.key must be a string when provided.`);
				}
				if (state !== undefined) {
					const repeatData = readStatePointer(state, entry.repeat.statePath);
					if (!Array.isArray(repeatData)) {
						errors.push(
							`Element "${key}" repeats over "${entry.repeat.statePath}" which does not reference an array in state.`,
						);
					} else if (repeatData.length > MAX_UI_REPEAT_ITEMS) {
						errors.push(
							`Element "${key}" repeat array at "${entry.repeat.statePath}" exceeds maximum of ${MAX_UI_REPEAT_ITEMS} items.`,
						);
					}
				}
			}
		}
	}

	let depth = 0;
	let renderedNodes = 0;
	let renderedTextBytes = 0;

	if (typeof root === "string" && root.length > 0 && Object.hasOwn(fixedElements, root)) {
		const rootMetrics = walkElementGraph(root, fixedElements, state, errors);
		depth = rootMetrics.height;
		renderedNodes = rootMetrics.nodes;
		renderedTextBytes = rootMetrics.textBytes;
	}

	if (errors.length > 0) return { ok: false, errors };
	return {
		ok: true,
		spec: normalizedSpec as HudsonUiSpec,
		metrics: {
			bytes,
			elements: entries.length,
			depth,
			renderedNodes,
			renderedTextBytes,
		},
	};
}

const RawHudsonUiSpecSchema = Schema.Unknown.check(
	Schema.makeFilter((raw) => {
		const result = validateHudsonUiSpec(raw);
		return result.ok ? true : result.errors.join("; ");
	}),
);

const ValidatedHudsonUiSpecSchema = Schema.Struct({
	root: NonEmptyString,
	elements: Schema.Record(Schema.String, HudsonUiElementSchema),
	state: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
}).check(
	Schema.makeFilter((spec) => {
		const result = validateHudsonUiSpec(spec);
		return result.ok ? true : result.errors.join("; ");
	}),
);

export const HudsonUiSpecSchema = RawHudsonUiSpecSchema.pipe(
	Schema.decodeTo(ValidatedHudsonUiSpecSchema, {
		decode: SchemaGetter.transform(
			(raw) => normalizeSpecRecord(raw as Record<string, unknown>) as HudsonUiSpec,
		),
		encode: SchemaGetter.passthrough(),
	}),
);

export type HudsonUiSpec = Schema.Schema.Type<typeof ValidatedHudsonUiSpecSchema>;

const COMPACT_UI_SHAPES: Readonly<Record<HudsonUiComponentName, string>> = {
	Stack:
		"direction?:vertical|horizontal,gap?:none|xs|sm|md|lg,align?:start|center|end|stretch,justify?:start|center|end|between,wrap? [children]",
	Grid: "columns?:1|2|3|4,gap?:none|xs|sm|md|lg [children]",
	Card: "title?,description?,surface?:default|salver,size?:default|sm [children]",
	Separator: "orientation?:horizontal|vertical",
	Heading: "text,level?:1|2|3",
	Text: "text,tone?:default|muted|brass|baize|destructive,size?:xs|sm|base,mono?",
	Metric: "label,value,delta?,trend?:up|down|neutral,detail?",
	Badge: "label,variant?:default|secondary|warning|destructive|outline",
	Alert: "title,description?,tone?:default|info|warning|destructive|success",
	KeyValueList: "items:[{label,value,mono?,badge?}],compact?",
	DataTable:
		"caption?,columns:[{key,label,align?:left|right|center,mono?}],rows:[Record],searchable?,sortable?,copyCsv?,pageSize?:5..50",
	Tabs: "defaultValue?,items:[{value,label,content?,elementKey?}]",
	Accordion: "multiple?,items:[{value,title,content?,elementKey?}]",
	Progress: "label?,value,max?,detail?",
	CodeBlock: "code,language?,title?",
	Chart: "kind:bar|line|area,title?,unit?,height?:120..480,data:[{label,value,series?}]",
	Button: "label,variant?:default|secondary|outline|ghost|destructive,size?:sm|default,disabled?",
	Input:
		"label,placeholder?,inputType?:text|number|email|url|search|date,value?,bindPath?,description?",
	Textarea: "label,placeholder?,rows?:2..12,value?,bindPath?,description?",
	Select: "label,placeholder?,options:[{value,label,description?}],value?,bindPath?,description?",
	Switch: "label,description?,checked?,bindPath?",
	RadioGroup: "label,options:[{value,label,description?}],value?,bindPath?,description?",
	StageTrack: "stages:[{label,state:done|current|pending,detail?}] (2..8),compact?",
	TimeSpanBar:
		"startLabel,endLabel,blocks:[{label,startPct:0..100,widthPct:1..100,tone?:default|brass|baize|muted}]",
	EmailPreview: "from,to:[str],cc?,subject,body,state:draft|sent|received,timestamp?",
	SplitBar: "segments:[{label,value,displayValue?,tone?}],caption?",
	Gauge:
		"label?,value,min?,max?,valueLabel?,leftLabel?,rightLabel?,zones?:2..6,tone?:default|brass|baize|destructive",
	CheckGrid: "columns?:1..14,headers?,cells:[{state:done|missed|quiet|active,label?}],caption?",
	ComparisonCard:
		"options:[{label,title,subtitle?,price?,recommended?,highlights?,terms?}] (2..4),footnote?",
	ProvenanceFooter: "source,checkedAt?,note?",
};

const COMPACT_UI_ACTIONS: Readonly<Record<HudsonUiActionName, string>> = {
	setState: "statePath,value",
	sendMessage: "text",
	openFile: "path",
	openUrl: "url",
	copyText: "text,label?",
};

export function hudsonUiSpecParameterDescription(): string {
	return "JSON UI spec ({root, elements, state?}); see ui_render description.";
}

export function hudsonUiCatalogSummary(): string {
	return [
		"Spec: {root, elements: Record<key, {type, props?, children?, slots?, visible?, on?, repeat?}>, state?}.",
		"Containers (Stack, Grid, Card) list child keys in children[]. Controls bind via bindPath ('/k') or {$bindState:'/k'}.",
		"Events: on:{press:{action,params}} (no watch).",
	].join("\n");
}

export function hudsonUiModelGuide(): string {
	const components = hudsonUiComponentNames
		.map((name) => `${name}(${COMPACT_UI_SHAPES[name]})`)
		.join("\n");
	const actions = hudsonUiActionNames
		.map((name) => `${name}(${COMPACT_UI_ACTIONS[name]})`)
		.join(", ");
	return [
		hudsonUiCatalogSummary(),
		`Limits: ${MAX_UI_SPEC_BYTES}B, ${MAX_UI_SPEC_ELEMENTS} elems, depth ${MAX_UI_SPEC_DEPTH}, ${MAX_UI_CHILDREN_PER_ELEMENT} children, ${MAX_UI_REPEAT_ITEMS} repeat, ${MAX_UI_RENDERED_NODES} nodes, ${MAX_UI_ACTION_CHAIN_LENGTH} actions/event.`,
		"Required fields omit '?'. Components (30):",
		components,
		`Actions (5): ${actions}.`,
	].join("\n");
}

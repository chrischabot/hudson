import * as Schema from "effect/Schema";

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

export const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export function isSafeStatePath(path: string): boolean {
	if (typeof path !== "string" || !path.startsWith("/") || path.length > 256) return false;
	const segments = path.slice(1).split("/");
	if (segments.length === 0 || segments.length > 16) return false;
	return segments.every((segment) => {
		const decoded = segment.replace(/~1/gu, "/").replace(/~0/gu, "~");
		return decoded.length > 0 && !FORBIDDEN_PATH_SEGMENTS.has(decoded);
	});
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

interface UiExpressionObject {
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

const UiExpressionObjectSchema = Schema.declare<UiExpressionObject>(isExpressionObject);

function dynamicProp<S extends Schema.Top>(inner: S) {
	return Schema.Union([inner, UiExpressionObjectSchema]);
}

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));
const SafeStatePathSchema = Schema.String.check(
	Schema.makeFilter((value) => (isSafeStatePath(value) ? true : "Invalid state path")),
);

const SpacingSchema = Schema.Literals(["none", "xs", "sm", "md", "lg"]);
const AlignSchema = Schema.Literals(["start", "center", "end", "stretch"]);
const JustifySchema = Schema.Literals(["start", "center", "end", "between"]);
const ToneSchema = Schema.Literals(["default", "muted", "brass", "baize", "destructive"]);
const AlertToneSchema = Schema.Literals(["default", "info", "warning", "destructive", "success"]);
const BadgeVariantSchema = Schema.Literals([
	"default",
	"secondary",
	"warning",
	"destructive",
	"outline",
]);
const ButtonVariantSchema = Schema.Literals([
	"default",
	"secondary",
	"outline",
	"ghost",
	"destructive",
]);
const ButtonSizeSchema = Schema.Literals(["sm", "default"]);
const CardSurfaceSchema = Schema.Literals(["default", "salver"]);
const CardSizeSchema = Schema.Literals(["default", "sm"]);
const TextSizeSchema = Schema.Literals(["xs", "sm", "base"]);
const TrendSchema = Schema.Literals(["up", "down", "neutral"]);
const ChartKindSchema = Schema.Literals(["bar", "line", "area"]);
const InputTypeSchema = Schema.Literals(["text", "number", "email", "url", "search", "date"]);
const StageTrackStateSchema = Schema.Literals(["done", "current", "pending"]);
const TimeSpanToneSchema = Schema.Literals(["default", "brass", "baize", "muted"]);
const EmailStateSchema = Schema.Literals(["draft", "sent", "received"]);
const GaugeToneSchema = Schema.Literals(["default", "brass", "baize", "destructive"]);
const CheckGridCellStateSchema = Schema.Literals(["done", "missed", "quiet", "active"]);

export type BadgeVariant = Schema.Schema.Type<typeof BadgeVariantSchema>;
export type AlertTone = Schema.Schema.Type<typeof AlertToneSchema>;
export type UiTone = Schema.Schema.Type<typeof ToneSchema>;
export type ChartKind = Schema.Schema.Type<typeof ChartKindSchema>;

const OptionItemSchema = Schema.Struct({
	value: NonEmptyString,
	label: NonEmptyString,
	description: Schema.optionalKey(Schema.String),
});

const TableColumnSchema = Schema.Struct({
	key: NonEmptyString,
	label: NonEmptyString,
	align: Schema.optionalKey(Schema.Literals(["left", "right", "center"])),
	mono: Schema.optionalKey(Schema.Boolean),
});

const DataTableCellValueSchema = Schema.UndefinedOr(
	Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
);

const KeyValueItemSchema = Schema.Struct({
	label: NonEmptyString,
	value: dynamicProp(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
	mono: Schema.optionalKey(Schema.Boolean),
	badge: Schema.optionalKey(Schema.String),
});

const TabItemSchema = Schema.Struct({
	value: NonEmptyString,
	label: NonEmptyString,
	content: Schema.optionalKey(Schema.String),
	elementKey: Schema.optionalKey(Schema.String),
});

const AccordionItemSchema = Schema.Struct({
	value: NonEmptyString,
	title: NonEmptyString,
	content: Schema.optionalKey(Schema.String),
	elementKey: Schema.optionalKey(Schema.String),
});

const ChartDatumSchema = Schema.Struct({
	label: NonEmptyString,
	value: Schema.Finite,
	series: Schema.optionalKey(Schema.String),
});

const StageTrackItemSchema = Schema.Struct({
	label: NonEmptyString,
	state: StageTrackStateSchema,
	detail: Schema.optionalKey(Schema.String),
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
	displayValue: Schema.optionalKey(Schema.String),
	tone: Schema.optionalKey(ToneSchema),
});

const CheckGridCellSchema = Schema.Struct({
	state: CheckGridCellStateSchema,
	label: Schema.optionalKey(Schema.String),
});

const ComparisonOptionSchema = Schema.Struct({
	label: NonEmptyString,
	title: NonEmptyString,
	subtitle: Schema.optionalKey(Schema.String),
	price: Schema.optionalKey(Schema.String),
	recommended: Schema.optionalKey(Schema.Boolean),
	highlights: Schema.optionalKey(Schema.Array(NonEmptyString).check(Schema.isMaxLength(6))),
	terms: Schema.optionalKey(Schema.String),
});

export const hudsonUiComponentSchemas = {
	Stack: Schema.Struct({
		direction: Schema.optionalKey(Schema.Literals(["vertical", "horizontal"])),
		gap: Schema.optionalKey(SpacingSchema),
		align: Schema.optionalKey(AlignSchema),
		justify: Schema.optionalKey(JustifySchema),
		wrap: Schema.optionalKey(Schema.Boolean),
	}),
	Grid: Schema.Struct({
		columns: Schema.optionalKey(Schema.Literals([1, 2, 3, 4])),
		gap: Schema.optionalKey(SpacingSchema),
	}),
	Card: Schema.Struct({
		title: Schema.optionalKey(dynamicProp(Schema.String)),
		description: Schema.optionalKey(dynamicProp(Schema.String)),
		surface: Schema.optionalKey(CardSurfaceSchema),
		size: Schema.optionalKey(CardSizeSchema),
	}),
	Separator: Schema.Struct({
		orientation: Schema.optionalKey(Schema.Literals(["horizontal", "vertical"])),
	}),
	Heading: Schema.Struct({
		text: dynamicProp(Schema.String),
		level: Schema.optionalKey(Schema.Literals([1, 2, 3])),
	}),
	Text: Schema.Struct({
		text: dynamicProp(Schema.String),
		tone: Schema.optionalKey(ToneSchema),
		size: Schema.optionalKey(TextSizeSchema),
		mono: Schema.optionalKey(Schema.Boolean),
	}),
	Metric: Schema.Struct({
		label: dynamicProp(Schema.String),
		value: dynamicProp(Schema.Union([Schema.String, Schema.Number])),
		delta: Schema.optionalKey(dynamicProp(Schema.String)),
		trend: Schema.optionalKey(TrendSchema),
		detail: Schema.optionalKey(dynamicProp(Schema.String)),
	}),
	Badge: Schema.Struct({
		label: dynamicProp(Schema.String),
		variant: Schema.optionalKey(BadgeVariantSchema),
	}),
	Alert: Schema.Struct({
		title: dynamicProp(Schema.String),
		description: Schema.optionalKey(dynamicProp(Schema.String)),
		tone: Schema.optionalKey(AlertToneSchema),
	}),
	KeyValueList: Schema.Struct({
		items: Schema.Array(KeyValueItemSchema).check(Schema.isMaxLength(60)),
		compact: Schema.optionalKey(Schema.Boolean),
	}),
	DataTable: Schema.Struct({
		caption: Schema.optionalKey(Schema.String),
		columns: Schema.Array(TableColumnSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
		rows: Schema.Array(Schema.Record(Schema.String, DataTableCellValueSchema)).check(
			Schema.isMaxLength(500),
		),
		searchable: Schema.optionalKey(Schema.Boolean),
		sortable: Schema.optionalKey(Schema.Boolean),
		copyCsv: Schema.optionalKey(Schema.Boolean),
		pageSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 50 }))),
	}),
	Tabs: Schema.Struct({
		defaultValue: Schema.optionalKey(Schema.String),
		items: Schema.Array(TabItemSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
	}),
	Accordion: Schema.Struct({
		multiple: Schema.optionalKey(Schema.Boolean),
		items: Schema.Array(AccordionItemSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
	}),
	Progress: Schema.Struct({
		label: Schema.optionalKey(dynamicProp(Schema.String)),
		value: dynamicProp(Schema.Finite),
		max: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
		detail: Schema.optionalKey(dynamicProp(Schema.String)),
	}),
	CodeBlock: Schema.Struct({
		code: dynamicProp(Schema.String),
		language: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
		title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
	}),
	Chart: Schema.Struct({
		kind: ChartKindSchema,
		title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
		unit: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(24))),
		height: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 120, maximum: 480 }))),
		data: Schema.Array(ChartDatumSchema).check(Schema.isMinLength(1), Schema.isMaxLength(120)),
	}),
	Button: Schema.Struct({
		label: dynamicProp(Schema.String),
		variant: Schema.optionalKey(ButtonVariantSchema),
		size: Schema.optionalKey(ButtonSizeSchema),
		disabled: Schema.optionalKey(dynamicProp(Schema.Boolean)),
	}),
	Input: Schema.Struct({
		label: NonEmptyString,
		placeholder: Schema.optionalKey(Schema.String),
		inputType: Schema.optionalKey(InputTypeSchema),
		value: Schema.optionalKey(dynamicProp(Schema.String)),
		bindPath: Schema.optionalKey(Schema.String),
		description: Schema.optionalKey(Schema.String),
	}),
	Textarea: Schema.Struct({
		label: NonEmptyString,
		placeholder: Schema.optionalKey(Schema.String),
		rows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 12 }))),
		value: Schema.optionalKey(dynamicProp(Schema.String)),
		bindPath: Schema.optionalKey(Schema.String),
		description: Schema.optionalKey(Schema.String),
	}),
	Select: Schema.Struct({
		label: NonEmptyString,
		placeholder: Schema.optionalKey(Schema.String),
		options: Schema.Array(OptionItemSchema).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
		value: Schema.optionalKey(dynamicProp(Schema.String)),
		bindPath: Schema.optionalKey(Schema.String),
		description: Schema.optionalKey(Schema.String),
	}),
	Switch: Schema.Struct({
		label: NonEmptyString,
		description: Schema.optionalKey(Schema.String),
		checked: Schema.optionalKey(dynamicProp(Schema.Boolean)),
		bindPath: Schema.optionalKey(Schema.String),
	}),
	RadioGroup: Schema.Struct({
		label: NonEmptyString,
		options: Schema.Array(OptionItemSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
		value: Schema.optionalKey(dynamicProp(Schema.String)),
		bindPath: Schema.optionalKey(Schema.String),
		description: Schema.optionalKey(Schema.String),
	}),
	StageTrack: Schema.Struct({
		stages: Schema.Array(StageTrackItemSchema).check(Schema.isMinLength(2), Schema.isMaxLength(8)),
		compact: Schema.optionalKey(Schema.Boolean),
	}),
	TimeSpanBar: Schema.Struct({
		startLabel: dynamicProp(NonEmptyString),
		endLabel: dynamicProp(NonEmptyString),
		blocks: Schema.Array(TimeSpanBlockSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
	}),
	EmailPreview: Schema.Struct({
		from: dynamicProp(NonEmptyString),
		to: Schema.Array(NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
		cc: Schema.optionalKey(Schema.Array(NonEmptyString).check(Schema.isMaxLength(20))),
		subject: dynamicProp(NonEmptyString),
		body: dynamicProp(Schema.String),
		state: EmailStateSchema,
		timestamp: Schema.optionalKey(dynamicProp(Schema.String)),
	}),
	SplitBar: Schema.Struct({
		segments: Schema.Array(SplitBarSegmentSchema).check(
			Schema.isMinLength(1),
			Schema.isMaxLength(8),
		),
		caption: Schema.optionalKey(dynamicProp(Schema.String)),
	}),
	Gauge: Schema.Struct({
		label: Schema.optionalKey(dynamicProp(Schema.String)),
		value: dynamicProp(Schema.Finite),
		min: Schema.optionalKey(Schema.Finite),
		max: Schema.optionalKey(Schema.Finite),
		valueLabel: Schema.optionalKey(dynamicProp(Schema.String)),
		leftLabel: Schema.optionalKey(dynamicProp(Schema.String)),
		rightLabel: Schema.optionalKey(dynamicProp(Schema.String)),
		zones: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 6 }))),
		tone: Schema.optionalKey(GaugeToneSchema),
	}),
	CheckGrid: Schema.Struct({
		columns: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 14 }))),
		headers: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(14))),
		cells: Schema.Array(CheckGridCellSchema).check(Schema.isMinLength(1), Schema.isMaxLength(56)),
		caption: Schema.optionalKey(dynamicProp(Schema.String)),
	}),
	ComparisonCard: Schema.Struct({
		options: Schema.Array(ComparisonOptionSchema).check(
			Schema.isMinLength(2),
			Schema.isMaxLength(4),
		),
		footnote: Schema.optionalKey(dynamicProp(Schema.String)),
	}),
	ProvenanceFooter: Schema.Struct({
		source: dynamicProp(NonEmptyString),
		checkedAt: Schema.optionalKey(dynamicProp(Schema.String)),
		note: Schema.optionalKey(dynamicProp(Schema.String)),
	}),
} as const;

export const hudsonUiActionSchemas = {
	setState: Schema.Struct({
		statePath: SafeStatePathSchema,
		value: Schema.Unknown,
	}),
	sendMessage: Schema.Struct({
		text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8000)),
	}),
	openFile: Schema.Struct({
		path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
	}),
	openUrl: Schema.Struct({
		url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
	}),
	copyText: Schema.Struct({
		text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64_000)),
		label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
	}),
} as const;

export type HudsonUiComponentName = keyof typeof hudsonUiComponentSchemas;
export type HudsonUiActionName = keyof typeof hudsonUiActionSchemas;

export const hudsonUiComponentNames = Object.keys(
	hudsonUiComponentSchemas,
) as readonly HudsonUiComponentName[];

export const hudsonUiActionNames = Object.keys(
	hudsonUiActionSchemas,
) as readonly HudsonUiActionName[];

const HudsonUiComponentNameSchema = Schema.Literals(
	hudsonUiComponentNames as [HudsonUiComponentName, ...HudsonUiComponentName[]],
);

const HudsonUiActionNameSchema = Schema.Literals(
	hudsonUiActionNames as [HudsonUiActionName, ...HudsonUiActionName[]],
);

const HudsonUiActionBindingSchema = Schema.Struct({
	action: HudsonUiActionNameSchema,
	params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const HudsonUiRepeatSchema = Schema.Struct({
	statePath: SafeStatePathSchema,
	key: Schema.optionalKey(Schema.String),
});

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

export function hudsonUiCatalogSummary(): string {
	return [
		"Spec: {root, state?, elements (parents first): Record<key, {type, props?, children?, slots?, visible?, on?, repeat?}>}.",
		"Stack, Grid and Card list child keys in children[]. Controls bind via bindPath ('/k') or {$bindState:'/k'}.",
		"Events: on:{press:{action,params}}.",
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

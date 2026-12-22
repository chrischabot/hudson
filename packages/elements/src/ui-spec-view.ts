import * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import * as UiSchema from "@effect/ui/UiSchema";
import type * as View from "@effect/ui/View";
import * as Catalog from "@hudson/shared/ui-catalog";
import * as Ui from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decodeHudsonUiSpec, loadBody } from "./ui-spec-load.ts";
import {
	conditionHolds,
	isRecord,
	type Json,
	type RenderContext,
	readPointer,
	resolve,
	resolveParams,
	setUiSpecState,
} from "./ui-spec-state.ts";
import { ArtifactViewer } from "./viewers.ts";

type Content<Msg> = View.Content<Msg, never>;

interface UiSpecActionRequest {
	readonly action: Catalog.HudsonUiActionName;
	readonly params: Json;
}

function safeAction(request: UiSpecActionRequest): UiSpecActionRequest | undefined {
	const schema = Catalog.hudsonUiActionSchemas[request.action];
	if (schema === undefined) return undefined;
	const decoded = Schema.decodeUnknownOption(schema as Schema.Codec<unknown>)(request.params);
	if (Option.isNone(decoded)) return undefined;
	if (request.action === "openUrl") {
		try {
			if (!/^https?:$/u.test(new URL(String(request.params.url)).protocol)) return undefined;
		} catch {
			return undefined;
		}
	}
	if (request.action === "setState" && !Catalog.isSafeStatePath(String(request.params.statePath)))
		return undefined;
	return request;
}

const str = (value: unknown, fallback = ""): string =>
	typeof value === "string"
		? value
		: typeof value === "number" || typeof value === "boolean"
			? String(value)
			: fallback;
const optStr = (value: unknown): string | undefined =>
	value == null ? undefined : str(value) || undefined;
const num = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) ? value : fallback;
const optNum = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;
function pick<T extends string | number>(value: unknown, allowed: readonly T[]): T | undefined;
function pick<T extends string | number>(value: unknown, allowed: readonly T[], fallback: T): T;
function pick<T extends string | number>(value: unknown, allowed: readonly T[], fallback?: T) {
	return allowed.includes(value as T) ? (value as T) : fallback;
}
const records = (value: unknown): readonly Record<string, unknown>[] =>
	Array.isArray(value) ? value.filter(isRecord) : [];
const strings = (value: unknown): readonly string[] =>
	Array.isArray(value) ? value.map((v) => str(v)).filter((v) => v.length > 0) : [];
const SPACING = ["none", "xs", "sm", "md", "lg"] as const;
const TONES = ["default", "muted", "brass", "baize", "destructive"] as const;

const csvCell = (v: unknown) => {
	const t = v == null ? "" : String(v);
	return /[",\n\r]/u.test(t) ? `"${t.replaceAll('"', '""')}"` : t;
};
const toCsv = (cols: readonly { key: string; label: string }[], rows: readonly Json[]) =>
	[
		cols.map((c) => csvCell(c.label)).join(","),
		...rows.map((r) => cols.map((c) => csvCell(r[c.key])).join(",")),
	].join("\n");
const tableCellValue = (v: unknown): string | number | boolean | null | undefined =>
	typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v == null
		? v
		: String(v);
const sortTableRows = (rows: readonly Record<string, unknown>[], sort: Json | undefined) => {
	if (!sort) return rows;
	const k = str(sort.key);
	return [...rows].sort((a, b) => {
		const [ka, kb] = [a[k], b[k]];
		const ord =
			typeof ka === "number" && typeof kb === "number" ? ka - kb : str(ka).localeCompare(str(kb));
		return sort.dir === "desc" ? -ord : ord;
	});
};

const UiSpecMessage = UiSchema.TaggedEnum({
	SetState: { path: Schema.String, value: Schema.Unknown },
	SetUi: { key: Schema.String, value: Schema.Unknown },
	Run: { actions: Schema.Array(Schema.Unknown) },
});
type UiSpecMessage = typeof UiSpecMessage.Type;

export const UiSpecEvents = UiSchema.TaggedEnum({
	Action: { action: Schema.String, params: Schema.Unknown },
});

interface Renderer {
	readonly h: Html.H<UiSpecMessage>;
	readonly spec: Catalog.HudsonUiSpec;
	readonly ui: Json;
	budget: number;
	truncated: boolean;
}

function bindingsFor(
	el: Catalog.HudsonUiElement,
	event: string,
	ctx: RenderContext,
): readonly UiSpecActionRequest[] {
	const raw = el.on?.[event];
	const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
	return list.slice(0, Catalog.MAX_UI_ACTION_CHAIN_LENGTH).map((binding) => ({
		action: binding.action,
		params: resolveParams(binding.params, ctx),
	}));
}

function bindTarget(props: Json, ctx: RenderContext, valueKey: string): string | undefined {
	if (typeof props.bindPath === "string" && Catalog.isSafeStatePath(props.bindPath))
		return props.bindPath;
	const bound = props[valueKey];
	if (isRecord(bound)) {
		if (typeof bound.$bindState === "string") return bound.$bindState;
		if (typeof bound.$bindItem === "string" && ctx.itemPath !== undefined)
			return `${ctx.itemPath}/${bound.$bindItem.replace(/^\//u, "")}`;
	}
	return undefined;
}

function controlUpdate(
	el: Catalog.HudsonUiElement,
	props: Json,
	ctx: RenderContext,
	valueKey: string,
	value: unknown,
): UiSpecMessage {
	const path = bindTarget(props, ctx, valueKey);
	const chained = bindingsFor(el, "change", ctx);
	const actions: UiSpecActionRequest[] = [
		...(path !== undefined
			? [{ action: "setState" as const, params: { statePath: path, value } }]
			: []),
		...chained,
	];
	return UiSpecMessage.Run({ actions });
}

function children(r: Renderer, el: Catalog.HudsonUiElement, ctx: RenderContext, depth: number) {
	const keys = [...(el.children ?? []), ...(el.slots?.default ?? [])];
	const render = (c: RenderContext) =>
		keys.flatMap((key) => {
			const node = renderElement(r, key, c, depth + 1);
			return node === null ? [] : [node];
		});
	if (el.repeat === undefined) return render(ctx);
	const items = readPointer(ctx.state, el.repeat.statePath);
	if (!Array.isArray(items)) return [];
	return items.slice(0, Catalog.MAX_UI_REPEAT_ITEMS).map((item, index) => {
		const id =
			el.repeat?.key !== undefined && isRecord(item) ? str(item[el.repeat.key], "") : String(index);
		return r.h.div
			.key(`${id || index}`)
			.attrs({ "data-slot": "ui-spec-repeat-item", "data-repeat-index": String(index) })
			.children(
				render({ state: ctx.state, item, index, itemPath: `${el.repeat?.statePath}/${index}` }),
			);
	});
}

function renderElement(
	r: Renderer,
	key: string,
	ctx: RenderContext,
	depth: number,
): Content<UiSpecMessage> | null {
	const el = r.spec.elements[key];
	if (el === undefined || depth > Catalog.MAX_UI_SPEC_DEPTH) return null;
	if (r.budget <= 0) {
		r.truncated = true;
		return null;
	}
	if (el.visible !== undefined && !conditionHolds(el.visible, ctx)) return null;
	r.budget -= 1;
	const props = (resolve(el.props ?? {}, ctx) as Json | undefined) ?? {};
	return r.h.div
		.attrs({
			"data-slot": "ui-spec-element",
			"data-ui-type": el.type,
			"data-element-id": key,
			...(ctx.index !== undefined ? { "data-repeat-index": String(ctx.index) } : {}),
		})
		.children(renderComponent(r, key, el, props, el.props ?? {}, ctx, depth));
}

function renderComponent(
	r: Renderer,
	key: string,
	el: Catalog.HudsonUiElement,
	p: Json,
	raw: Json,
	ctx: RenderContext,
	depth: number,
): Content<UiSpecMessage> {
	const { h } = r;
	const uiKey = ctx.index === undefined ? key : `${key}#${ctx.index}`;
	const ui = (suffix: string) => r.ui[`${uiKey}:${suffix}`];
	const setUi = (suffix: string, value: unknown) =>
		UiSpecMessage.SetUi({ key: `${uiKey}:${suffix}`, value });
	const bound = (valueKey: string) =>
		(typeof p.bindPath === "string" && Catalog.isSafeStatePath(p.bindPath)
			? readPointer(ctx.state, p.bindPath)
			: undefined) ?? p[valueKey];
	const field = (label: string, desc: unknown, control: Content<UiSpecMessage>) =>
		h.label
			.attr("data-slot", "ui-spec-field")
			.children(
				h.span.attr("data-slot", "ui-spec-field-label").children(label),
				control,
				optStr(desc) !== undefined
					? h.small.attr("data-slot", "ui-spec-field-description").children(str(desc))
					: null,
			);
	const panel = (content: unknown, elementKey: unknown) =>
		typeof elementKey === "string"
			? (renderElement(r, elementKey, ctx, depth + 1) ?? h.div)
			: Ui.UiText(h, { text: str(content) });
	const ctl = (fieldKey: string) => (v: unknown) => controlUpdate(el, raw, ctx, fieldKey, v);
	const pagerBtn = (children: string, disabled: boolean, next: number) =>
		Ui.Button(h, {
			variant: "ghost",
			size: "sm",
			disabled,
			onPress: setUi("page", next),
			children,
		});
	const optDesc = optStr(p.description) !== undefined ? h.small.children(str(p.description)) : null;
	const copyPress = (text: string, label: string) =>
		UiSpecMessage.Run({ actions: [{ action: "copyText", params: { text, label } }] });
	const textProps = {
		value: str(bound("value")),
		placeholder: optStr(p.placeholder),
		ariaLabel: str(p.label),
		onUpdate: ctl("value"),
	};

	switch (el.type) {
		case "Stack":
			return Ui.UiStack(h, {
				direction: pick(p.direction, ["vertical", "horizontal"] as const),
				gap: pick(p.gap, SPACING),
				align: pick(p.align, ["start", "center", "end", "stretch"] as const),
				justify: pick(p.justify, ["start", "center", "end", "between"] as const),
				wrap: p.wrap === true,
				children: children(r, el, ctx, depth),
			});
		case "Grid":
			return Ui.UiGrid(h, {
				columns: pick(p.columns, [1, 2, 3, 4] as const),
				gap: pick(p.gap, SPACING),
				children: children(r, el, ctx, depth),
			});
		case "Card":
			return Ui.Card(h, {
				title: optStr(p.title),
				description: optStr(p.description),
				surface: pick(p.surface, ["default", "salver"] as const),
				size: pick(p.size, ["default", "sm"] as const),
				children: children(r, el, ctx, depth),
			});
		case "Separator":
			return Ui.Separator(h, {
				orientation: pick(p.orientation, ["horizontal", "vertical"] as const, "horizontal"),
			});
		case "Heading":
			return Ui.UiHeading(h, { text: str(p.text), level: pick(p.level, [1, 2, 3] as const) });
		case "Text":
			return Ui.UiText(h, {
				text: str(p.text),
				tone: pick(p.tone, TONES),
				size: pick(p.size, ["xs", "sm", "base"] as const),
				mono: p.mono === true,
			});
		case "Metric":
			return Ui.UiMetric(h, {
				label: str(p.label),
				value: typeof p.value === "number" ? p.value : str(p.value),
				delta: optStr(p.delta),
				trend: pick(p.trend, ["up", "down", "neutral"] as const),
				detail: optStr(p.detail),
			});
		case "Badge":
			return Ui.Badge(h, {
				variant: pick(
					p.variant,
					["default", "secondary", "warning", "destructive", "outline"] as const,
					"secondary",
				),
				children: str(p.label),
			});
		case "Alert":
			return Ui.Banner(h, {
				title: str(p.title),
				description: optStr(p.description),
				tone: pick(
					p.tone,
					["default", "info", "warning", "destructive", "success"] as const,
					"default",
				),
			});
		case "KeyValueList":
			return Ui.UiKeyValueList(h, {
				compact: p.compact === true,
				items: records(p.items).map((item) => ({
					label: str(item.label),
					value:
						typeof item.value === "number" || typeof item.value === "boolean"
							? item.value
							: str(item.value),
					mono: item.mono === true,
					badge: optStr(item.badge),
				})),
			});
		case "DataTable": {
			const columns = records(p.columns)
				.map((c) => ({
					key: str(c.key),
					label: str(c.label, str(c.key)),
					align: pick(c.align, ["left", "center", "right"] as const),
					mono: c.mono === true,
				}))
				.filter((c) => c.key.length > 0);
			const query = str(ui("query")).trim().toLowerCase();
			const sort = isRecord(ui("sort")) ? (ui("sort") as Json) : undefined;
			const allRows = records(p.rows);
			const sorted = sortTableRows(
				query
					? allRows.filter((row) =>
							columns.some((c) => str(row[c.key]).toLowerCase().includes(query)),
						)
					: allRows,
				sort,
			);
			const pageSize = Math.max(
				5,
				Math.min(50, num(p.pageSize, Catalog.DEFAULT_UI_TABLE_PAGE_SIZE)),
			);
			const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
			const page = Math.max(0, Math.min(pages - 1, num(ui("page"), 0)));
			const visibleRows = sorted
				.slice(page * pageSize, (page + 1) * pageSize)
				.map((row) => Object.fromEntries(columns.map((c) => [c.key, tableCellValue(row[c.key])])));
			return h.div.attr("data-slot", "ui-data-table").children(
				p.searchable === true || p.sortable === true || p.copyCsv === true
					? h.div.attr("data-slot", "ui-data-table-toolbar").children(
							p.searchable === true
								? Ui.Input(h, {
										type: "search",
										value: str(ui("query")),
										ariaLabel: `Search ${str(p.caption, "table")}`,
										onUpdate: (value) => setUi("query", value),
									})
								: null,
							p.sortable === true
								? columns.map((c) => {
										const active = sort?.key === c.key;
										const dir = active && sort?.dir === "asc" ? "desc" : "asc";
										return Ui.Button(h, {
											variant: active ? "secondary" : "ghost",
											size: "sm",
											onPress: setUi("sort", { key: c.key, dir }),
											children: `Sort by ${c.label}${active ? (sort?.dir === "asc" ? " ↑" : " ↓") : ""}`,
										});
									})
								: null,
							p.copyCsv === true
								? Ui.Button(h, {
										variant: "outline",
										size: "sm",
										icon: "copy",
										onPress: copyPress(toCsv(columns, sorted), str(p.caption, "Table")),
										children: "Copy as CSV",
									})
								: null,
						)
					: null,
				Ui.Table(h, { caption: optStr(p.caption), columns, rows: visibleRows }),
				pages > 1
					? h.nav
							.attrs({ "data-slot": "ui-data-table-pager", "aria-label": "Table pages" })
							.children(
								pagerBtn("Previous page", page === 0, page - 1),
								h.span.children(`Page ${page + 1} of ${pages}`),
								pagerBtn("Next page", page >= pages - 1, page + 1),
							)
					: null,
			);
		}
		case "Tabs": {
			const items = records(p.items);
			const value = str(ui("tab"), str(p.defaultValue, str(items[0]?.value)));
			return Ui.Tabs(h, {
				key: uiKey,
				value,
				onChange: (next) => setUi("tab", next),
				items: items.map((item) => ({
					value: str(item.value),
					label: str(item.label),
					content: str(item.value) === value ? panel(item.content, item.elementKey) : h.div,
				})),
			});
		}
		case "Accordion": {
			const open = Array.isArray(ui("open")) ? strings(ui("open")) : [];
			return Ui.Accordion(h, {
				key: uiKey,
				value: open,
				multiple: p.multiple === true,
				onChange: (next) => setUi("open", [...next]),
				items: records(p.items).map((item) => ({
					value: str(item.value),
					title: str(item.title),
					content: open.includes(str(item.value)) ? panel(item.content, item.elementKey) : h.div,
				})),
			});
		}
		case "Progress":
			return h.div.attr("data-slot", "ui-progress").children(
				Ui.Progress(h, {
					label: str(p.label, "Progress"),
					value: num(p.value, 0),
					max: num(p.max, 100),
				}),
				optStr(p.detail) !== undefined ? Ui.UiText(h, { text: str(p.detail), size: "sm" }) : null,
			);
		case "CodeBlock": {
			const code = str(p.code);
			return Ui.UiCodeBlock(h, {
				code,
				language: optStr(p.language),
				title: optStr(p.title),
				onCopy: code ? copyPress(code, str(p.title, "Code")) : undefined,
			});
		}
		case "Chart":
			return Ui.UiChart(h, {
				kind: pick(p.kind, ["bar", "line", "area"] as const, "bar"),
				title: optStr(p.title),
				unit: optStr(p.unit),
				height: optNum(p.height),
				data: records(p.data).map((d) => ({
					label: str(d.label),
					value: num(d.value, 0),
					series: optStr(d.series),
				})),
			});
		case "Button":
			return Ui.Button(h, {
				variant: pick(
					p.variant,
					["default", "secondary", "outline", "ghost", "destructive"] as const,
					"default",
				),
				size: pick(p.size, ["sm", "default"] as const),
				disabled: p.disabled === true,
				onPress: UiSpecMessage.Run({ actions: [...bindingsFor(el, "press", ctx)] }),
				children: str(p.label, "Action"),
			});
		case "Input":
			return field(
				str(p.label),
				p.description,
				Ui.Input(h, {
					...textProps,
					type: pick(p.inputType, ["text", "number", "email", "url", "search", "date"] as const),
				}),
			);
		case "Textarea":
			return field(
				str(p.label),
				p.description,
				Ui.Textarea(h, { ...textProps, rows: optNum(p.rows) }),
			);
		case "Select":
			return h.div.attr("data-slot", "ui-spec-select").children(
				Ui.Select(h, {
					key: uiKey,
					open: ui("open") === true,
					value: optStr(bound("value")) ?? null,
					label: str(p.label),
					placeholder: optStr(p.placeholder),
					options: records(p.options).map((o) => ({ value: str(o.value), label: str(o.label) })),
					onOpenChange: (open) => setUi("open", open),
					onChange: (value) => controlUpdate(el, raw, ctx, "value", value ?? ""),
				}),
				optDesc,
			);
		case "Switch":
			return Ui.Switch(h, {
				checked: bound("checked") === true,
				label: str(p.label),
				description: optStr(p.description),
				onToggle: ctl("checked"),
			});
		case "RadioGroup":
			return h.div.attr("data-slot", "ui-spec-radio").children(
				Ui.RadioGroup(h, {
					key: uiKey,
					label: str(p.label),
					value: optStr(bound("value")) ?? null,
					options: records(p.options).map((o) => ({
						value: str(o.value),
						label: str(o.label),
						description: optStr(o.description),
					})),
					onChange: ctl("value"),
				}),
				optDesc,
			);
		case "StageTrack":
			return Ui.UiStageTrack(h, {
				compact: p.compact === true,
				stages: records(p.stages).map((s) => ({
					label: str(s.label),
					state: pick(s.state, ["done", "current", "pending"] as const, "pending"),
					detail: optStr(s.detail),
				})),
			});
		case "TimeSpanBar":
			return Ui.UiTimeSpanBar(h, {
				startLabel: str(p.startLabel),
				endLabel: str(p.endLabel),
				blocks: records(p.blocks).map((b) => ({
					label: str(b.label),
					startPct: num(b.startPct, 0),
					widthPct: num(b.widthPct, 1),
					tone: pick(b.tone, ["default", "brass", "baize", "muted"] as const),
				})),
			});
		case "EmailPreview":
			return Ui.UiEmailPreview(h, {
				from: str(p.from),
				to: strings(p.to),
				cc: Array.isArray(p.cc) ? strings(p.cc) : undefined,
				subject: str(p.subject),
				body: str(p.body),
				state: pick(p.state, ["draft", "sent", "received"] as const, "draft"),
				timestamp: optStr(p.timestamp),
			});
		case "SplitBar":
			return Ui.UiSplitBar(h, {
				caption: optStr(p.caption),
				segments: records(p.segments).map((s) => ({
					label: str(s.label),
					value: num(s.value, 0),
					displayValue: optStr(s.displayValue),
					tone: pick(s.tone, TONES),
				})),
			});
		case "Gauge":
			return Ui.UiGauge(h, {
				label: optStr(p.label),
				value: num(p.value, 0),
				min: optNum(p.min),
				max: optNum(p.max),
				valueLabel: optStr(p.valueLabel),
				leftLabel: optStr(p.leftLabel),
				rightLabel: optStr(p.rightLabel),
				zones: optNum(p.zones),
				tone: pick(p.tone, ["default", "brass", "baize", "destructive"] as const),
			});
		case "CheckGrid":
			return Ui.UiCheckGrid(h, {
				columns: optNum(p.columns),
				headers: Array.isArray(p.headers) ? p.headers.map((x) => str(x)) : undefined,
				caption: optStr(p.caption),
				cells: records(p.cells).map((c) => ({
					state: pick(c.state, ["done", "missed", "quiet", "active"] as const, "quiet"),
					label: optStr(c.label),
				})),
			});
		case "ComparisonCard":
			return Ui.UiComparisonCard(h, {
				footnote: optStr(p.footnote),
				options: records(p.options).map((o) => ({
					label: str(o.label),
					title: str(o.title),
					subtitle: optStr(o.subtitle),
					price: optStr(o.price),
					recommended: o.recommended === true,
					highlights: strings(o.highlights),
					terms: optStr(o.terms),
				})),
			});
		case "ProvenanceFooter":
			return Ui.UiProvenanceFooter(h, {
				source: str(p.source),
				checkedAt: optStr(p.checkedAt),
				note: optStr(p.note),
			});
	}
}

export const HudsonUiSpecView = Html.component({
	name: "HudsonUiSpecView",
	props: Schema.Struct({ callId: Schema.String, spec: Schema.Unknown }),
	model: Schema.Struct({
		state: Schema.Record(Schema.String, Schema.Unknown),
		ui: Schema.Record(Schema.String, Schema.Unknown),
	}),
	message: UiSpecMessage,
	events: UiSpecEvents,
}).make({
	init: ({ props }) => ({
		state: { ...((props.spec as Catalog.HudsonUiSpec).state ?? {}) },
		ui: {},
	}),
	update: {
		SetState: ($, { path, value }) =>
			$.evolve({ state: setUiSpecState($.model.state, path, value) }),
		SetUi: ($, { key, value }) => $.evolve({ ui: { ...$.model.ui, [key]: value } }),
		Run: ($, { actions }) => {
			let state = $.model.state;
			const emitted: (typeof UiSpecEvents.Type)[] = [];
			for (const raw of actions) {
				const request = safeAction(raw as UiSpecActionRequest);
				if (request === undefined) continue;
				if (request.action === "setState")
					state = setUiSpecState(state, String(request.params.statePath), request.params.value);
				else emitted.push(UiSpecEvents.Action({ action: request.action, params: request.params }));
			}
			const step = state === $.model.state ? $ : $.evolve({ state });
			return emitted.length ? step.emit(...emitted) : step;
		},
	},
	view: (h, model) => {
		const spec = h.props.spec as Catalog.HudsonUiSpec;
		const r: Renderer = {
			h,
			spec,
			ui: model.ui,
			budget: Catalog.MAX_UI_RENDERED_NODES,
			truncated: false,
		};
		const root = renderElement(
			r,
			spec.root,
			{ state: model.state, item: undefined, index: undefined, itemPath: undefined },
			0,
		);
		return h.div
			.attrs({
				"data-slot": "ui-spec-root",
				"data-ui-root": spec.root,
				"data-call-id": h.props.callId,
			})
			.children(
				root,
				r.truncated
					? h.p
							.attrs({ "data-slot": "ui-spec-truncated", role: "status" })
							.children("This view was shortened to stay within its rendering budget.")
					: null,
			);
	},
});

function refShell<Msg, S>(
	h: Html.H<Msg>,
	slot: string,
	attr: string,
	hash: string,
	mount: Mount.Issued<Msg, never, HTMLElement, S>,
	m: { readonly loaded: boolean; readonly error: string },
	what: string,
	ready: Content<Msg>,
): Content<Msg> {
	return h.div
		.attrs({ "data-slot": slot, [attr]: hash })
		.onMount(mount)
		.children(
			!m.loaded
				? h.p.attr("role", "status").children(`Loading ${what}…`)
				: m.error
					? h.p.attr("role", "alert").children(`This ${what} could not be loaded: ${m.error}`)
					: ready,
		);
}

const RefFetchMount = Mount.make(
	"HudsonRefFetch",
	{ args: { kind: Schema.Literals(["spec", "html"]), source: Schema.String, hash: Schema.String } },
	(_node: HTMLElement, args) =>
		Effect.tryPromise(async (sig) => {
			const raw = await loadBody(args.source, args.hash, sig);
			if (args.kind === "html") {
				if (typeof raw !== "string") throw new Error("The stored page is not HTML text.");
				return { spec: undefined as unknown, html: raw, error: "" };
			}
			const spec = decodeHudsonUiSpec(typeof raw === "string" ? JSON.parse(raw) : raw);
			if (typeof spec === "string") throw new Error(spec);
			return { spec: spec as unknown, html: "", error: "" };
		}).pipe(
			Effect.catch((e) =>
				Effect.succeed({
					spec: undefined as unknown,
					html: "",
					error: e instanceof Error ? e.message : String(e),
				}),
			),
		),
);

const UiSpecRefMessage = UiSchema.TaggedEnum({
	Loaded: { spec: Schema.Unknown, error: Schema.String },
	Forward: { action: Schema.String, params: Schema.Unknown },
});

export const HudsonUiSpecRefView = Html.component({
	name: "HudsonUiSpecRefView",
	props: Schema.Struct({ callId: Schema.String, hash: Schema.String, source: Schema.String }),
	model: Schema.Struct({ spec: Schema.Unknown, error: Schema.String, loaded: Schema.Boolean }),
	message: UiSpecRefMessage,
	events: UiSpecEvents,
}).make({
	init: () => ({ spec: undefined, error: "", loaded: false }),
	update: {
		Loaded: ($, { spec, error }) => $.evolve({ spec, error, loaded: true }),
		Forward: ($, payload) => $.emit(UiSpecEvents.Action(payload)),
	},
	view: (h, model) =>
		refShell(
			h,
			"ui-spec-ref",
			"data-spec-ref",
			h.props.hash,
			RefFetchMount({ kind: "spec", source: h.props.source, hash: h.props.hash }).pipe(
				Mount.map((r) => UiSpecRefMessage.Loaded({ spec: r.spec, error: r.error })),
			),
			model,
			"view",
			HudsonUiSpecView(h, {
				key: `ui-spec:${h.props.callId}`,
				props: { callId: h.props.callId, spec: model.spec },
				onEmit: { Action: UiSpecRefMessage.Forward },
			}),
		),
});

const HtmlRefMessage = UiSchema.TaggedEnum({
	Loaded: { html: Schema.String, error: Schema.String },
});

export const HudsonHtmlRefView = Html.component({
	name: "HudsonHtmlRefView",
	props: Schema.Struct({
		viewerId: Schema.String,
		hash: Schema.String,
		title: Schema.String,
		source: Schema.String,
		theme: Schema.Literals(["light", "dark"]),
		height: Schema.Number,
	}),
	model: Schema.Struct({ html: Schema.String, error: Schema.String, loaded: Schema.Boolean }),
	message: HtmlRefMessage,
}).make({
	init: () => ({ html: "", error: "", loaded: false }),
	update: { Loaded: ($, { html, error }) => $.evolve({ html, error, loaded: true }) },
	view: (h, model) =>
		refShell(
			h,
			"html-ref",
			"data-html-ref",
			h.props.hash,
			RefFetchMount({ kind: "html", source: h.props.source, hash: h.props.hash }).pipe(
				Mount.map((r) => HtmlRefMessage.Loaded({ html: r.html, error: r.error })),
			),
			model,
			"page",
			ArtifactViewer(h, { ...h.props, revision: 1, html: model.html }),
		),
});

const TeamProposalMessage = UiSchema.TaggedEnum({
	Draft: { draft: Catalog.TeamProposalCardPropsSchema },
	Custom: { customRoleDraft: Schema.String },
	AddRole: { raw: Schema.String },
	Pick: { roleId: Schema.String },
	Launch: {},
});

const TeamProposalCardEvents = UiSchema.TaggedEnum({
	PickAgent: { proposalId: Schema.String, roleId: Schema.String, anchor: Schema.String },
	Launch: { proposal: Catalog.TeamProposalCardPropsSchema },
});

export const HudsonTeamProposalCardView = Html.component({
	name: "HudsonTeamProposalCardView",
	props: Schema.Struct({ proposal: Catalog.TeamProposalCardPropsSchema }),
	model: Schema.Struct({
		draft: Catalog.TeamProposalCardPropsSchema,
		customRoleDraft: Schema.String,
	}),
	message: TeamProposalMessage,
	events: TeamProposalCardEvents,
}).make({
	init: ({ props }) => ({ draft: props.proposal, customRoleDraft: "" }),
	update: {
		Draft: ($, { draft }) => $.evolve({ draft }),
		Custom: ($, { customRoleDraft }) => $.evolve({ customRoleDraft }),
		AddRole: ($, { raw }) => {
			const next = Catalog.buildCustomProposalRole(raw, $.model.draft.roles.length + 1);
			return next
				? $.evolve({
						customRoleDraft: "",
						draft: {
							...$.model.draft,
							autoCaptain: $.model.draft.autoCaptain || $.model.draft.roles.length >= 3,
							roles: [...$.model.draft.roles, next],
						},
					})
				: $;
		},
		Pick: ($, { roleId }) =>
			$.emit(
				TeamProposalCardEvents.PickAgent({
					proposalId: $.model.draft.proposalId,
					roleId,
					anchor: `proposal-role-${roleId}`,
				}),
			),
		Launch: ($) =>
			$.evolve({ draft: { ...$.model.draft, launched: true } }).emit(
				TeamProposalCardEvents.Launch({ proposal: $.model.draft }),
			),
	},
	view: (h, { draft, customRoleDraft }) => {
		const send = (d: Catalog.TeamProposalCardProps) => TeamProposalMessage.Draft({ draft: d });
		return Ui.UiTeamProposalCard(h, {
			proposal: draft,
			customRoleDraft,
			onChangeName: (v) => send({ ...draft, name: v.trim() || draft.name }),
			onChangeBaseBranch: (v) =>
				send(
					v.trim() ? { ...draft, baseBranch: v.trim() } : (({ baseBranch: _, ...r }) => r)(draft),
				),
			onChangeRoleStage: (id, stage) =>
				send({ ...draft, roles: draft.roles.map((r) => (r.id === id ? { ...r, stage } : r)) }),
			onPickRoleAgent: (roleId) => TeamProposalMessage.Pick({ roleId }),
			onRemoveRole: (id) =>
				send(
					draft.roles.length <= 1
						? draft
						: { ...draft, roles: draft.roles.filter((r) => r.id !== id) },
				),
			onCustomRoleDraft: (customRoleDraft) => TeamProposalMessage.Custom({ customRoleDraft }),
			onAddCustomRole: (raw) => TeamProposalMessage.AddRole({ raw }),
			onLaunch: TeamProposalMessage.Launch(),
		});
	},
});

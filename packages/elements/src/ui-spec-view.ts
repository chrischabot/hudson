import * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import * as UiSchema from "@effect/ui/UiSchema";
import type * as View from "@effect/ui/View";
import {
	DEFAULT_UI_TABLE_PAGE_SIZE,
	type HudsonUiActionName,
	type HudsonUiElement,
	type HudsonUiSpec,
	hudsonUiActionSchemas,
	isSafeStatePath,
	MAX_UI_ACTION_CHAIN_LENGTH,
	MAX_UI_RENDERED_NODES,
	MAX_UI_REPEAT_ITEMS,
	MAX_UI_SPEC_DEPTH,
} from "@hudson/shared/ui-catalog";
import {
	Accordion,
	Badge,
	Banner,
	Button,
	Card,
	Input,
	Progress,
	RadioGroup,
	Select,
	Separator,
	Switch,
	Table,
	Tabs,
	Textarea,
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
} from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decodeHudsonUiSpec, loadBody } from "./ui-spec-load.ts";
import { ArtifactViewer } from "./viewers.ts";

type Json = Readonly<Record<string, unknown>>;
type Content<Msg> = View.Content<Msg, never>;

interface RenderContext {
	readonly state: Json;
	readonly item: unknown;
	readonly index: number | undefined;
	readonly itemPath: string | undefined;
}

interface UiSpecActionRequest {
	readonly action: HudsonUiActionName;
	readonly params: Json;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function readPointer(target: unknown, path: string): unknown {
	if (path === "") return target;
	const absolute = path.startsWith("/") ? path : `/${path}`;
	if (!isSafeStatePath(absolute)) return undefined;
	let current = target;
	for (const raw of absolute.slice(1).split("/")) {
		const key = raw.replace(/~1/gu, "/").replace(/~0/gu, "~");
		if (Array.isArray(current)) {
			const idx = Number(key);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
			current = current[idx];
		} else if (isRecord(current) && Object.hasOwn(current, key)) {
			current = current[key];
		} else return undefined;
	}
	return current;
}

function writePointer(target: unknown, segments: readonly string[], value: unknown): unknown {
	const [head, ...rest] = segments;
	if (head === undefined) return value;
	if (Array.isArray(target)) {
		const idx = head === "-" ? target.length : Number(head);
		if (!Number.isInteger(idx) || idx < 0 || idx > target.length) return target;
		const next = [...target];
		next[idx] = writePointer(target[idx], rest, value);
		return next;
	}
	const base = isRecord(target) ? target : {};
	return { ...base, [head]: writePointer(base[head], rest, value) };
}

function setUiSpecState(state: Json, path: string, value: unknown): Json {
	if (!isSafeStatePath(path)) return state;
	const segments = path
		.slice(1)
		.split("/")
		.map((s) => s.replace(/~1/gu, "/").replace(/~0/gu, "~"));
	const next = writePointer(state, segments, value);
	return isRecord(next) ? next : state;
}

function interpolate(template: string, ctx: RenderContext): string {
	return template.replace(/\$\{([^}]+)\}/gu, (_m, raw: string) => {
		const path = raw.trim();
		const fromItem =
			!path.startsWith("/") && ctx.item !== undefined ? readPointer(ctx.item, path) : undefined;
		const value = fromItem ?? readPointer(ctx.state, path.startsWith("/") ? path : `/${path}`);
		return value === undefined || value === null ? "" : String(value);
	});
}

function resolve(value: unknown, ctx: RenderContext, depth = 0): unknown {
	if (depth > 24) return undefined;
	if (Array.isArray(value)) return value.map((entry) => resolve(entry, ctx, depth + 1));
	if (!isRecord(value)) return value;
	if ("$cond" in value)
		return resolve(conditionHolds(value.$cond, ctx) ? value.$then : value.$else, ctx, depth + 1);
	if (typeof value.$state === "string") return readPointer(ctx.state, value.$state);
	if (typeof value.$bindState === "string") return readPointer(ctx.state, value.$bindState);
	if (typeof value.$item === "string") return readPointer(ctx.item, value.$item);
	if (typeof value.$bindItem === "string") return readPointer(ctx.item, value.$bindItem);
	if (value.$index === true) return ctx.index;
	if (typeof value.$template === "string") return interpolate(value.$template, ctx);
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) out[key] = resolve(entry, ctx, depth + 1);
	return out;
}

function compare(target: unknown, condition: Json, ctx: RenderContext): boolean {
	const operand = (raw: unknown) =>
		isRecord(raw) && typeof raw.$state === "string" ? readPointer(ctx.state, raw.$state) : raw;
	let ok = true;
	let compared = false;
	for (const [op, raw] of Object.entries(condition)) {
		if (op.startsWith("$") || op === "not") continue;
		compared = true;
		const rhs = operand(raw);
		if (op === "eq") ok &&= target === rhs;
		else if (op === "neq") ok &&= target !== rhs;
		else if (typeof target === "number" && typeof rhs === "number") {
			if (op === "gt") ok &&= target > rhs;
			if (op === "gte") ok &&= target >= rhs;
			if (op === "lt") ok &&= target < rhs;
			if (op === "lte") ok &&= target <= rhs;
		} else ok = false;
	}
	const result = compared ? ok : Boolean(target) && !(Array.isArray(target) && !target.length);
	return condition.not === true ? !result : result;
}

function conditionHolds(condition: unknown, ctx: RenderContext, depth = 0): boolean {
	if (depth > 16) return false;
	if (typeof condition === "boolean") return condition;
	if (Array.isArray(condition)) return condition.every((c) => conditionHolds(c, ctx, depth + 1));
	if (!isRecord(condition)) return true;
	if (Array.isArray(condition.$and))
		return condition.$and.every((c) => conditionHolds(c, ctx, depth + 1));
	if (Array.isArray(condition.$or))
		return condition.$or.some((c) => conditionHolds(c, ctx, depth + 1));
	const target =
		typeof condition.$state === "string"
			? readPointer(ctx.state, condition.$state)
			: typeof condition.$item === "string"
				? readPointer(ctx.item, condition.$item)
				: condition.$index === true
					? ctx.index
					: undefined;
	return compare(target, condition, ctx);
}

function resolveParams(params: unknown, ctx: RenderContext): Json {
	const resolved = resolve(params ?? {}, ctx);
	if (!isRecord(resolved)) return {};
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(resolved))
		out[key] = typeof value === "string" && value.includes("${") ? interpolate(value, ctx) : value;
	return out;
}

function safeAction(request: UiSpecActionRequest): UiSpecActionRequest | undefined {
	const schema = hudsonUiActionSchemas[request.action];
	if (schema === undefined) return undefined;
	const decoded = Schema.decodeUnknownOption(schema as Schema.Codec<unknown>)(request.params);
	if (Option.isNone(decoded)) return undefined;
	if (request.action === "openUrl") {
		try {
			const protocol = new URL(String(request.params.url)).protocol;
			if (protocol !== "https:" && protocol !== "http:") return undefined;
		} catch {
			return undefined;
		}
	}
	if (request.action === "setState" && !isSafeStatePath(String(request.params.statePath)))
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
	value === undefined || value === null ? undefined : str(value) || undefined;
const num = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) ? value : fallback;
const optNum = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;
function pick<T extends string | number>(value: unknown, allowed: readonly T[]): T | undefined;
function pick<T extends string | number>(value: unknown, allowed: readonly T[], fallback: T): T;
function pick<T extends string | number>(
	value: unknown,
	allowed: readonly T[],
	fallback?: T,
): T | undefined {
	return allowed.includes(value as T) ? (value as T) : fallback;
}
const records = (value: unknown): readonly Record<string, unknown>[] =>
	Array.isArray(value) ? value.filter(isRecord) : [];
const strings = (value: unknown): readonly string[] =>
	Array.isArray(value) ? value.map((v) => str(v)).filter((v) => v.length > 0) : [];

const SPACING = ["none", "xs", "sm", "md", "lg"] as const;
const TONES = ["default", "muted", "brass", "baize", "destructive"] as const;

function toCsv(columns: readonly { key: string; label: string }[], rows: readonly Json[]): string {
	const cell = (value: unknown) => {
		const text = value === undefined || value === null ? "" : String(value);
		return /[",\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
	};
	return [
		columns.map((c) => cell(c.label)).join(","),
		...rows.map((row) => columns.map((c) => cell(row[c.key])).join(",")),
	].join("\n");
}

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
	readonly spec: HudsonUiSpec;
	readonly ui: Json;
	budget: number;
	truncated: boolean;
}

function bindingsFor(
	el: HudsonUiElement,
	event: string,
	ctx: RenderContext,
): readonly UiSpecActionRequest[] {
	const raw = el.on?.[event];
	const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
	return list.slice(0, MAX_UI_ACTION_CHAIN_LENGTH).map((binding) => ({
		action: binding.action,
		params: resolveParams(binding.params, ctx),
	}));
}

function bindTarget(props: Json, ctx: RenderContext, valueKey: string): string | undefined {
	if (typeof props.bindPath === "string" && isSafeStatePath(props.bindPath)) return props.bindPath;
	const bound = props[valueKey];
	if (isRecord(bound)) {
		if (typeof bound.$bindState === "string") return bound.$bindState;
		if (typeof bound.$bindItem === "string" && ctx.itemPath !== undefined)
			return `${ctx.itemPath}/${bound.$bindItem.replace(/^\//u, "")}`;
	}
	return undefined;
}

function controlUpdate(
	el: HudsonUiElement,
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

function children(r: Renderer, el: HudsonUiElement, ctx: RenderContext, depth: number) {
	const keys = [...(el.children ?? []), ...(el.slots?.default ?? [])];
	const render = (c: RenderContext) =>
		keys.flatMap((key) => {
			const node = renderElement(r, key, c, depth + 1);
			return node === null ? [] : [node];
		});
	if (el.repeat === undefined) return render(ctx);
	const items = readPointer(ctx.state, el.repeat.statePath);
	if (!Array.isArray(items)) return [];
	const out: Content<UiSpecMessage>[] = [];
	items.slice(0, MAX_UI_REPEAT_ITEMS).forEach((item, index) => {
		const itemCtx: RenderContext = {
			state: ctx.state,
			item,
			index,
			itemPath: `${el.repeat?.statePath}/${index}`,
		};
		const id =
			el.repeat?.key !== undefined && isRecord(item) ? str(item[el.repeat.key], "") : String(index);
		out.push(
			r.h.div
				.key(`${id || index}`)
				.attrs({ "data-slot": "ui-spec-repeat-item", "data-repeat-index": String(index) })
				.children(render(itemCtx)),
		);
	});
	return out;
}

function renderElement(
	r: Renderer,
	key: string,
	ctx: RenderContext,
	depth: number,
): Content<UiSpecMessage> | null {
	const el = r.spec.elements[key];
	if (el === undefined || depth > MAX_UI_SPEC_DEPTH) return null;
	if (r.budget <= 0) {
		r.truncated = true;
		return null;
	}
	if (el.visible !== undefined && !conditionHolds(el.visible, ctx)) return null;
	r.budget -= 1;
	const props = (resolve(el.props ?? {}, ctx) as Json | undefined) ?? {};
	const rawProps = el.props ?? {};
	const body = renderComponent(r, key, el, props, rawProps, ctx, depth);
	return r.h.div
		.attrs({
			"data-slot": "ui-spec-element",
			"data-ui-type": el.type,
			"data-element-id": key,
			...(ctx.index !== undefined ? { "data-repeat-index": String(ctx.index) } : {}),
		})
		.children(body);
}

function renderComponent(
	r: Renderer,
	key: string,
	el: HudsonUiElement,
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
	const field = (label: string, description: unknown, control: Content<UiSpecMessage>) =>
		h.label
			.attr("data-slot", "ui-spec-field")
			.children(
				h.span.attr("data-slot", "ui-spec-field-label").children(label),
				control,
				optStr(description) !== undefined
					? h.small.attr("data-slot", "ui-spec-field-description").children(str(description))
					: null,
			);
	const panel = (content: unknown, elementKey: unknown) =>
		typeof elementKey === "string"
			? (renderElement(r, elementKey, ctx, depth + 1) ?? h.div)
			: UiText(h, { text: str(content) });

	switch (el.type) {
		case "Stack":
			return UiStack(h, {
				direction: pick(p.direction, ["vertical", "horizontal"] as const),
				gap: pick(p.gap, SPACING),
				align: pick(p.align, ["start", "center", "end", "stretch"] as const),
				justify: pick(p.justify, ["start", "center", "end", "between"] as const),
				wrap: p.wrap === true,
				children: children(r, el, ctx, depth),
			});
		case "Grid":
			return UiGrid(h, {
				columns: pick(p.columns, [1, 2, 3, 4] as const),
				gap: pick(p.gap, SPACING),
				children: children(r, el, ctx, depth),
			});
		case "Card":
			return Card(h, {
				title: optStr(p.title),
				description: optStr(p.description),
				surface: pick(p.surface, ["default", "salver"] as const),
				size: pick(p.size, ["default", "sm"] as const),
				children: children(r, el, ctx, depth),
			});
		case "Separator":
			return Separator(h, {
				orientation: pick(p.orientation, ["horizontal", "vertical"] as const, "horizontal"),
			});
		case "Heading":
			return UiHeading(h, { text: str(p.text), level: pick(p.level, [1, 2, 3] as const) });
		case "Text":
			return UiText(h, {
				text: str(p.text),
				tone: pick(p.tone, TONES),
				size: pick(p.size, ["xs", "sm", "base"] as const),
				mono: p.mono === true,
			});
		case "Metric":
			return UiMetric(h, {
				label: str(p.label),
				value: typeof p.value === "number" ? p.value : str(p.value),
				delta: optStr(p.delta),
				trend: pick(p.trend, ["up", "down", "neutral"] as const),
				detail: optStr(p.detail),
			});
		case "Badge":
			return Badge(h, {
				variant: pick(
					p.variant,
					["default", "secondary", "warning", "destructive", "outline"] as const,
					"secondary",
				),
				children: str(p.label),
			});
		case "Alert":
			return Banner(h, {
				title: str(p.title),
				description: optStr(p.description),
				tone: pick(
					p.tone,
					["default", "info", "warning", "destructive", "success"] as const,
					"default",
				),
			});
		case "KeyValueList":
			return UiKeyValueList(h, {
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
			const filtered = query
				? allRows.filter((row) =>
						columns.some((c) => str(row[c.key]).toLowerCase().includes(query)),
					)
				: allRows;
			const sorted =
				sort !== undefined
					? [...filtered].sort((a, b) => {
							const ka = a[str(sort.key)];
							const kb = b[str(sort.key)];
							const order =
								typeof ka === "number" && typeof kb === "number"
									? ka - kb
									: str(ka).localeCompare(str(kb));
							return sort.dir === "desc" ? -order : order;
						})
					: filtered;
			const pageSize = Math.max(5, Math.min(50, num(p.pageSize, DEFAULT_UI_TABLE_PAGE_SIZE)));
			const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
			const page = Math.max(0, Math.min(pages - 1, num(ui("page"), 0)));
			const visibleRows = sorted.slice(page * pageSize, (page + 1) * pageSize).map((row) => {
				const out: Record<string, string | number | boolean | null | undefined> = {};
				for (const c of columns) {
					const v = row[c.key];
					out[c.key] =
						typeof v === "string" ||
						typeof v === "number" ||
						typeof v === "boolean" ||
						v === null ||
						v === undefined
							? v
							: String(v);
				}
				return out;
			});
			return h.div.attr("data-slot", "ui-data-table").children(
				p.searchable === true || p.sortable === true || p.copyCsv === true
					? h.div.attr("data-slot", "ui-data-table-toolbar").children(
							p.searchable === true
								? Input(h, {
										type: "search",
										value: str(ui("query")),
										ariaLabel: `Search ${str(p.caption, "table")}`,
										onUpdate: (value) => setUi("query", value),
									})
								: null,
							p.sortable === true
								? columns.map((c) => {
										const active = sort !== undefined && sort.key === c.key;
										const dir = active && sort?.dir === "asc" ? "desc" : "asc";
										return Button(h, {
											variant: active ? "secondary" : "ghost",
											size: "sm",
											onPress: setUi("sort", { key: c.key, dir }),
											children: `Sort by ${c.label}${active ? (sort?.dir === "asc" ? " ↑" : " ↓") : ""}`,
										});
									})
								: null,
							p.copyCsv === true
								? Button(h, {
										variant: "outline",
										size: "sm",
										icon: "copy",
										onPress: UiSpecMessage.Run({
											actions: [
												{
													action: "copyText",
													params: {
														text: toCsv(columns, sorted),
														label: str(p.caption, "Table"),
													},
												},
											],
										}),
										children: "Copy as CSV",
									})
								: null,
						)
					: null,
				Table(h, { caption: optStr(p.caption), columns, rows: visibleRows }),
				pages > 1
					? h.nav
							.attrs({ "data-slot": "ui-data-table-pager", "aria-label": "Table pages" })
							.children(
								Button(h, {
									variant: "ghost",
									size: "sm",
									disabled: page === 0,
									onPress: setUi("page", page - 1),
									children: "Previous page",
								}),
								h.span.children(`Page ${page + 1} of ${pages}`),
								Button(h, {
									variant: "ghost",
									size: "sm",
									disabled: page >= pages - 1,
									onPress: setUi("page", page + 1),
									children: "Next page",
								}),
							)
					: null,
			);
		}
		case "Tabs": {
			const items = records(p.items);
			const value = str(ui("tab"), str(p.defaultValue, str(items[0]?.value)));
			return Tabs(h, {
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
			return Accordion(h, {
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
		case "Progress": {
			const max = num(p.max, 100);
			return h.div
				.attr("data-slot", "ui-progress")
				.children(
					Progress(h, { label: str(p.label, "Progress"), value: num(p.value, 0), max }),
					optStr(p.detail) !== undefined ? UiText(h, { text: str(p.detail), size: "sm" }) : null,
				);
		}
		case "CodeBlock": {
			const code = str(p.code);
			return UiCodeBlock(h, {
				code,
				language: optStr(p.language),
				title: optStr(p.title),
				onCopy: code
					? UiSpecMessage.Run({
							actions: [
								{ action: "copyText", params: { text: code, label: str(p.title, "Code") } },
							],
						})
					: undefined,
			});
		}
		case "Chart":
			return UiChart(h, {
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
			return Button(h, {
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
				Input(h, {
					type: pick(p.inputType, ["text", "number", "email", "url", "search", "date"] as const),
					value: str(p.value),
					placeholder: optStr(p.placeholder),
					ariaLabel: str(p.label),
					onUpdate: (value) => controlUpdate(el, raw, ctx, "value", value),
				}),
			);
		case "Textarea":
			return field(
				str(p.label),
				p.description,
				Textarea(h, {
					value: str(p.value),
					rows: optNum(p.rows),
					placeholder: optStr(p.placeholder),
					ariaLabel: str(p.label),
					onUpdate: (value) => controlUpdate(el, raw, ctx, "value", value),
				}),
			);
		case "Select":
			return h.div.attr("data-slot", "ui-spec-select").children(
				Select(h, {
					key: uiKey,
					open: ui("open") === true,
					value: optStr(p.value) ?? null,
					label: str(p.label),
					placeholder: optStr(p.placeholder),
					options: records(p.options).map((o) => ({ value: str(o.value), label: str(o.label) })),
					onOpenChange: (open) => setUi("open", open),
					onChange: (value) => controlUpdate(el, raw, ctx, "value", value ?? ""),
				}),
				optStr(p.description) !== undefined ? h.small.children(str(p.description)) : null,
			);
		case "Switch":
			return Switch(h, {
				checked: p.checked === true,
				label: str(p.label),
				description: optStr(p.description),
				onToggle: (checked) => controlUpdate(el, raw, ctx, "checked", checked),
			});
		case "RadioGroup":
			return h.div.attr("data-slot", "ui-spec-radio").children(
				RadioGroup(h, {
					key: uiKey,
					label: str(p.label),
					value: optStr(p.value) ?? null,
					options: records(p.options).map((o) => ({
						value: str(o.value),
						label: str(o.label),
						description: optStr(o.description),
					})),
					onChange: (value) => controlUpdate(el, raw, ctx, "value", value),
				}),
				optStr(p.description) !== undefined ? h.small.children(str(p.description)) : null,
			);
		case "StageTrack":
			return UiStageTrack(h, {
				compact: p.compact === true,
				stages: records(p.stages).map((s) => ({
					label: str(s.label),
					state: pick(s.state, ["done", "current", "pending"] as const, "pending"),
					detail: optStr(s.detail),
				})),
			});
		case "TimeSpanBar":
			return UiTimeSpanBar(h, {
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
			return UiEmailPreview(h, {
				from: str(p.from),
				to: strings(p.to),
				cc: Array.isArray(p.cc) ? strings(p.cc) : undefined,
				subject: str(p.subject),
				body: str(p.body),
				state: pick(p.state, ["draft", "sent", "received"] as const, "draft"),
				timestamp: optStr(p.timestamp),
			});
		case "SplitBar":
			return UiSplitBar(h, {
				caption: optStr(p.caption),
				segments: records(p.segments).map((s) => ({
					label: str(s.label),
					value: num(s.value, 0),
					displayValue: optStr(s.displayValue),
					tone: pick(s.tone, TONES),
				})),
			});
		case "Gauge":
			return UiGauge(h, {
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
			return UiCheckGrid(h, {
				columns: optNum(p.columns),
				headers: Array.isArray(p.headers) ? p.headers.map((x) => str(x)) : undefined,
				caption: optStr(p.caption),
				cells: records(p.cells).map((c) => ({
					state: pick(c.state, ["done", "missed", "quiet", "active"] as const, "quiet"),
					label: optStr(c.label),
				})),
			});
		case "ComparisonCard":
			return UiComparisonCard(h, {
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
			return UiProvenanceFooter(h, {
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
		state: { ...((props.spec as HudsonUiSpec).state ?? {}) },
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
		const spec = h.props.spec as HudsonUiSpec;
		const renderer: Renderer = {
			h,
			spec,
			ui: model.ui,
			budget: MAX_UI_RENDERED_NODES,
			truncated: false,
		};
		const root = renderElement(
			renderer,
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
				renderer.truncated
					? h.p
							.attrs({ "data-slot": "ui-spec-truncated", role: "status" })
							.children("This view was shortened to stay within its rendering budget.")
					: null,
			);
	},
});

const UiSpecFetchMount = Mount.make(
	"HudsonUiSpecFetch",
	{ args: { source: Schema.String, hash: Schema.String } },
	(_node: HTMLElement, args) =>
		Effect.tryPromise(async (signal) => {
			const raw = await loadBody(args.source, args.hash, signal);
			const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
			const spec = decodeHudsonUiSpec(parsed);
			if (typeof spec === "string") throw new Error(spec);
			return { spec: spec as unknown, error: "" };
		}).pipe(
			Effect.catch((error) =>
				Effect.succeed({
					spec: undefined as unknown,
					error: error instanceof Error ? error.message : String(error),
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
		h.div
			.attrs({ "data-slot": "ui-spec-ref", "data-spec-ref": h.props.hash })
			.onMount(
				UiSpecFetchMount({ source: h.props.source, hash: h.props.hash }).pipe(
					Mount.map((result) => UiSpecRefMessage.Loaded(result)),
				),
			)
			.children(
				!model.loaded
					? h.p.attr("role", "status").children("Loading view…")
					: model.error
						? h.p.attr("role", "alert").children(`This view could not be loaded: ${model.error}`)
						: HudsonUiSpecView(h, {
								key: `ui-spec:${h.props.callId}`,
								props: { callId: h.props.callId, spec: model.spec },
								onEmit: {
									Action: ({ action, params }) => UiSpecRefMessage.Forward({ action, params }),
								},
							}),
			),
});

const HtmlBodyMount = Mount.make(
	"HudsonHtmlBodyFetch",
	{ args: { source: Schema.String, hash: Schema.String } },
	(_node: HTMLElement, args) =>
		Effect.tryPromise(async (signal) => {
			const raw = await loadBody(args.source, args.hash, signal);
			if (typeof raw !== "string") throw new Error("The stored page is not HTML text.");
			return { html: raw, error: "" };
		}).pipe(
			Effect.catch((error) =>
				Effect.succeed({ html: "", error: error instanceof Error ? error.message : String(error) }),
			),
		),
);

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
		h.div
			.attrs({ "data-slot": "html-ref", "data-html-ref": h.props.hash })
			.onMount(
				HtmlBodyMount({ source: h.props.source, hash: h.props.hash }).pipe(
					Mount.map((result) => HtmlRefMessage.Loaded(result)),
				),
			)
			.children(
				!model.loaded
					? h.p.attr("role", "status").children("Loading page…")
					: model.error
						? h.p.attr("role", "alert").children(`This page could not be loaded: ${model.error}`)
						: ArtifactViewer(h, {
								viewerId: h.props.viewerId,
								title: h.props.title,
								revision: 1,
								html: model.html,
								theme: h.props.theme,
								height: h.props.height,
							}),
			),
});

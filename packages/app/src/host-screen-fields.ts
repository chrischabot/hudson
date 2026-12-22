import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { Button } from "@hudson/ui";

type Node<Msg> = View.Input<Msg>;
export type Rec = Readonly<Record<string, unknown>>;

export interface Live {
	readonly key: string;
	readonly loading: boolean;
	readonly data: Readonly<Record<string, unknown>>;
	readonly errors: Readonly<Record<string, string>>;
	readonly probes: Readonly<Record<string, string>>;
	readonly notice?:
		| { readonly tone: "success" | "destructive" | "info"; readonly text: string }
		| undefined;
	readonly busy?: string | undefined;
	readonly confirm?: { readonly action: string; readonly value: string } | undefined;
}

export const asRec = (value: unknown): Rec =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
export const list = (value: unknown): readonly Rec[] =>
	Array.isArray(value) ? value.map(asRec) : [];
export const str = (value: unknown, fallback = "") =>
	typeof value === "string" ? value : typeof value === "number" ? String(value) : fallback;
export const when = (ms: unknown) =>
	typeof ms === "number" && ms > 0
		? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
		: "never";
export const day = (ms: unknown) =>
	typeof ms === "number" && ms > 0
		? new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" })
		: "";
export const sentence = (raw: unknown) => {
	const words = str(raw).replaceAll("_", " ").trim();
	return words ? words[0]?.toUpperCase() + words.slice(1) : "";
};
export const bytes = (n: unknown) => {
	const value = typeof n === "number" ? n : 0;
	const units = ["B", "KB", "MB", "GB", "TB"];
	let i = 0;
	let v = value;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i += 1;
	}
	return `${i === 0 ? String(v) : v.toFixed(1)} ${units[i]}`;
};

export function action<Msg>(
	h: Html.H<Msg>,
	name: string,
	label: string,
	value: unknown = "",
	variant: "default" | "outline" | "secondary" | "destructive" | "ghost" = "outline",
) {
	return Button(h, { variant, size: "sm", children: label }).attrs({
		"data-screen-action": name,
		"data-screen-value": typeof value === "string" ? value : JSON.stringify(value),
	});
}
export function confirmAction<Msg>(
	h: Html.H<Msg>,
	confirm: Live["confirm"],
	armAction: string,
	confirmActionName: string,
	label: string,
	confirmLabel: string,
	value: unknown,
) {
	const encoded = typeof value === "string" ? value : JSON.stringify(value);
	if (confirm?.action === armAction && confirm.value === encoded) {
		return h.span
			.attr("data-slot", "danger-zone-ops")
			.children(
				action(h, confirmActionName, confirmLabel, encoded, "destructive"),
				action(h, "confirm-cancel", "Cancel", "", "outline"),
			);
	}
	return action(h, armAction, label, encoded, "destructive");
}

export function text<Msg>(
	h: Html.H<Msg>,
	label: string,
	name: string,
	value = "",
	extra: Readonly<Record<string, string>> = {},
) {
	return h.label.attr("data-slot", "setting-row").children(
		h.span.children(label),
		h.input
			.key(`${name}:${value}`)
			.class("hudson-input")
			.attrs({ name, value, "aria-label": label, "data-slot": "input", ...extra }),
	);
}
export function check<Msg>(h: Html.H<Msg>, label: string, name: string, checked: boolean) {
	return h.label.attr("data-slot", "setting-row").children(
		h.input.key(`${name}:${String(checked)}`).attrs({
			type: "checkbox",
			name,
			"aria-label": label,
			...(checked ? { checked: "" } : {}),
		}),
		h.span.children(label),
	);
}
export function choose<Msg>(
	h: Html.H<Msg>,
	label: string,
	name: string,
	options: readonly (readonly [value: string, label: string])[],
	selected: string,
) {
	return h.label.attr("data-slot", "setting-row").children(
		h.span.children(label),
		h.select
			.key(`${name}:${selected}`)
			.attrs({ name, "aria-label": label })
			.children(
				options.map(([value, text]) =>
					h.option.attrs({ value, ...(value === selected ? { selected: "" } : {}) }).children(text),
				),
			),
	);
}
export function form<Msg>(
	h: Html.H<Msg>,
	name: string,
	submit: string,
	fields: readonly Node<Msg>[],
	value: unknown = "",
	selectedValue?: string,
) {
	return h.form
		.attrs({
			"data-screen-form": name,
			"data-screen-value": typeof value === "string" ? value : JSON.stringify(value),
			...(selectedValue === undefined ? {} : { "data-selected-value": selectedValue }),
			"aria-label": submit,
		})
		.children(
			...fields,
			Button(h, { variant: "default", size: "sm", type: "submit", children: submit }),
		);
}
export function table<Msg>(
	h: Html.H<Msg>,
	caption: string,
	head: readonly string[],
	rows: readonly (readonly Node<Msg>[])[],
	empty: string,
) {
	return rows.length
		? h.div
				.attr("data-slot", "screen-table-wrap")
				.children(
					h.table
						.attr("data-slot", "screen-table")
						.children(
							h.caption.children(caption),
							head.length > 0
								? h.thead.children(
										h.tr.children(head.map((c) => h.th.attr("scope", "col").children(c))),
									)
								: null,
							h.tbody.children(
								rows.map((cells) => h.tr.children(cells.map((c) => h.td.children(c)))),
							),
						),
				)
		: h.p.attr("data-slot", "screen-empty").children(empty);
}
export const PRODUCT_ORIGIN = "telemetry.product.origin";

export function productTelemetryFields<Msg>(
	h: Html.H<Msg>,
	settings: Readonly<Record<string, unknown>>,
) {
	const origin = settings[PRODUCT_ORIGIN];
	return [
		check(
			h,
			"Send anonymous usage counts (active install, versions, platform)",
			"telemetry.product.usage",
			settings["telemetry.product.usage"] === true,
		),
		check(
			h,
			"Send crash reports (stack positions only, no paths or content)",
			"telemetry.product.crashes",
			settings["telemetry.product.crashes"] === true,
		),
		text(
			h,
			"Telemetry server (nothing is sent until this is set)",
			PRODUCT_ORIGIN,
			typeof origin === "string" ? origin : "",
			{ inputmode: "url", placeholder: "https://telemetry.example" },
		),
	];
}

export const optional = (
	form: Readonly<Record<string, string>>,
	name: string,
	map: (v: string) => unknown = (v) => v,
) => (form[name]?.trim() ? { [name]: map(form[name].trim()) } : {});
export const positive = (raw: string, label: string) => {
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be a positive number.`);
	return n;
};
export const syncSelectedFormValue = (target: EventTarget | null): void => {
	const el = target as HTMLSelectElement | null;
	if (el?.tagName !== "SELECT") return;
	const screenForm = el.closest?.<HTMLFormElement>("[data-screen-form]");
	if (screenForm?.hasAttribute("data-selected-value")) screenForm.dataset.selectedValue = el.value;
};

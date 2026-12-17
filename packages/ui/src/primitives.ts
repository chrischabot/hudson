import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import {
	Accordion as KitAccordion,
	AccordionItem as KitAccordionItem,
	Button as KitButton,
	Checkbox as KitCheckbox,
	CheckboxGroup as KitCheckboxGroup,
	Combobox as KitCombobox,
	Input as KitInput,
	Progress as KitProgress,
	RadioGroup as KitRadioGroup,
	Select as KitSelect,
	Separator as KitSeparator,
	Switch as KitSwitch,
	Tabs as KitTabs,
	ToggleGroup as KitToggleGroup,
} from "@effect/ui-kit";
import { type IconName, renderIcon } from "./icons.ts";

type ButtonVariant = "default" | "secondary" | "outline" | "ghost" | "destructive";
type ButtonSize = "default" | "sm" | "icon";
export type BadgeVariant = "default" | "secondary" | "warning" | "destructive" | "outline";
type CardSurface = "default" | "salver" | "foam";
type CardSize = "default" | "sm";
type BannerTone = "default" | "info" | "warning" | "destructive" | "success";

export type UiNode<Msg, R = never> =
	| View.Content<Msg, R>
	| string
	| false
	| null
	| undefined
	| ReadonlyArray<View.Content<Msg, R> | string | false | null | undefined>;

interface ButtonProps<Msg, R = never> {
	readonly variant?: ButtonVariant | undefined;
	readonly size?: ButtonSize | undefined;
	readonly type?: "button" | "submit" | "reset" | undefined;
	readonly disabled?: boolean | undefined;
	readonly focusableWhenDisabled?: boolean | undefined;
	readonly onPress?: Msg | undefined;
	readonly ariaLabel?: string | undefined;
	readonly className?: string | undefined;
	readonly icon?: IconName | undefined;
	readonly children?: UiNode<Msg, R> | undefined;
}

export function Button<Msg, R = never>(h: Html.H<Msg>, props: ButtonProps<Msg, R>) {
	const variant = props.variant ?? "default";
	const size = props.size ?? "default";
	const button = KitButton(h, {
		props: {
			disabled: props.disabled,
			focusableWhenDisabled: props.focusableWhenDisabled,
			type: props.type ?? "button",
		},
		onPress: props.onPress,
	})
		.class("hudson-button", props.className)
		.attrs({
			"data-slot": "button",
			"data-variant": variant,
			"data-size": size,
			...(props.ariaLabel !== undefined ? { "aria-label": props.ariaLabel } : {}),
		});
	return button.children(
		props.icon !== undefined ? renderIcon(h, props.icon, { size: size === "sm" ? 14 : 16 }) : null,
		props.children ?? null,
	);
}

interface ButtonGroupProps<Msg, R = never> {
	readonly ariaLabel?: string | undefined;
	readonly className?: string | undefined;
	readonly children: UiNode<Msg, R>;
}

export function ButtonGroup<Msg, R = never>(h: Html.H<Msg>, props: ButtonGroupProps<Msg, R>) {
	return h.div
		.class("hudson-button-group", props.className)
		.attrs({
			role: "group",
			"data-slot": "button-group",
			"data-orientation": "horizontal",
			...(props.ariaLabel !== undefined ? { "aria-label": props.ariaLabel } : {}),
		})
		.children(props.children);
}

interface BadgeProps<Msg, R = never> {
	readonly variant?: BadgeVariant | undefined;
	readonly className?: string | undefined;
	readonly children: UiNode<Msg, R>;
}

export function Badge<Msg, R = never>(h: Html.H<Msg>, props: BadgeProps<Msg, R>) {
	return h.span
		.class("hudson-badge", props.className)
		.attrs({
			"data-slot": "badge",
			"data-variant": props.variant ?? "default",
		})
		.children(props.children);
}

interface CardProps<Msg, R = never> {
	readonly surface?: CardSurface | undefined;
	readonly size?: CardSize | undefined;
	readonly title?: string | undefined;
	readonly description?: string | undefined;
	readonly answerState?: "pending" | "sent" | undefined;
	readonly className?: string | undefined;
	readonly headerExtra?: UiNode<Msg, R> | undefined;
	readonly footer?: UiNode<Msg, R> | undefined;
	readonly children?: UiNode<Msg, R> | undefined;
}

export function Card<Msg, R = never>(h: Html.H<Msg>, props: CardProps<Msg, R>) {
	const surface = props.surface ?? "default";
	const size = props.size ?? "default";
	const hasHeader =
		props.title !== undefined || props.description !== undefined || props.headerExtra !== undefined;
	return h.section
		.class("hudson-card", props.className)
		.attrs({
			"data-slot": "card",
			"data-surface": surface,
			"data-size": size,
			...(props.answerState !== undefined ? { "data-answer-state": props.answerState } : {}),
		})
		.children(
			hasHeader
				? h.div
						.attr("data-slot", "card-header")
						.children(
							props.title !== undefined
								? h.h3.attr("data-slot", "card-title").children(props.title)
								: null,
							props.description !== undefined
								? h.p.attr("data-slot", "card-description").children(props.description)
								: null,
							props.headerExtra ?? null,
						)
				: null,
			props.children !== undefined
				? h.div.attr("data-slot", "card-content").children(props.children)
				: null,
			props.footer !== undefined
				? h.div.attr("data-slot", "card-footer").children(props.footer)
				: null,
		);
}

interface InputProps<Msg> {
	readonly value: string;
	readonly type?: "text" | "number" | "email" | "url" | "search" | "date" | "password" | undefined;
	readonly placeholder?: string | undefined;
	readonly name?: string | undefined;
	readonly id?: string | undefined;
	readonly disabled?: boolean | undefined;
	readonly readOnly?: boolean | undefined;
	readonly required?: boolean | undefined;
	readonly ariaLabel?: string | undefined;
	readonly className?: string | undefined;
	readonly onUpdate?: ((value: string) => Msg) | undefined;
}

export function Input<Msg>(h: Html.H<Msg>, props: InputProps<Msg>) {
	const onUpdate = props.onUpdate;
	return KitInput(h, {
		props: { value: props.value, disabled: props.disabled },
		...(onUpdate !== undefined ? { onUpdate: ({ value }) => onUpdate(value) } : {}),
	})
		.class("hudson-input", props.className)
		.attrs({
			"data-slot": "input",
			type: props.type ?? "text",
			...(props.placeholder !== undefined ? { placeholder: props.placeholder } : {}),
			...(props.name !== undefined ? { name: props.name } : {}),
			...(props.id !== undefined ? { id: props.id } : {}),
			...(props.readOnly === true ? { readonly: "" } : {}),
			...(props.required === true ? { required: "" } : {}),
			...(props.ariaLabel !== undefined ? { "aria-label": props.ariaLabel } : {}),
		});
}

interface TextareaProps<Msg> {
	readonly value: string;
	readonly rows?: number | undefined;
	readonly placeholder?: string | undefined;
	readonly name?: string | undefined;
	readonly id?: string | undefined;
	readonly disabled?: boolean | undefined;
	readonly readOnly?: boolean | undefined;
	readonly required?: boolean | undefined;
	readonly ariaLabel?: string | undefined;
	readonly className?: string | undefined;
	readonly onUpdate?: ((value: string) => Msg) | undefined;
}

export function Textarea<Msg>(h: Html.H<Msg>, props: TextareaProps<Msg>) {
	const onUpdate = props.onUpdate;
	let el = h.textarea
		.class("hudson-textarea", props.className)
		.attrs({
			"data-slot": "textarea",
			rows: String(props.rows ?? 3),
			...(props.placeholder !== undefined ? { placeholder: props.placeholder } : {}),
			...(props.name !== undefined ? { name: props.name } : {}),
			...(props.id !== undefined ? { id: props.id } : {}),
			...(props.disabled === true ? { disabled: "", "data-disabled": "" } : {}),
			...(props.readOnly === true ? { readonly: "" } : {}),
			...(props.required === true ? { required: "" } : {}),
			...(props.ariaLabel !== undefined ? { "aria-label": props.ariaLabel } : {}),
		})
		.value(props.value);
	if (onUpdate !== undefined) {
		el = el.on("input", ({ value }) => onUpdate(value));
	}
	return el;
}

interface LabelProps<Msg, R = never> {
	readonly htmlFor?: string | undefined;
	readonly required?: boolean | undefined;
	readonly className?: string | undefined;
	readonly children: UiNode<Msg, R>;
}

export function Label<Msg, R = never>(h: Html.H<Msg>, props: LabelProps<Msg, R>) {
	return h.label
		.class("hudson-label", props.className)
		.attrs({
			"data-slot": "label",
			...(props.htmlFor !== undefined ? { for: props.htmlFor } : {}),
			...(props.required === true ? { "data-required": "" } : {}),
		})
		.children(props.children);
}

interface CheckboxProps<Msg> {
	readonly key?: string | undefined;
	readonly checked?: boolean | undefined;
	readonly indeterminate?: boolean | undefined;
	readonly disabled?: boolean | undefined;
	readonly readOnly?: boolean | undefined;
	readonly required?: boolean | undefined;
	readonly name?: string | undefined;
	readonly value?: string | undefined;
	readonly label: string;
	readonly className?: string | undefined;
	readonly onToggle?: ((checked: boolean) => Msg) | undefined;
}

export function Checkbox<Msg>(h: Html.H<Msg>, props: CheckboxProps<Msg>) {
	const onToggle = props.onToggle;
	return KitCheckbox(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			checked: props.checked,
			indeterminate: props.indeterminate,
			disabled: props.disabled,
			readOnly: props.readOnly,
			required: props.required,
			name: props.name,
			value: props.value,
		},
		...(onToggle !== undefined ? { onEmit: { Toggled: ({ checked }) => onToggle(checked) } } : {}),
		view: (checkbox) =>
			h.label
				.class("hudson-checkbox-label", props.className)
				.attr("data-slot", "checkbox-field")
				.children(
					checkbox
						.root(h.button.attr("data-slot", "checkbox"))
						.children(
							checkbox
								.indicator(h.span.attr("data-slot", "checkbox-indicator"))
								.children(
									checkbox.indeterminate
										? renderIcon(h, "minus", { size: 12 })
										: checkbox.checked
											? renderIcon(h, "check", { size: 12 })
											: null,
								),
						),
					h.span.children(props.label),
				),
	});
}

interface CheckboxGroupOption {
	readonly value: string;
	readonly label: string;
	readonly disabled?: boolean | undefined;
}

interface CheckboxGroupProps<Msg> {
	readonly key?: string | undefined;
	readonly label: string;
	readonly value: readonly string[];
	readonly options: readonly CheckboxGroupOption[];
	readonly disabled?: boolean | undefined;
	readonly name?: string | undefined;
	readonly className?: string | undefined;
	readonly onChange?: ((values: readonly string[]) => Msg) | undefined;
}

function CheckboxGroup<Msg>(h: Html.H<Msg>, props: CheckboxGroupProps<Msg>) {
	const onChange = props.onChange;
	return KitCheckboxGroup(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			value: [...props.value],
			allValues: props.options.map((option) => option.value),
			disabled: props.disabled,
			name: props.name,
		},
		...(onChange !== undefined ? { onEmit: { Updated: ({ value }) => onChange(value) } } : {}),
		view: (group) =>
			group
				.root(
					h.div
						.class("hudson-checkbox-group", props.className)
						.attrs({ "data-slot": "checkbox-group", "aria-label": props.label }),
				)
				.children(
					props.options.map((option) =>
						Checkbox(h, {
							key: option.value,
							value: option.value,
							label: option.label,
							disabled: option.disabled,
						}),
					),
				),
	});
}

interface RadioOption {
	readonly value: string;
	readonly label: string;
	readonly description?: string | undefined;
	readonly disabled?: boolean | undefined;
}

interface RadioGroupProps<Msg> {
	readonly key?: string | undefined;
	readonly label: string;
	readonly value: string | null;
	readonly options: readonly RadioOption[];
	readonly name?: string | undefined;
	readonly disabled?: boolean | undefined;
	readonly className?: string | undefined;
	readonly onChange?: ((value: string) => Msg) | undefined;
}

export function RadioGroup<Msg>(h: Html.H<Msg>, props: RadioGroupProps<Msg>) {
	const onChange = props.onChange;
	return KitRadioGroup(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			value: props.value,
			items: props.options.map((option) => ({
				value: option.value,
				disabled: option.disabled,
			})),
			name: props.name,
			disabled: props.disabled,
		},
		...(onChange !== undefined ? { onEmit: { Picked: ({ value }) => onChange(value) } } : {}),
		view: (group) =>
			group
				.root(
					h.div
						.class("hudson-radio-group", props.className)
						.attrs({ "data-slot": "radio-group", "aria-label": props.label }),
				)
				.children(
					props.options.map((option) =>
						h.label.attr("data-slot", "radio-item").children(
							group
								.radio({ element: h.button.attr("data-slot", "radio-button"), value: option.value })
								.children(
									h.span.attr("data-slot", "radio-mark").children(
										group.indicator({
											element: h.span.attr("data-slot", "radio-indicator"),
											value: option.value,
										}),
									),
								),
							h.span.children(option.label),
							option.description !== undefined
								? h.span.attr("data-slot", "radio-description").children(option.description)
								: null,
						),
					),
				),
	});
}

interface SwitchProps<Msg> {
	readonly checked: boolean;
	readonly label: string;
	readonly description?: string | undefined;
	readonly disabled?: boolean | undefined;
	readonly readOnly?: boolean | undefined;
	readonly name?: string | undefined;
	readonly className?: string | undefined;
	readonly onToggle?: ((checked: boolean) => Msg) | undefined;
}

export function Switch<Msg>(h: Html.H<Msg>, props: SwitchProps<Msg>) {
	const onToggle = props.onToggle;
	return KitSwitch(h, {
		props: {
			checked: props.checked,
			disabled: props.disabled,
			readOnly: props.readOnly,
			name: props.name,
		},
		...(onToggle !== undefined ? { onToggle: ({ checked }) => onToggle(checked) } : {}),
		view: (parts) =>
			h.label
				.class("hudson-switch-field", props.className)
				.attr("data-slot", "switch-field")
				.children(
					parts
						.root(h.button.attr("data-slot", "switch"))
						.children(
							h.span
								.attr("data-slot", "switch-track")
								.children(parts.thumb(h.span.attr("data-slot", "switch-thumb"))),
						),
					h.span.attr("data-slot", "switch-label").children(props.label),
					props.description !== undefined
						? h.span.attr("data-slot", "switch-description").children(props.description)
						: null,
				),
	});
}

interface SelectOption {
	readonly value: string;
	readonly label: string;
	readonly disabled?: boolean | undefined;
}

interface SelectProps<Msg> {
	readonly key?: string | undefined;
	readonly open: boolean;
	readonly value: string | null;
	readonly label: string;
	readonly placeholder?: string | undefined;
	readonly options: readonly SelectOption[];
	readonly disabled?: boolean | undefined;
	readonly name?: string | undefined;
	readonly className?: string | undefined;
	readonly onOpenChange?: ((open: boolean) => Msg) | undefined;
	readonly onChange?: ((value: string | null) => Msg) | undefined;
}

export function Select<Msg>(h: Html.H<Msg>, props: SelectProps<Msg>) {
	const onOpenChange = props.onOpenChange;
	const onChange = props.onChange;
	const selectedLabel =
		props.options.find((option) => option.value === props.value)?.label ??
		props.placeholder ??
		"Select…";
	return KitSelect(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			open: props.open,
			value: props.value,
			items: props.options.map((option) => ({
				value: option.value,
				label: option.label,
				disabled: option.disabled,
			})),
			disabled: props.disabled,
			name: props.name,
		},
		onEmit: {
			RequestedOpen: () => (onOpenChange !== undefined ? onOpenChange(true) : undefined),
			RequestedClose: () => (onOpenChange !== undefined ? onOpenChange(false) : undefined),
			Picked: ({ value }) => {
				if (onChange === undefined) return undefined;
				const next = Array.isArray(value) ? (value[0] ?? null) : value;
				return onChange(next);
			},
			Settled: () => undefined,
		},
		view: (select) =>
			h.div
				.class("hudson-select", props.className)
				.attr("data-slot", "select")
				.children(
					select.label(h.div.attr("data-slot", "select-label")).children(props.label),
					select
						.trigger(h.button.attr("data-slot", "select-trigger"))
						.children(
							select.value(h.span.attr("data-slot", "select-value")).children(selectedLabel),
							select
								.icon(h.span.attr("data-slot", "select-icon"))
								.children(renderIcon(h, "chevron-down", { size: 14 })),
						),
					select.positioner(h.div.attr("data-slot", "select-positioner")).children(
						select.popup(h.div.attr("data-slot", "select-content")).children(
							props.options.map((option) =>
								select
									.item({
										element: h.div.attr("data-slot", "select-item"),
										value: option.value,
									})
									.children(
										select
											.itemText(h.div.attr("data-slot", "select-item-text"))
											.children(option.label),
										select
											.itemIndicator({
												element: h.span.attr("data-slot", "select-item-indicator"),
												value: option.value,
											})
											?.children(renderIcon(h, "check", { size: 14 })),
									),
							),
						),
					),
				),
	});
}

interface ComboboxOption {
	readonly value: string;
	readonly label: string;
	readonly disabled?: boolean | undefined;
}

interface ComboboxProps<Msg> {
	readonly key?: string | undefined;
	readonly open: boolean;
	readonly value: string | null;
	readonly inputValue: string;
	readonly label: string;
	readonly placeholder?: string | undefined;
	readonly emptyText?: string | undefined;
	readonly options: readonly ComboboxOption[];
	readonly inline?: boolean | undefined;
	readonly className?: string | undefined;
	readonly onOpenChange?: ((open: boolean) => Msg) | undefined;
	readonly onInputChange?: ((value: string) => Msg) | undefined;
	readonly onChange?: ((value: string | null) => Msg) | undefined;
}

export function Combobox<Msg>(h: Html.H<Msg>, props: ComboboxProps<Msg>) {
	const onOpenChange = props.onOpenChange;
	const onInputChange = props.onInputChange;
	const onChange = props.onChange;
	return KitCombobox(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			open: props.open,
			value: props.value,
			inputValue: props.inputValue,
			items: props.options.map((option) => ({
				value: option.value,
				label: option.label,
				disabled: option.disabled,
			})),
			inline: props.inline,
			filter: props.inline ? "none" : undefined,
			topLayer: props.inline ? false : undefined,
		},
		onEmit: {
			RequestedOpen: () => (onOpenChange !== undefined ? onOpenChange(true) : undefined),
			RequestedClose: () => (onOpenChange !== undefined ? onOpenChange(false) : undefined),
			RequestedInputValue: ({ inputValue }) =>
				onInputChange !== undefined ? onInputChange(inputValue) : undefined,
			Picked: ({ value }) => {
				if (onChange === undefined) return undefined;
				const next = Array.isArray(value) ? (value[0] ?? null) : value;
				return onChange(next);
			},
			Highlighted: () => undefined,
			Settled: () => undefined,
		},
		view: (combobox) => {
			const popup = combobox.popup(h.div.attr("data-slot", "combobox-content")).children(
				combobox.list(h.div.attr("data-slot", "combobox-list")).children(
					combobox.items.map((item) =>
						combobox
							.item({
								element: h.div.attr("data-slot", "combobox-item"),
								value: item.value,
							})
							.children(item.label),
					),
				),
				combobox
					.empty(h.div.attr("data-slot", "combobox-empty"))
					.children(props.emptyText ?? "No matches"),
			);
			return h.div
				.class("hudson-combobox", props.className)
				.attr("data-slot", "combobox")
				.children(
					combobox.label(h.div.attr("data-slot", "combobox-label")).children(props.label),
					combobox
						.inputGroup(h.div.attr("data-slot", "combobox-input-group"))
						.children(
							combobox.input(
								h.input
									.attr("data-slot", "combobox-input")
									.attrs(props.placeholder !== undefined ? { placeholder: props.placeholder } : {}),
							),
							combobox
								.trigger(
									h.button.attrs({ "data-slot": "combobox-trigger", "aria-label": "Toggle" }),
								)
								.children(renderIcon(h, "chevron-down", { size: 14 })),
						),
					props.inline
						? popup
						: combobox.positioner(h.div.attr("data-slot", "combobox-positioner")).children(popup),
				);
		},
	});
}

interface TabItem<Msg, R = never> {
	readonly value: string;
	readonly label: string;
	readonly disabled?: boolean | undefined;
	readonly content: View.Content<Msg, R>;
}

interface TabsProps<Msg, R = never> {
	readonly key?: string | undefined;
	readonly value: string;
	readonly items: readonly TabItem<Msg, R>[];
	readonly orientation?: "horizontal" | "vertical" | undefined;
	readonly className?: string | undefined;
	readonly onChange?: ((value: string) => Msg) | undefined;
}

export function Tabs<Msg, R = never>(h: Html.H<Msg>, props: TabsProps<Msg, R>) {
	const onChange = props.onChange;
	return KitTabs(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			value: props.value,
			tabs: props.items.map((item) => ({ value: item.value, disabled: item.disabled })),
			orientation: props.orientation,
		},
		...(onChange !== undefined ? { onEmit: { Selected: ({ value }) => onChange(value) } } : {}),
		view: (tabs) =>
			tabs.root(h.div.class("hudson-tabs", props.className).attr("data-slot", "tabs")).children(
				tabs.list(h.div.attr("data-slot", "tabs-list")).children(
					props.items.map((item) =>
						tabs
							.tab({
								element: h.button.attr("data-slot", "tabs-trigger"),
								value: item.value,
							})
							.children(item.label),
					),
					tabs.indicator(h.span.attr("data-slot", "tabs-indicator")),
				),
				props.items.map((item) =>
					tabs
						.panel({
							element: h.div.attr("data-slot", "tabs-content"),
							value: item.value,
						})
						?.children(item.content),
				),
			),
	});
}

interface AccordionEntry<Msg, R = never> {
	readonly value: string;
	readonly title: string;
	readonly content: View.Content<Msg, R>;
	readonly disabled?: boolean | undefined;
}

interface AccordionProps<Msg, R = never> {
	readonly key?: string | undefined;
	readonly value: readonly string[];
	readonly multiple?: boolean | undefined;
	readonly items: readonly AccordionEntry<Msg, R>[];
	readonly className?: string | undefined;
	readonly onChange?: ((openValues: readonly string[]) => Msg) | undefined;
}

export function Accordion<Msg, R = never>(h: Html.H<Msg>, props: AccordionProps<Msg, R>) {
	const onChange = props.onChange;
	return KitAccordion(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			value: [...props.value],
			multiple: props.multiple,
		},
		...(onChange !== undefined ? { onEmit: { Toggled: ({ value }) => onChange(value) } } : {}),
		view: (accordion) =>
			accordion
				.root(h.div.class("hudson-accordion", props.className).attr("data-slot", "accordion"))
				.children(
					props.items.map((entry, index) =>
						KitAccordionItem(h, {
							key: entry.value,
							props: { value: entry.value, index, disabled: entry.disabled },
							view: (item) =>
								item
									.root(h.div.attr("data-slot", "accordion-item"))
									.children(
										item
											.header(h.h3.attr("data-slot", "accordion-header"))
											.children(
												item
													.trigger(h.button.attr("data-slot", "accordion-trigger"))
													.children(entry.title, renderIcon(h, "chevron-down", { size: 14 })),
											),
										item
											.panel(h.div.attr("data-slot", "accordion-content"))
											?.children(entry.content),
									),
						}),
					),
				),
	});
}

interface ToggleGroupItemDef {
	readonly value: string;
	readonly label: string;
	readonly disabled?: boolean | undefined;
}

interface ToggleGroupProps<Msg> {
	readonly key?: string | undefined;
	readonly ariaLabel: string;
	readonly value: readonly string[];
	readonly items: readonly ToggleGroupItemDef[];
	readonly multiple?: boolean | undefined;
	readonly disabled?: boolean | undefined;
	readonly className?: string | undefined;
	readonly onChange?: ((values: readonly string[]) => Msg) | undefined;
}

export function ToggleGroup<Msg>(h: Html.H<Msg>, props: ToggleGroupProps<Msg>) {
	const onChange = props.onChange;
	return KitToggleGroup(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: {
			value: [...props.value],
			items: props.items.map((item) => ({ value: item.value, disabled: item.disabled })),
			multiple: props.multiple,
			disabled: props.disabled,
		},
		...(onChange !== undefined ? { onEmit: ({ value }) => onChange(value) } : {}),
		view: (group) =>
			group
				.root(
					h.div
						.class("hudson-toggle-group", props.className)
						.attrs({ "data-slot": "toggle-group", "aria-label": props.ariaLabel }),
				)
				.children(
					props.items.map((item) =>
						group
							.item({
								element: h.button.attr("data-slot", "toggle-group-item"),
								value: item.value,
							})
							.children(item.label),
					),
				),
	});
}

interface ProgressProps {
	readonly key?: string | undefined;
	readonly label: string;
	readonly value: number | null;
	readonly max?: number | undefined;
	readonly valueText?: string | undefined;
	readonly className?: string | undefined;
}

export function Progress<Msg>(h: Html.H<Msg>, props: ProgressProps) {
	return KitProgress(h, {
		...(props.key !== undefined ? { key: props.key } : {}),
		props: { value: props.value, max: props.max ?? 100, valueText: props.valueText },
		view: (progress) =>
			progress
				.root(h.div.class("hudson-progress", props.className).attr("data-slot", "progress"))
				.children(
					progress.label(h.span.attr("data-slot", "progress-label")).children(props.label),
					progress.value(h.span.attrs({ "data-slot": "progress-value", "data-tabular": "true" })),
					progress
						.track(h.div.attr("data-slot", "progress-track"))
						.children(progress.indicator(h.div.attr("data-slot", "progress-indicator"))),
				),
	});
}

interface SeparatorProps {
	readonly orientation?: "horizontal" | "vertical" | undefined;
	readonly decorative?: boolean | undefined;
	readonly className?: string | undefined;
}

export function Separator<Msg>(h: Html.H<Msg>, props: SeparatorProps = {}) {
	const sep = KitSeparator(h, { props: { orientation: props.orientation ?? "horizontal" } })
		.class("hudson-separator", props.className)
		.attr("data-slot", "separator");
	return props.decorative === true ? sep.attr("role", "none") : sep;
}

interface EmptyProps<Msg, R = never> {
	readonly title: string;
	readonly description?: string | undefined;
	readonly icon?: IconName | undefined;
	readonly action?: View.Content<Msg, R> | undefined;
	readonly className?: string | undefined;
}

export function Empty<Msg, R = never>(h: Html.H<Msg>, props: EmptyProps<Msg, R>) {
	return h.section
		.class("hudson-empty", props.className)
		.attrs({ "data-slot": "empty", "data-surface": "foam" })
		.children(
			props.icon !== undefined ? renderIcon(h, props.icon, { size: 24 }) : null,
			h.h3.attr("data-slot", "empty-title").children(props.title),
			props.description !== undefined
				? h.p.attr("data-slot", "empty-description").children(props.description)
				: null,
			props.action ?? null,
		);
}

interface KbdProps {
	readonly keys: readonly string[];
	readonly className?: string | undefined;
}

export function Kbd<Msg>(h: Html.H<Msg>, props: KbdProps) {
	return h.span
		.class("hudson-kbd-group", props.className)
		.attr("data-slot", "kbd-group")
		.children(
			props.keys.map((key) =>
				h.kbd.attrs({ "data-slot": "kbd", "data-mono": "true" }).children(key),
			),
		);
}

interface TableColumn {
	readonly key: string;
	readonly label: string;
	readonly align?: "left" | "center" | "right" | undefined;
	readonly mono?: boolean | undefined;
}

interface TableProps {
	readonly caption?: string | undefined;
	readonly columns: readonly TableColumn[];
	readonly rows: readonly Readonly<Record<string, string | number | boolean | null | undefined>>[];
	readonly className?: string | undefined;
}

export function Table<Msg>(h: Html.H<Msg>, props: TableProps) {
	return h.table
		.class("hudson-table", props.className)
		.attr("data-slot", "table")
		.children(
			props.caption !== undefined
				? h.caption.attr("data-slot", "table-caption").children(props.caption)
				: null,
			h.thead.children(
				h.tr.children(
					props.columns.map((column) =>
						h.th
							.attrs({
								scope: "col",
								"data-align": column.align ?? "left",
							})
							.children(column.label),
					),
				),
			),
			h.tbody.children(
				props.rows.map((row) =>
					h.tr.children(
						props.columns.map((column) => {
							const raw = row[column.key];
							const text = raw === null || raw === undefined ? "—" : String(raw);
							return h.td
								.attrs({
									"data-align": column.align ?? "left",
									...(column.mono === true ? { "data-mono": "true" } : {}),
								})
								.children(text);
						}),
					),
				),
			),
		);
}

interface BannerProps<Msg, R = never> {
	readonly tone?: BannerTone | undefined;
	readonly title: string;
	readonly description?: string | undefined;
	readonly action?: View.Content<Msg, R> | undefined;
	readonly className?: string | undefined;
}

export function Banner<Msg, R = never>(h: Html.H<Msg>, props: BannerProps<Msg, R>) {
	const tone = props.tone ?? "default";
	const role = tone === "destructive" || tone === "warning" ? "alert" : "status";
	return h.div
		.class("hudson-banner", props.className)
		.attrs({ role, "data-slot": "banner", "data-tone": tone })
		.children(
			h.strong.attr("data-slot", "banner-title").children(props.title),
			props.description !== undefined
				? h.p.attr("data-slot", "banner-description").children(props.description)
				: null,
			props.action ?? null,
		);
}

interface SkeletonRowProps {
	readonly lines?: number | undefined;
	readonly showAvatar?: boolean | undefined;
	readonly className?: string | undefined;
}

export function SkeletonRow<Msg>(h: Html.H<Msg>, props: SkeletonRowProps = {}) {
	const count = Math.max(1, props.lines ?? 1);
	return h.div
		.class("hudson-skeleton-row", props.className)
		.attrs({ "data-slot": "skeleton-row", "aria-hidden": "true" })
		.children(
			props.showAvatar === true
				? h.span.attrs({ "data-slot": "skeleton-bar", "data-shape": "circle" })
				: null,
			Array.from({ length: count }, (_, idx) =>
				h.span.attrs({
					"data-slot": "skeleton-bar",
					"data-line-index": String(idx),
				}),
			),
		);
}

interface IdleCupStateProps<Msg, R = never> {
	readonly title?: string | undefined;
	readonly description?: string | undefined;
	readonly action?: View.Content<Msg, R> | undefined;
	readonly className?: string | undefined;
}

export function IdleCupState<Msg, R = never>(
	h: Html.H<Msg>,
	props: IdleCupStateProps<Msg, R> = {},
) {
	return Empty(h, {
		icon: "cup",
		title: props.title ?? "All is quiet downstairs",
		description: props.description ?? "No threads require your attention right now.",
		action: props.action,
		className: props.className,
	});
}

interface QuestionnaireOption {
	readonly value: string;
	readonly label: string;
	readonly description?: string | undefined;
}

export interface QuestionnaireQuestion {
	readonly id: string;
	readonly title: string;
	readonly description?: string | undefined;
	readonly kind: "single" | "multi" | "text";
	readonly required?: boolean | undefined;
	readonly placeholder?: string | undefined;
	readonly options?: readonly QuestionnaireOption[] | undefined;
}

export interface QuestionnaireAnswerValue {
	readonly single?: string | null | undefined;
	readonly multi?: readonly string[] | undefined;
	readonly text?: string | undefined;
}

interface QuestionnaireViewProps<Msg> {
	readonly key?: string | undefined;
	readonly questions: readonly QuestionnaireQuestion[];
	readonly stepIndex: number;
	readonly answers: Readonly<Record<string, QuestionnaireAnswerValue>>;
	readonly error?: string | undefined;
	readonly submitting?: boolean | undefined;
	readonly className?: string | undefined;
	readonly onSelectSingle: (questionId: string, value: string) => Msg;
	readonly onChangeMulti: (questionId: string, values: readonly string[]) => Msg;
	readonly onChangeText: (questionId: string, value: string) => Msg;
	readonly onPreviousStep?: Msg | undefined;
	readonly onNextStep?: Msg | undefined;
	readonly onSubmit: Msg;
}

export function QuestionnaireView<Msg>(h: Html.H<Msg>, props: QuestionnaireViewProps<Msg>) {
	const total = props.questions.length;
	const clampedIndex = Math.max(0, Math.min(total - 1, props.stepIndex));
	const current = props.questions[clampedIndex];
	if (current === undefined)
		return Empty(h, { title: "No questions", description: "This questionnaire has no items." });
	const answer = props.answers[current.id] ?? {};
	const isLast = clampedIndex >= total - 1;
	const isFirst = clampedIndex <= 0;
	return h.section
		.class("hudson-questionnaire", props.className)
		.attrs({ "data-slot": "questionnaire", "aria-label": current.title })
		.children(
			total > 1
				? h.div
						.attrs({ "data-slot": "questionnaire-progress", "data-tabular": "true" })
						.children(`Question ${clampedIndex + 1} of ${total}`)
				: null,
			h.div.attr("data-slot", "questionnaire-item").children(
				h.h3.attr("data-slot", "questionnaire-title").children(current.title),
				current.description !== undefined
					? h.p.attr("data-slot", "questionnaire-description").children(current.description)
					: null,
				current.kind === "single"
					? RadioGroup(h, {
							key: `${props.key ?? "q"}-${current.id}`,
							label: current.title,
							value: answer.single ?? null,
							options: current.options ?? [],
							onChange: (value) => props.onSelectSingle(current.id, value),
						})
					: current.kind === "multi"
						? CheckboxGroup(h, {
								key: `${props.key ?? "q"}-${current.id}`,
								label: current.title,
								value: answer.multi ?? [],
								options: current.options ?? [],
								onChange: (values) => props.onChangeMulti(current.id, values),
							})
						: Input(h, {
								value: answer.text ?? "",
								placeholder: current.placeholder,
								ariaLabel: current.title,
								required: current.required,
								onUpdate: (value) => props.onChangeText(current.id, value),
							}),
			),
			props.error !== undefined && props.error.length > 0
				? h.div.attrs({ role: "alert", "data-slot": "questionnaire-error" }).children(props.error)
				: null,
			h.div.attr("data-slot", "questionnaire-actions").children(
				!isFirst && props.onPreviousStep !== undefined
					? Button(h, {
							variant: "outline",
							size: "sm",
							onPress: props.onPreviousStep,
							children: "Back",
						})
					: null,
				isLast
					? Button(h, {
							variant: "default",
							size: "sm",
							disabled: props.submitting,
							focusableWhenDisabled: true,
							onPress: props.onSubmit,
							children: props.submitting === true ? "Sending…" : "Submit",
						})
					: props.onNextStep !== undefined
						? Button(h, {
								variant: "default",
								size: "sm",
								onPress: props.onNextStep,
								children: "Next",
							})
						: null,
			),
		);
}

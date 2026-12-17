import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type * as View from "@effect/ui/View";
import {
	type DialogDismissReason,
	type DialogModal,
	type Dismissal,
	AlertDialog as KitAlertDialog,
	ContextMenu as KitContextMenu,
	Dialog as KitDialog,
	Menu as KitMenu,
} from "@effect/ui-kit";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type IconName, renderIcon } from "./icons.ts";
import { Button } from "./primitives.ts";

export const FOCUS_GUARD_LABELS = {
	start: "Go to the last control in this dialog",
	end: "Go to the first control in this dialog",
	previousOutside: "Go to the previous control",
	nextOutside: "Go to the next control",
} as const;

const FOCUSABLE_SELECTOR =
	"a[href],button:not([disabled]),input:not([disabled]):not([type='hidden']),select:not([disabled]),textarea:not([disabled]),iframe,[tabindex]:not([tabindex='-1']),[contenteditable='true']";

interface FocusReturnOptions {
	readonly origin?: HTMLElement | null | undefined;
	readonly fallbackSelector?: string | undefined;
	readonly rootDocument: Document;
}

interface EscapeArbitrationInput {
	readonly key: string;
	readonly defaultPrevented: boolean;
	readonly isComposing?: boolean | undefined;
	readonly keyCode?: number | undefined;
	readonly layerId: string;
	readonly activeStack: readonly string[];
}

interface FocusTrapResult {
	readonly handled: boolean;
	readonly target: HTMLElement | null;
}

interface FocusGuardController {
	readonly captureOrigin: () => void;
	readonly handleKeyDown: (event: KeyboardEvent) => FocusTrapResult;
	readonly handleGuardFocus: (edge: "start" | "end") => HTMLElement | null;
	readonly handleDocumentFocusIn: (activeElement: Element | null) => HTMLElement | null;
	readonly shouldDismissOnFocusOut: (activeElement: Element | null) => boolean;
	readonly restoreFocus: () => HTMLElement | null;
	readonly state: () => {
		readonly lastFocusedInside: HTMLElement | null;
		readonly originElement: HTMLElement | null;
	};
}

function isHiddenOrInert(element: HTMLElement): boolean {
	if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true") return true;
	for (let cur: HTMLElement | null = element; cur !== null; cur = cur.parentElement) {
		if (cur.hasAttribute("inert")) return true;
	}
	return false;
}

function focusElement(el: HTMLElement): HTMLElement {
	if (!el.matches(FOCUSABLE_SELECTOR) && !el.hasAttribute("tabindex"))
		el.setAttribute("tabindex", "-1");
	el.focus();
	return el;
}

function isElementFocusable(el: Element | null): el is HTMLElement {
	if (!(el instanceof HTMLElement) || !el.isConnected) return false;
	if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return false;
	return (
		!isHiddenOrInert(el) && !el.hasAttribute("data-focus-guard") && el.matches(FOCUSABLE_SELECTOR)
	);
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
	return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isElementFocusable);
}

export function trapFocusInContainer(
	container: HTMLElement,
	activeElement: Element | null,
	shiftKey: boolean,
): FocusTrapResult {
	const list = getFocusableElements(container);
	const first = list[0];
	const last = list[list.length - 1];
	if (!first || !last) return { handled: true, target: focusElement(container) };
	const idx = activeElement instanceof HTMLElement ? list.indexOf(activeElement) : -1;
	if (shiftKey && idx <= 0) return { handled: true, target: focusElement(last) };
	if (!shiftKey && (idx === -1 || idx >= list.length - 1))
		return { handled: true, target: focusElement(first) };
	return { handled: false, target: null };
}

function resolveFallbackFocusTarget(options: FocusReturnOptions): HTMLElement | null {
	if (options.origin !== undefined && isElementFocusable(options.origin)) return options.origin;
	for (const selector of [options.fallbackSelector, "main", "body"]) {
		if (!selector) continue;
		const hit = options.rootDocument.querySelector(selector);
		if (hit instanceof HTMLElement && hit.isConnected && !isHiddenOrInert(hit)) {
			if (!hit.matches(FOCUSABLE_SELECTOR) && !hit.hasAttribute("tabindex"))
				hit.setAttribute("tabindex", "-1");
			return hit;
		}
	}
	return null;
}

export function restoreFocusWithFallback(options: FocusReturnOptions): HTMLElement | null {
	const target = resolveFallbackFocusTarget(options);
	target?.focus();
	return target;
}

function isValidInside(popup: HTMLElement, el: HTMLElement | null): el is HTMLElement {
	return el !== null && popup.contains(el) && isElementFocusable(el);
}

export function handleNestedIframeFocusBoundary(
	popup: HTMLElement,
	activeElement: Element | null,
	lastFocusedInside: HTMLElement | null,
): HTMLElement | null {
	// invariant(04-hudson-ui): modal popups reclaim focus when a background iframe steals focus outside the popup
	if (activeElement === null || popup.contains(activeElement)) return null;
	if (activeElement.tagName.toLowerCase() !== "iframe") return null;
	return focusElement(isValidInside(popup, lastFocusedInside) ? lastFocusedInside : popup);
}

export function arbitrateEscapeKey(input: EscapeArbitrationInput): boolean {
	if (input.key !== "Escape" || input.defaultPrevented) return false;
	if (input.isComposing === true || input.keyCode === 229) return false;
	return input.activeStack[input.activeStack.length - 1] === input.layerId;
}

export function createFocusGuardController(
	popup: HTMLElement,
	options: {
		readonly modal: boolean;
		readonly disablePointerDismissal?: boolean | undefined;
		readonly fallbackSelector?: string | undefined;
	},
): FocusGuardController {
	const rootDocument = popup.ownerDocument;
	let originElement: HTMLElement | null = null;
	let lastFocusedInside: HTMLElement | null = null;
	return {
		captureOrigin: () => {
			const active = rootDocument.activeElement;
			originElement = active instanceof HTMLElement && !popup.contains(active) ? active : null;
		},
		handleKeyDown: (event) => {
			if (!options.modal || event.key !== "Tab") return { handled: false, target: null };
			const result = trapFocusInContainer(popup, rootDocument.activeElement, event.shiftKey);
			if (result.handled) {
				event.preventDefault();
				if (result.target !== null && popup.contains(result.target))
					lastFocusedInside = result.target;
			}
			return result;
		},
		handleGuardFocus: (edge) => {
			const list = getFocusableElements(popup);
			const target = edge === "start" ? list[list.length - 1] : list[0];
			const focused = focusElement(target ?? popup);
			if (target !== undefined) lastFocusedInside = target;
			return focused;
		},
		handleDocumentFocusIn: (active) => {
			if (active instanceof HTMLElement && popup.contains(active)) {
				if (!active.hasAttribute("data-focus-guard")) lastFocusedInside = active;
				return null;
			}
			if (!options.modal) return null;
			return (
				handleNestedIframeFocusBoundary(popup, active, lastFocusedInside) ??
				focusElement(
					(isValidInside(popup, lastFocusedInside) ? lastFocusedInside : null) ??
						getFocusableElements(popup)[0] ??
						popup,
				)
			);
		},
		shouldDismissOnFocusOut: (active) =>
			!options.modal &&
			options.disablePointerDismissal !== true &&
			active instanceof Element &&
			!popup.contains(active),
		restoreFocus: () =>
			restoreFocusWithFallback({
				origin: originElement,
				fallbackSelector: options.fallbackSelector,
				rootDocument,
			}),
		state: () => ({ lastFocusedInside, originElement }),
	};
}

const FocusGuardMount = Mount.makeStream(
	"HudsonFocusGuard",
	{
		args: {
			modal: Schema.Boolean,
			disablePointerDismissal: Schema.optional(Schema.Boolean),
			fallbackSelector: Schema.optional(Schema.String),
		},
	},
	(node: HTMLElement, args) =>
		Stream.callback<Dismissal.Request>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const controller = createFocusGuardController(node, args);
					controller.captureOrigin();
					const doc = node.ownerDocument;
					const abort = new AbortController();
					node.addEventListener("keydown", (e) => controller.handleKeyDown(e), {
						signal: abort.signal,
					});
					doc.addEventListener(
						"focusin",
						(e) => {
							const target = e.target instanceof Element ? e.target : doc.activeElement;
							if (target instanceof HTMLElement && target.hasAttribute("data-focus-guard")) {
								controller.handleGuardFocus(
									target.getAttribute("data-focus-guard") === "start" ? "start" : "end",
								);
								return;
							}
							if (controller.shouldDismissOnFocusOut(target)) {
								Queue.offerUnsafe(queue, { reason: "focus-out", pointerType: "" });
								return;
							}
							controller.handleDocumentFocusIn(target);
						},
						{ capture: true, signal: abort.signal },
					);
					return () => {
						abort.abort();
						controller.restoreFocus();
					};
				}),
				(cleanup) => Effect.sync(cleanup),
			),
		),
);

const keyOpt = (key?: string) => (key !== undefined ? { key } : {});

function renderFocusGuard<Msg>(h: Html.H<Msg>, edge: "start" | "end") {
	return h.span.attrs({
		tabindex: "0",
		"data-slot": "focus-guard",
		"data-focus-guard": edge,
		"aria-label": FOCUS_GUARD_LABELS[edge],
	});
}

function dialogEmit<Msg>(
	onOpenChange?: (open: boolean, reason?: DialogDismissReason) => Msg,
	onSettled?: (open: boolean) => Msg,
) {
	return {
		RequestedOpen: () => onOpenChange?.(true),
		RequestedClose: ({ reason }: { readonly reason: DialogDismissReason }) =>
			onOpenChange?.(false, reason),
		Settled: ({ open }: { readonly open: boolean }) => onSettled?.(open),
	};
}

interface SharedDialogProps<Msg> {
	readonly key?: string | undefined;
	readonly id?: string | undefined;
	readonly open: boolean;
	readonly title: string;
	readonly triggerLabel?: string | undefined;
	readonly fallbackFocusSelector?: string | undefined;
	readonly className?: string | undefined;
	readonly onOpenChange?: ((open: boolean, reason?: DialogDismissReason) => Msg) | undefined;
}

interface DialogProps<Msg, R = never> extends SharedDialogProps<Msg> {
	readonly modal?: DialogModal | undefined;
	readonly disablePointerDismissal?: boolean | undefined;
	readonly description?: string | undefined;
	readonly closeLabel?: string | undefined;
	readonly topLayer?: boolean | undefined;
	readonly footer?: View.Content<Msg, R> | undefined;
	readonly onSettled?: ((open: boolean) => Msg) | undefined;
	readonly children: View.Content<Msg, R>;
}

interface AlertDialogProps<Msg, R = never> extends SharedDialogProps<Msg> {
	readonly description: string;
	readonly cancelLabel?: string | undefined;
	readonly confirmLabel: string;
	readonly destructive?: boolean | undefined;
	readonly pending?: boolean | undefined;
	readonly error?: string | null | undefined;
	readonly children?: View.Content<Msg, R> | undefined;
	readonly onConfirm: Msg;
}

type DialogParts = Component.Headless.Parts<typeof KitDialog>;
type MenuShellParts = Pick<
	Component.Headless.Parts<typeof KitMenu>,
	"separator" | "item" | "checkboxItem" | "checkboxItemIndicator" | "popup" | "positioner"
>;

function renderDialogShell<Msg, R>(
	h: Html.H<Msg>,
	parts: DialogParts,
	slot: "dialog" | "alert-dialog",
	props: SharedDialogProps<Msg>,
	popup: View.Content<Msg, R>,
) {
	const trigger =
		props.triggerLabel !== undefined
			? parts
					.trigger(h.button.attrs({ "data-slot": `${slot}-trigger`, type: "button" }))
					.children(props.triggerLabel)
			: null;
	return h.div
		.class(`hudson-${slot}-root`, props.className)
		.attr("data-slot", slot)
		.children(
			trigger,
			parts
				.portal(h.div.attr("data-slot", `${slot}-portal`))
				?.children(
					parts.backdrop(h.div.attr("data-slot", `${slot}-overlay`)),
					parts.viewport(h.div.attr("data-slot", `${slot}-viewport`)).children(popup),
				),
		);
}

export function Dialog<Msg, R = never>(h: Html.H<Msg>, props: DialogProps<Msg, R>) {
	const { onOpenChange, onSettled } = props;
	const isModal = props.modal !== false;
	return KitDialog(h, {
		...keyOpt(props.key),
		props: {
			id: props.id,
			open: props.open,
			modal: props.modal ?? true,
			disablePointerDismissal: props.disablePointerDismissal,
			topLayer: props.topLayer,
		},
		onEmit: dialogEmit(onOpenChange, onSettled),
		view: (dialog) => {
			const guard = FocusGuardMount({
				modal: isModal,
				disablePointerDismissal: props.disablePointerDismissal,
				fallbackSelector: props.fallbackFocusSelector,
			}).pipe(
				Mount.map((req) =>
					req.reason === "focus-out" && props.disablePointerDismissal !== true
						? (onOpenChange?.(false, "focus-out") ?? Component.noop)
						: Component.noop,
				),
			);
			const closeBtn = dialog
				.close(
					h.button.attrs({
						"data-slot": "dialog-close",
						"aria-label": props.closeLabel ?? "Close dialog",
						type: "button",
					}),
				)
				.children(renderIcon(h, "close", { size: 16 }));
			const popupAttrs = {
				"data-slot": "dialog-popup",
				"data-modal": String(isModal),
				...(props.fallbackFocusSelector !== undefined
					? { "data-fallback-focus": props.fallbackFocusSelector }
					: {}),
			};
			const popup = dialog
				.popup(h.div.attrs(popupAttrs).onMount(guard))
				.children(
					isModal ? renderFocusGuard(h, "start") : null,
					h.div
						.attr("data-slot", "dialog-header")
						.children(
							dialog.title(h.h2.attr("data-slot", "dialog-title")).children(props.title),
							props.description !== undefined
								? dialog
										.description(h.p.attr("data-slot", "dialog-description"))
										.children(props.description)
								: null,
							closeBtn,
						),
					h.div.attr("data-slot", "dialog-body").children(props.children),
					props.footer !== undefined
						? h.div.attr("data-slot", "dialog-footer").children(props.footer)
						: null,
					isModal ? renderFocusGuard(h, "end") : null,
				);
			return renderDialogShell(h, dialog, "dialog", props, popup);
		},
	});
}

export function AlertDialog<Msg, R = never>(h: Html.H<Msg>, props: AlertDialogProps<Msg, R>) {
	const pending = props.pending === true;
	const errorText = props.error ? props.error : null;
	return KitAlertDialog(h, {
		...keyOpt(props.key),
		props: { id: props.id, open: props.open },
		onEmit: dialogEmit(pending ? undefined : props.onOpenChange),
		view: (alert) => {
			const guard = FocusGuardMount({
				modal: true,
				fallbackSelector: props.fallbackFocusSelector,
			}).pipe(Mount.map(() => Component.noop));
			const cancelAttrs = {
				"data-slot": "button",
				"data-variant": "outline",
				"data-size": "default",
				type: "button" as const,
				...(pending ? { disabled: "", "aria-disabled": "true" as const } : {}),
			};
			const cancelBtn = alert
				.initialFocus(alert.close(h.button.attrs(cancelAttrs)))
				.children(props.cancelLabel ?? "Cancel");
			const confirmBtn = Button(h, {
				variant: props.destructive === true ? "destructive" : "default",
				disabled: pending,
				onPress: pending ? undefined : props.onConfirm,
				children: props.confirmLabel,
			}).attrs(pending ? { "aria-busy": "true" as const, "data-pending": "true" } : {});
			const popupAttrs = {
				"data-slot": "alert-dialog-popup",
				"data-pending": String(pending),
				...(pending ? { "aria-busy": "true" as const } : {}),
			};
			const popup = alert.popup(h.div.attrs(popupAttrs).onMount(guard)).children(
				renderFocusGuard(h, "start"),
				alert.title(h.h2.attr("data-slot", "alert-dialog-title")).children(props.title),
				alert
					.description(h.p.attr("data-slot", "alert-dialog-description"))
					.children(props.description),
				props.children ?? null,
				errorText !== null
					? h.p
							.attrs({
								"data-slot": "alert-dialog-error",
								role: "alert",
								"aria-live": "assertive",
							})
							.children(errorText)
					: null,
				h.div.attr("data-slot", "alert-dialog-footer").children(cancelBtn, confirmBtn),
				renderFocusGuard(h, "end"),
			);
			return renderDialogShell(h, alert, "alert-dialog", props, popup);
		},
	});
}

interface MenuActionItem {
	readonly value: string;
	readonly label: string;
	readonly kind?: "item" | "checkbox" | "radio" | undefined;
	readonly checked?: boolean | undefined;
	readonly disabled?: boolean | undefined;
	readonly destructive?: boolean | undefined;
	readonly icon?: IconName | undefined;
	readonly separatorBefore?: boolean | undefined;
}

interface SharedMenuProps<Msg> {
	readonly key?: string | undefined;
	readonly open: boolean;
	readonly items: readonly MenuActionItem[];
	readonly className?: string | undefined;
	readonly onOpenChange?: ((open: boolean) => Msg) | undefined;
	readonly onPick?: ((value: string, checked?: boolean) => Msg) | undefined;
}

interface DropdownMenuProps<Msg> extends SharedMenuProps<Msg> {
	readonly triggerLabel: string;
	readonly modal?: boolean | undefined;
}

interface ContextMenuProps<Msg, R = never> extends SharedMenuProps<Msg> {
	readonly triggerContent: View.Content<Msg, R>;
}

const toKitMenuItems = (items: readonly MenuActionItem[]) =>
	items.map(({ value, label, checked, disabled }) => ({ value, label, checked, disabled }));

function menuEmit<Msg>(
	onOpenChange?: (open: boolean) => Msg,
	onPick?: (value: string, checked?: boolean) => Msg,
) {
	return {
		RequestedOpen: () => onOpenChange?.(true),
		RequestedClose: () => onOpenChange?.(false),
		Picked: (ev: { readonly value: string; readonly checked?: boolean | undefined }) =>
			onPick?.(ev.value, ev.checked),
		Highlighted: () => undefined,
		Settled: () => undefined,
	};
}

function renderMenuShell<Msg, R>(
	h: Html.H<Msg>,
	menu: MenuShellParts,
	slot: "dropdown-menu" | "context-menu",
	props: SharedMenuProps<Msg>,
	trigger: View.Content<Msg, R>,
) {
	const rows = props.items.flatMap((item) => {
		const attrs = {
			"data-slot": `${slot}-item`,
			...(item.destructive === true ? { "data-variant": "destructive" } : {}),
		};
		const sep = item.separatorBefore
			? [menu.separator(h.div.attr("data-slot", `${slot}-separator`))]
			: [];
		const row =
			item.kind === "checkbox"
				? menu.checkboxItem({ element: h.div.attrs(attrs), value: item.value }).children(
						menu
							.checkboxItemIndicator({
								element: h.span.attr("data-slot", `${slot}-indicator`),
								value: item.value,
							})
							?.children(renderIcon(h, "check", { size: 14 })),
						item.label,
					)
				: menu
						.item({ element: h.div.attrs(attrs), value: item.value })
						.children(item.icon ? renderIcon(h, item.icon, { size: 14 }) : null, item.label);
		return [...sep, row];
	});
	const popup = menu.popup(h.div.attr("data-slot", `${slot}-popup`)).children(rows);
	return h.div
		.class(`hudson-${slot}`, props.className)
		.attr("data-slot", slot)
		.children(
			trigger,
			menu.positioner(h.div.attr("data-slot", `${slot}-positioner`)).children(popup),
		);
}

export function DropdownMenu<Msg>(h: Html.H<Msg>, props: DropdownMenuProps<Msg>) {
	return KitMenu(h, {
		...keyOpt(props.key),
		props: { open: props.open, modal: props.modal, items: toKitMenuItems(props.items) },
		onEmit: { ...menuEmit(props.onOpenChange, props.onPick), RequestedQuery: () => undefined },
		view: (menu) => {
			const trigger = menu
				.trigger({ element: h.button.attr("data-slot", "dropdown-menu-trigger") })
				.children(props.triggerLabel, renderIcon(h, "chevron-down", { size: 14 }));
			return renderMenuShell(h, menu, "dropdown-menu", props, trigger);
		},
	});
}

export function ContextMenu<Msg, R = never>(h: Html.H<Msg>, props: ContextMenuProps<Msg, R>) {
	return KitContextMenu(h, {
		...keyOpt(props.key),
		props: { open: props.open, items: toKitMenuItems(props.items) },
		onEmit: menuEmit(props.onOpenChange, props.onPick),
		view: (menu) => {
			const trigger = menu
				.trigger(h.div.attr("data-slot", "context-menu-trigger"))
				.children(props.triggerContent);
			return renderMenuShell(h, menu, "context-menu", props, trigger);
		},
	});
}

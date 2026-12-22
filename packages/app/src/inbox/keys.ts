import type { InboxTab } from "@hudson/protocol/ssp/inbox";
import {
	isMidDraftElement,
	isSafeApprovalKey,
	resolveInboxTriageKey,
} from "@hudson/ui-logic/inbox";
import { questionsOf } from "./choices.ts";
import { type InboxEvent, type InboxViewData, inboxHref } from "./model.ts";

const TEXT_ENTRY =
	"input:not([type=radio]):not([type=checkbox]),textarea,select,[contenteditable=true]";
const TABS: readonly InboxTab[] = ["needs_you", "in_progress", "closed"];

const within = (event: Event, selector: string) =>
	(event.target as Element | null)?.closest?.(selector) != null;
const onPrimary = (event: Event) =>
	within(event, '[data-slot="inbox-primary"],[data-slot="inbox-other"]');
const activates = (event: KeyboardEvent) => event.key === "Enter" || event.key === " ";

export const midDraft = (doc: Document): boolean =>
	isMidDraftElement(doc.activeElement as Parameters<typeof isMidDraftElement>[0]);

export interface InboxKeys {
	readonly held: () => boolean;
}

function optionCountOf(doc: Document, detail: InboxViewData["detail"]): number {
	const domChoices = doc.querySelectorAll('[data-slot="inbox-choices"] [data-option-index]').length;
	if (domChoices > 0) return domChoices;
	if (detail?.action?.kind === "decision") return detail.action.card.options.length;
	if (detail?.action?.kind === "interaction" && detail.action.form === "question") {
		return questionsOf(detail.action)[0]?.options?.length ?? 0;
	}
	return 0;
}

export function attachInboxKeys(options: {
	readonly doc: Document;
	readonly win: Window;
	readonly signal: AbortSignal;
	readonly view: () => InboxViewData;
	readonly active: () => boolean;
	readonly ready: () => string | null;
	readonly handle: (event: InboxEvent) => void;
	readonly navigate: (href: string) => void;
	readonly closeBeside: () => boolean;
	readonly placeToReturn: () => string | undefined;
	readonly letGo: () => void;
	readonly pointer: (inside: boolean) => void;
	readonly closeScope: (itemId: string) => void;
	readonly onPlan?: () => void;
	readonly onExplain?: (itemId: string) => void;
	readonly onSkip?: (itemId: string) => void;
}): InboxKeys {
	const { active, doc, handle, signal, view, win } = options;
	let down = false;
	let aimed: string | null = null;
	const listen = <E extends Event>(type: string, handler: (event: E) => void, capture = false) =>
		doc.addEventListener(type, handler as (event: Event) => void, { signal, capture });
	const stop = (event: Event) => {
		event.preventDefault();
		event.stopPropagation();
	};

	listen<KeyboardEvent>(
		"keydown",
		(event) => {
			if (!activates(event)) return;
			down = true;
			if (!isSafeApprovalKey(event, onPrimary(event))) stop(event);
		},
		true,
	);
	listen<KeyboardEvent>(
		"keyup",
		(event) => {
			if (!activates(event)) return;
			if (event.key === " " && onPrimary(event)) stop(event);
			down = false;
			options.letGo();
		},
		true,
	);
	listen(
		"pointerdown",
		() => {
			aimed = options.ready();
		},
		true,
	);
	listen("pointerup", () => options.letGo(), true);
	listen<MouseEvent>(
		"click",
		(event) => {
			if (!onPrimary(event) || event.detail === 0) return;
			if (event.detail > 1 || aimed !== options.ready()) stop(event);
		},
		true,
	);
	listen<PointerEvent>("pointerover", (event) =>
		options.pointer(within(event, '[data-slot="inbox-rows"]')),
	);

	listen<KeyboardEvent>("keydown", (event) => {
		if (event.defaultPrevented || event.isComposing) return;
		const target = event.target as HTMLElement | null;
		if (target?.closest?.('[role="dialog"],[popover]')) return;
		const typing = target?.matches?.(TEXT_ENTRY) === true;
		if (!active()) {
			const place = event.key === "Escape" && !typing ? options.placeToReturn() : undefined;
			if (place !== undefined) options.navigate(place);
			else if (event.key === "Escape" && !typing) options.closeBeside();
			return;
		}
		const { detail, filtersOpen, tab } = view();
		const act = (work: () => unknown) => {
			event.preventDefault();
			work();
		};
		if (event.key === "Escape") {
			if (typing && target?.dataset.slot === "inbox-answer-text") {
				return act(() => {
					const firstOpt =
						doc.querySelector<HTMLElement>(
							'[data-slot="inbox-choices"] [data-option-index="0"] input',
						) ?? doc.querySelector<HTMLElement>('[data-slot="inbox-primary"]');
					firstOpt?.focus();
				});
			}
			if (detail && detail.panel !== "none")
				return act(() => handle({ kind: "panel", value: "none" }));
			if (detail?.scopeOpen) return act(() => options.closeScope(detail.itemId));
			if (detail) return act(() => handle({ kind: "close" }));
			if (filtersOpen) return act(() => handle({ kind: "filters" }));
			return;
		}
		if (typing) {
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && detail?.panel === "reply")
				act(() => handle({ kind: "reply-send" }));
			return;
		}
		if (midDraft(doc)) return;
		if (event.ctrlKey || event.metaKey) return;
		if (event.altKey) {
			if (detail && (event.key === "ArrowUp" || event.key === "ArrowDown"))
				return act(() => handle({ kind: "step", index: event.key === "ArrowUp" ? -1 : 1 }));
			return;
		}
		if (
			target?.dataset.slot === "inbox-tab" &&
			(event.key === "ArrowLeft" || event.key === "ArrowRight")
		) {
			const next = TABS[(TABS.indexOf(tab) + (event.key === "ArrowRight" ? 1 : 2)) % 3] ?? tab;
			return act(() => {
				options.navigate(inboxHref(next));
				win.requestAnimationFrame(() => doc.getElementById(`inbox-tab-${next}`)?.focus());
			});
		}
		const inListRow = target?.closest?.('[data-slot="inbox-row"]') != null;
		const masterDetail = doc.querySelector('[data-slot="inbox-master-detail"]') !== null;
		if (inListRow && (event.key === "Home" || event.key === "End")) {
			const rows = Array.from(doc.querySelectorAll<HTMLElement>('[data-slot="inbox-subject"]'));
			const to = event.key === "Home" ? 0 : rows.length - 1;
			return act(() => {
				rows[to]?.focus();
				rows[to]?.scrollIntoView?.({ block: "nearest" });
			});
		}
		const optionCount = optionCountOf(doc, detail);
		const command = resolveInboxTriageKey({
			key: event.key,
			ctrlKey: event.ctrlKey,
			metaKey: event.metaKey,
			altKey: event.altKey,
			repeat: event.repeat,
			isComposing: event.isComposing,
			typing,
			midDraft: false,
			hasDetail: detail !== null,
			optionCount,
			focusInList: inListRow,
		});
		if (command === null) return;
		switch (command.kind) {
			case "move": {
				if (!inListRow && !masterDetail && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
					return;
				}
				if (inListRow || masterDetail || detail === null) {
					if (!inListRow && !masterDetail) return;
					const rows = Array.from(doc.querySelectorAll<HTMLElement>('[data-slot="inbox-subject"]'));
					if (rows.length === 0) return;
					const here = inListRow
						? rows.findIndex((row) => row.closest("li") === target?.closest("li"))
						: rows.findIndex(
								(row) => row.closest("li")?.getAttribute("data-item-id") === detail?.itemId,
							);
					const nextIndex = Math.max(0, Math.min(rows.length - 1, here + command.delta));
					return act(() => {
						const nextRow = rows[nextIndex];
						nextRow?.focus();
						nextRow?.scrollIntoView?.({ block: "nearest" });
						if (masterDetail) {
							const itemId = nextRow?.closest("li")?.getAttribute("data-item-id");
							if (itemId) handle({ kind: "open", id: itemId });
						}
					});
				}
				return act(() => handle({ kind: "step", index: command.delta }));
			}
			case "select_option": {
				if (!detail?.item) return;
				const optionInput = doc.querySelector<HTMLInputElement>(
					`[data-slot="inbox-choices"] [data-option-index="${command.index}"] input`,
				);
				if (optionInput) {
					return act(() => {
						optionInput.click();
						if (!inListRow) optionInput.focus();
					});
				}
				if (detail.action?.kind === "decision") {
					return act(() => handle({ kind: "choose", index: command.index }));
				}
				return;
			}
			case "submit": {
				if (inListRow && target?.getAttribute("data-slot") === "inbox-subject") return;
				if (target?.closest?.("button,a,[role=button]") != null) return;
				if (detail?.item && !down) {
					const button = doc.querySelector<HTMLButtonElement>(
						'[data-slot="inbox-primary"]:not(:disabled)',
					);
					if (button) return act(() => button.click());
				}
				return;
			}
			case "plan":
				if (options.onPlan) return act(() => options.onPlan?.());
				if (detail?.item)
					return act(() =>
						handle({
							kind: "scope",
							id: detail.item?.itemId ?? "",
							index: detail.item?.revision ?? 0,
						}),
					);
				return;
			case "skip":
				if (!detail?.item) return;
				if (options.onSkip) return act(() => options.onSkip?.(detail.item?.itemId ?? ""));
				if (detail.item.tab === "needs_you")
					return act(() => handle({ kind: "snooze", value: "1h" }));
				return act(() => handle({ kind: "step", index: 1 }));
			case "reply":
				if (detail?.item && detail.item.tab !== "closed" && detail.item.actor.kind !== "person")
					return act(() => handle({ kind: "panel", value: "reply" }));
				return;
			case "explain":
				if (!detail?.item) return;
				if (options.onExplain) return act(() => options.onExplain?.(detail.item?.itemId ?? ""));
				return act(() => handle({ kind: "panel", value: "why" }));
		}
	});
	return { held: () => down };
}

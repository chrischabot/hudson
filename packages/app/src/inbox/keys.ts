import type { InboxTab } from "@hudson/protocol/ssp/inbox";
import { type InboxEvent, type InboxViewData, inboxHref } from "./model.ts";

const TEXT_ENTRY =
	"input:not([type=radio]):not([type=checkbox]),textarea,select,[contenteditable=true]";
const TABS: readonly InboxTab[] = ["needs_you", "in_progress", "closed"];

const within = (event: Event, selector: string) =>
	(event.target as Element | null)?.closest?.(selector) != null;
const onPrimary = (event: Event) =>
	within(event, '[data-slot="inbox-primary"],[data-slot="inbox-other"]');
const activates = (event: KeyboardEvent) => event.key === "Enter" || event.key === " ";

export interface InboxKeys {
	readonly held: () => boolean;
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
			if (event.repeat && onPrimary(event)) stop(event);
		},
		true,
	);
	listen<KeyboardEvent>(
		"keyup",
		(event) => {
			if (!activates(event)) return;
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
		if (event.ctrlKey || event.metaKey) return;
		if (detail) {
			if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown"))
				return act(() => handle({ kind: "step", index: event.key === "ArrowUp" ? -1 : 1 }));
			if (
				event.key.toLowerCase() === "r" &&
				!event.altKey &&
				detail.item?.tab !== "closed" &&
				detail.item?.actor.kind !== "person"
			)
				return act(() => handle({ kind: "panel", value: "reply" }));
			return;
		}
		if (event.altKey) return;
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
		if (target?.closest?.('[data-slot="inbox-row"]') == null) return;
		const rows = Array.from(doc.querySelectorAll<HTMLElement>('[data-slot="inbox-subject"]'));
		const here = rows.findIndex((row) => row.closest("li") === target.closest("li"));
		const to = {
			ArrowDown: Math.min(rows.length - 1, here + 1),
			ArrowUp: Math.max(0, here - 1),
			Home: 0,
			End: rows.length - 1,
		}[event.key];
		if (to !== undefined) act(() => rows[to]?.focus());
	});
	return { held: () => down };
}

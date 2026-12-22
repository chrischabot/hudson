import type { InboxPeekTailState } from "@hudson/app/inbox/detail-view";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";

export interface MobileFocusItem {
	readonly itemId: string;
	readonly threadId: string;
	readonly title: string;
	readonly kind: string;
	readonly summary: string;
	readonly primaryActionLabel: string;
	readonly secondaryActionLabel: string;
	readonly detailLines: readonly string[];
}

const FOCUS_SETTLED_TTL_MS = 60_000 as const;

interface FocusModeState {
	readonly enabled: boolean;
	readonly selectedItemId: string | null;
	readonly settledUntilById: ReadonlyMap<string, number>;
	readonly peekTail: InboxPeekTailState;
}

export interface FocusModeController {
	readonly getState: () => FocusModeState;
	readonly setEnabled: (enabled: boolean) => FocusModeState;
	readonly step: (items: readonly InboxItem[], delta: -1 | 1, nowMs?: number) => FocusModeState;
	readonly answer: (
		answeredItemId: string,
		items: readonly InboxItem[],
		nowMs?: number,
	) => FocusModeState;
	readonly prune: (nowMs?: number) => FocusModeState;
	readonly peekTail: (
		threadId: string | null,
		title: string | undefined,
		lines: readonly { readonly role: string; readonly text: string }[],
	) => FocusModeState;
}

function createFocusModeState(initialEnabled = false): FocusModeState {
	return {
		enabled: initialEnabled,
		selectedItemId: null,
		settledUntilById: new Map(),
		peekTail: { open: false, lines: [] },
	};
}

function pruneSettledItems(state: FocusModeState, nowMs: number): FocusModeState {
	let changed = false;
	const next = new Map<string, number>();
	for (const [id, until] of state.settledUntilById) {
		if (until > nowMs) next.set(id, until);
		else changed = true;
	}
	return changed ? { ...state, settledUntilById: next } : state;
}

function activeSettledIdSet(state: FocusModeState, nowMs: number): ReadonlySet<string> {
	const ids = new Set<string>();
	for (const [id, until] of state.settledUntilById) {
		if (until > nowMs) ids.add(id);
	}
	return ids;
}

function advanceFocusAfterAnswer(
	state: FocusModeState,
	answeredItemId: string,
	items: readonly InboxItem[],
	nowMs: number,
): FocusModeState {
	const pruned = pruneSettledItems(state, nowMs);
	const nextSettled = new Map(pruned.settledUntilById);
	nextSettled.set(answeredItemId, nowMs + FOCUS_SETTLED_TTL_MS);

	const remaining = items.filter(
		(item) =>
			item.tab === "needs_you" && item.itemId !== answeredItemId && !nextSettled.has(item.itemId),
	);
	const answeredIdx = items.findIndex((item) => item.itemId === answeredItemId);
	const after =
		answeredIdx >= 0
			? items
					.slice(answeredIdx + 1)
					.find((i) => i.tab === "needs_you" && !nextSettled.has(i.itemId))
			: undefined;
	const nextSelected = after?.itemId ?? remaining[0]?.itemId ?? null;
	return {
		...pruned,
		selectedItemId: nextSelected,
		settledUntilById: nextSettled,
		peekTail: { open: false, lines: [] },
	};
}

function stepFocusItem(
	state: FocusModeState,
	items: readonly InboxItem[],
	delta: -1 | 1,
	nowMs: number,
): FocusModeState {
	const settled = activeSettledIdSet(state, nowMs);
	const active = items.filter((item) => item.tab === "needs_you" && !settled.has(item.itemId));
	if (active.length === 0) return { ...state, selectedItemId: null };
	const curIdx = Math.max(
		0,
		active.findIndex((i) => i.itemId === state.selectedItemId),
	);
	const nextIdx = Math.max(0, Math.min(active.length - 1, curIdx + delta));
	return {
		...state,
		selectedItemId: active[nextIdx]?.itemId ?? null,
		peekTail: { open: false, lines: [] },
	};
}

function openFocusPeekTail(
	state: FocusModeState,
	threadId: string | null,
	title: string | undefined,
	lines: readonly { readonly role: string; readonly text: string }[],
): FocusModeState {
	if (threadId === null) {
		return { ...state, peekTail: { open: false, lines: [] } };
	}
	return {
		...state,
		peekTail: {
			open: true,
			threadId,
			...(title !== undefined ? { title } : {}),
			lines: lines.slice(-6),
		},
	};
}

export function createFocusModeController(
	options: {
		readonly initialEnabled?: boolean;
		readonly nowMs?: () => number;
		readonly onStateChange?: (state: FocusModeState) => void;
	} = {},
): FocusModeController {
	const clock = options.nowMs ?? (() => Date.now());
	let state = createFocusModeState(options.initialEnabled ?? false);
	const commit = (next: FocusModeState) => {
		state = next;
		options.onStateChange?.(state);
		return state;
	};
	return {
		getState: () => state,
		setEnabled: (enabled) => commit({ ...state, enabled }),
		step: (items, delta, nowMs) => commit(stepFocusItem(state, items, delta, nowMs ?? clock())),
		answer: (answeredItemId, items, nowMs) =>
			commit(advanceFocusAfterAnswer(state, answeredItemId, items, nowMs ?? clock())),
		prune: (nowMs) => commit(pruneSettledItems(state, nowMs ?? clock())),
		peekTail: (threadId, title, lines) => commit(openFocusPeekTail(state, threadId, title, lines)),
	};
}

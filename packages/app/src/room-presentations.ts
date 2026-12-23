import type { RoomLiveView } from "@hudson/client";
import { checkUiSpecPrefix } from "@hudson/shared/ui-spec-stream";
import { type RoomPresentationItem, roomPresentations } from "./frontstage-view.ts";
import type { AppWorkspaceData } from "./workspace-views.ts";

const SHOWN = 12;
const HOLD_MS = 5_000;

interface ToolRow {
	readonly id?: unknown;
	readonly kind?: unknown;
	readonly payload?: { readonly callId?: unknown; readonly toolCallId?: unknown };
}

const partialItem = (view: RoomLiveView["views"][number]): RoomPresentationItem | undefined => {
	const checked = checkUiSpecPrefix(view);
	if (!checked?.ok) return undefined;
	const { callId, title, summary } = view;
	return {
		id: Number.MAX_SAFE_INTEGER,
		callId,
		partial: true,
		value: { presentation: "ui_render", title, summary, spec: checked.spec },
	};
};

export function followPresentations(options: {
	readonly update: (updater: (prev: AppWorkspaceData) => AppWorkspaceData) => void;
	readonly signal: AbortSignal;
	readonly earlier: (before: number) => Promise<unknown>;
}) {
	const written = new Map<string, RoomPresentationItem>();
	const settled = new Map<string, number>();
	let hold: ReturnType<typeof setTimeout> | undefined;
	const release = () => {
		clearTimeout(hold);
		hold = undefined;
	};
	const merge = (found: readonly RoomPresentationItem[]) =>
		options.update((prev) => {
			const shown = prev.project.presentations ?? [];
			if (found.length === 0 && written.size === 0 && !shown.some((item) => item.partial))
				return prev;
			const calls = new Set([...found.map((item) => item.callId), ...written.keys()]);
			const kept = shown.filter((item) => !item.partial && !calls.has(item.callId));
			const saved = [...kept, ...found].toSorted((a, b) => a.id - b.id);
			return {
				...prev,
				project: {
					...prev.project,
					presentations: [...saved, ...written.values()].slice(-SHOWN),
				},
			};
		});
	const drop = () => {
		release();
		if (written.size === 0) return;
		written.clear();
		merge([]);
	};
	const settle = (rows: readonly unknown[]) => {
		for (const row of rows as readonly ToolRow[]) {
			if (row?.kind !== "tool_result" || typeof row.id !== "number") continue;
			for (const callId of [row.payload?.callId, row.payload?.toolCallId]) {
				if (typeof callId !== "string") continue;
				settled.set(callId, Math.max(row.id, settled.get(callId) ?? 0));
				written.delete(callId);
			}
		}
	};
	const searchBack = async (from: number, first: number, known: number) => {
		let before = from;
		let count = known;
		while (count < SHOWN && before > first && !options.signal.aborted) {
			const page = (await options.earlier(before)) as {
				readonly entries?: readonly { readonly id?: unknown }[];
			};
			const oldest = Number(page.entries?.[0]?.id);
			if (!Number.isSafeInteger(oldest) || oldest >= before) return;
			const found = roomPresentations(page.entries);
			merge(found);
			count += found.length;
			before = oldest;
		}
	};
	return {
		add: (rows: readonly unknown[], first: number | undefined) => {
			settle(rows);
			const found = roomPresentations(rows);
			merge(found);
			const oldest = Number((rows[0] as { readonly id?: unknown } | undefined)?.id);
			if (first !== undefined && Number.isSafeInteger(oldest))
				void searchBack(oldest, first, found.length).catch(() => undefined);
		},
		follow: ({ head, views }: Pick<RoomLiveView, "head" | "views">) => {
			const now = views.filter(({ callId }) => (settled.get(callId) ?? 0) <= head);
			if (now.length === 0) {
				// invariant(07-streaming-ui-spec §7): the runner lets go of a view when its result is saved, so the page keeps the view until that result is on screen.
				if (written.size > 0) hold ??= setTimeout(drop, HOLD_MS);
				return;
			}
			release();
			const items = now.flatMap((view) => partialItem(view) ?? []);
			written.clear();
			for (const item of items) written.set(item.callId, item);
			merge([]);
		},
		clear: drop,
	};
}

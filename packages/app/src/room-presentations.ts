import { roomPresentations } from "./frontstage-view.ts";
import type { AppWorkspaceData } from "./workspace-views.ts";

const SHOWN = 12;
type Presentations = ReturnType<typeof roomPresentations>;

export function followPresentations(options: {
	readonly update: (updater: (prev: AppWorkspaceData) => AppWorkspaceData) => void;
	readonly signal: AbortSignal;
	readonly earlier: (before: number) => Promise<unknown>;
}) {
	const merge = (found: Presentations) => {
		if (found.length === 0) return;
		options.update((prev) => {
			const calls = new Set(found.map((item) => item.callId));
			const kept = (prev.project.presentations ?? []).filter((item) => !calls.has(item.callId));
			return {
				...prev,
				project: {
					...prev.project,
					presentations: [...kept, ...found].toSorted((a, b) => a.id - b.id).slice(-SHOWN),
				},
			};
		});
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
			const found = roomPresentations(rows);
			merge(found);
			const oldest = Number((rows[0] as { readonly id?: unknown } | undefined)?.id);
			if (first !== undefined && Number.isSafeInteger(oldest))
				void searchBack(oldest, first, found.length).catch(() => undefined);
		},
	};
}

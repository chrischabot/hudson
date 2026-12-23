import type { RoomLiveView } from "@hudson/client";

const HOLD_MS = 5_000;

const settledId = (row: unknown): number => {
	const { id, kind } = (row ?? {}) as { readonly id?: unknown; readonly kind?: unknown };
	return typeof id === "number" && (kind === "assistant" || kind === "notice") ? id : 0;
};

export function createRoomLiveTail(tail: {
	readonly show: (view: Pick<RoomLiveView, "text" | "thinking" | "streaming">) => void;
	readonly clear: () => void;
	readonly views?:
		| { readonly follow: (view: RoomLiveView) => void; readonly clear: () => void }
		| undefined;
}) {
	let settled = 0;
	let shown: RoomLiveView | undefined;
	let hold: ReturnType<typeof setTimeout> | undefined;
	const release = () => {
		clearTimeout(hold);
		hold = undefined;
	};
	const clear = () => {
		release();
		if (!shown) return;
		shown = undefined;
		tail.clear();
	};
	return {
		follow: (view: RoomLiveView) => {
			tail.views?.follow(view);
			if (view.head >= settled && (view.text || view.thinking)) {
				release();
				shown = view;
				tail.show(view);
				return;
			}
			if (!shown || hold !== undefined) return;
			// invariant(07-streaming-ui-spec): the runner empties the live text before it saves the message, so the page keeps the last words until the saved message is on screen.
			tail.show({ ...shown, streaming: false });
			hold = setTimeout(clear, HOLD_MS);
		},
		settle: (rows: readonly unknown[]) => {
			settled = rows.reduce<number>((max, row) => Math.max(max, settledId(row)), settled);
			if (shown && shown.head < settled) clear();
		},
		clear: () => {
			tail.views?.clear();
			clear();
		},
	};
}

import type { OpenTui } from "@effect/ui-opentui";
import type { CommandPaletteState, HostKeyEvent } from "@hudson/ui-logic";
import type { TuiActivePane } from "./views.ts";

export const TUI_PALETTE_COMMANDS: ReadonlySet<string> = new Set([
	"app.keyboard-shortcuts",
	"app.search",
	"attention.open",
	"chief.open",
	"composer.focus",
	"composer.stop",
	"focus.next",
	"list.toggle-order",
	"panel.terminal.new",
	"request.focus",
	"thread.new",
	"thread.next",
	"thread.previous",
]);

export const unavailableInTerminal = (label: string) =>
	`${label} is not available in the terminal; open the room with hudson project open.`;

const KEY_NAMES: Readonly<Record<string, string>> = {
	return: "Enter",
	enter: "Enter",
	escape: "Escape",
	esc: "Escape",
	tab: "Tab",
	backspace: "Backspace",
	up: "ArrowUp",
	down: "ArrowDown",
	left: "ArrowLeft",
	right: "ArrowRight",
	space: " ",
};

export const openTuiKeyToHostKeyEvent = (payload: OpenTui.KeyPayload): HostKeyEvent => ({
	key: KEY_NAMES[payload.key.toLowerCase()] ?? payload.key,
	ctrlKey: payload.ctrl,
	metaKey: payload.meta,
	altKey: payload.option,
	shiftKey: payload.shift,
	repeat: payload.repeat,
	editableTarget: payload.editable,
});

type TuiKeyAction =
	| { readonly kind: "command"; readonly id: string }
	| { readonly kind: "thread"; readonly id: string }
	| { readonly kind: "palette-move"; readonly delta: number };

export function tuiKeyAction(
	payload: OpenTui.KeyPayload,
	state: {
		readonly activePane: TuiActivePane;
		readonly palette: CommandPaletteState;
		readonly paletteIndex: number;
	},
): TuiKeyAction | undefined {
	const arrow = payload.key === "up" || payload.key === "down";
	if (state.palette.open) {
		if (arrow) return { kind: "palette-move", delta: payload.key === "up" ? -1 : 1 };
		if (payload.key === "pageup" || payload.key === "pagedown")
			return { kind: "palette-move", delta: payload.key === "pageup" ? -10 : 10 };
		if (payload.key !== "return" && payload.key !== "enter") return undefined;
		const items = state.palette.groups.flatMap((group) => group.items);
		const item = items[Math.max(0, Math.min(items.length - 1, state.paletteIndex))];
		return item?.kind === "thread" || item?.kind === "command"
			? { kind: item.kind, id: item.id }
			: undefined;
	}
	if (
		payload.key === "f1" ||
		(payload.ctrl && (payload.key === "_" || payload.key === "/")) ||
		(payload.key === "?" && !payload.editable && state.activePane !== "composer")
	)
		return { kind: "command", id: "app.keyboard-shortcuts" };
	if (payload.ctrl && payload.key === "n" && !payload.option && !payload.meta)
		return { kind: "command", id: "thread.new" };
	if ((payload.ctrl || payload.meta) && payload.key === ",")
		return { kind: "command", id: "app.settings" };
	if (
		arrow &&
		(payload.option || payload.meta || state.activePane === "directory") &&
		!payload.ctrl
	)
		return { kind: "command", id: payload.key === "up" ? "thread.previous" : "thread.next" };
	if (payload.ctrl && payload.key === "k") return { kind: "command", id: "app.search" };
	if (payload.key === "tab" && !payload.ctrl && !payload.option)
		return { kind: "command", id: payload.shift ? "focus.previous" : "focus.next" };
	return undefined;
}

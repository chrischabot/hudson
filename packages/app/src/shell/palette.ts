import * as Mount from "@effect/ui/Mount";
import type { PaletteItem } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export const DEFAULT_PALETTE_ITEMS: readonly PaletteItem[] = [
	{ kind: "command", id: "thread.new", title: "New thread" },
	{
		kind: "command",
		id: "thread.debug",
		title: "New local debug thread",
		shortcut: "⌘⇧D",
		keywords: ["debug", "doctor", "diagnostics", "self-debug"],
	},
	{
		kind: "command",
		id: "navigation.today",
		title: "Daily brief",
		keywords: ["today", "brief", "morning", "housekeeping"],
	},
	{ kind: "command", id: "navigation.projects", title: "Projects" },
	{ kind: "command", id: "chief.open", title: "Open chief", keywords: ["staff", "chief"] },
	{ kind: "command", id: "attention.open", title: "Needs you", keywords: ["inbox", "decisions"] },
	{ kind: "command", id: "attention.mission-control", title: "Missions" },
	{ kind: "command", id: "navigation.chats", title: "Quick chats" },
	{ kind: "command", id: "navigation.archive", title: "Retired threads" },
	{ kind: "command", id: "navigation.hosts", title: "Hosts" },
	{
		kind: "command",
		id: "navigation.spaces",
		title: "Interactive pages",
		keywords: ["spaces", "briefs", "pages"],
	},
	{ kind: "command", id: "app.settings", title: "Settings" },
	{ kind: "command", id: "app.privacy", title: "Privacy & telemetry settings" },
	{ kind: "command", id: "app.keyboard-shortcuts", title: "Keyboard shortcuts" },
	{
		kind: "command",
		id: "view.sortie",
		title: "Sortie fleet globe",
		keywords: ["sortie", "globe", "fleet"],
	},
];

export function paletteDestination(item: PaletteItem): string | null {
	if (item.kind === "thread") return `/t/${encodeURIComponent(item.id)}`;
	if (item.kind === "project") return `/p/${encodeURIComponent(item.id)}`;
	if (item.kind === "host") return "/hosts";
	if (item.kind !== "command") return null;
	switch (item.id) {
		case "thread.new":
			return "/new";
		case "thread.debug":
			return "/new?debug=1";
		case "navigation.today":
			return "/today";
		case "navigation.projects":
			return "/projects";
		case "navigation.archive":
			return "/archive";
		case "navigation.hosts":
			return "/hosts";
		case "navigation.spaces":
			return "/spaces";
		case "app.privacy":
			return "/settings/privacy";
		case "app.keyboard-shortcuts":
			return "/settings/keyboard";
		case "chief.open":
			return "/chief";
		case "navigation.chats":
			return "/chats";
		case "attention.open":
		case "attention.mission-control":
			return "/needs-you";
		case "app.settings":
			return "/settings/general";
		case "view.sortie":
			return "#sortie";
		default:
			return null;
	}
}

export const paletteFocusReturns = new WeakSet<Document>();

export const PaletteFocusMount = Mount.makeStream(
	"HudsonPaletteFocus",
	{ args: {} },
	(node: HTMLElement) =>
		Stream.callback<"escape">((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const frame = node.ownerDocument.defaultView?.requestAnimationFrame(() => {
						node.querySelector<HTMLInputElement>('[role="combobox"]')?.focus();
					});
					const onKeyDown = (event: KeyboardEvent) => {
						if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
						event.preventDefault();
						event.stopPropagation();
						Queue.offerUnsafe(queue, "escape");
					};
					node.addEventListener("keydown", onKeyDown, true);
					return () => {
						if (frame !== undefined) node.ownerDocument.defaultView?.cancelAnimationFrame(frame);
						node.removeEventListener("keydown", onKeyDown, true);
						const doc = node.ownerDocument;
						if (paletteFocusReturns.delete(doc)) {
							doc.defaultView?.requestAnimationFrame(() => {
								doc.querySelector<HTMLElement>('[data-slot="sidebar-rail"] button')?.focus();
							});
						}
					};
				}),
				(cleanup) => Effect.sync(cleanup),
			),
		),
);

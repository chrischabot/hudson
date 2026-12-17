import * as BrowserHost from "@effect/ui/html/BrowserHost";
import * as Html from "@effect/ui/html/Html";
import * as UiSchema from "@effect/ui/UiSchema";
import { WhiteboardEvent, WhiteboardResponse } from "@hudson/platform/whiteboard";
import { minifyCss } from "@hudson/shared/css";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { MountedHudsonApp } from "../shell/types.ts";
import investigationCss from "./investigation.css" with { type: "text" };
import { BoardSession } from "./session.ts";
import { projectBrief } from "./sharing.ts";
import { whiteboardView } from "./view.ts";
import css from "./whiteboard.css" with { type: "text" };

const requestChannel = "hudson:whiteboard:request";
const eventChannel = "hudson:whiteboard:event";
interface Bridge {
	readonly invokeChannels: readonly string[];
	readonly eventChannels: readonly string[];
	readonly invoke: (channel: typeof requestChannel, payload: unknown) => Promise<unknown>;
	readonly subscribe: (
		channel: typeof eventChannel,
		listener: (payload: unknown) => void,
	) => () => void;
}
const decode = Schema.decodeUnknownSync(WhiteboardResponse);
const isEvent = Schema.is(WhiteboardEvent);
const Msg = UiSchema.TaggedEnum({ Refresh: {} });
function mountBoard(node: HTMLDialogElement, board: BoardSession, scope: Scope.Closeable) {
	const component = Html.component({
		name: "HudsonWhiteboard",
		props: Schema.Struct({}),
		model: Schema.Int,
		message: Msg,
	}).make({
		init: () => 0,
		update: { Refresh: ($) => $.model + 1 },
		view: (h) => whiteboardView(h, board.model),
	});
	return BrowserHost.mountEffect(component, {}, node).pipe(
		Effect.provideService(Scope.Scope, scope),
	);
}

function styleBoard() {
	const style = document.createElement("style");
	style.textContent = minifyCss(`${css}\n${investigationCss}`);
	document.head.append(style);
	return () => style.remove();
}

interface Target {
	readonly title: string;
	readonly threadId: string;
	readonly owner: string;
	readonly app: MountedHudsonApp;
}
function display(bridge: Bridge, room: Target | null, onClose: () => void) {
	const controller = room?.app.controller;
	const original = controller?.getState();
	let project = original?.workspace.project;
	const thread = () => room?.app.controller.getState().workspace.threads[room.threadId];
	const hostId = thread()?.hostId;
	const node = document.createElement("dialog");
	node.className = "wb-dialog";
	node.setAttribute("aria-label", "Whiteboard");
	node.dataset.theme =
		original?.theme ??
		(window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
	document.body.append(node);
	const abort = new AbortController();
	const scope = Effect.runSync(Scope.make());
	let refresh: (() => void) | undefined;
	let unsubscribe: (() => void) | undefined;
	let events: (() => void) | undefined;
	const close = () => {
		if (abort.signal.aborted) return;
		abort.abort();
		unsubscribe?.();
		events?.();
		board.dispose();
		node.close();
		node.remove();
		void Effect.runPromise(Scope.close(scope, Exit.void));
		onClose();
	};
	const board = new BoardSession(
		{
			node,
			signal: abort.signal,
			close,
			thread,
			request: async (q) => decode(await bridge.invoke(requestChannel, q)),
			refresh: () => refresh?.(),
		},
		room?.title ?? "Personal",
		room !== null,
		room && project ? projectBrief(project, room.threadId) : "",
	);
	events = bridge.subscribe(eventChannel, (value) => {
		if (isEvent(value)) board.receive(value);
	});
	if (controller && original)
		unsubscribe = controller.subscribe(() => {
			const next = controller.getState();
			if (
				!next.hydrated ||
				next.history.current.href !== original.history.current.href ||
				thread()?.hostId !== hostId ||
				next.workspace.scopeKey !== original.workspace.scopeKey
			)
				close();
			else {
				node.dataset.theme = next.theme;
				if (room && next.workspace.project !== project) {
					project = next.workspace.project;
					board.updateBrief(projectBrief(project, room.threadId));
				}
			}
		});
	node.addEventListener("close", close, { signal: abort.signal });
	node.showModal();
	void Effect.runPromise(mountBoard(node, board, scope))
		.then((root) => {
			if (abort.signal.aborted) return;
			refresh = () => root.send(Msg.Refresh());
			return board.open(room);
		})
		.catch(close);
	return close;
}

export function mountPersonalWhiteboard(bridge: Bridge, back: () => void) {
	const removeStyle = styleBoard();
	let leaving = false;
	const close = display(bridge, null, () => {
		removeStyle();
		if (!leaving) back();
	});
	return () => {
		leaving = true;
		close();
	};
}

export function attachWhiteboard(app: MountedHudsonApp, bridge: Bridge | null) {
	if (
		!bridge?.invokeChannels?.includes(requestChannel) ||
		!bridge.eventChannels?.includes(eventChannel) ||
		window.location.hostname !== "127.0.0.1"
	)
		return;
	const { mountEl, controller } = app;
	const removeStyle = styleBoard();
	let dispose: (() => void) | undefined;
	const open = (e: MouseEvent) => {
		const button =
			e.target instanceof Element ? e.target.closest<HTMLElement>("[data-whiteboard-open]") : null;
		const threadId = button?.dataset.whiteboardOpen;
		if (!threadId || dispose || !button) return;
		const original = controller.getState();
		const thread = original.workspace.threads[threadId];
		if (!thread || !original.hydrated) return;
		e.preventDefault();
		const { accountId, principalId } = controller.scope;
		const owner = JSON.stringify([accountId, principalId, thread.hostId]);
		const title =
			button.closest('[data-slot="thread-header"]')?.querySelector('[data-slot="thread-title"]')
				?.textContent ?? thread.title;
		dispose = display(bridge, { title, threadId, owner, app }, () => {
			dispose = undefined;
			button.focus({ preventScroll: true });
		});
	};
	mountEl.addEventListener("click", open);
	controller.updateWorkspace((prev) => ({ ...prev, whiteboardAvailable: true }));
	return () => {
		mountEl.removeEventListener("click", open);
		dispose?.();
		removeStyle();
	};
}

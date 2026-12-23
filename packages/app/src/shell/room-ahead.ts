import { DESKTOP_BRIDGE_GLOBAL_KEY, ROOM_AHEAD_KEEP_MS } from "@hudson/platform/desktop-ipc";

const DWELL_MS = 80;
const THREAD_ROW = '[data-slot="directory-row"][data-thread-id]';

interface DesktopBridge {
	readonly invoke: (channel: string, payload?: unknown) => Promise<unknown>;
}

export const desktopBridge = (win: Window): DesktopBridge | undefined => {
	const bridge: Partial<DesktopBridge> | undefined = Reflect.get(win, DESKTOP_BRIDGE_GLOBAL_KEY);
	return typeof bridge?.invoke === "function" ? (bridge as DesktopBridge) : undefined;
};

export const announceRoomReady = (win: Window) =>
	void desktopBridge(win)
		?.invoke("hudson:window:ahead", "ready")
		.catch(() => undefined);

type RoomLink =
	| { readonly url: string }
	| { readonly refused: string }
	| { readonly unavailable: true };

export const requestRoomLink = async (
	post: (path: string, body: unknown) => Promise<Response>,
	thread: string,
): Promise<RoomLink> => {
	const response = await post("/room/thread", { thread }).catch(() => undefined);
	const reply = (await response?.json().catch(() => undefined)) as
		| { readonly url?: unknown; readonly error?: unknown }
		| undefined;
	if (response?.ok && typeof reply?.url === "string") return { url: reply.url };
	if (response !== undefined && response.status < 500)
		return {
			refused: typeof reply?.error === "string" ? reply.error : "This room could not be opened.",
		};
	return { unavailable: true };
};

const prerender = (doc: Document, url: string) => {
	const rules = doc.createElement("script");
	rules.type = "speculationrules";
	rules.textContent = JSON.stringify({ prerender: [{ urls: [url], eagerness: "immediate" }] });
	doc.head.append(rules);
	return () => rules.remove();
};

// invariant(mission-control-15): a room link opens once, so the link fetched for a thread under the pointer belongs to the one page that is loaded ahead with it. A click takes both or asks for a new link.
export const openRoomsAhead = (
	win: Window,
	link: (thread: string) => Promise<RoomLink>,
	signal: AbortSignal,
) => {
	const doc = win.document;
	const bridge = desktopBridge(win);
	const { HTMLScriptElement: Script } = win as Window & Partial<typeof globalThis>;
	const prerenders = Script?.supports?.("speculationrules") === true;
	const tell = (payload: unknown) =>
		void bridge?.invoke("hudson:window:ahead", payload).catch(() => undefined);
	let ahead:
		| {
				readonly thread: string;
				readonly link: Promise<RoomLink>;
				readonly expiry: number;
				readonly drop: () => void;
		  }
		| undefined;
	let dwell: number | undefined;
	let over: string | undefined;
	let taken = false;
	const drop = () => {
		ahead?.drop();
		ahead = undefined;
	};
	const start = (thread: string) => {
		win.clearTimeout(dwell);
		if (taken || ahead?.thread === thread || signal.aborted) return;
		drop();
		let stop: (() => void) | undefined;
		let dropped = false;
		const fetched = link(thread);
		const expiry = win.setTimeout(drop, ROOM_AHEAD_KEEP_MS);
		ahead = {
			thread,
			link: fetched,
			expiry,
			drop: () => {
				dropped = true;
				win.clearTimeout(expiry);
				stop?.();
			},
		};
		void fetched.then((found) => {
			if (dropped || !("url" in found)) return;
			if (bridge) {
				tell({ load: found.url });
				stop = () => tell("drop");
			} else if (prerenders) stop = prerender(doc, found.url);
		});
	};
	const threadAt = (event: Event) =>
		(event.target as Element | null)?.closest?.<HTMLElement>(THREAD_ROW)?.dataset.threadId;
	const listen = (type: string, handler: (thread: string | undefined) => void) =>
		doc.addEventListener(type, (event) => handler(threadAt(event)), { signal, passive: true });
	listen("pointerover", (thread) => {
		if (thread === over) return;
		over = thread;
		win.clearTimeout(dwell);
		if (thread) dwell = win.setTimeout(() => start(thread), DWELL_MS);
	});
	listen("pointerdown", (thread) => thread && start(thread));
	signal.addEventListener("abort", () => {
		win.clearTimeout(dwell);
		drop();
	});
	return {
		take: async (thread: string) => {
			win.clearTimeout(dwell);
			taken = true;
			win.clearTimeout(ahead?.expiry);
			const found = ahead?.thread === thread ? await ahead.link : undefined;
			return found && "url" in found ? found : undefined;
		},
		release: () => {
			taken = false;
			drop();
		},
	};
};

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { openRoomsAhead, requestRoomLink } from "./room-ahead.ts";
import type { HudsonAppController, RoomIntent } from "./types.ts";

const PROJECT_ROOM = /^\/p\/(proj_[0-7][0-9A-HJKMNP-TV-Z]{25})(?:\/|$)/u;
const THREAD_ROOM = /^\/t\/(thr_[0-7][0-9A-HJKMNP-TV-Z]{25})\/?$/u;
const THREAD_ID = /^thr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;

export const followRoomIntents = (
	controller: Pick<HudsonAppController, "roomIntents">,
	signal: AbortSignal,
	handler: (intent: RoomIntent) => void,
) => {
	const fiber = Effect.runFork(
		Stream.fromPubSub(controller.roomIntents).pipe(
			Stream.runForEach((intent) => Effect.sync(() => signal.aborted || handler(intent))),
		),
	);
	signal.addEventListener("abort", () => Effect.runFork(Fiber.interrupt(fiber)), { once: true });
};

const ACCOUNT_ROOM = /^\/(?:chief|today|projects)\/?$/u;
const RETRY_MAX_MS = 5_000;

interface HopRoom {
	readonly threadId: string;
	readonly projectId?: string | null | undefined;
	readonly executive?: boolean | undefined;
}

const roomTarget = (pathname: string, activeThreadId: string | null, room: HopRoom) => {
	if (
		room.executive && room.projectId ? ACCOUNT_ROOM.test(pathname) : /^\/chief\/?$/u.test(pathname)
	)
		return "chief";
	return PROJECT_ROOM.exec(pathname)?.[1] ?? THREAD_ROOM.exec(pathname)?.[1] ?? activeThreadId;
};

// invariant(mission-control-15): every conversation is served by its own room. This is the only code that follows the address into another room, and it takes the whole address along: the place to return to, the open item and the filters.
export const followThreadHops = (
	win: Window,
	controller: Pick<HudsonAppController, "getState" | "subscribe" | "updateWorkspace">,
	room: HopRoom,
	post: (path: string, body: unknown) => Promise<Response>,
	signal: AbortSignal,
) => {
	const link = (thread: string) => requestRoomLink(post, thread);
	const ahead = openRoomsAhead(win, link, signal);
	let last: string | null | undefined;
	let timer: number | undefined;
	let told: string | undefined;
	const tell = (openingError: string | undefined) => {
		if (openingError === told) return;
		told = openingError;
		controller.updateWorkspace((prev) => ({ ...prev, project: { ...prev.project, openingError } }));
	};
	const open = async (target: string, attempt: number): Promise<void> => {
		const found = (attempt === 0 ? await ahead.take(target) : undefined) ?? (await link(target));
		if (last !== target) return;
		if ("url" in found) {
			const { parsed } = controller.getState().history.current;
			const url = new URL(found.url);
			if (target === "chief" || PROJECT_ROOM.test(parsed.pathname)) url.pathname = parsed.pathname;
			for (const [name, value] of Object.entries(parsed.rawSearch))
				if (value !== undefined) url.searchParams.set(name, value);
			tell(undefined);
			return win.location.assign(url.href);
		}
		ahead.release();
		if ("refused" in found) return tell(found.refused);
		tell("This isn’t answering yet. It opens by itself when it does.");
		timer = win.setTimeout(
			() => void open(target, attempt + 1),
			Math.min(RETRY_MAX_MS, 400 * 2 ** attempt),
		);
	};
	const home = room.projectId ?? (room.executive ? "chief" : null);
	const hop = () => {
		const { history, workspace } = controller.getState();
		const target = roomTarget(history.current.parsed.pathname, workspace.activeThreadId, room);
		if (target === last) return;
		last = target;
		win.clearTimeout(timer);
		tell(undefined);
		const elsewhere = target && target !== room.threadId && target !== home;
		if (
			!elsewhere ||
			(target !== "chief" && !target.startsWith("proj_") && !THREAD_ID.test(target))
		)
			return ahead.release();
		void open(target, 0);
	};
	const unsubscribe = controller.subscribe(hop);
	hop();
	return () => {
		win.clearTimeout(timer);
		unsubscribe();
	};
};

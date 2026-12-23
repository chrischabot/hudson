import { ROOM_AHEAD_KEEP_MS } from "@hudson/platform/desktop-ipc";
import type {
	BrowserWindowLike,
	ElectronWindowing,
	WebContentsLike,
	WebContentsViewLike,
} from "./desktop-windows.ts";
import { DESKTOP_HARDENED_WEB_PREFERENCES } from "./main.ts";

const SHOW_WITHIN_MS = 1_500;
const EMPTY_PAGE = "about:blank";

interface WindowPagesOptions {
	readonly electron: Pick<ElectronWindowing, "WebContentsView">;
	readonly preload: string;
	readonly onPage: (window: BrowserWindowLike, contents: WebContentsLike) => void;
	readonly onShown?: ((window: BrowserWindowLike, contents: WebContentsLike) => void) | undefined;
	readonly onLeft?: ((windowId: string) => void) | undefined;
}

interface PageAhead {
	readonly url: string;
	readonly view: WebContentsViewLike;
	readonly expiry: ReturnType<typeof setTimeout>;
	ready: boolean;
	wanted: ReturnType<typeof setTimeout> | undefined;
}

// invariant(mission-control-15): a window shows one room at a time. A room loaded ahead stays hidden, and so unseen by its own page, until a click asks for exactly its address. The room before it is closed then.
export function createWindowPages(options: WindowPagesOptions) {
	const shown = new Map<string, WebContentsViewLike>();
	const ahead = new Map<string, PageAhead>();
	const turns = new Map<string, number>();

	const current = (window: BrowserWindowLike): WebContentsLike =>
		shown.get(String(window.id))?.webContents ?? window.webContents;
	const sizeTo = (window: BrowserWindowLike, view: WebContentsViewLike | undefined) => {
		const [width, height] = window.getContentSize?.() ?? [];
		if (view && width !== undefined && height !== undefined)
			view.setBounds({ x: 0, y: 0, width, height });
	};
	const discard = (window: BrowserWindowLike, view: WebContentsViewLike) => {
		if (!window.isDestroyed()) window.contentView.removeChildView(view);
		if (!view.webContents.isDestroyed()) view.webContents.close();
	};
	const drop = (window: BrowserWindowLike) => {
		const page = ahead.get(String(window.id));
		if (page === undefined) return;
		ahead.delete(String(window.id));
		clearTimeout(page.expiry);
		clearTimeout(page.wanted);
		discard(window, page.view);
	};
	const show = (window: BrowserWindowLike) => {
		const windowId = String(window.id);
		const page = ahead.get(windowId);
		if (page === undefined || window.isDestroyed()) return;
		ahead.delete(windowId);
		clearTimeout(page.expiry);
		clearTimeout(page.wanted);
		const before = shown.get(windowId);
		options.onLeft?.(windowId);
		shown.set(windowId, page.view);
		sizeTo(window, page.view);
		page.view.webContents.setZoomFactor((before ?? window).webContents.getZoomFactor());
		page.view.setVisible(true);
		window.setTitle?.(page.view.webContents.getTitle?.() ?? "");
		if (window.isFocused?.() !== false) page.view.webContents.focus?.();
		if (before) discard(window, before);
		else void window.webContents.loadURL(EMPTY_PAGE).catch(() => undefined);
		options.onShown?.(window, page.view.webContents);
	};
	const load = (window: BrowserWindowLike, url: string) => {
		const windowId = String(window.id);
		const existing = ahead.get(windowId);
		if (existing?.url === url || existing?.wanted !== undefined) return;
		drop(window);
		const view = new options.electron.WebContentsView({
			webPreferences: { ...DESKTOP_HARDENED_WEB_PREFERENCES, preload: options.preload },
		});
		const page: PageAhead = {
			url,
			view,
			expiry: setTimeout(() => page.wanted ?? drop(window), ROOM_AHEAD_KEEP_MS),
			ready: false,
			wanted: undefined,
		};
		ahead.set(windowId, page);
		view.setVisible(false);
		sizeTo(window, view);
		window.contentView.addChildView(view);
		view.webContents.on("page-title-updated", ((_event: unknown, title: string) => {
			if (shown.get(windowId) === view && !window.isDestroyed()) window.setTitle?.(title);
		}) as never);
		options.onPage(window, view.webContents);
		void view.webContents.loadURL(url).catch(() => {
			if (ahead.get(windowId) !== page) return;
			const wanted = page.wanted !== undefined;
			drop(window);
			if (wanted)
				void current(window)
					.loadURL(url)
					.catch(() => undefined);
		});
	};
	const turn = (window: BrowserWindowLike) => turns.get(String(window.id)) ?? 0;
	return {
		current,
		load,
		drop,
		turn,
		open: (window: BrowserWindowLike, url: string) => {
			drop(window);
			void current(window)
				.loadURL(url)
				.catch(() => undefined);
		},
		take: (window: BrowserWindowLike, url: string) => {
			turns.set(String(window.id), turn(window) + 1);
			const page = ahead.get(String(window.id));
			if (page?.url !== url) {
				drop(window);
				return false;
			}
			if (page.ready) show(window);
			else page.wanted ??= setTimeout(() => show(window), SHOW_WITHIN_MS);
			return true;
		},
		ready: (window: BrowserWindowLike, contentsId: number | undefined) => {
			const page = ahead.get(String(window.id));
			if (page === undefined || page.view.webContents.id !== contentsId) return;
			page.ready = true;
			if (page.wanted !== undefined) show(window);
		},
		all: (window: BrowserWindowLike): readonly WebContentsLike[] => {
			const page = ahead.get(String(window.id));
			return [current(window), ...(page ? [page.view.webContents] : [])];
		},
		viewOf: (window: BrowserWindowLike, contentsId: number | undefined) =>
			[shown.get(String(window.id)), ahead.get(String(window.id))?.view].find(
				(view) => view !== undefined && view.webContents.id === contentsId,
			),
		resize: (window: BrowserWindowLike) => {
			sizeTo(window, shown.get(String(window.id)));
			sizeTo(window, ahead.get(String(window.id))?.view);
		},
		covers: (window: BrowserWindowLike) => shown.has(String(window.id)),
		closed: (windowId: string) => {
			const page = ahead.get(windowId);
			clearTimeout(page?.expiry);
			clearTimeout(page?.wanted);
			ahead.delete(windowId);
			turns.delete(windowId);
			for (const view of [page?.view, shown.get(windowId)])
				if (view && !view.webContents.isDestroyed()) view.webContents.close();
			shown.delete(windowId);
		},
	};
}

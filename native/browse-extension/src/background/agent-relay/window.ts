// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/window.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as AgentWindow from "./window";
import { AGENT_WINDOW_KEY as PLACEMENT_KEY } from "../../shared/protocol";
import { TabCleanup } from "../tab-cleanup";
import { TIMED_OUT, withTimeout } from "./wire";

const KEY = "agentWindowId";
export type Placement = "current" | "separate";
const SIZE = { width: 1280, height: 900 };
const WINDOW_QUERY_MS = 2_000;
let queue: Promise<unknown> = Promise.resolve();

type Bounds = { left: number; top: number; width: number; height: number };

export type WindowRule =
	| "last-focused"
	| "most-recent-user-tab"
	| "fallback"
	| "created"
	| "separate"
	| "followed"
	| "beside"
	| "new-window";

export type Opened = {
	readonly tab: chrome.tabs.Tab;
	readonly created: boolean;
	readonly rule: WindowRule;
	readonly lastFocused?: string;
	readonly normalWindows?: number;
	readonly windows?: readonly number[];
};

type LastFocused =
	| { readonly status: "window"; readonly window: chrome.windows.Window }
	| { readonly status: "failed" | "timed out" };

type Choice = {
	readonly window?: chrome.windows.Window;
	readonly rule: Exclude<WindowRule, "separate" | "followed" | "beside" | "new-window">;
	readonly normalWindows?: number;
};

export function isPlacement(value: unknown): value is Placement {
	return value === "current" || value === "separate";
}

export async function placement(): Promise<Placement> {
	const stored = (await chrome.storage.local.get(PLACEMENT_KEY))[PLACEMENT_KEY];
	return isPlacement(stored) ? stored : "current";
}

export async function id(): Promise<number | undefined> {
	const stored = (await chrome.storage.session.get(KEY))[KEY];
	if (typeof stored !== "number") return undefined;
	const window = await chrome.windows.get(stored).catch(() => undefined);
	return window?.type === "normal" ? stored : undefined;
}

export async function open(
	url: string,
	options: {
		active?: boolean;
		override?: Placement;
		follow?: readonly number[];
		beside?: number;
		newWindow?: boolean;
	} = {},
): Promise<Opened> {
	if (options.newWindow) return openInNewWindow(url);
	if (options.beside !== undefined) return openNextTo(url, options.beside, options);
	if (options.follow?.length) {
		const followed = await openBeside(url, options.follow, options);
		if (followed) return followed;
	}
	const where = options.override ?? (await placement());
	return where === "separate" ? openTab(url, options) : openInUserWindow(url, options);
}

async function windowOf(tabId: number) {
	const tab = await withTimeout(chrome.tabs.get(tabId), WINDOW_QUERY_MS).catch(() => undefined);
	if (tab === undefined || tab === TIMED_OUT) return undefined;
	const window = await withTimeout(chrome.windows.get(tab.windowId), WINDOW_QUERY_MS).catch(
		() => undefined,
	);
	if (window === undefined || window === TIMED_OUT || window.type !== "normal") return undefined;
	return { tab, window };
}

function openNextTo(url: string, tabId: number, options: { active?: boolean }): Promise<Opened> {
	return serially(async () => {
		const found = await windowOf(tabId);
		if (!found)
			throw new Error("The tab named for the window is gone or in a window tabs can't open in");
		return {
			tab: await chrome.tabs.create({
				windowId: found.tab.windowId,
				url,
				active: options.active === true,
			}),
			created: false,
			rule: "beside",
		};
	});
}

function openBeside(
	url: string,
	follow: readonly number[],
	options: { active?: boolean },
): Promise<Opened | undefined> {
	return serially(async () => {
		const found = await Promise.all(follow.map(windowOf));
		const windows = new Map<number, number>();
		for (const item of found) {
			if (!item || item.window.state === "minimized") continue;
			windows.set(
				item.tab.windowId,
				Math.max(windows.get(item.tab.windowId) ?? 0, item.tab.lastAccessed ?? 0),
			);
		}
		const ranked = [...windows].sort((a, b) => b[1] - a[1]).map(([windowId]) => windowId);
		const windowId = ranked[0];
		if (windowId === undefined) return undefined;
		return {
			tab: await chrome.tabs.create({ windowId, url, active: options.active === true }),
			created: false,
			rule: "followed" as const,
			windows: ranked,
		};
	});
}

export async function windowsOf(tabIds: readonly number[]): Promise<Record<string, number>> {
	const tabs = await Promise.all(
		tabIds.map((tabId) =>
			withTimeout(chrome.tabs.get(tabId), WINDOW_QUERY_MS).catch(() => undefined),
		),
	);
	const windows: Record<string, number> = {};
	for (const tab of tabs)
		if (tab && tab !== TIMED_OUT && tab.id !== undefined) windows[tab.id] = tab.windowId;
	return windows;
}

export function openInNewWindow(url: string): Promise<Opened> {
	return serially(async () => {
		const last = await lastFocused();
		const window = await create(url, last.status === "window" ? last.window : undefined);
		return {
			tab: await firstTab(window),
			created: true,
			rule: "new-window",
			lastFocused: describe(last),
		};
	});
}

export function openInUserWindow(url: string, options: { active?: boolean } = {}): Promise<Opened> {
	return serially(async () => {
		const last = await lastFocused();
		const choice = await chooseWindow(last);
		const diagnostics = {
			lastFocused: describe(last),
			...(choice.normalWindows === undefined ? {} : { normalWindows: choice.normalWindows }),
		};
		if (choice.window?.id !== undefined)
			return {
				tab: await chrome.tabs.create({
					windowId: choice.window.id,
					url,
					active: options.active === true,
				}),
				created: false,
				rule: choice.rule,
				...diagnostics,
			};
		const window = await create(url, undefined);
		return { tab: await firstTab(window), created: true, rule: "created", ...diagnostics };
	});
}

export function openTab(url: string, options: { active?: boolean } = {}): Promise<Opened> {
	return serially(async () => {
		const windowId = await id();
		if (windowId !== undefined)
			return {
				tab: await chrome.tabs.create({ windowId, url, active: options.active === true }),
				created: false,
				rule: "separate",
			};
		const last = await lastFocused();
		const window = await create(url, last.status === "window" ? last.window : undefined);
		if (window?.id === undefined) throw new Error("Could not open the agent window");
		await chrome.storage.session.set({ [KEY]: window.id });
		return { tab: await firstTab(window), created: true, rule: "created" };
	});
}

function serially<T>(run: () => Promise<T>): Promise<T> {
	const next = queue.then(run, run);
	queue = next.catch(() => undefined);
	return next;
}

async function firstTab(window: chrome.windows.Window | undefined) {
	if (window?.id === undefined) throw new Error("Could not open a window for the agent's tab");
	const tab = window.tabs?.[0] ?? (await chrome.tabs.query({ windowId: window.id }))[0];
	if (!tab) throw new Error("The new window has no tab");
	return tab;
}

async function chooseWindow(last: LastFocused): Promise<Choice> {
	if (last.status === "window" && last.window.state !== "minimized") {
		const full = await populated(last.window);
		if (full && (await userTabs(full)).length) return { window: full, rule: "last-focused" };
	}
	const queried = await withTimeout(
		chrome.windows.getAll({ windowTypes: ["normal"], populate: true }),
		WINDOW_QUERY_MS,
	).catch(() => undefined);
	if (queried === undefined || queried === TIMED_OUT)
		return last.status === "window"
			? { window: last.window, rule: "fallback" }
			: { rule: "created" };
	const windows = queried.filter((window) => window.id !== undefined);
	if (!windows.length)
		return last.status === "window"
			? { window: last.window, rule: "fallback" }
			: { rule: "created" };
	let best: { window: chrome.windows.Window; at: number } | undefined;
	for (const window of windows) {
		if (window.state === "minimized") continue;
		const user = await userTabs(window);
		if (!user.length) continue;
		const at = user.reduce((latest, tab) => Math.max(latest, tab.lastAccessed ?? 0), 0);
		if (!best || at > best.at) best = { window, at };
	}
	if (best)
		return { window: best.window, rule: "most-recent-user-tab", normalWindows: windows.length };
	const fallback =
		last.status === "window"
			? last.window
			: (windows.find((window) => window.state !== "minimized") ?? windows[0]);
	return fallback
		? { window: fallback, rule: "fallback", normalWindows: windows.length }
		: { rule: "created", normalWindows: windows.length };
}

async function lastFocused(): Promise<LastFocused> {
	const result = await withTimeout(
		chrome.windows.getLastFocused({ windowTypes: ["normal"] }),
		WINDOW_QUERY_MS,
	).catch(() => undefined);
	if (result === undefined) return { status: "failed" };
	if (result === TIMED_OUT) return { status: "timed out" };
	return { status: "window", window: result };
}

function describe(last: LastFocused) {
	return last.status === "window"
		? `id=${last.window.id} focused=${last.window.focused} state=${last.window.state ?? "unknown"}`
		: last.status;
}

async function populated(
	window: chrome.windows.Window,
): Promise<chrome.windows.Window | undefined> {
	if (window.tabs) return window;
	if (window.id === undefined) return undefined;
	const result = await withTimeout(
		chrome.windows.get(window.id, { populate: true }),
		WINDOW_QUERY_MS,
	).catch(() => undefined);
	return result === undefined || result === TIMED_OUT ? undefined : result;
}

async function userTabs(window: chrome.windows.Window) {
	const user: chrome.tabs.Tab[] = [];
	for (const tab of window.tabs ?? []) {
		const id = tab.id;
		if (id !== undefined && !(await TabCleanup.isTracked(id))) user.push(tab);
	}
	return user;
}

export function placements(user: Partial<Bounds> | undefined, size = SIZE): Bounds[] {
	const { left, top, width, height } = user ?? {};
	if (left === undefined || top === undefined || width === undefined || height === undefined)
		return [];
	return [
		{ left: left + width, top, ...size },
		{ left: left - size.width, top, ...size },
		{ left, top: top + height, ...size },
		{ left, top: top - size.height, ...size },
	];
}

async function create(url: string, anchor: chrome.windows.Window | undefined) {
	const base = { url, focused: false, state: "normal", type: "normal" } as const;
	const user = anchor?.state === "normal" || anchor?.state === "maximized" ? anchor : undefined;
	for (const bounds of placements(user)) {
		const window = await chrome.windows.create({ ...base, ...bounds }).catch(() => undefined);
		if (window) return window;
	}
	return chrome.windows.create({ ...base, ...SIZE });
}

chrome.windows.onRemoved.addListener((windowId) => {
	void chrome.storage.session.get(KEY).then((stored) => {
		if (stored[KEY] === windowId) return chrome.storage.session.remove(KEY);
	});
});

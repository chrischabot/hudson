// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/tab-cleanup.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as TabCleanup from "./tab-cleanup";
import { DEFAULT_IDLE_MINUTES, IDLE_MINUTES_KEY, idleMinutesSetting } from "../shared/protocol";
import { ownedGroup, TIMED_OUT, withTimeout } from "./agent-relay/wire";
import { serialQueue } from "./serial";

type Tracked = { touched: number; keepOpen?: boolean };

const STORAGE_KEY = "tabCleanup";
const SESSION_KEY = "tabCleanupSession";
const ALARM = "opencode-browser-tab-cleanup";

const tracked = new Map<number, Tracked>();
const closing = new Set<number>();
const relayUngrouping = new Set<number>();
let restored: Promise<void> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let writes: Promise<unknown> = Promise.resolve();
let generation = 0;
let browserSession: Promise<boolean> | undefined;
const TOUCH_SAVE_MS = 2_000;
const RESTORE_QUERY_MS = 2_000;
const CLOSE_TIMEOUT_MS = RESTORE_QUERY_MS * 5;
const guards: ((tabId: number) => boolean)[] = [];

export type Closed = { tabId: number; title: string; idleMinutes: number };

export function track(tabId: number, options: { keepOpen?: boolean } = {}) {
	const entry = tracked.get(tabId);
	if (entry) {
		entry.touched = Date.now();
		if (options.keepOpen !== undefined) entry.keepOpen = options.keepOpen || undefined;
	} else {
		tracked.set(tabId, { touched: Date.now(), ...(options.keepOpen ? { keepOpen: true } : {}) });
	}
	save();
}

export function keepOpen(tabId: number, keep: boolean) {
	const entry = tracked.get(tabId);
	if (!entry) return;
	entry.keepOpen = keep || undefined;
	save();
}

export function touch(tabId: number) {
	const entry = tracked.get(tabId);
	if (!entry) return;
	entry.touched = Date.now();
	save({ soon: true });
}

export function forget(tabId: number) {
	if (!tracked.delete(tabId)) return;
	save();
	void unmuteIfOurs(tabId);
}

function mutedByUs(tab: chrome.tabs.Tab) {
	const mute = tab.mutedInfo;
	return (
		mute?.muted === true && mute.reason === "extension" && mute.extensionId === chrome.runtime.id
	);
}

async function unmuteIfOurs(tabId: number) {
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	if (tab && mutedByUs(tab))
		await chrome.tabs.update(tabId, { muted: false }).catch(() => undefined);
}

export async function relayUngroup<T>(tabId: number, ungroup: () => Promise<T>): Promise<T> {
	await restore();
	if (!tracked.has(tabId)) return ungroup();
	relayUngrouping.add(tabId);
	try {
		return await ungroup();
	} finally {
		setTimeout(() => relayUngrouping.delete(tabId), 0);
	}
}

export async function isTracked(tabId: number) {
	await restore();
	return tracked.has(tabId);
}

const MUTE_TIMEOUT_MS = 2_000;
const muteSerially = serialQueue();

export function setMuted(muted: boolean): Promise<void> {
	return muteSerially(async () => {
		await restore();
		for (const tabId of tracked.keys())
			await withTimeout(setTabMuted(tabId, muted), MUTE_TIMEOUT_MS);
	});
}

async function setTabMuted(tabId: number, muted: boolean) {
	if (!muted) {
		await unmuteIfOurs(tabId);
		return;
	}
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	if (tab && tab.mutedInfo?.muted !== true)
		await chrome.tabs.update(tabId, { muted: true }).catch(() => undefined);
}

export function guard(check: (tabId: number) => boolean) {
	guards.push(check);
}

export async function idleMinutes() {
	return idleMinutesSetting((await chrome.storage.local.get(IDLE_MINUTES_KEY))[IDLE_MINUTES_KEY]);
}

const closeSerially = serialQueue();

export function closeAgentTab(tabId: number): Promise<void> {
	return closeSerially(async () => {
		const work = closeAgentTabNow(tabId);
		void work.catch(() => undefined);
		const result = await withTimeout(work, CLOSE_TIMEOUT_MS);
		if (result === TIMED_OUT) throw new Error(`closing tab ${tabId} timed out`);
		return result;
	});
}

async function closeAgentTabNow(tabId: number): Promise<void> {
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	let groupId: number | undefined;
	try {
		if (tab) await leaveLastWindowOpen(tab);
		if (tab && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
			const group = await chrome.tabGroups.get(tab.groupId).catch(() => undefined);
			if (group && ownedGroup(group.title)) {
				groupId = tab.groupId;
				closing.add(tabId);
				await chrome.tabs.ungroup(tabId).catch(() => undefined);
			}
		}
		await chrome.tabs.remove(tabId);
	} catch (error) {
		if (groupId !== undefined) {
			await chrome.tabs.group({ tabIds: [tabId], groupId }).catch(() => undefined);
			closing.delete(tabId);
		}
		throw error;
	}
}

type LastTab = "none" | "tab" | "window";

async function leaveLastWindowOpen(tab: chrome.tabs.Tab): Promise<void> {
	const replacement = await lastTabReplacement(tab);
	if (replacement === "none") return;
	if (replacement === "tab") await chrome.tabs.create({ windowId: tab.windowId });
	else await chrome.windows.create({ focused: false, type: "normal" });
}

async function lastTabReplacement(tab: chrome.tabs.Tab): Promise<LastTab> {
	if (tab.id === undefined) return "none";
	const tabs = await withTimeout(
		chrome.tabs.query({ windowId: tab.windowId }),
		RESTORE_QUERY_MS,
	).catch((): typeof TIMED_OUT => TIMED_OUT);
	if (tabs !== TIMED_OUT && (tabs.length !== 1 || tabs[0]?.id !== tab.id)) return "none";
	const windows = await withTimeout(
		chrome.windows.getAll({ windowTypes: ["normal"] }),
		RESTORE_QUERY_MS,
	).catch((): typeof TIMED_OUT => TIMED_OUT);
	if (windows !== TIMED_OUT) {
		if (windows.some((window) => window.id !== undefined && window.id !== tab.windowId))
			return "none";
		return windows.some((window) => window.id === tab.windowId) ? "tab" : "window";
	}
	const own = await withTimeout(chrome.windows.get(tab.windowId), RESTORE_QUERY_MS).catch(
		(): typeof TIMED_OUT => TIMED_OUT,
	);
	return own === TIMED_OUT || own.type === "normal" ? "tab" : "window";
}

export async function cleanup(
	options: { minutes?: number; own?: { tabIds: readonly number[]; minutes?: number } } = {},
) {
	await restore();
	const setting = (await idleMinutes()) || DEFAULT_IDLE_MINUTES;
	const minutes = options.minutes ?? setting;
	const own = options.own;
	const threshold = (tabId: number) => {
		if (!own) return minutes;
		const asked = own.minutes ?? setting;
		return own.tabIds.includes(tabId) ? asked : Math.max(asked, setting);
	};
	const now = Date.now();
	const focused = await chrome.windows.getLastFocused().catch(() => undefined);
	const closed: Closed[] = [];
	for (const [tabId, entry] of Array.from(tracked)) {
		const idle = now - entry.touched;
		if (idle < threshold(tabId) * 60_000) continue;
		const tab = await chrome.tabs.get(tabId).catch(() => undefined);
		if (!tab) {
			tracked.delete(tabId);
			continue;
		}
		if (tab.pinned) {
			forget(tabId);
			continue;
		}
		if (tab.active && tab.windowId === focused?.id && focused?.focused) continue;
		if (tab.audible || guards.some((check) => check(tabId))) continue;
		if (entry.keepOpen) continue;
		const removed = await closeAgentTab(tabId).then(
			() => true,
			() => false,
		);
		if (!removed) continue;
		tracked.delete(tabId);
		closed.push({
			tabId,
			title: tab.title || tab.url || "Untitled",
			idleMinutes: Math.round(idle / 60_000),
		});
	}
	save();
	return closed;
}

function sameBrowserSession() {
	browserSession ??= (async () => {
		const stored = (await chrome.storage.session.get(SESSION_KEY).catch(() => ({}))) as Record<
			string,
			unknown
		>;
		if (stored[SESSION_KEY] === true) return true;
		await chrome.storage.session.set({ [SESSION_KEY]: true }).catch(() => undefined);
		return false;
	})();
	return browserSession;
}

function restore() {
	const mine = generation;
	restored ??= (async () => {
		const sameSession = await sameBrowserSession();
		const stored = await chrome.storage.local.get(STORAGE_KEY);
		if (mine !== generation) return;
		const saved = (stored[STORAGE_KEY] ?? {}) as Record<string, Tracked>;
		if (sameSession) {
			for (const [tabId, entry] of Object.entries(saved))
				if (!tracked.has(Number(tabId))) tracked.set(Number(tabId), entry);
			return;
		}
		const [queriedTabs, queriedGroups] = await Promise.all([
			withTimeout(
				chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]),
				RESTORE_QUERY_MS,
			),
			withTimeout(
				chrome.tabGroups.query({}).catch(() => [] as chrome.tabGroups.TabGroup[]),
				RESTORE_QUERY_MS,
			),
		]);
		const tabs = queriedTabs === TIMED_OUT ? [] : queriedTabs;
		const groups = queriedGroups === TIMED_OUT ? [] : queriedGroups;
		const open = new Map(tabs.filter((tab) => tab.id !== undefined).map((tab) => [tab.id!, tab]));
		const ownedGroups = new Set(
			groups.filter((group) => ownedGroup(group.title)).map((group) => group.id),
		);
		const kept: Record<string, Tracked> = {};
		const dropped: number[] = [];
		for (const [tabId, entry] of Object.entries(saved)) {
			const tab = open.get(Number(tabId));
			if (!tab || tab.pinned || !ownedGroups.has(tab.groupId)) {
				if (tab) dropped.push(Number(tabId));
				continue;
			}
			kept[tabId] = entry;
		}
		if (mine !== generation) return;
		await chrome.storage.local.remove(CREATING_KEY).catch(() => undefined);
		if (mine !== generation) return;
		await chrome.storage.local.set({ [STORAGE_KEY]: kept }).catch(() => undefined);
		if (mine !== generation) {
			await chrome.storage.local.remove(STORAGE_KEY).catch(() => undefined);
			return;
		}
		for (const [tabId, entry] of Object.entries(kept))
			if (!tracked.has(Number(tabId))) tracked.set(Number(tabId), entry);
		for (const tabId of dropped) void unmuteIfOurs(tabId);
	})();
	return restored;
}

function save(options: { soon?: boolean } = {}) {
	if (options.soon) {
		saveTimer ??= setTimeout(flush, TOUCH_SAVE_MS);
		return;
	}
	flush();
}

function flush() {
	clearTimeout(saveTimer);
	saveTimer = undefined;
	const mine = generation;
	writes = writes
		.then(() => restore())
		.then(() => {
			if (mine !== generation) return;
			return chrome.storage.local.set({ [STORAGE_KEY]: Object.fromEntries(tracked) });
		})
		.catch(() => undefined);
}

async function flushed() {
	if (saveTimer !== undefined) flush();
	await writes;
}

const CREATING_KEY = "tabCleanupCreating";
type Creating = { id: string; url: string; after: number; at: number; keepOpen?: boolean };
let creatingWrites: Promise<unknown> = Promise.resolve();

export async function beginCreate(url: string, keepOpen = false): Promise<string> {
	const after = Math.max(
		0,
		...(await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[])).map((tab) => tab.id ?? 0),
	);
	const entry: Creating = {
		id: crypto.randomUUID(),
		url,
		after,
		at: Date.now(),
		...(keepOpen ? { keepOpen: true } : {}),
	};
	await updateCreating((list) => [...list, entry]);
	return entry.id;
}

export async function endCreate(id: string) {
	await flushed();
	await updateCreating((list) => list.filter((entry) => entry.id !== id));
}

export async function reconcileCreates(attached: (tabId: number) => boolean): Promise<Closed[]> {
	await restore();
	const pending = ((await chrome.storage.local.get(CREATING_KEY))[CREATING_KEY] ??
		[]) as Creating[];
	if (!pending.length) return [];
	const tabs = (await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[])).sort(
		(a, b) => (a.id ?? 0) - (b.id ?? 0),
	);
	const closed: Closed[] = [];
	const taken = new Set<number>();
	for (const entry of pending) {
		const tab = tabs.find(
			(candidate) =>
				candidate.id !== undefined &&
				candidate.id > entry.after &&
				!taken.has(candidate.id) &&
				!candidate.active &&
				candidate.openerTabId === undefined &&
				[candidate.url, candidate.pendingUrl].includes(entry.url) &&
				!tracked.has(candidate.id) &&
				!attached(candidate.id),
		);
		if (tab?.id === undefined) continue;
		if (entry.keepOpen) continue;
		taken.add(tab.id);
		if (
			await closeAgentTab(tab.id).then(
				() => true,
				() => false,
			)
		)
			closed.push({ tabId: tab.id, title: tab.title || tab.url || "Untitled", idleMinutes: 0 });
	}
	await updateCreating((list) =>
		list.filter((entry) => !pending.some((done) => done.id === entry.id)),
	);
	return closed;
}

export async function closeUnattached(attached: (tabId: number) => boolean): Promise<Closed[]> {
	await restore();
	const closed: Closed[] = [];
	for (const tabId of Array.from(tracked.keys())) {
		if (attached(tabId)) continue;
		if (tracked.get(tabId)?.keepOpen) continue;
		const tab = await chrome.tabs.get(tabId).catch(() => undefined);
		tracked.delete(tabId);
		if (
			tab &&
			!tab.pinned &&
			(await closeAgentTab(tabId).then(
				() => true,
				() => false,
			))
		) {
			closed.push({ tabId, title: tab.title || tab.url || "Untitled", idleMinutes: 0 });
			continue;
		}
		if (tab) void unmuteIfOurs(tabId);
	}
	save();
	return closed;
}

function updateCreating(change: (list: Creating[]) => Creating[]) {
	const write = creatingWrites.then(async () => {
		const list = ((await chrome.storage.local.get(CREATING_KEY))[CREATING_KEY] ?? []) as Creating[];
		await chrome.storage.local.set({ [CREATING_KEY]: change(list) });
	});
	creatingWrites = write.catch(() => undefined);
	return write.catch(() => undefined);
}

chrome.runtime.onStartup.addListener(() => {
	generation += 1;
	tracked.clear();
	closing.clear();
	relayUngrouping.clear();
	void chrome.storage.local.remove([STORAGE_KEY, CREATING_KEY]);
});
chrome.tabs.onActivated.addListener(({ tabId }) => touch(tabId));
chrome.tabs.onRemoved.addListener((tabId) => {
	closing.delete(tabId);
	relayUngrouping.delete(tabId);
	if (tracked.delete(tabId)) save();
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
	if (change.pinned) forget(tabId);
	if (change.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
		const byRelay = relayUngrouping.delete(tabId);
		if (!byRelay && tracked.has(tabId) && !closing.has(tabId)) forget(tabId);
	}
});
chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name !== ALARM) return;
	void idleMinutes().then((minutes) => {
		if (minutes > 0) return cleanup({ minutes });
	});
});
void chrome.alarms.create(ALARM, { periodInMinutes: 1 });
void restore();

// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/groups.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as AgentGroups from "./groups";
import {
	AGENT_GROUPING_KEY,
	AGENT_GROUP_COLLAPSE_KEY,
	agentGroupCollapse,
	agentGrouping,
	type AgentGrouping,
} from "../../shared/protocol";

const STORAGE_KEY = "agentGroups";
const groups = new Set<number>();
let restored: Promise<void> | undefined;
const keepers: ((tabId: number) => boolean)[] = [];

export async function mode(): Promise<AgentGrouping> {
	return agentGrouping((await chrome.storage.local.get(AGENT_GROUPING_KEY))[AGENT_GROUPING_KEY]);
}

async function collapseMode() {
	return agentGroupCollapse(
		(await chrome.storage.local.get(AGENT_GROUP_COLLAPSE_KEY))[AGENT_GROUP_COLLAPSE_KEY],
	);
}

export function keepOpenWhile(check: (tabId: number) => boolean) {
	keepers.push(check);
}

async function needed(groupId: number) {
	if (!keepers.length) return false;
	const tabs = await chrome.tabs.query({ groupId }).catch(() => []);
	return tabs.some((tab) => tab.id !== undefined && keepers.some((check) => check(tab.id!)));
}

export async function adopt(groupId: number) {
	await restore();
	if (!groups.has(groupId)) {
		groups.add(groupId);
		save();
	}
	const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
	if (group) await keepFirst(group.windowId);
	await collapseUnlessActive(groupId);
}

async function keepFirst(windowId: number) {
	const tabs = await chrome.tabs.query({ windowId }).catch(() => [] as chrome.tabs.Tab[]);
	const pinned = tabs.filter((tab) => tab.pinned).length;
	const order: number[] = [];
	for (const tab of tabs)
		if (groups.has(tab.groupId) && !order.includes(tab.groupId)) order.push(tab.groupId);
	if (!order.length) return;
	const agentTabs = tabs.filter((tab) => groups.has(tab.groupId)).length;
	if (tabs.slice(pinned, pinned + agentTabs).every((tab) => groups.has(tab.groupId))) return;
	let index = pinned;
	for (const groupId of order) {
		await chrome.tabGroups.move(groupId, { index }).catch(() => undefined);
		index += tabs.filter((tab) => tab.groupId === groupId).length;
	}
}

const pending = new Map<number, ReturnType<typeof setTimeout>>();
function scheduleKeepFirst(windowId: number) {
	clearTimeout(pending.get(windowId));
	pending.set(
		windowId,
		setTimeout(() => {
			pending.delete(windowId);
			void restore().then(() => keepFirst(windowId));
		}, 150),
	);
}

async function expand(groupId: number) {
	await chrome.tabGroups.update(groupId, { collapsed: false }).catch(() => undefined);
}

export async function expandTab(tabId: number) {
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	if (tab && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && groups.has(tab.groupId))
		await expand(tab.groupId);
}

export async function settleTab(tabId: number) {
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	if (tab && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && groups.has(tab.groupId))
		await collapseUnlessActive(tab.groupId);
}

async function collapseUnlessActive(groupId: number) {
	if ((await collapseMode()) === "off") return;
	const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
	if (!group) {
		forget(groupId);
		return;
	}
	if (group.collapsed) return;
	const [active] = await chrome.tabs.query({ active: true, windowId: group.windowId });
	if (active?.groupId === groupId || (await needed(groupId))) return;
	await chrome.tabGroups.update(groupId, { collapsed: true }).catch(() => undefined);
}

function forget(groupId: number) {
	if (groups.delete(groupId)) save();
}

function restore() {
	restored ??= chrome.storage.local.get(STORAGE_KEY).then((stored) => {
		for (const id of (stored[STORAGE_KEY] ?? []) as number[]) groups.add(id);
	});
	return restored;
}

function save() {
	void chrome.storage.local.set({ [STORAGE_KEY]: Array.from(groups) }).catch(() => undefined);
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
	void restore().then(async () => {
		if ((await collapseMode()) === "off") return;
		const tab = await chrome.tabs.get(tabId).catch(() => undefined);
		for (const groupId of groups) {
			if (tab?.groupId === groupId) continue;
			const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
			if (!group) forget(groupId);
			else if (group.windowId === windowId && !group.collapsed && !(await needed(groupId)))
				await chrome.tabGroups.update(groupId, { collapsed: true }).catch(() => undefined);
		}
	});
});
chrome.tabGroups.onRemoved.addListener((group) => forget(group.id));
chrome.runtime.onStartup.addListener(() => {
	groups.clear();
	void chrome.storage.local.remove(STORAGE_KEY);
});
chrome.tabs.onCreated.addListener((tab) => {
	if (groups.size && tab.windowId !== undefined) scheduleKeepFirst(tab.windowId);
});
chrome.tabs.onAttached.addListener((_tabId, info) => {
	if (groups.size) scheduleKeepFirst(info.newWindowId);
});
void restore();

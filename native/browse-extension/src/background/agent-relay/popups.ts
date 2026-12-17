// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/popups.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import type { JsonObject } from "../../agent-relay/protocol";
import { MUTE_TABS_KEY, muteTabs } from "../../shared/protocol";
import { AgentWindow } from "./window";
import { TabCleanup } from "../tab-cleanup";
import { text, type AgentRelayLog } from "./wire";

export function installPopupAdoption(deps: {
	readonly log: AgentRelayLog;
	readonly relayTabs: Set<number>;
	readonly send: (message: JsonObject) => void;
	readonly countShared: (groupId: number) => Promise<void>;
}) {
	const activeTabs = new Map<number, { current: number; previous?: number }>();
	chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
		const entry = activeTabs.get(windowId);
		if (entry?.current !== tabId)
			activeTabs.set(windowId, { current: tabId, ...(entry ? { previous: entry.current } : {}) });
	});
	chrome.windows.onRemoved.addListener((windowId) => activeTabs.delete(windowId));
	const focus: { current?: number; previous?: number; at: number } = { at: 0 };
	chrome.windows.onFocusChanged.addListener((windowId) => {
		if (windowId === chrome.windows.WINDOW_ID_NONE || windowId === focus.current) return;
		focus.previous = focus.current;
		focus.current = windowId;
		focus.at = Date.now();
	});
	void chrome.tabs.query({ active: true }).then((tabs) => {
		for (const tab of tabs)
			if (tab.id !== undefined && !activeTabs.has(tab.windowId))
				activeTabs.set(tab.windowId, { current: tab.id });
	});
	const adoptOpened = async (tabId: number, opener: number) => {
		if (!(await TabCleanup.isTracked(opener))) return;
		const tab = await chrome.tabs.get(tabId).catch(() => undefined);
		if (!tab) return;
		const muted = muteTabs((await chrome.storage.local.get(MUTE_TABS_KEY))[MUTE_TABS_KEY]) === "on";
		void chrome.tabs
			.update(tabId, { autoDiscardable: false, ...(muted ? { muted: true } : {}) })
			.catch(() => undefined);
		const [agentWindow, openerWindow] = await Promise.all([
			AgentWindow.id(),
			chrome.tabs.get(opener).then(
				(openerTab) => openerTab.windowId,
				() => undefined,
			),
		]);
		const window = await chrome.windows.get(tab.windowId).catch(() => undefined);
		const separate = agentWindow !== undefined && openerWindow === agentWindow;
		deps.log.add("tab.opened", {
			tabId,
			opener,
			window: window?.type,
			agentWindow: tab.windowId === agentWindow,
			separate,
		});
		const justFocused = focus.current !== agentWindow || Date.now() - focus.at < 2_000;
		if (window?.focused && tab.windowId === agentWindow && justFocused) {
			await chrome.windows.update(tab.windowId, { focused: false }).catch(() => undefined);
		}
		if (window && tab.windowId !== agentWindow) {
			if (window.type === "normal") {
				const entry = activeTabs.get(tab.windowId);
				const previous = entry?.current === tabId ? entry.previous : entry?.current;
				if (separate)
					await chrome.tabs
						.move(tabId, { windowId: agentWindow, index: -1 })
						.catch(() => undefined);
				if (tab.active && previous !== undefined && previous !== tabId)
					await chrome.tabs.update(previous, { active: true }).catch(() => undefined);
			} else if (window.focused) {
				await chrome.windows.update(tab.windowId, { focused: false }).catch(() => undefined);
			}
		}
		const [current, openerTab] = await Promise.all([
			chrome.tabs.get(tabId).catch(() => undefined),
			chrome.tabs.get(opener).catch(() => undefined),
		]);
		if (
			current &&
			openerTab &&
			openerTab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE &&
			openerTab.windowId === current.windowId &&
			current.groupId !== openerTab.groupId
		)
			await chrome.tabs.group({ tabIds: [tabId], groupId: openerTab.groupId }).then(
				() => deps.countShared(openerTab.groupId),
				() => undefined,
			);
		TabCleanup.track(tabId);
	};

	chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
		void adoptOpened(tabId, sourceTabId)
			.catch((error: unknown) => deps.log.add("tab.opened.error", { error: text(error) }))
			.finally(async () => {
				if (!deps.relayTabs.has(sourceTabId)) return;
				deps.send({ method: "tabs.opened", params: { tabId, openerTabId: sourceTabId } });
			});
	});
}

// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/grouping.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { isJsonObject } from "../../agent-relay/protocol";
import { AgentGroups } from "./groups";
import { serialQueue } from "../serial";
import { TabCleanup } from "../tab-cleanup";
import {
	autoNamed,
	GROUP_COLOR,
	groupTitle,
	ownedGroup,
	SESSION_GROUPS_KEY,
	sharedGroup,
	sharedTitle,
	type AgentRelayLog,
} from "./wire";

export function createRelayGrouping(deps: {
	readonly log: AgentRelayLog;
	readonly relayTabs: Set<number>;
	readonly currentSocket: () => WebSocket | undefined;
	readonly isReloading: () => boolean;
}) {
	const sessionGroups = new Map<string, number>();
	let sessionGroupsRestored: Promise<void> | undefined;
	let recount: ReturnType<typeof setTimeout> | undefined;

	const restoreSessionGroups = () =>
		(sessionGroupsRestored ??= chrome.storage.local
			.get(SESSION_GROUPS_KEY)
			.then((stored) => {
				const saved = stored[SESSION_GROUPS_KEY];
				if (!isJsonObject(saved)) return;
				for (const [key, groupId] of Object.entries(saved))
					if (typeof groupId === "number" && !sessionGroups.has(key))
						sessionGroups.set(key, groupId);
			})
			.catch(() => undefined));

	const setSessionGroup = (key: string, groupId: number) => {
		if (sessionGroups.get(key) === groupId) return;
		sessionGroups.set(key, groupId);
		void chrome.storage.local
			.set({ [SESSION_GROUPS_KEY]: Object.fromEntries(sessionGroups) })
			.catch(() => undefined);
	};

	const serially = serialQueue();

	const undoGroup = (tabId: number) =>
		TabCleanup.relayUngroup(tabId, () => chrome.tabs.ungroup(tabId).catch(() => undefined));

	const countShared = async (groupId: number) => {
		const item = await chrome.tabGroups.get(groupId).catch(() => undefined);
		if (!item || !sharedGroup(item.title)) return;
		const count = (await chrome.tabs.query({ groupId }).catch(() => [])).length;
		if (count && item.title !== sharedTitle(count))
			await chrome.tabGroups.update(groupId, { title: sharedTitle(count) }).catch(() => undefined);
	};

	const recountShared = () => {
		clearTimeout(recount);
		recount = setTimeout(() => {
			void chrome.tabGroups
				.query({})
				.then(async (groups) => {
					for (const item of groups) if (sharedGroup(item.title)) await countShared(item.id);
				})
				.catch(() => undefined);
		}, 100);
	};

	const groupShared = async (tabId: number, current: WebSocket) => {
		const tab = await chrome.tabs.get(tabId);
		const target = (await chrome.tabGroups.query({ windowId: tab.windowId })).find(
			(item) => item.windowId === tab.windowId && sharedGroup(item.title),
		);
		let groupId = target?.id;
		if (groupId !== undefined) {
			if (tab.groupId !== groupId) await chrome.tabs.group({ tabIds: [tabId], groupId });
		} else {
			if (deps.currentSocket() !== current)
				throw new Error("The relay reconnected while grouping the tab");
			groupId = await chrome.tabs.group({
				tabIds: [tabId],
				createProperties: { windowId: tab.windowId },
			});
			if (deps.currentSocket() !== current) {
				await undoGroup(tabId);
				throw new Error("The relay reconnected while grouping the tab");
			}
			await chrome.tabGroups.update(groupId, { title: sharedTitle(1), color: GROUP_COLOR });
		}
		await countShared(groupId);
		await AgentGroups.adopt(groupId);
		return groupId;
	};

	const group = async (tabId: number, sessionId: string | undefined, current: WebSocket) => {
		const tab = await chrome.tabs.get(tabId);
		if ((await chrome.windows.get(tab.windowId)).type === "popup")
			return chrome.tabGroups.TAB_GROUP_ID_NONE;
		const mode = await AgentGroups.mode();
		const existing =
			tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE
				? undefined
				: await chrome.tabGroups.get(tab.groupId).catch(() => undefined);
		if (
			existing &&
			ownedGroup(existing.title) &&
			(mode === "none" || sharedGroup(existing.title) !== (mode === "shared"))
		) {
			await AgentGroups.adopt(existing.id);
			return existing.id;
		}
		if (mode === "none") return chrome.tabGroups.TAB_GROUP_ID_NONE;
		if (mode === "shared") return serially(() => groupShared(tabId, current));
		const title = groupTitle(sessionId, tab.url);
		const key = sessionId ?? "";
		await restoreSessionGroups();
		const known = sessionGroups.get(key);
		let target =
			known === undefined ? undefined : await chrome.tabGroups.get(known).catch(() => undefined);
		if (
			(!target || target.windowId !== tab.windowId) &&
			existing &&
			ownedGroup(existing.title) &&
			!sharedGroup(existing.title)
		) {
			target = existing;
			setSessionGroup(key, existing.id);
		}
		if (target && target.windowId === tab.windowId && ownedGroup(target.title)) {
			if (tab.groupId !== target.id)
				await chrome.tabs.group({ tabIds: [tabId], groupId: target.id });
			if (target.title !== title)
				await chrome.tabGroups.update(target.id, { title, color: GROUP_COLOR });
			await AgentGroups.adopt(target.id);
			return target.id;
		}
		if (deps.currentSocket() !== current)
			throw new Error("The relay reconnected while grouping the tab");
		const groupId = await chrome.tabs.group({
			tabIds: [tabId],
			createProperties: { windowId: tab.windowId },
		});
		if (deps.currentSocket() !== current) {
			await undoGroup(tabId);
			throw new Error("The relay reconnected while grouping the tab");
		}
		await chrome.tabGroups.update(groupId, { title, color: GROUP_COLOR });
		setSessionGroup(key, groupId);
		await AgentGroups.adopt(groupId);
		return groupId;
	};

	const renameForPage = async (tabId: number, url: string | undefined) => {
		const tab = await chrome.tabs.get(tabId).catch(() => undefined);
		if (!tab || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) return;
		await restoreSessionGroups();
		const sessionId = Array.from(sessionGroups).find(([, id]) => id === tab.groupId)?.[0];
		if (sessionId === undefined || !autoNamed(sessionId)) return;
		const current = await chrome.tabGroups.get(tab.groupId).catch(() => undefined);
		const title = groupTitle(sessionId, url);
		if (current && ownedGroup(current.title) && current.title !== title)
			await chrome.tabGroups.update(current.id, { title }).catch(() => undefined);
	};

	const ungroup = async (
		tabId: number,
		options: { finished?: boolean; released?: boolean } = {},
	) => {
		const tab = await chrome.tabs.get(tabId).catch(() => undefined);
		if (!tab) return;
		if (options.released) TabCleanup.forget(tabId);
		const grouped = tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE;
		if (!grouped && !options.finished && !options.released) return;
		const current = grouped
			? await chrome.tabGroups.get(tab.groupId).catch(() => undefined)
			: undefined;
		if (grouped && !ownedGroup(current?.title)) return;
		if (!options.released && !deps.isReloading() && (await TabCleanup.isTracked(tabId))) {
			deps.log.add("tab.closed", { tabId, reason: "agent finished with it" });
			await TabCleanup.closeAgentTab(tabId).catch(() => undefined);
			return;
		}
		if (grouped) await undoGroup(tabId);
	};

	const ungroupStale = async () => {
		const groups = (await chrome.tabGroups.query({})).filter((item) => ownedGroup(item.title));
		for (const item of groups)
			for (const tab of await chrome.tabs.query({ groupId: item.id }))
				if (
					tab.id !== undefined &&
					!deps.relayTabs.has(tab.id) &&
					!(await TabCleanup.isTracked(tab.id))
				)
					await chrome.tabs.ungroup(tab.id).catch(() => undefined);
	};

	const onGroupRemoved = (removed: chrome.tabGroups.TabGroup) => {
		void restoreSessionGroups().then(() => {
			const keys = Array.from(sessionGroups)
				.filter(([, groupId]) => groupId === removed.id)
				.map(([key]) => key);
			if (!keys.length) return;
			keys.forEach((key) => sessionGroups.delete(key));
			void chrome.storage.local
				.set({ [SESSION_GROUPS_KEY]: Object.fromEntries(sessionGroups) })
				.catch(() => undefined);
		});
	};

	const onBrowserStartup = () => {
		sessionGroups.clear();
		void chrome.storage.local.remove(SESSION_GROUPS_KEY);
	};

	return {
		group,
		countShared,
		recountShared,
		renameForPage,
		ungroup,
		ungroupStale,
		onGroupRemoved,
		onBrowserStartup,
	};
}

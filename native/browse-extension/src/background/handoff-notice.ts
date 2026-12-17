// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/handoff-notice.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as HandoffNotice from "./handoff-notice";

import type { PageStatus } from "../agent-relay/protocol";
import { HANDOFF_NOTIFICATIONS_KEY, handoffNotifications } from "../shared/protocol";

const PREFIX = "opencode-browser-handoff:";
const shown = new Map<number, string>();
const unnotified = new Set<number>();

export function forPage(tabId: number, page: PageStatus): PageStatus {
	if (page.state !== "waiting" || !page.recording) return page;
	if (unnotified.has(tabId)) {
		const { recording: _recording, ...card } = page;
		return card;
	}
	return {
		state: "attached",
		owner: page.owner,
		...(page.sessionId ? { sessionId: page.sessionId } : {}),
		...(page.readOnly ? { readOnly: true } : {}),
		recording: true,
	};
}

export async function sync(
	tabId: number,
	page: PageStatus | undefined,
	sessionName: (sessionId?: string) => string,
) {
	const handoffId = page?.state === "waiting" ? page.handoffId : undefined;
	if (!handoffId || (!page?.recording && (await mode()) !== "always")) return clear(tabId);
	if (shown.get(tabId) === handoffId) return;
	shown.set(tabId, handoffId);
	unnotified.delete(tabId);
	const level = await chrome.notifications.getPermissionLevel().catch(() => "denied" as const);
	if (level !== "granted") {
		unnotified.add(tabId);
		return;
	}
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	const origin = originOf(tab?.url);
	await chrome.notifications
		.create(PREFIX + tabId, {
			type: "basic",
			iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
			title: "Hudson needs you",
			message: `${sessionName(page?.sessionId)} needs you on ${origin}`,
			...(page?.message ? { contextMessage: page.message } : {}),
			requireInteraction: true,
			priority: 2,
		})
		.catch(() => unnotified.add(tabId));
}

async function mode() {
	return handoffNotifications(
		(await chrome.storage.local.get(HANDOFF_NOTIFICATIONS_KEY))[HANDOFF_NOTIFICATIONS_KEY],
	);
}

export async function clear(tabId: number) {
	unnotified.delete(tabId);
	if (!shown.delete(tabId)) return;
	await chrome.notifications.clear(PREFIX + tabId).catch(() => undefined);
}

function originOf(url: string | undefined) {
	if (!url) return "a page";
	try {
		const parsed = new URL(url);
		return parsed.origin !== "null" ? parsed.host || parsed.origin : url;
	} catch {
		return "a page";
	}
}

chrome.notifications?.onClicked.addListener((id) => {
	if (!id.startsWith(PREFIX)) return;
	const tabId = Number(id.slice(PREFIX.length));
	void chrome.notifications.clear(id).catch(() => undefined);
	void chrome.tabs.update(tabId, { active: true }).then(
		(tab) =>
			tab?.windowId === undefined
				? undefined
				: chrome.windows.update(tab.windowId, { focused: true }),
		() => undefined,
	);
});

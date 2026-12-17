// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/toolbar-notice.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as ToolbarNotice from "./toolbar-notice";

const PREFIX = "opencode-browser-toolbar:";
const CLICK_TTL_MS = 15_000;
const clicked = new Map<number, ReturnType<typeof setTimeout>>();

type Blocked = "file" | "page";
const MESSAGES: Record<Blocked, string> = {
	file: "Hudson Browse can't use this file. Turn on “Allow access to file URLs” for Hudson Browse on its details page in chrome://extensions, then click the toolbar button again.",
	page: "Hudson Browse can't use this page. Browsers don't let extensions control their own pages or the extension store.",
};

const INTERNAL =
	/^(?:chrome|chrome-untrusted|chrome-extension|chrome-search|devtools|edge|brave|opera|vivaldi):/i;
const STORE =
	/^https:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)(?:[/?#]|$)/i;
const OWN = chrome.runtime.getURL("");

export async function unavailable(tabId: number): Promise<Blocked | undefined> {
	const blocked = await classify(await tabUrl(tabId));
	if (!blocked) return undefined;
	await show(tabId, MESSAGES[blocked]);
	return blocked;
}

async function classify(url: string | undefined): Promise<Blocked | undefined> {
	if (!url || url.startsWith(OWN)) return undefined;
	if (url.startsWith("file://")) {
		const allowed = await Promise.resolve()
			.then(() => chrome.extension?.isAllowedFileSchemeAccess?.())
			.catch(() => true);
		return allowed === false ? "file" : undefined;
	}
	return INTERNAL.test(url) || STORE.test(url) ? "page" : undefined;
}

async function tabUrl(tabId: number) {
	const tab = await chrome.tabs.get(tabId).catch(() => undefined);
	return tab?.pendingUrl ?? tab?.url;
}

export function expect(tabId: number) {
	const previous = clicked.get(tabId);
	if (previous !== undefined) clearTimeout(previous);
	clicked.set(
		tabId,
		setTimeout(() => clicked.delete(tabId), CLICK_TTL_MS),
	);
}

export function take(tabId: number) {
	const timer = clicked.get(tabId);
	if (timer === undefined) return false;
	clearTimeout(timer);
	clicked.delete(tabId);
	return true;
}

export async function failed(tabId: number, error: unknown) {
	const blocked = await classify(await tabUrl(tabId));
	if (blocked) return show(tabId, MESSAGES[blocked]);
	const text = error instanceof Error ? error.message : String(error);
	if (/another debugger/i.test(text))
		return show(
			tabId,
			"Hudson Browse couldn't use this tab: another debugger (DevTools or another extension) is attached to it. Close that, then click the toolbar button again.",
		);
	const reason = text.replace(/^Could not attach to this tab:\s*/i, "").trim();
	await show(
		tabId,
		`Hudson Browse couldn't use this tab: ${/[.!?]$/.test(reason) ? reason : `${reason}.`}`,
	);
}

export async function clear(tabId: number) {
	const timer = clicked.get(tabId);
	if (timer !== undefined) {
		clearTimeout(timer);
		clicked.delete(tabId);
	}
	await chrome.notifications.clear(PREFIX + tabId).catch(() => undefined);
}

async function show(tabId: number, message: string) {
	const level = await chrome.notifications.getPermissionLevel().catch(() => "denied" as const);
	if (level !== "granted") return;
	await chrome.notifications
		.create(PREFIX + tabId, {
			type: "basic",
			iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
			title: "Hudson Browse",
			message,
			requireInteraction: true,
			priority: 2,
		})
		.catch(() => undefined);
}

chrome.notifications?.onClicked.addListener((id) => {
	if (id.startsWith(PREFIX)) void chrome.notifications.clear(id).catch(() => undefined);
});

// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/debugging-bar-notice.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as DebuggingBarNotice from "./debugging-bar-notice";

const ID = "opencode-browser-debugging-bar";
const BURST_MS = 5_000;
let shownAt: number | undefined;
let creating: Promise<void> | undefined;

export function canceled(): Promise<void> {
	if (creating !== undefined) return creating;
	if (shownAt !== undefined) {
		const elapsed = Date.now() - shownAt;
		if (elapsed >= 0 && elapsed < BURST_MS) return Promise.resolve();
	}
	const attempt = show().catch(() => undefined);
	creating = attempt;
	const done = () => {
		if (creating === attempt) creating = undefined;
	};
	void attempt.then(done, done);
	return attempt;
}

async function show() {
	const notifications = chrome.notifications;
	if (!notifications) return;
	if ((await notifications.getPermissionLevel()) !== "granted") return;
	await notifications.create(ID, {
		type: "basic",
		iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
		title: "Hudson stopped using your tabs",
		message:
			"The debugging bar's button disconnects Hudson Browse from every tab. Click the Hudson Browse button on a tab to lend it to Hudson again.",
		requireInteraction: true,
		priority: 2,
	});
	shownAt = Date.now();
}

chrome.notifications?.onClicked.addListener((id) => {
	if (id === ID) void chrome.notifications.clear(id).catch(() => undefined);
});

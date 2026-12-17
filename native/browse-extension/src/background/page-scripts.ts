// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/page-scripts.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as PageScripts from "./page-scripts";

import { DebuggerHub } from "./debugger-hub";

const FILE = "content.js";

async function inject(tabId: number) {
	await chrome.scripting
		.executeScript({ target: { tabId }, files: [FILE], injectImmediately: true })
		.catch(() => undefined);
}

export async function send(tabId: number, message: object) {
	try {
		return await chrome.tabs.sendMessage(tabId, message);
	} catch {
		await inject(tabId);
		return await chrome.tabs.sendMessage(tabId, message).catch(() => undefined);
	}
}

let busy: (tabId: number) => boolean = () => false;

export function keepWhileBusy(check: (tabId: number) => boolean) {
	busy = check;
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
	if (change.status !== "loading" && change.status !== "complete") return;
	if (DebuggerHub.attachedTabs().includes(tabId) || busy(tabId)) void inject(tabId);
});

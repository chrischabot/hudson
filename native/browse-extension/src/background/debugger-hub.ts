// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/debugger-hub.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as DebuggerHub from "./debugger-hub";

import { serialQueue } from "./serial";

const attached = new Set<number>();
const pending = new Map<number, Promise<void>>();
const RELAY_KEY = "agentRelayAttached";

export async function attach(tabId: number) {
	if (attached.has(tabId)) return;
	const inflight = pending.get(tabId);
	if (inflight) return inflight;
	const attaching = chrome.debugger
		.attach({ tabId }, "1.3")
		.catch(async (error: unknown) => {
			if (!/already attached/i.test(message(error)) || !(await ownedByUs(tabId)))
				throw new Error(
					/already attached/i.test(message(error))
						? "Another debugger (DevTools or another extension) is attached to this tab. Ask the user to close it, then retry."
						: `Could not attach to this tab: ${message(error)}`,
				);
		})
		.then(() => {
			attached.add(tabId);
		})
		.finally(() => pending.delete(tabId));
	pending.set(tabId, attaching);
	await attaching;
	void persist();
}

export async function detach(tabId: number) {
	attached.delete(tabId);
	void persist();
	await chrome.debugger.detach({ tabId }).catch(() => undefined);
}

export function attachedTabs() {
	return Array.from(attached);
}

export async function restore() {
	const stored = ((await chrome.storage.local.get(RELAY_KEY))[RELAY_KEY] ?? []) as unknown[];
	await Promise.all(
		stored.map(async (item) => {
			const { tabId, url } =
				typeof item === "number"
					? { tabId: item, url: undefined }
					: (item as { tabId: number; url?: string });
			const tab = await chrome.tabs.get(tabId).catch(() => undefined);
			if (!tab) return;
			if (await ownedByUs(tabId)) {
				await chrome.debugger.detach({ tabId }).catch(() => undefined);
				await attach(tabId).catch(() => undefined);
				return;
			}
			if (!url || tab.url !== url) return;
			await attach(tabId).catch(() => undefined);
		}),
	);
	void persist();
}

chrome.debugger.onDetach.addListener((source) => {
	if (source.tabId === undefined) return;
	attached.delete(source.tabId);
	void persist();
});

let frozen = false;

export function freeze() {
	frozen = true;
}

const persistQueue = serialQueue();

function persist() {
	return persistQueue(async () => {
		if (frozen) return;
		const tabs = await Promise.all(
			attachedTabs().map(async (tabId) => ({
				tabId,
				url: (await chrome.tabs.get(tabId).catch(() => undefined))?.url,
			})),
		);
		if (!frozen) await chrome.storage.local.set({ [RELAY_KEY]: tabs });
	}).catch(() => undefined);
}

chrome.runtime.onStartup.addListener(() => void chrome.storage.local.remove(RELAY_KEY));
chrome.tabs.onUpdated.addListener((tabId, change) => {
	if (change.url && attached.has(tabId)) void persist();
});

async function ownedByUs(tabId: number) {
	return chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo").then(
		() => true,
		() => false,
	);
}

function message(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

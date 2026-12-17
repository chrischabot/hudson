// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/debugger.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { isJsonObject, type JsonObject } from "../../agent-relay/protocol";
import { DebuggerHub } from "../debugger-hub";
import {
	DETACHED_COMMAND,
	FOREIGN_FRAME,
	NAVIGATE_DETACHED,
	number,
	sleep,
	string,
	text,
	type AgentRelayLog,
} from "./wire";

function aboutBlankNavigation(url: string): string {
	try {
		const parsed = new URL(url);
		if (
			parsed.protocol === "about:" &&
			parsed.pathname.toLowerCase() === "blank" &&
			parsed.search === "" &&
			url.includes("#")
		)
			return "about:blank";
	} catch {}
	return url;
}

export function createRelayDebugger(deps: {
	readonly log: AgentRelayLog;
	readonly relayTabs: Set<number>;
	readonly notify: () => void;
	readonly forget: (tabId: number) => void;
	readonly send: (message: JsonObject) => void;
}) {
	const reattach = (tabId: number) =>
		DebuggerHub.attach(tabId).then(
			() => {
				void chrome.debugger
					.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true })
					.catch(() => undefined);
				if (!deps.relayTabs.has(tabId)) {
					deps.relayTabs.add(tabId);
					deps.notify();
				}
				return true;
			},
			(error: unknown) => {
				deps.log.add("reattach.error", { tabId, error: text(error) });
				return false;
			},
		);

	const evictForeignFrames = async (tabId: number) => {
		const result: unknown = await chrome.tabs
			.sendMessage(tabId, { action: "evict-extension-frames" })
			.catch(() => undefined);
		const removed = isJsonObject(result) && typeof result.removed === "number" ? result.removed : 0;
		if (removed) deps.log.add("evict", { tabId, removed });
	};

	const navigateDetached = async (tabId: number, error: unknown): Promise<never> => {
		if (!(await chrome.tabs.get(tabId).catch(() => undefined))) throw error;
		const reattached = await reattach(tabId);
		const tab = await chrome.tabs.get(tabId).catch(() => undefined);
		if (!tab) throw error;
		deps.log.add("cdp.navigateDetached", { tabId, reattached, status: tab.status ?? "" });
		throw new Error(`${NAVIGATE_DETACHED}${tab.pendingUrl ?? tab.url ?? ""}`);
	};

	const sendCommand = async (params: JsonObject | undefined): Promise<JsonObject> => {
		const tabId = number(params, "tabId");
		const method = string(params, "method");
		const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
		const cdpParams = isJsonObject(params?.params) ? params.params : undefined;
		const navigateUrl =
			method === "Page.navigate" && typeof cdpParams?.url === "string"
				? aboutBlankNavigation(cdpParams.url)
				: undefined;
		const sendParams =
			navigateUrl !== undefined && navigateUrl !== cdpParams?.url
				? { ...cdpParams, url: navigateUrl }
				: cdpParams;
		const debuggee = sessionId ? { tabId, sessionId } : { tabId };
		const call = async () => {
			const result = await chrome.debugger.sendCommand(debuggee, method, sendParams);
			return isJsonObject(result) ? result : {};
		};
		try {
			return await call();
		} catch (error) {
			if (
				sessionId === undefined &&
				navigateUrl !== undefined &&
				DETACHED_COMMAND.test(text(error))
			)
				return navigateDetached(tabId, error);
			if (!FOREIGN_FRAME.test(text(error))) throw error;
			for (let attempt = 0; attempt < 2; attempt++) {
				deps.log.add("cdp.recover", { tabId, cdp: method, attempt, error: text(error) });
				await evictForeignFrames(tabId);
				await sleep(45);
				if (sessionId === undefined) await reattach(tabId);
				try {
					return await call();
				} catch (retryError) {
					if (!FOREIGN_FRAME.test(text(retryError))) throw retryError;
				}
			}
			if (sessionId === undefined && method === "Page.navigate" && navigateUrl !== undefined) {
				deps.log.add("cdp.navigateFallback", { tabId });
				await chrome.tabs.update(tabId, { url: navigateUrl });
				return { frameId: String(tabId) };
			}
			throw error;
		}
	};

	const recover = async (tabId: number, reason: string) => {
		const tab = await chrome.tabs.get(tabId).catch(() => undefined);
		let kept = false;
		if (tab) {
			await evictForeignFrames(tabId);
			await sleep(45);
			kept = await reattach(tabId);
		}
		if (!kept) deps.forget(tabId);
		deps.log.add("debugger.recovered", { tabId, ok: kept });
		deps.send({
			method: "debugger.detached",
			params: { tabId, reason, ...(kept ? { reattached: true } : {}) },
		});
	};

	return { sendCommand, reattach, evictForeignFrames, recover };
}

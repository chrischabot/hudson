// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/user-settings.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export * as UserSettings from "./user-settings";
import type { JsonObject } from "../agent-relay/protocol";
import {
	AGENT_GROUPING_KEY,
	AGENT_GROUP_COLLAPSE_KEY,
	AGENT_WINDOW_KEY,
	HANDOFF_NOTIFICATIONS_KEY,
	HUMAN_INPUT_KEY,
	IDLE_MINUTES_KEY,
	MUTE_TABS_KEY,
	agentGroupCollapse,
	agentGrouping,
	agentWindowPlacement,
	handoffNotifications,
	humanInput,
	idleMinutesSetting,
	muteTabs,
} from "../shared/protocol";

const keys = {
	window: AGENT_WINDOW_KEY,
	grouping: AGENT_GROUPING_KEY,
	groupCollapse: AGENT_GROUP_COLLAPSE_KEY,
	idleMinutes: IDLE_MINUTES_KEY,
	humanInput: HUMAN_INPUT_KEY,
	muteTabs: MUTE_TABS_KEY,
	handoffNotifications: HANDOFF_NOTIFICATIONS_KEY,
} as const;
type Key = keyof typeof keys;

const values: Record<Key, readonly (string | number)[]> = {
	window: ["current", "separate"],
	grouping: ["session", "shared", "none"],
	groupCollapse: ["auto", "off"],
	idleMinutes: [10, 30, 60, 0],
	humanInput: ["on", "off"],
	muteTabs: ["on", "off"],
	handoffNotifications: ["recording", "always"],
};

export async function read(): Promise<JsonObject> {
	const stored = await chrome.storage.local.get(Object.values(keys));
	return {
		settings: {
			window: agentWindowPlacement(stored[AGENT_WINDOW_KEY]),
			grouping: agentGrouping(stored[AGENT_GROUPING_KEY]),
			groupCollapse: agentGroupCollapse(stored[AGENT_GROUP_COLLAPSE_KEY]),
			idleMinutes: idleMinutesSetting(stored[IDLE_MINUTES_KEY]),
			humanInput: humanInput(stored[HUMAN_INPUT_KEY]),
			muteTabs: muteTabs(stored[MUTE_TABS_KEY]),
			handoffNotifications: handoffNotifications(stored[HANDOFF_NOTIFICATIONS_KEY]),
		},
	};
}

export async function write(changes: JsonObject | undefined): Promise<JsonObject> {
	const items: Record<string, string | number> = {};
	for (const [key, value] of Object.entries(changes ?? {})) {
		if (!(key in keys)) throw new Error(`Unknown setting: ${key}`);
		if (
			(typeof value !== "string" && typeof value !== "number") ||
			!values[key as Key].includes(value)
		)
			throw new Error(`Invalid value for ${key}: ${JSON.stringify(value)}`);
		items[keys[key as Key]] = value;
	}
	if (Object.keys(items).length) await chrome.storage.local.set(items);
	return read();
}

// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/agent-relay/protocol.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export const defaultRelayPort = 19988;

export const relayFallbackPorts = [19990, 19991, 19992, 19993, 19994, 19995, 19996, 19997] as const;

export const relayPorts: readonly number[] = [defaultRelayPort, ...relayFallbackPorts];

export const relayPortHint = (value: unknown): number | undefined =>
	typeof value === "number" && relayPorts.includes(value) ? value : undefined;

export const extensionReconnectAlarmPeriodMs = 30_000;

export type PageStatus = {
	readonly state: "attached" | "running" | "waiting";
	readonly owner: "session" | "user";
	readonly sessionId?: string;
	readonly readOnly?: boolean;
	readonly message?: string;
	readonly handoffId?: string;
	readonly recording?: boolean;
};

const commandMethods = [
	"ping",
	"debugger.attach",
	"debugger.detach",
	"debugger.sendCommand",
	"tabs.create",
	"tabs.remove",
	"tabs.keepOpen",
	"tabs.windows",
	"tabs.group",
	"tabs.ungroup",
	"action.setAttached",
	"action.setBadge",
	"pageStatus.set",
	"pageStatus.clear",
	"runtime.reload",
	"tabs.cleanup",
	"update.notice",
	"relay.settings",
	"settings.get",
	"settings.set",
] as const;

export type ExtensionCommand = {
	readonly id: number;
	readonly method: (typeof commandMethods)[number];
	readonly params?: JsonObject;
};

export function parseExtensionCommand(input: string | unknown): ExtensionCommand {
	const parsed: unknown = typeof input === "string" ? JSON.parse(input) : input;
	if (
		!isJsonObject(parsed) ||
		typeof parsed.id !== "number" ||
		!Number.isFinite(parsed.id) ||
		typeof parsed.method !== "string" ||
		!(commandMethods as readonly string[]).includes(parsed.method) ||
		(parsed.params !== undefined && !isJsonObject(parsed.params))
	)
		throw new Error("Invalid extension command");
	return parsed as ExtensionCommand;
}

export function isJsonObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function pageStatusFromJson(value: unknown): PageStatus | undefined {
	if (!isJsonObject(value)) return undefined;
	const state = value.state;
	const owner = value.owner;
	if (
		(state !== "attached" && state !== "running" && state !== "waiting") ||
		(owner !== "session" && owner !== "user")
	)
		return undefined;
	const message = value.message;
	const handoffId = value.handoffId;
	if (state === "waiting" && (typeof message !== "string" || typeof handoffId !== "string"))
		return undefined;
	return {
		state,
		owner,
		...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
		...(value.readOnly === true ? { readOnly: true } : {}),
		...(typeof message === "string" ? { message } : {}),
		...(typeof handoffId === "string" ? { handoffId } : {}),
		...(value.recording === true ? { recording: true } : {}),
	};
}

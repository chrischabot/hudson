// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/discovery.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import {
	defaultRelayPort,
	isJsonObject,
	relayPortHint,
	relayPorts,
} from "../../agent-relay/protocol";
import { probeRelayPort } from "../../agent-relay/probe";
import { RELAY_ADDRESS_KEY, relayAddress } from "../../shared/protocol";
import {
	DISCOVERED_KIND_KEY,
	DISCOVERED_PORT_KEY,
	PORT_KEY,
	PROVEN_PORT_KEY,
	TOKENS_KEY,
	type AgentRelayLog,
} from "./wire";

export type RelayTarget = {
	readonly scheme: "ws" | "wss";
	readonly host: string;
	readonly port: number;
	readonly automatic: boolean;
};

export function relayTarget(stored: Record<string, unknown>): RelayTarget {
	const address = relayAddress(stored[RELAY_ADDRESS_KEY]) ?? {
		scheme: "ws" as const,
		host: "127.0.0.1",
	};
	const override = Number(stored[PORT_KEY]) || undefined;
	if (address.port !== undefined || address.host !== "127.0.0.1" || override !== undefined)
		return {
			scheme: address.scheme,
			host: address.host,
			port: address.port ?? override ?? defaultRelayPort,
			automatic: false,
		};
	return {
		scheme: address.scheme,
		host: "127.0.0.1",
		port: relayPortHint(stored[DISCOVERED_PORT_KEY]) ?? defaultRelayPort,
		automatic: true,
	};
}

export const codePort = (value: unknown): number => relayPortHint(value) ?? defaultRelayPort;

export const PROBE_TIMEOUT_MS = 800;
export const SCAN_INTERVAL_MS = 30_000;

export async function scanRelayPorts(timeoutMs = PROBE_TIMEOUT_MS): Promise<number[]> {
	const answers = await Promise.all(
		relayPorts.map(async (port) =>
			(await probeRelayPort(port, timeoutMs)) === "absent" ? undefined : port,
		),
	);
	return answers.filter((port): port is number => port !== undefined);
}

export function chooseRelayPort(
	found: readonly number[],
	options: { readonly proven?: number; readonly tokenFor: (port: number) => boolean },
): number | undefined {
	if (found.length === 0) return undefined;
	if (options.proven !== undefined && found.includes(options.proven)) return options.proven;
	const token = found.find(options.tokenFor);
	if (token !== undefined) return token;
	return found.includes(defaultRelayPort) ? defaultRelayPort : found[0];
}

export function createRelayDiscovery(deps: {
	readonly log: AgentRelayLog;
	readonly current: () => { readonly port: number; readonly automatic: boolean };
	readonly reconnect: (reason: string) => void;
}) {
	let lastScan = 0;
	const unproven = new Set<number>();

	const scan = async (missed: () => void) => {
		const failed = deps.current().port;
		const stored = await chrome.storage.local.get([
			TOKENS_KEY,
			DISCOVERED_PORT_KEY,
			DISCOVERED_KIND_KEY,
			PROVEN_PORT_KEY,
		]);
		let proven = relayPortHint(stored[PROVEN_PORT_KEY]);
		if (
			failed !== proven &&
			stored[DISCOVERED_KIND_KEY] !== "hint" &&
			relayPortHint(stored[DISCOVERED_PORT_KEY]) === failed
		)
			await chrome.storage.local.remove([DISCOVERED_PORT_KEY, DISCOVERED_KIND_KEY]);
		const found = await scanRelayPorts();
		if (found.length === 0) return missed();
		if (failed === proven && found.some((port) => port !== failed)) {
			proven = undefined;
			await chrome.storage.local.remove(PROVEN_PORT_KEY);
		}
		let usable = found.filter((port) => !unproven.has(port));
		if (usable.length === 0) {
			unproven.clear();
			usable = [...found];
		}
		const tokens = isJsonObject(stored[TOKENS_KEY]) ? stored[TOKENS_KEY] : {};
		const next = chooseRelayPort(usable, {
			proven,
			tokenFor: (port) => typeof tokens[`127.0.0.1:${port}`] === "string",
		});
		if (next === undefined || next === failed) return missed();
		deps.log.add("relay.discovery", { found: found.join(","), port: next });
		await chrome.storage.local.set({ [DISCOVERED_PORT_KEY]: next, [DISCOVERED_KIND_KEY]: "scan" });
		deps.reconnect("discovery");
	};

	return {
		noteAuthenticated() {
			unproven.clear();
			lastScan = 0;
		},
		afterClose(
			closed: { readonly trusted: boolean; readonly deliberate: boolean; readonly code: number },
			missed: () => void,
		): boolean {
			if (!deps.current().automatic) return false;
			if (closed.deliberate) return false;
			if (!closed.trusted) unproven.add(deps.current().port);
			const now = Date.now();
			if (now - lastScan < SCAN_INTERVAL_MS) return false;
			lastScan = now;
			void scan(missed).catch(() => missed());
			return true;
		},
	};
}

// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/discovered.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { defaultRelayPort, relayPortHint } from "../../agent-relay/protocol";
import { DISCOVERED_KIND_KEY, DISCOVERED_PORT_KEY, PROVEN_PORT_KEY } from "./wire";

export type DiscoveredRelay = {
	readonly kind: "hint" | "scan";
	readonly port: number | undefined;
	readonly proven: number | undefined;
};

export const defaultDiscovered: DiscoveredRelay = {
	kind: "hint",
	port: undefined,
	proven: undefined,
};

export const discoveredKeys = [DISCOVERED_PORT_KEY, DISCOVERED_KIND_KEY, PROVEN_PORT_KEY] as const;

export function discoveredRelay(stored: Record<string, unknown>): DiscoveredRelay {
	return {
		kind: stored[DISCOVERED_KIND_KEY] === "hint" ? "hint" : "scan",
		port: relayPortHint(stored[DISCOVERED_PORT_KEY]),
		proven: relayPortHint(stored[PROVEN_PORT_KEY]),
	};
}

export const shownRelayPort = (
	automatic: boolean,
	discovered: DiscoveredRelay,
	port: number,
): number =>
	automatic && discovered.kind !== "hint" && discovered.proven !== port ? defaultRelayPort : port;

export const provenDiscovered = (
	discovered: DiscoveredRelay,
	authenticatedPort: number,
): DiscoveredRelay => ({ ...discovered, proven: authenticatedPort });

export const isDeliberateClose = (code: number, reason: string): boolean =>
	code === 1000 && (reason === "Pairing changed" || reason === "Checking the connection");

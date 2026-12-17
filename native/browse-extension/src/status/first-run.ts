// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/status/first-run.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import type { RelayProbe } from "../agent-relay/probe";
import type { AgentRelayState } from "../shared/protocol";

export type { RelayProbe } from "../agent-relay/probe";

export type FirstRunStep =
	| { kind: "checking" }
	| { kind: "finishing" }
	| { kind: "install" }
	| {
			kind: "pair";
			reason: "unpaired" | "refused" | "code-rejected";
			remote?: string;
			unpacked: boolean;
	  }
	| { kind: "waiting"; pairing: "token" | "code"; remote?: string }
	| { kind: "connecting"; pairing: boolean; remote?: string }
	| { kind: "connected"; tabs: number; remote?: string }
	| { kind: "update-cli" }
	| { kind: "update-extension"; unpacked: boolean }
	| { kind: "mismatch" }
	| { kind: "conflict" };

export function firstRunStep(state: AgentRelayState | undefined, probe: RelayProbe): FirstRunStep {
	if (!state) return { kind: "checking" };
	const remote = state.relay.remote ? state.relay.address : undefined;
	const unpacked = state.unpacked === true;
	switch (state.status) {
		case "connected":
			return { kind: "connected", tabs: state.tabs.length, ...(remote ? { remote } : {}) };
		case "incompatible":
			if (state.skew === "update-cli") return { kind: "update-cli" };
			if (state.skew === "update-extension") return { kind: "update-extension", unpacked };
			return { kind: "mismatch" };
		case "conflict":
			return { kind: "conflict" };
		case "untrusted":
			return {
				kind: "pair",
				reason: state.codeRejected ? "code-rejected" : "refused",
				unpacked,
				...(remote ? { remote } : {}),
			};
		case "connecting":
			return {
				kind: "connecting",
				pairing: state.pairing === "code",
				...(remote ? { remote } : {}),
			};
		case "offline":
			if (state.codeRejected)
				return { kind: "pair", reason: "code-rejected", unpacked, ...(remote ? { remote } : {}) };
			if (state.pairing === "none") return { kind: "install" };
			return { kind: "waiting", pairing: state.pairing, ...(remote ? { remote } : {}) };
		case "unpaired":
			if (state.codeRejected)
				return { kind: "pair", reason: "code-rejected", unpacked, ...(remote ? { remote } : {}) };
			if (remote) return { kind: "pair", reason: "unpaired", remote, unpacked };
			if (probe === "unknown") return { kind: "checking" };
			if (probe === "install-waiting") return { kind: "finishing" };
			return probe === "found"
				? { kind: "pair", reason: "unpaired", unpacked }
				: { kind: "install" };
	}
}

export const shouldProbe = (state: AgentRelayState | undefined) =>
	state?.status === "unpaired" && !state.relay.remote;

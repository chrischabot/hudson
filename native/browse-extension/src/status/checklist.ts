// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/status/checklist.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import type { AgentRelayState } from "../shared/protocol";

export type StepState = "done" | "active" | "upcoming";

export type Checklist = { agent: StepState; tryIt: StepState; finished: boolean };

export type ChecklistInput = {
	state: AgentRelayState | undefined;
	wasConnected: boolean;
	tried: boolean;
};

export function agentConnected(state: AgentRelayState | undefined, wasConnected: boolean) {
	if (!state) return false;
	if (state.status === "connected") return true;
	return (
		wasConnected &&
		state.pairing === "token" &&
		(state.status === "offline" || state.status === "connecting")
	);
}

export function checklist(input: ChecklistInput): Checklist {
	const agentDone = agentConnected(input.state, input.wasConnected);
	const tryDone = input.tried || (agentDone && (input.state?.tabs.length ?? 0) > 0);
	const agent: StepState = agentDone ? "done" : "active";
	const tryIt: StepState = tryDone ? "done" : agentDone ? "active" : "upcoming";
	return { agent, tryIt, finished: agent === "done" && tryIt === "done" };
}

export { TRY_PROMPT } from "./hudson";

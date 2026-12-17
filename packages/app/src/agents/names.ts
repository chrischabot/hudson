import type { AgentConnection } from "@hudson/protocol/agents";

export const HARNESSES: Readonly<Record<string, string>> = {
	native: "Hudson",
	codex: "Codex",
	claude: "Claude Code",
	antigravity: "Antigravity",
};

export const EFFORTS: Readonly<Record<string, string>> = {
	none: "None",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

export const accountName = (
	{ harness, hostName, label }: Pick<AgentConnection, "harness" | "hostName" | "label">,
	remote = false,
) => {
	const product = HARNESSES[harness] ?? harness;
	return [product, label === product ? "" : label, remote ? hostName : ""]
		.filter(Boolean)
		.join(" · ");
};

export const ACCOUNT_STATES: Readonly<Record<AgentConnection["state"], string>> = {
	ready: "",
	sign_in: "Needs you to sign in",
	limited: "At its limit for now",
	missing: "Not installed",
};

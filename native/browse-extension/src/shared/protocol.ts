// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/shared/protocol.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import type { PageStatus } from "../agent-relay/protocol";

export type AgentRelayStatus =
	| "offline"
	| "connecting"
	| "connected"
	| "conflict"
	| "incompatible"
	| "unpaired"
	| "untrusted";

export type PairingSource = "token" | "code" | "none";

export type AgentRelayState = {
	status: AgentRelayStatus;
	pairing: PairingSource;
	tabs: { tabId: number; status?: PageStatus }[];
	update?: AgentRelayUpdate;
	overrides?: RelayOverrides;
	autoUpdate?: RelayAutoUpdate;
	skew?: ProtocolSkew;
	codeRejected?: boolean;
	unpacked?: boolean;
	relay: { address: string; remote: boolean };
	browser?: { id: string; name: string };
};

export const BROWSER_NAME_KEY = "browserName";

export const RELAY_ADDRESS_KEY = "agentRelayAddress";
export type RelayAddress = { scheme: "ws" | "wss"; host: string; port?: number };
export function relayAddress(input: unknown): RelayAddress | undefined {
	if (input === undefined || input === null) return { scheme: "ws", host: "127.0.0.1" };
	if (typeof input !== "string") return undefined;
	const trimmed = input.trim();
	const schemeMatch = /^(wss?):\/\//i.exec(trimmed);
	const rawScheme = schemeMatch?.[1]?.toLowerCase();
	const explicitScheme: "ws" | "wss" | undefined =
		rawScheme === "ws" || rawScheme === "wss" ? rawScheme : undefined;
	const value = trimmed
		.replace(/^wss?:\/\//i, "")
		.replace(/\/(extension)?$/, "");
	if (value === "") {
		if (explicitScheme) return undefined;
		return { scheme: "ws", host: "127.0.0.1" };
	}
	try {
		const url = new URL(`ws://${value}`);
		if (
			url.username ||
			url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash ||
			!url.hostname
		)
			return undefined;
		const isLoopback =
			url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
		const host = isLoopback ? "127.0.0.1" : url.hostname;
		if (!isLoopback && explicitScheme === "ws") return undefined;
		const scheme: "ws" | "wss" = isLoopback ? (explicitScheme ?? "ws") : "wss";
		return url.port ? { scheme, host, port: Number(url.port) } : { scheme, host };
	} catch {
		return undefined;
	}
}

export type ProtocolSkew = "update-cli" | "update-extension";

export type AutoUpdateMode = "on" | "notify" | "off";
export const autoUpdateMode = (value: unknown): AutoUpdateMode | undefined =>
	value === "on" || value === "notify" || value === "off" ? value : undefined;
export type RelayInstall = "binary" | "npm" | "npx" | "checkout" | "other";
export type RelayInstallMethod =
	| "binary"
	| "npm"
	| "bun"
	| "pnpm"
	| "yarn"
	| "volta"
	| "npx"
	| "bunx"
	| "pnpm-dlx"
	| "yarn-dlx"
	| "checkout"
	| "other";
export const relayInstallMethods: readonly RelayInstallMethod[] = [
	"binary",
	"npm",
	"bun",
	"pnpm",
	"yarn",
	"volta",
	"npx",
	"bunx",
	"pnpm-dlx",
	"yarn-dlx",
	"checkout",
	"other",
];
export const selfUpdatingInstall = (
	update: Pick<RelayAutoUpdate, "install" | "method"> | undefined,
): boolean => update?.install === "npm" || update?.install === "binary";
export type RelayUpdateFailure = {
	message: string;
	at: string;
	version?: string;
	attempts?: number;
};
export type RelayAutoUpdate = {
	install: RelayInstall;
	method?: RelayInstallMethod;
	updateCommand?: string;
	cli?: string;
	mode: AutoUpdateMode;
	effective: AutoUpdateMode;
	overriddenBy?: string;
	version?: string;
	channel?: string;
	latest?: string;
	latestAt?: string;
	checkedAt?: string;
	pending?: string;
	previous?: string;
	lastError?: RelayUpdateFailure;
	checkFailed?: string;
};

export const AUTO_UPDATE_PENDING_MS = 24 * 60 * 60 * 1000;

export type CliUpdateNotice = {
	current: string;
	latest: string;
	reason: "install" | "mode" | "failed" | "pending";
	command: string;
};

export function cliUpdateCommand(
	update: Pick<RelayAutoUpdate, "install" | "cli" | "updateCommand">,
): string {
	if (update.updateCommand?.trim()) return update.updateCommand.trim();
	return "hudson update";
}

function versionOrder(value: string): number[] | undefined {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-(dev|beta)\.(\d+)(?:\.(\d+))?)?$/.exec(value);
	if (!match) return undefined;
	const stage = match[4] === undefined ? 2 : match[4] === "beta" ? 1 : 0;
	return [
		Number(match[1]),
		Number(match[2]),
		Number(match[3]),
		stage,
		Number(match[5] ?? 0),
		Number(match[6] ?? 0),
	];
}

export function newerCliVersion(latest: string, current: string): boolean {
	if (latest === current) return false;
	const a = versionOrder(latest);
	const b = versionOrder(current);
	if (!a || !b) return true;
	for (let index = 0; index < a.length; index++)
		if (a[index] !== b[index]) return a[index]! > b[index]!;
	return false;
}

export function cliUpdateNotice(
	update: RelayAutoUpdate | undefined,
	now = Date.now(),
): CliUpdateNotice | undefined {
	const { version: current, latest } = update ?? {};
	if (!update || !current || !latest || !newerCliVersion(latest, current)) return undefined;
	const failed =
		update.lastError !== undefined &&
		(update.lastError.version === undefined || update.lastError.version === latest);
	const selfUpdating = update.install === "binary" || update.install === "npm";
	const since = update.latestAt === undefined ? undefined : Date.parse(update.latestAt);
	const stale =
		since !== undefined && Number.isFinite(since) && now - since > AUTO_UPDATE_PENDING_MS;
	const reason = failed
		? "failed"
		: !selfUpdating
			? "install"
			: update.effective !== "on"
				? "mode"
				: stale
					? "pending"
					: undefined;
	if (!reason) return undefined;
	return { current, latest, reason, command: cliUpdateCommand(update) };
}

export type AgentRelayUpdate = { summary: string; command: string };

export const AGENT_DIAGNOSTICS = "agents.diagnostics";

export const AGENT_WINDOW_KEY = "agentTabsWindow";
export type AgentWindowPlacement = "current" | "separate";
export const agentWindowPlacement = (value: unknown): AgentWindowPlacement =>
	value === "separate" ? "separate" : "current";

export const AGENT_GROUPING_KEY = "agentTabsGrouping";
export type AgentGrouping = "session" | "shared" | "none";
export const agentGrouping = (value: unknown): AgentGrouping =>
	value === "session" || value === "none" ? value : "shared";

export const AGENT_GROUP_COLLAPSE_KEY = "agentTabsGroupCollapse";
export type AgentGroupCollapse = "auto" | "off";
export const agentGroupCollapse = (value: unknown): AgentGroupCollapse =>
	value === "off" ? "off" : "auto";

export const IDLE_MINUTES_KEY = "tabCleanupIdleMinutes";
export const DEFAULT_IDLE_MINUTES = 10;
export const idleMinutesSetting = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : DEFAULT_IDLE_MINUTES;

export const HUMAN_INPUT_KEY = "humanInput";
export type HumanInput = "on" | "off";
export const humanInput = (value: unknown): HumanInput => (value === "off" ? "off" : "on");

export const MUTE_TABS_KEY = "muteTabs";
export type MuteTabs = "on" | "off";
export const muteTabs = (value: unknown): MuteTabs => (value === "on" ? "on" : "off");

export const HANDOFF_NOTIFICATIONS_KEY = "handoffNotifications";
export type HandoffNotifications = "recording" | "always";
export const handoffNotifications = (value: unknown): HandoffNotifications =>
	value === "always" ? "always" : "recording";

export const LABS_PDF_KEY = "labsPdf";
export type LabToggle = "on" | "off";
export const labToggle = (value: unknown): LabToggle => (value === "on" ? "on" : "off");

export type RelaySettings = { humanInput: HumanInput; labs: { pdf: LabToggle } };

export type RelayOverrides = { agentWindow?: "current" | "separate"; humanInput?: HumanInput };

export const STATUS_PORT = "opencode-browser.status";

export type ToStatusPage =
	| { type: "agents"; state: AgentRelayState }
	| { type: "pairing.link.result"; ok: boolean }
	| {
			type: "relay.result";
			status: AgentRelayStatus | "invalid-address" | "invalid-code";
			address?: string;
	  };
export type FromStatusPage =
	| { type: "relay.connect"; address: string; code: string }
	| { type: "agents.reconnect" }
	| { type: "tabs.cleanup" }
	| { type: "pairing.link"; code: string; port?: number }
	| { type: "autoUpdate.set"; mode: AutoUpdateMode };

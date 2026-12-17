// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/agent-relay/wire.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { isJsonObject, type JsonObject } from "../../agent-relay/protocol";
import {
	autoUpdateMode,
	BROWSER_NAME_KEY,
	relayInstallMethods,
	type RelayAutoUpdate,
	type RelayUpdateFailure,
} from "../../shared/protocol";
import type { createAgentRelayLog } from "./log";
import type { ecdhKeyPair, PairingCode } from "../pairing";

export type AgentRelayLog = ReturnType<typeof createAgentRelayLog>;

export type AgentBadge = { text: string; title?: string };

export type Credential =
	| { kind: "token"; token: string }
	| { kind: "code"; code: PairingCode; source: "entered" | "bundled" };

export type Handshake = {
	nonce: string;
	port: number;
	credential: Credential;
	protocol?: JsonObject;
	ecdh?: Awaited<ReturnType<typeof ecdhKeyPair>>;
	session?: { key: Uint8Array; relayNonce: string };
};

export const PORT_KEY = "agentRelayPort";
export const DISCOVERED_PORT_KEY = "agentRelayDiscoveredPort";
export const DISCOVERED_KIND_KEY = "agentRelayDiscoveredKind";
export const PROVEN_PORT_KEY = "agentRelayProvenPort";
export const CODE_PORT_KEY = "agentRelayCodePort";
export const PROFILE_KEY = "agentRelayProfile";
export const SESSION_GROUPS_KEY = "agentSessionGroups";
export const PAIRING_KEY = "agentRelayPairingCode";
export const TOKENS_KEY = "agentRelayTokens";
export const SPENT_KEY = "agentRelaySpentCodes";
export const PAIRING_FILE = "relay-pairing.json";
export const ALARM = "opencode-browser-relay";
export const GROUP_MARKER = "\u2063";
export const SHARED_MARKER = GROUP_MARKER + GROUP_MARKER;
export const GROUP_COLOR = "grey";
export const MAX_RECORDING_BUFFER = 16 * 1024 * 1024;
export const MAX_MESSAGE = 255 * 1024 * 1024;
export const CONNECT_TIMEOUT = 10_000;
export const KEEPALIVE = 20_000;
export const BACKOFF_BASE = 500;
export const BACKOFF_CAP = 15_000;
export const BACKOFF_CAP_UNOPENED = 3_000;

export function retryDelay(
	attempt: number,
	opened: boolean,
	random = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 0x1_0000_0000,
): number {
	const base = Math.min(opened ? BACKOFF_CAP : BACKOFF_CAP_UNOPENED, BACKOFF_BASE * 2 ** attempt);
	return Math.round(base * (0.75 + random * 0.5));
}

export const STABLE_AFTER = 5_000;
export const SLOW_CDP = 2_000;
export const FOREIGN_FRAME =
	/Cannot access a chrome-extension:\/\/ URL|Debugger is not attached to the tab/i;
export const DETACHED_COMMAND = /Detached while handling command/i;
export const NAVIGATE_DETACHED = "Navigation detached the debugger; the tab is at ";
export const ATTACHED_TITLE = "Hudson Browse · Hudson can use this tab. Click to stop.";

export const CLOSE_CODES: Record<number, string> = {
	1000: "normal",
	1001: "going away",
	1006: "abnormal (no relay, or the connection dropped)",
	1011: "handshake failed",
	4001: "replaced by a newer connection",
	4002: "hello missing or liveness probe failed",
	4003: "protocol incompatible",
	4004: "another browser or profile is connected",
	4005: "relay requires pairing (this extension is too old)",
	4006: "pairing failed",
};

export function browserBrand(): string {
	const brands =
		(
			navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }
		).userAgentData?.brands?.map((entry) => entry.brand) ?? [];
	const known: [string, string][] = [
		["Microsoft Edge", "Edge"],
		["Brave", "Brave"],
		["Opera", "Opera"],
		["Google Chrome", "Chrome"],
		["Chromium", "Chromium"],
	];
	return known.find(([brand]) => brands.includes(brand))?.[1] ?? "Chrome";
}

export async function browserName(): Promise<string | undefined> {
	const value = (await chrome.storage.local.get(BROWSER_NAME_KEY))[BROWSER_NAME_KEY];
	return typeof value === "string" && value.trim() ? value.trim().slice(0, 60) : undefined;
}

export function serialize(message: JsonObject) {
	const data = (() => {
		try {
			return JSON.stringify(message);
		} catch {
			return undefined;
		}
	})();
	if (data === undefined) return undefined;
	if (data.length * 3 <= MAX_MESSAGE) return data;
	if (data.length > MAX_MESSAGE) return undefined;
	return new TextEncoder().encode(data).byteLength <= MAX_MESSAGE ? data : undefined;
}

export function sessionName(sessionId?: string) {
	return autoNamed(sessionId) ? "An agent" : `Agent “${sessionId!.trim()}”`;
}

export function autoNamed(sessionId: string | undefined) {
	return (
		!sessionId ||
		sessionId.startsWith("oc-") ||
		/^mcp-[0-9a-f]{6,}$/i.test(sessionId) ||
		/^[a-z]+-[a-z]+-\d{3}$/.test(sessionId)
	);
}

function hostnameFromUrl(url: string | undefined) {
	if (!url || !/^https?:/.test(url)) return undefined;
	try {
		return new URL(url).hostname.replace(/^www\./, "") || undefined;
	} catch {
		return undefined;
	}
}

export function groupTitle(sessionId: string | undefined, url?: string) {
	const host = hostnameFromUrl(url);
	const name = autoNamed(sessionId)
		? host
			? `Agent · ${host}`
			: "Agent"
		: sessionId!.trim().replace(/\u2063+$/, "");
	return `${name.length > 28 ? `${name.slice(0, 27)}…` : name}${GROUP_MARKER}`;
}

export function ownedGroup(title: string | undefined) {
	return !!title?.endsWith(GROUP_MARKER);
}

export function sharedTitle(count: number) {
	return `Agents · ${count}${SHARED_MARKER}`;
}

export function sharedGroup(title: string | undefined) {
	return !!title?.endsWith(SHARED_MARKER);
}

export function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export const TIMED_OUT = Symbol("timed out");
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
		timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

export function text(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

export function number(params: JsonObject | undefined, key: string) {
	const value = params?.[key];
	if (typeof value !== "number") throw new Error(`Missing number param: ${key}`);
	return value;
}

export function string(params: JsonObject | undefined, key: string) {
	const value = params?.[key];
	if (typeof value !== "string") throw new Error(`Missing string param: ${key}`);
	return value;
}

function relayUpdateFailure(input: unknown): RelayUpdateFailure | undefined {
	if (!isJsonObject(input) || typeof input.message !== "string" || typeof input.at !== "string")
		return undefined;
	const version =
		typeof input.version === "string" && input.version.length <= 100 ? input.version : undefined;
	const attempts =
		typeof input.attempts === "number" && Number.isSafeInteger(input.attempts) && input.attempts > 0
			? input.attempts
			: undefined;
	return {
		message: input.message.slice(0, 300),
		at: input.at.slice(0, 100),
		...(version ? { version } : {}),
		...(attempts ? { attempts } : {}),
	};
}

export function relayAutoUpdate(input: unknown): RelayAutoUpdate | undefined {
	if (!isJsonObject(input)) return undefined;
	const install =
		input.install === "binary" ||
		input.install === "npm" ||
		input.install === "npx" ||
		input.install === "checkout"
			? input.install
			: "other";
	const mode = autoUpdateMode(input.mode);
	const effective = autoUpdateMode(input.effective);
	if (!mode || !effective) return undefined;
	const short = (value: unknown, max = 100) =>
		typeof value === "string" && value.length <= max ? value : undefined;
	const method = relayInstallMethods.find((known) => known === input.method);
	const optional = {
		method,
		updateCommand: short(input.updateCommand, 500),
		cli: short(input.cli),
		overriddenBy: short(input.overriddenBy),
		version: short(input.version),
		channel: short(input.channel),
		latest: short(input.latest),
		latestAt: short(input.latestAt),
		checkedAt: short(input.checkedAt),
		pending: short(input.pending),
		previous: short(input.previous),
		checkFailed:
			typeof input.checkFailed === "string" && input.checkFailed.length > 0
				? input.checkFailed.slice(0, 300)
				: undefined,
	};
	const lastError = relayUpdateFailure(input.lastError);
	return {
		install,
		mode,
		effective,
		...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
		...(lastError ? { lastError } : {}),
	};
}

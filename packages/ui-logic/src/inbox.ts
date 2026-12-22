export interface Arrangement {
	readonly shown: readonly string[];
	readonly waiting: readonly string[];
}

export const EMPTY_ARRANGEMENT: Arrangement = { shown: [], waiting: [] };

// invariant(mission-control-03): while someone is reading or aiming, nothing already on screen moves or disappears; new work is counted beside the list until they ask for it or let go.
export function arrange(
	previous: Arrangement,
	server: readonly string[],
	engaged: boolean,
): Arrangement {
	if (!engaged || previous.shown.length === 0) return { shown: server, waiting: [] };
	const shown = new Set(previous.shown);
	return { shown: previous.shown, waiting: server.filter((id) => !shown.has(id)) };
}

export function neighbour(
	shown: readonly string[],
	current: string,
	step: -1 | 1,
	eligible: (id: string) => boolean,
): string | undefined {
	const start = shown.indexOf(current);
	for (let i = start + step; i >= 0 && i < shown.length; i += step) {
		const id = shown[i];
		if (id !== undefined && eligible(id)) return id;
	}
	return undefined;
}

export const successor = (
	shown: readonly string[],
	current: string,
	eligible: (id: string) => boolean,
): string | undefined =>
	neighbour(shown, current, 1, eligible) ?? shown.find((id) => id !== current && eligible(id));

export interface Trigger {
	readonly armed: string | null;
	readonly held: boolean;
}

export const DISARMED: Trigger = { armed: null, held: false };

// invariant(mission-control-03): one press answers one card. After an answer the next card stays unarmed until the key or pointer is let go and that exact revision is on screen.
export const armed = (trigger: Trigger, target: string): boolean =>
	!trigger.held && trigger.armed === target;

export const pressed = (held: boolean): Trigger => ({ armed: null, held });

export const released = (ready: string | null): Trigger => ({ held: false, armed: ready });

export const presented = (trigger: Trigger, ready: string | null): Trigger =>
	trigger.held ? trigger : released(ready);

export type SnoozeChoice = "1h" | "evening" | "tomorrow" | "monday";

export function snoozeInstant(choice: SnoozeChoice, nowMs: number): number {
	if (choice === "1h") return nowMs + 3_600_000;
	const at = new Date(nowMs);
	if (choice === "evening") {
		at.setHours(18, 0, 0, 0);
		if (at.getTime() <= nowMs) at.setDate(at.getDate() + 1);
		return at.getTime();
	}
	const days = choice === "tomorrow" ? 1 : (8 - at.getDay()) % 7 || 7;
	at.setDate(at.getDate() + days);
	at.setHours(9, 0, 0, 0);
	return at.getTime();
}

export function relativeAge(at: number, nowMs: number): string {
	const minutes = Math.floor(Math.max(0, nowMs - at) / 60_000);
	if (minutes < 1) return "Just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
	const days = Math.floor(hours / 24);
	return `${days} ${days === 1 ? "day" : "days"} ago`;
}

export function clockLabel(at: number, nowMs: number): string {
	const then = new Date(at);
	const midnight = new Date(nowMs);
	midnight.setHours(0, 0, 0, 0);
	const time = then.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
	if (at >= midnight.getTime() && at < midnight.getTime() + 86_400_000) return `Today ${time}`;
	return `${then.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })} ${time}`;
}

const U64_MAX = 0xffff_ffff_ffff_ffffn;
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/iu;

export function normalizePrNeedKey(idOrUrl: string): string {
	const match = GITHUB_PR_URL_RE.exec(idOrUrl.trim());
	if (!match) return idOrUrl;
	const [, owner, repo, numStr] = match;
	if (!owner || !repo || !numStr) return idOrUrl;
	try {
		const num = BigInt(numStr);
		if (num < 0n || num > U64_MAX) return idOrUrl;
		return `pr:${owner.toLowerCase()}/${repo.toLowerCase()}/${num.toString()}`;
	} catch {
		return idOrUrl;
	}
}

export type NeedGroupKey = "pr_approval" | "actions" | "decisions" | "legacy";

interface PlacedNeedDescriptor {
	readonly id: string;
	readonly group: NeedGroupKey;
	readonly pausesAgent?: boolean;
	readonly dedupKey?: string;
}

export function usePlacedNeeds<T extends PlacedNeedDescriptor>(
	previousOrder: readonly string[],
	incoming: readonly T[],
): { readonly ordered: readonly T[]; readonly order: readonly string[] } {
	const groupRank: Readonly<Record<NeedGroupKey, number>> = {
		pr_approval: 0,
		actions: 1,
		decisions: 2,
		legacy: 3,
	};
	const byKey = new Map<string, T>();
	for (const item of incoming) {
		const k = item.dedupKey ?? normalizePrNeedKey(item.id);
		if (!byKey.has(k)) byKey.set(k, item);
	}
	const deduped = [...byKey.values()];
	const sortedNew = [...deduped].sort(
		(a, b) =>
			groupRank[a.group] - groupRank[b.group] ||
			Number(Boolean(b.pausesAgent)) - Number(Boolean(a.pausesAgent)),
	);
	const keyOfId = new Map<string, string>();
	for (const item of deduped) keyOfId.set(item.id, item.dedupKey ?? normalizePrNeedKey(item.id));
	const itemByKey = new Map<string, T>();
	for (const item of deduped) itemByKey.set(keyOfId.get(item.id) ?? item.id, item);

	const placed: T[] = [];
	const used = new Set<string>();
	for (const prevId of previousOrder) {
		const k = normalizePrNeedKey(prevId);
		const match = itemByKey.get(k);
		if (match !== undefined && !used.has(k)) {
			placed.push(match);
			used.add(k);
		}
	}
	for (const item of sortedNew) {
		const k = keyOfId.get(item.id) ?? item.id;
		if (!used.has(k)) {
			placed.push(item);
			used.add(k);
		}
	}
	placed.sort((a, b) => groupRank[a.group] - groupRank[b.group]);
	return {
		ordered: placed,
		order: placed.map((item) => item.id),
	};
}

export const seenKey = (id: string, version: number): string => `${id}@${version}`;

export const isNeedSeen = (seen: ReadonlySet<string>, id: string, version: number): boolean =>
	seen.has(seenKey(id, version));

interface ActiveDraftElementLike {
	readonly tagName?: string;
	readonly type?: string;
	readonly value?: string;
	readonly isContentEditable?: boolean;
	readonly textContent?: string | null;
}

export function isMidDraftElement(
	activeElement: ActiveDraftElementLike | null | undefined,
): boolean {
	if (!activeElement) return false;
	const tag = (activeElement.tagName ?? "").toLowerCase();
	if (tag === "textarea") return (activeElement.value ?? "").length > 0;
	if (tag === "input") {
		const kind = (activeElement.type ?? "text").toLowerCase();
		if (kind === "radio" || kind === "checkbox" || kind === "button" || kind === "submit") {
			return false;
		}
		return (activeElement.value ?? "").length > 0;
	}
	if (activeElement.isContentEditable === true) {
		return (activeElement.textContent ?? "").length > 0;
	}
	return false;
}

export function isSafeApprovalKey(
	event: { readonly key: string; readonly repeat?: boolean },
	targetIsConfirmButton: boolean,
): boolean {
	if (!targetIsConfirmButton) return true;
	if (event.key === " ") return false;
	if (event.key === "Enter" && event.repeat === true) return false;
	return true;
}

const PROHIBITED_THREAD_ALWAYS_REASONS = new Set([
	"restricted_edit",
	"external",
	"remote_spawn",
	"sensitive_read",
	"simulator_device",
	"share",
	"spend",
	"disclose",
	"delete_resource",
]);

export function isThreadAlwaysAllowed(reason: string | null | undefined): boolean {
	if (!reason) return false;
	return !PROHIBITED_THREAD_ALWAYS_REASONS.has(reason);
}

type InboxTriageCommand =
	| { readonly kind: "move"; readonly delta: -1 | 1 }
	| { readonly kind: "select_option"; readonly index: number }
	| { readonly kind: "submit" }
	| { readonly kind: "plan" }
	| { readonly kind: "skip" }
	| { readonly kind: "reply" }
	| { readonly kind: "explain" };

export function resolveInboxTriageKey(options: {
	readonly key: string;
	readonly ctrlKey?: boolean;
	readonly metaKey?: boolean;
	readonly altKey?: boolean;
	readonly repeat?: boolean;
	readonly isComposing?: boolean;
	readonly typing?: boolean;
	readonly midDraft?: boolean;
	readonly hasDetail: boolean;
	readonly optionCount: number;
	readonly focusInList?: boolean;
}): InboxTriageCommand | null {
	if (
		options.isComposing ||
		options.ctrlKey ||
		options.metaKey ||
		options.altKey ||
		options.typing ||
		options.midDraft
	) {
		return null;
	}
	const { key, optionCount, hasDetail, focusInList } = options;
	if (key === "ArrowDown") return { kind: "move", delta: 1 };
	if (key === "ArrowUp") return { kind: "move", delta: -1 };
	if (key === "Enter") {
		if (options.repeat) return null;
		return { kind: "submit" };
	}
	if (key >= "1" && key <= "4") {
		const index = Number(key) - 1;
		return hasDetail && index < optionCount ? { kind: "select_option", index } : null;
	}
	if (/^[a-z]$/iu.test(key)) {
		const upper = key.toUpperCase();
		const letterIndex = upper.charCodeAt(0) - 65;
		if (upper === "J" && (focusInList || !hasDetail || letterIndex >= optionCount)) {
			return { kind: "move", delta: 1 };
		}
		if (upper === "K" && (focusInList || !hasDetail || letterIndex >= optionCount)) {
			return { kind: "move", delta: -1 };
		}
		if (upper === "P" && (!hasDetail || letterIndex >= optionCount)) {
			return { kind: "plan" };
		}
		if (upper === "S" && (!hasDetail || letterIndex >= optionCount)) {
			return { kind: "skip" };
		}
		if (upper === "R" && (!hasDetail || letterIndex >= optionCount)) {
			return { kind: "reply" };
		}
		if (upper === "E" && (!hasDetail || letterIndex >= optionCount)) {
			return { kind: "explain" };
		}
		if (hasDetail && letterIndex >= 0 && letterIndex < optionCount) {
			return { kind: "select_option", index: letterIndex };
		}
	}
	return null;
}

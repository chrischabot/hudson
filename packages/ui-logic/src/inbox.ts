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

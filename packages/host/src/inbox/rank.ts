import type { InboxItem, InboxLevel, InboxOrder, InboxPriority } from "@hudson/protocol/ssp/inbox";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface RankFacts {
	readonly actionable: boolean;
	readonly optional: boolean;
	readonly harm: boolean;
	readonly reviewAssigned: boolean;
	readonly blocks: number;
	readonly deadlineAt: number | null;
	readonly waitingSince: number;
}

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / MINUTE));
const lasting = (ms: number) =>
	ms < HOUR ? `${minutes(ms)} min` : `${Math.max(1, Math.round(ms / HOUR))} h`;

// invariant(mission-control-03): levels come only from recorded deadlines, dependencies, assignments and waiting time; an agent's own claim of urgency can lower a request to optional but never raise it.
export function rankOf(facts: RankFacts, now: number): InboxPriority {
	if (!facts.actionable) return { level: 2, reason: "Nothing is waiting on you here." };
	if (facts.harm)
		return { level: 4, reason: "Something is going wrong now and needs you to step in." };
	const left = facts.deadlineAt === null ? null : facts.deadlineAt - now;
	if (left !== null && left <= 30 * MINUTE)
		return {
			level: 4,
			reason: left > 0 ? `This closes in ${minutes(left)} min.` : "The deadline has passed.",
		};
	if (facts.blocks >= 2)
		return {
			level: 3,
			reason: `${facts.blocks} pieces of work need this before they can continue.`,
		};
	if (facts.reviewAssigned) return { level: 3, reason: "You were asked to review this." };
	if (left !== null && left <= 4 * HOUR)
		return { level: 3, reason: `This closes in ${lasting(left)}.` };
	const days = Math.floor(Math.max(0, now - facts.waitingSince) / DAY);
	const base: InboxLevel = facts.optional ? 1 : 2;
	const level = Math.min(3, base + days) as InboxLevel;
	if (level > base)
		return { level, reason: `It has been waiting ${days} ${days === 1 ? "day" : "days"}.` };
	if (facts.optional) return { level, reason: "Feedback is welcome when you have time." };
	return {
		level,
		reason:
			facts.blocks === 1
				? "One piece of work is waiting for this."
				: left !== null
					? `This closes in ${lasting(left)}.`
					: "This is ready for your answer.",
	};
}

const byId = (a: InboxItem, b: InboxItem) =>
	a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0;

function compareRanked(a: InboxItem, b: InboxItem): number {
	return (
		b.priority.level - a.priority.level ||
		(a.deadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.deadlineAt ?? Number.MAX_SAFE_INTEGER) ||
		b.blocks - a.blocks ||
		a.readyAt - b.readyAt ||
		byId(a, b)
	);
}

export function orderItems(items: readonly InboxItem[], order: InboxOrder): readonly InboxItem[] {
	const compare =
		order === "ranked"
			? compareRanked
			: order === "newest"
				? (a: InboxItem, b: InboxItem) => b.updatedAt - a.updatedAt || byId(a, b)
				: (a: InboxItem, b: InboxItem) => a.readyAt - b.readyAt || byId(a, b);
	return [...items].sort(compare);
}

const BLOCKING_HUMAN_KINDS = new Set<InboxItem["kind"]>([
	"question",
	"approval",
	"payment",
	"plan_review",
	"secret",
	"form",
]);

function isBlockingHumanItem(
	item: Pick<InboxItem, "tab" | "kind" | "snoozedUntil" | "blocks">,
): boolean {
	if (item.tab !== "needs_you" || item.snoozedUntil !== null) return false;
	if (BLOCKING_HUMAN_KINDS.has(item.kind)) return true;
	return item.kind === "decision" && item.blocks > 0;
}

export function countBlockingNeeds(
	items: readonly Pick<InboxItem, "tab" | "kind" | "snoozedUntil" | "blocks">[],
): number {
	let count = 0;
	for (const item of items) {
		if (isBlockingHumanItem(item)) count += 1;
	}
	return count;
}

export function firewallTierOfFacts(facts: RankFacts, now: number): 0 | 2 | 3 | 4 {
	if (!facts.actionable) return 0;
	const priority = rankOf(facts, now);
	if (priority.level === 4) return 4;
	if (facts.blocks > 0 || facts.reviewAssigned) return 3;
	return 2;
}

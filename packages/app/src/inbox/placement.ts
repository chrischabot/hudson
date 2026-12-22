import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import { type NeedGroupKey, normalizePrNeedKey, usePlacedNeeds } from "@hudson/ui-logic/inbox";

const needGroupOf = (item: InboxItem): NeedGroupKey => {
	if (item.kind === "review") return "pr_approval";
	if (item.kind === "decision" && item.blocks === 0) return "actions";
	return "decisions";
};

export function placeInboxNeeds(
	previousOrder: readonly string[],
	items: readonly InboxItem[],
): { readonly ordered: readonly InboxItem[]; readonly order: readonly string[] } {
	const entries = items.map((item) => ({
		id: item.itemId,
		group: needGroupOf(item),
		pausesAgent: item.blocks > 0 || item.kind === "question" || item.kind === "approval",
		dedupKey: normalizePrNeedKey(item.itemId),
		item,
	}));
	const placed = usePlacedNeeds(previousOrder, entries);
	return {
		ordered: placed.ordered.map((entry) => entry.item),
		order: placed.order,
	};
}

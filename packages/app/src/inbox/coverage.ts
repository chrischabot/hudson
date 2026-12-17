import type { InboxCoverage } from "@hudson/protocol/ssp/inbox";
import { clockLabel } from "@hudson/ui-logic/inbox";

// invariant(mission-control-13): a computer that is out of reach keeps its last known rows and says how old they are; only a source that was never read counts as unchecked.
export function gapText(coverage: InboxCoverage | null, nowMs: number): string {
	const missing = coverage?.sources.filter((source) => source.state === "unavailable") ?? [];
	const unchecked = missing.flatMap((source) => (source.asOf === null ? [source.label] : []));
	return [
		...missing.flatMap((source) =>
			source.asOf === null
				? []
				: [
						`${source.label} ${source.detail ?? "is offline"}. Last update ${clockLabel(source.asOf, nowMs).replace("Today", "today")}.`,
					],
		),
		...(unchecked.length > 0 ? [`I couldn’t check ${unchecked.join(", ")}.`] : []),
	].join(" ");
}

export const otherMachine = (coverage: InboxCoverage | null, hostId: string) =>
	coverage?.sources.slice(1).find((source) => source.sourceId === hostId)?.label;

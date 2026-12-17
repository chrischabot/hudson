import type * as Html from "@effect/ui/html/Html";
import type { InboxEvidence } from "@hudson/protocol/ssp/inbox";
import { renderIcon } from "@hudson/ui";
import { clockLabel } from "@hudson/ui-logic/inbox";

export function evidenceRow<Msg>(h: Html.H<Msg>, entry: InboxEvidence, nowMs: number) {
	const waiting = entry.state === "missing" && entry.at !== null;
	return h.li
		.attrs({
			"data-slot": "inbox-evidence-row",
			"data-state": waiting ? "waiting" : entry.state,
		})
		.children(
			renderIcon(
				h,
				waiting
					? "clock"
					: entry.state === "failed" || entry.state === "missing" || entry.state === "stale"
						? "warning"
						: entry.state === "observed"
							? "check-circle"
							: "info",
				{ size: 17 },
			),
			h.div.children(
				h.strong.children(entry.label),
				entry.detail ? h.p.children(entry.detail) : null,
			),
			entry.at !== null ? h.small.children(clockLabel(entry.at, nowMs)) : null,
		);
}

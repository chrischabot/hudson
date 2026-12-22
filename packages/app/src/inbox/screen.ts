import { minifyCss } from "@hudson/shared/css";
import agentsCss from "../agents/agents.css" with { type: "text" };
import { AgentPickerView } from "../agents/view.ts";
import briefCss from "../brief/brief.css" with { type: "text" };
import documentCss from "../document/document.css" with { type: "text" };
import { documentView } from "../document/view.ts";
import reviewCss from "../review/review.css" with { type: "text" };
import { ReviewView } from "../review/view.ts";
import sharedCss from "../shared/shared.css" with { type: "text" };
import studioCss from "../studio/studio.css" with { type: "text" };
import { boardView } from "../studio/view.ts";
import compareCss from "./compare.css" with { type: "text" };
import { DecisionDockView } from "./decision-dock.ts";
import { InboxBesideView } from "./detail-view.ts";
import inboxCss from "./inbox.css" with { type: "text" };
import { InboxScreenView } from "./list-view.ts";
import { provideInboxScreen } from "./slot.ts";

const STYLE = "data-hudson-inbox";

const FOCUS_STYLE_EXTRA =
	'[data-slot="inbox-screen"][data-view="focus"]{display:flex;flex-direction:column;height:100%}' +
	'[data-slot="inbox-focus-footer"]{display:flex;align-items:center;justify-content:space-between;padding:10px 16px;border-top:1px solid var(--mc-line);background:var(--mc-paper)}' +
	'[data-slot="inbox-peek-tail"]{margin-top:12px;padding:12px;border:1px solid var(--mc-line);border-radius:10px;background:var(--mc-base)}' +
	'[data-slot="inbox-peek-header"]{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}';

export function loadInboxScreen(doc: Document): void {
	provideInboxScreen(
		InboxScreenView,
		ReviewView,
		AgentPickerView,
		InboxBesideView,
		boardView,
		documentView,
		DecisionDockView,
	);
	if (doc.querySelector(`style[${STYLE}]`) !== null) return;
	const style = doc.createElement("style");
	style.setAttribute(STYLE, "1");
	style.textContent =
		minifyCss(
			inboxCss +
				briefCss +
				compareCss +
				studioCss +
				documentCss +
				reviewCss +
				sharedCss +
				agentsCss,
		) + FOCUS_STYLE_EXTRA;
	doc.head.append(style);
}

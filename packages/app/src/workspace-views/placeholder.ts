import type * as Html from "@effect/ui/html/Html";
import { SkeletonRow } from "@hudson/ui";

export function renderB1Placeholder<Msg>(h: Html.H<Msg>, surface: string, handle?: string) {
	return h.section
		.attrs({
			"data-slot": "b1-ssr-placeholder",
			"data-b1-placeholder": "true",
			"data-surface": surface,
			...(handle !== undefined ? { "data-handle": handle } : {}),
		})
		.children(SkeletonRow(h, { lines: 3, showAvatar: true }));
}

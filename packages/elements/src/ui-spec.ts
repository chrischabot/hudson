import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import type { HudsonUiSpec } from "@hudson/shared/ui-spec-validation";
import { Button } from "@hudson/ui";

export {
	type BodyLoader,
	decodeHudsonUiSpec,
	loadBody,
	registerBodyLoader,
} from "./ui-spec-load.ts";

type Content<Msg> = View.Content<Msg, never>;

const LazyUiSpecView = Component.lazy("HudsonUiSpecView", () =>
	import("./ui-spec-view.ts").then((module) => module.HudsonUiSpecView),
);
const LazyUiSpecRefView = Component.lazy("HudsonUiSpecRefView", () =>
	import("./ui-spec-view.ts").then((module) => module.HudsonUiSpecRefView),
);

const LazyHtmlRefView = Component.lazy("HudsonHtmlRefView", () =>
	import("./ui-spec-view.ts").then((module) => module.HudsonHtmlRefView),
);

const pending =
	<Msg>(h: Html.H<Msg>) =>
	(result: { readonly _tag: string }) =>
		h.p
			.attrs({
				"data-slot": "ui-spec-pending",
				role: result._tag === "Failure" ? "alert" : "status",
			})
			.children(result._tag === "Failure" ? "This view could not be loaded." : "Loading view…");

export function renderHudsonUiSpec<Msg>(
	h: Html.H<Msg>,
	spec: HudsonUiSpec,
	callId: string,
	onAction?: ((callId: string, action: string, detail?: unknown) => Msg | undefined) | undefined,
	partial = false,
): Content<Msg> {
	return LazyUiSpecView(h, {
		key: `ui-spec:${callId}`,
		props: { callId, spec, ...(partial ? { partial } : {}) },
		onEmit: {
			Action: ({ action, params }) => onAction?.(callId, action, params),
		},
		fallback: pending(h),
	});
}

export function renderHudsonUiSpecRef<Msg>(
	h: Html.H<Msg>,
	ref: { readonly hash: string },
	callId: string,
	source: string,
	onAction?: ((callId: string, action: string, detail?: unknown) => Msg | undefined) | undefined,
): Content<Msg> {
	return LazyUiSpecRefView(h, {
		key: `ui-spec-ref:${callId}:${ref.hash}`,
		props: { callId, hash: ref.hash, source },
		onEmit: { Action: ({ action, params }) => onAction?.(callId, action, params) },
		fallback: pending(h),
	});
}

export function renderHtmlBodyRef<Msg>(
	h: Html.H<Msg>,
	ref: { readonly hash: string },
	viewerId: string,
	title: string,
	source: string,
	theme: "light" | "dark",
	height: number,
): Content<Msg> {
	return h.div.children(
		LazyHtmlRefView(h, {
			key: `html-ref:${viewerId}:${ref.hash}`,
			props: { viewerId, hash: ref.hash, title, source, theme, height },
			fallback: pending(h),
		}),
		Button(h, { variant: "outline", size: "sm", children: "Open and comment" }).attrs({
			"data-review-digest": ref.hash,
			"aria-label": `Open ${title} and comment`,
		}),
	);
}

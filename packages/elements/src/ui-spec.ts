import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { type HudsonUiSpec, makePresentationKey, ToolCallId } from "@hudson/shared/ui-catalog";
import { Button } from "@hudson/ui";
import * as Schema from "effect/Schema";

export {
	type BodyLoader,
	decodeHudsonUiSpec,
	loadBody,
	registerBodyLoader,
} from "./ui-spec-load.ts";

type Content<Msg> = View.Content<Msg, never>;

const LazyUiSpecView = Component.lazy("HudsonUiSpecView", () =>
	import("./ui-spec-view.ts").then((module) => module.HudsonUiSpecHost),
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

const toToolCallId = (raw: string): ToolCallId =>
	Schema.decodeSync(ToolCallId)(raw.length > 0 ? raw : "anonymous");

export function renderHudsonUiSpec<Msg>(
	h: Html.H<Msg>,
	spec: HudsonUiSpec,
	callId: string,
	onAction?: ((callId: string, action: string, detail?: unknown) => Msg | undefined) | undefined,
): Content<Msg> {
	const brandedCallId = toToolCallId(callId);
	return LazyUiSpecView(h, {
		key: makePresentationKey("ui-spec", brandedCallId),
		props: { callId: brandedCallId, spec },
		onEmit: {
			Action: ({ action, params }) => onAction?.(brandedCallId, action, params),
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
	const brandedCallId = toToolCallId(callId);
	return LazyUiSpecRefView(h, {
		key: makePresentationKey("ui-spec-ref", brandedCallId, ref.hash),
		props: { callId: brandedCallId, hash: ref.hash, source },
		onEmit: { Action: ({ action, params }) => onAction?.(brandedCallId, action, params) },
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
	const brandedCallId = toToolCallId(viewerId);
	return h.div.children(
		LazyHtmlRefView(h, {
			key: makePresentationKey("html-ref", brandedCallId, ref.hash),
			props: { viewerId, hash: ref.hash, title, source, theme, height },
			fallback: pending(h),
		}),
		Button(h, { variant: "outline", size: "sm", children: "Open and comment" }).attrs({
			"data-review-digest": ref.hash,
			"aria-label": `Open ${title} and comment`,
		}),
	);
}

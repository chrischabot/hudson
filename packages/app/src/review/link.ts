import * as Component from "@effect/ui/Component";
import * as Mount from "@effect/ui/Mount";
import { PreviewNews, type PreviewOp, previewReplies } from "@hudson/shared/preview-bridge";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DEVICES, type ReviewDevice } from "./model.ts";

const ANSWER_MS = 4_000;

interface PreviewLink {
	readonly frame: HTMLIFrameElement;
	readonly ask: <Op extends PreviewOp>(
		op: Op,
		args?: Readonly<Record<string, unknown>>,
	) => Promise<(typeof previewReplies)[Op]["Type"] | undefined>;
}

const links = new Map<string, PreviewLink>();
export const previewLink = (key: string): PreviewLink | undefined => links.get(key);

export const PREVIEW_NEWS = "hudson-preview-news";
export interface PreviewNewsDetail {
	readonly key: string;
	readonly news: PreviewNews;
}

const decodeNews = Schema.decodeUnknownOption(PreviewNews);

// invariant(mission-control-05): page content reaches Hudson only through a private port given to this exact frame, and every message is decoded before use.
function connect(key: string, frame: HTMLIFrameElement): () => void {
	const win = frame.ownerDocument.defaultView ?? window;
	let port: MessagePort | undefined;
	let bound = false;
	let currentSrc = frame.getAttribute("src");
	let next = 0;
	const waiting = new Map<number, (reply: unknown) => void>();
	const drop = () => {
		port?.close();
		port = undefined;
		for (const settle of waiting.values()) settle(undefined);
		waiting.clear();
	};
	const tell = (news: PreviewNews) =>
		frame.dispatchEvent(
			new CustomEvent<PreviewNewsDetail>(PREVIEW_NEWS, { bubbles: true, detail: { key, news } }),
		);
	const onMessage = (event: MessageEvent) => {
		if (bound || event.source !== frame.contentWindow) return;
		if (event.origin !== "null" && event.origin !== win.location.origin) return;
		const payload = event.data as { readonly hudsonPreviewConnect?: unknown } | null | undefined;
		if (payload?.hudsonPreviewConnect !== true) return;
		const incoming = event.ports[0];
		if (!incoming) return;
		event.stopImmediatePropagation();
		drop();
		bound = true;
		port = incoming;
		port.onmessage = ({ data }) => {
			const news = decodeNews(data?.news);
			if (Option.isSome(news)) return void tell(news.value);
			const settle = typeof data?.id === "number" ? waiting.get(data.id) : undefined;
			waiting.delete(data?.id);
			settle?.(data.reply);
		};
	};
	const observer = new MutationObserver(() => {
		const nextSrc = frame.getAttribute("src");
		if (nextSrc === currentSrc) return;
		currentSrc = nextSrc;
		bound = false;
		drop();
	});
	observer.observe(frame, { attributes: true, attributeFilter: ["src"] });
	win.addEventListener("message", onMessage);
	const link: PreviewLink = {
		frame,
		ask: (op, args = {}) =>
			new Promise((resolve) => {
				if (!port) return resolve(undefined);
				const id = ++next;
				const timer = win.setTimeout(() => {
					waiting.delete(id);
					resolve(undefined);
				}, ANSWER_MS);
				waiting.set(id, (reply) => {
					win.clearTimeout(timer);
					const decoded = Schema.decodeUnknownOption(
						previewReplies[op] as Schema.Decoder<(typeof previewReplies)[typeof op]["Type"]>,
					)(reply);
					resolve(Option.getOrUndefined(decoded));
				});
				port.postMessage({ id, op, args });
			}),
	};
	links.set(key, link);
	return () => {
		win.removeEventListener("message", onMessage);
		observer.disconnect();
		if (links.get(key) === link) links.delete(key);
		drop();
	};
}

export const PreviewFrameMount = Mount.make(
	"HudsonPreviewFrame",
	{ args: { key: Schema.String } },
	(node: HTMLIFrameElement, args) =>
		Effect.acquireRelease(
			Effect.sync(() => connect(args.key, node)),
			(release) => Effect.sync(release),
		).pipe(Effect.as(Component.noop)),
);

const MARGIN: Readonly<Record<ReviewDevice, number>> = { desktop: 0, tablet: 20, phone: 20 };

function refitStage(stage: HTMLElement): void {
	const device = (stage.dataset.device ?? "desktop") as ReviewDevice;
	const [width, height] = DEVICES[device];
	const margin = MARGIN[device];
	const room = { width: stage.clientWidth - margin * 2, height: stage.clientHeight - margin * 2 };
	if (room.width <= 0 || room.height <= 0) return;
	const actual = stage.dataset.actual === "true";
	const fill = device === "desktop";
	const logical = fill ? Math.max(width, room.width) : width;
	const scale = actual
		? 1
		: fill
			? room.width / logical
			: Math.min(1, room.width / width, room.height / height);
	stage.style.setProperty("--frame-width", `${logical}px`);
	stage.style.setProperty("--frame-height", `${fill ? room.height / scale : height}px`);
	stage.style.setProperty("--frame-scale", String(scale));
	stage.dispatchEvent(new CustomEvent(STAGE_FITTED, { bubbles: true }));
}

export const STAGE_FITTED = "hudson-preview-fitted";

export const PreviewStageMount = Mount.make(
	"HudsonPreviewStage",
	{ args: {} },
	(node: HTMLElement) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const refit = () => refitStage(node);
				const sizes = new ResizeObserver(refit);
				sizes.observe(node);
				const marks = new MutationObserver(refit);
				marks.observe(node, { attributes: true, attributeFilter: ["data-device", "data-actual"] });
				refit();
				return () => {
					sizes.disconnect();
					marks.disconnect();
				};
			}),
			(release) => Effect.sync(release),
		).pipe(Effect.as(Component.noop)),
);

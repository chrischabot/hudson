import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import { Badge, Button, renderIcon } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const VIDEO_SEEK_STEP_SECONDS = 5;

export interface ParsedByteRange {
	readonly start: number;
	readonly end: number;
	readonly total: number;
}

export function parseContentRangeHeader(header: string | null): ParsedByteRange | null {
	if (!header) return null;
	const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/iu.exec(header.trim());
	if (!m) return null;
	const start = Number(m[1]);
	const end = Number(m[2]);
	const total = Number(m[3]);
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) {
		return null;
	}
	return { start, end, total };
}

export interface VideoPreviewController {
	readonly attachVideo: (video: HTMLVideoElement | null) => void;
	readonly togglePlay: () => boolean;
	readonly seekBy: (deltaSeconds: number) => number;
	readonly handleKeyDown: (key: string) => "toggle" | "seek_back" | "seek_forward" | "close" | null;
	readonly getState: () => { readonly playing: boolean; readonly currentTime: number };
	readonly dispose: () => void;
}

export function createVideoPreviewController(options?: {
	readonly onClose?: (() => void) | undefined;
}): VideoPreviewController {
	let videoEl: HTMLVideoElement | null = null;
	let playing = false;
	let currentTime = 0;

	const togglePlay = (): boolean => {
		if (videoEl) {
			if (videoEl.paused) {
				void videoEl.play?.();
				playing = true;
			} else {
				videoEl.pause?.();
				playing = false;
			}
		} else {
			playing = !playing;
		}
		return playing;
	};

	const seekBy = (deltaSeconds: number): number => {
		if (videoEl) {
			const maxDur = Number.isFinite(videoEl.duration) ? videoEl.duration : Number.MAX_SAFE_INTEGER;
			const next = Math.max(0, Math.min(maxDur, videoEl.currentTime + deltaSeconds));
			videoEl.currentTime = next;
			currentTime = next;
			return next;
		}
		currentTime = Math.max(0, currentTime + deltaSeconds);
		return currentTime;
	};

	const handleKeyDown: VideoPreviewController["handleKeyDown"] = (key) => {
		if (key === " " || key === "Spacebar") {
			togglePlay();
			return "toggle";
		}
		if (key === "ArrowLeft") {
			seekBy(-VIDEO_SEEK_STEP_SECONDS);
			return "seek_back";
		}
		if (key === "ArrowRight") {
			seekBy(VIDEO_SEEK_STEP_SECONDS);
			return "seek_forward";
		}
		if (key === "Escape") {
			options?.onClose?.();
			return "close";
		}
		return null;
	};

	return {
		attachVideo: (el) => {
			videoEl = el;
		},
		togglePlay,
		seekBy,
		handleKeyDown,
		getState: () => ({ playing, currentTime }),
		dispose: () => {
			if (videoEl) {
				try {
					videoEl.pause?.();
				} catch {}
			}
			videoEl = null;
		},
	};
}

const videoControllerRegistry = new Map<string, VideoPreviewController>();

export function registerVideoPreviewController(
	id: string,
	ctrl: VideoPreviewController,
): () => void {
	videoControllerRegistry.set(id, ctrl);
	return () => {
		if (videoControllerRegistry.get(id) === ctrl) videoControllerRegistry.delete(id);
	};
}

export const VideoPreviewMount = Mount.make(
	"HudsonVideoPreview",
	{ args: { viewerId: Schema.String } },
	(node: HTMLElement, args, changes) =>
		Effect.gen(function* () {
			const ctrl = videoControllerRegistry.get(args.viewerId);
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const video = node.querySelector("video");
					ctrl?.attachVideo(video);
					const abort = new AbortController();
					node.addEventListener(
						"keydown",
						(ev) => {
							const handled = ctrl?.handleKeyDown(ev.key);
							if (handled !== null) ev.preventDefault();
						},
						{ signal: abort.signal },
					);
					return abort;
				}),
				(abort) =>
					Effect.sync(() => {
						abort.abort();
						ctrl?.attachVideo(null);
					}),
			);
			yield* Stream.runDrain(changes);
			return Component.noop;
		}),
);

export interface VideoPreviewProps<Msg> {
	readonly viewerId: string;
	readonly title: string;
	readonly streamUrl: string;
	readonly mediaType: string;
	readonly lightboxOpen?: boolean | undefined;
	readonly onOpenLightbox?: Msg | undefined;
	readonly onCloseLightbox?: Msg | undefined;
	readonly className?: string | undefined;
}

export function VideoPreview<Msg>(h: Html.H<Msg>, props: VideoPreviewProps<Msg>) {
	const videoEl = h.video
		.attrs({
			src: props.streamUrl,
			preload: "metadata",
			controls: "",
			playsinline: "",
			"aria-label": props.title,
		})
		.children(h.source.attrs({ src: props.streamUrl, type: props.mediaType }));

	return h.section
		.class("hudson-video-preview", props.className)
		.attrs({
			"data-slot": "video-preview",
			"data-viewer-id": props.viewerId,
			tabindex: "0",
		})
		.onMount(VideoPreviewMount({ viewerId: props.viewerId }))
		.children(
			h.div.attr("data-slot", "video-preview-header").children(
				renderIcon(h, "arrow-right", { size: 14 }),
				h.span.children(props.title),
				Badge(h, { variant: "outline", children: props.mediaType }),
				props.onOpenLightbox !== undefined
					? Button(h, {
							variant: "ghost",
							size: "sm",
							onPress: props.onOpenLightbox,
							children: "Expand",
						})
					: null,
			),
			videoEl,
			props.lightboxOpen
				? h.dialog
						.attrs({
							open: "",
							"data-slot": "video-lightbox",
							"aria-label": props.title,
						})
						.children(
							h.div.attr("data-slot", "video-lightbox-bar").children(
								h.span.children(props.title),
								props.onCloseLightbox !== undefined
									? Button(h, {
											variant: "ghost",
											size: "sm",
											icon: "close",
											ariaLabel: "Close video",
											onPress: props.onCloseLightbox,
										})
									: null,
							),
							videoEl,
						)
				: null,
		);
}

export interface CapturedMediaItem {
	readonly captureId: string;
	readonly kind: "image" | "video";
	readonly mediaType: string;
	readonly title: string;
	readonly streamUrl: string;
}

export function TurnMediaStrip<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly items: readonly CapturedMediaItem[];
		readonly onOpen?: ((item: CapturedMediaItem) => Msg) | undefined;
	},
) {
	if (props.items.length === 0) return null;
	return h.div
		.attrs({ "data-slot": "turn-media-strip", role: "list", "aria-label": "Captured media" })
		.children(
			props.items.map((item) =>
				h.button
					.key(item.captureId)
					.attrs({
						type: "button",
						role: "listitem",
						"data-slot": "turn-media-item",
						"data-media-kind": item.kind,
						"aria-label": item.title,
					})
					.on("click", () => props.onOpen?.(item))
					.children(
						item.kind === "image"
							? h.img.attrs({ src: item.streamUrl, alt: item.title, loading: "lazy" })
							: h.span.attr("data-slot", "turn-media-video-pill").children(`▶ ${item.title}`),
					),
			),
		);
}

import type { NoteAnchor } from "@hudson/protocol/ssp/review";
import { previewLink } from "./link.ts";
import { FRAME_KEY, type ReviewViewData } from "./model.ts";
import { anchorAt, drawAim, insideFrame } from "./pins.ts";

export function attachAiming(deps: {
	readonly doc: Document;
	readonly win: Window;
	readonly signal: AbortSignal;
	readonly view: () => ReviewViewData | null;
	readonly attach: (anchor: NoteAnchor) => void;
	readonly point: (at: NoteAnchor | null) => void;
	readonly openPage: (digest: string) => boolean;
}) {
	const { attach, doc, openPage, point, signal, view, win } = deps;
	let aiming = false;
	const over = (event: Event) =>
		(event.target as Element | null)?.closest?.('[data-slot="review-catch"]') != null;
	const aimAt = async (event: MouseEvent) => {
		const at = insideFrame(event.clientX, event.clientY);
		const spot = at && (await previewLink(FRAME_KEY.now)?.ask("hit", { x: at.x, y: at.y }));
		const data = view();
		return spot && data ? { spot, anchor: anchorAt(spot, data.route, data.device) } : undefined;
	};
	doc.addEventListener(
		"pointermove",
		(event) => {
			if (!over(event) || aiming || event.pointerType === "touch") return;
			aiming = true;
			void aimAt(event)
				.then((aim) => {
					drawAim(doc, aim?.spot ?? null);
					if (aim) point(aim.anchor);
				})
				.finally(() => {
					win.requestAnimationFrame(() => {
						aiming = false;
					});
				});
		},
		{ signal, capture: true },
	);
	doc.addEventListener(
		"pointerout",
		(event) => {
			if (!over(event)) return;
			drawAim(doc, null);
			point(null);
		},
		{ signal, capture: true },
	);
	doc.addEventListener(
		"click",
		(event) => {
			const from = (event.target as Element | null)?.closest?.<HTMLElement>("[data-review-digest]");
			if (from && openPage(from.dataset.reviewDigest ?? "")) return;
			if (over(event)) void aimAt(event).then((aim) => aim && attach(aim.anchor));
		},
		{ signal, capture: true },
	);
	doc.addEventListener(
		"wheel",
		(event) => {
			if (!over(event)) return;
			const at = insideFrame(event.clientX, event.clientY);
			if (!at) return;
			event.preventDefault();
			void previewLink(FRAME_KEY.now)?.ask("scroll", {
				x: at.x,
				y: at.y,
				left: event.deltaX / at.scale,
				top: event.deltaY / at.scale,
			});
		},
		{ signal, capture: true, passive: false },
	);
}

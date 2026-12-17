import type { NoteAnchor } from "@hudson/protocol/ssp/review";
import type { PreviewSpot } from "@hudson/shared/preview-bridge";
import { previewLink } from "./link.ts";
import { FRAME_KEY, type ReviewDevice } from "./model.ts";

const SHARE = 10_000;

export interface PinnedNote {
	readonly id: string;
	readonly anchor: NoteAnchor;
}

export const anchorAt = (spot: PreviewSpot, route: string, viewport: ReviewDevice): NoteAnchor => ({
	label: spot.label.slice(0, 200) || "This page",
	target: spot.target.slice(0, 600),
	quote: spot.quote.slice(0, 400),
	x: Math.round(spot.x * SHARE),
	y: Math.round(spot.y * SHARE),
	route: route.slice(0, 200),
	viewport,
});

const frameBox = (frame: HTMLIFrameElement, marks: Element) => {
	const at = frame.getBoundingClientRect();
	const origin = marks.getBoundingClientRect();
	return {
		left: at.left - origin.left,
		top: at.top - origin.top,
		width: at.width,
		height: at.height,
		scale: frame.clientWidth > 0 ? at.width / frame.clientWidth : 1,
	};
};

export const insideFrame = (x: number, y: number) => {
	const frame = previewLink(FRAME_KEY.now)?.frame;
	if (!frame) return undefined;
	const at = frame.getBoundingClientRect();
	const scale = frame.clientWidth > 0 ? at.width / frame.clientWidth : 1;
	const left = (x - at.left) / scale;
	const top = (y - at.top) / scale;
	return left >= 0 && top >= 0 && left <= frame.clientWidth && top <= frame.clientHeight
		? { x: left, y: top, scale }
		: undefined;
};

export function drawAim(doc: Document, spot: PreviewSpot | null): void {
	const aim = doc.querySelector<HTMLElement>('[data-slot="review-aim"]');
	const marks = aim?.parentElement;
	const frame = previewLink(FRAME_KEY.now)?.frame;
	if (!aim || !marks) return;
	aim.hidden = spot === null || !frame;
	if (spot === null || !frame) return;
	const box = frameBox(frame, marks);
	aim.style.left = `${box.left + spot.left * box.scale}px`;
	aim.style.top = `${box.top + spot.top * box.scale}px`;
	aim.style.width = `${spot.width * box.scale}px`;
	aim.style.height = `${spot.height * box.scale}px`;
	const label = aim.firstElementChild;
	if (label) label.textContent = spot.label;
}

const CROWD = 26;

// invariant(mission-control-04): a pin is drawn from the named object's present position every time the page, zoom or window changes; a name that no longer matches exactly one object has no pin. Pins on one spot stand side by side, so each can still be reached.
export async function drawPins(
	doc: Document,
	notes: readonly PinnedNote[],
	route: string,
): Promise<Readonly<Record<string, string | null>>> {
	const link = previewLink(FRAME_KEY.now);
	const marks = doc.querySelector('[data-slot="review-marks"]');
	if (!link || !marks) return {};
	const spots = await link.ask("locate", {
		anchors: notes.map(({ anchor: { label, target } }) => ({ label, target })),
	});
	if (spots === undefined) return {};
	const box = frameBox(link.frame, marks);
	const found: Record<string, string | null> = {};
	const drawn: { readonly x: number; readonly y: number }[] = [];
	notes.forEach(({ anchor, id }, index) => {
		const spot = spots[index];
		const pin = marks.querySelector<HTMLElement>(`[data-pin="${CSS.escape(id)}"]`);
		found[id] = spot?.found ? spot.text : null;
		if (!pin) return;
		let x = box.left + ((spot?.x ?? 0) + ((spot?.width ?? 0) * anchor.x) / SHARE) * box.scale;
		const y = box.top + ((spot?.y ?? 0) + ((spot?.height ?? 0) * anchor.y) / SHARE) * box.scale;
		const inView =
			x >= box.left && y >= box.top && x <= box.left + box.width && y <= box.top + box.height;
		pin.hidden = !spot?.found || anchor.route !== route || !inView;
		if (!pin.hidden && pin.dataset.shared !== "pointer") {
			const spot = x;
			for (let n = 1; drawn.some((at) => Math.hypot(at.x - x, at.y - y) < CROWD); n += 1)
				x = spot + Math.ceil(n / 2) * (n % 2 ? CROWD : -CROWD);
			drawn.push({ x, y });
		}
		pin.style.left = `${x}px`;
		pin.style.top = `${y}px`;
	});
	return found;
}

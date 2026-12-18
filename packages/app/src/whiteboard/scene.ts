import type {
	BoardColor,
	BoardFigure,
	BoardInvestigation,
	BoardPace,
	BoardPoint,
	BoardState,
	BoardVoices,
	WhiteboardSource,
} from "@hudson/platform/whiteboard";

import type { LiveState } from "./live-view.ts";
export const tools = ["point", "note", "arrow", "pen", "erase", "pan"] as const;
export type Tool = (typeof tools)[number];
export type Note = Extract<BoardFigure, { kind: "note" }>;
export type Link = Extract<BoardFigure, { kind: "arrow" }>;
type Stroke = Extract<BoardFigure, { kind: "line" }>;
export type Camera = { x: number; y: number; zoom: number; fitted?: string | null };
type Extent = { width: number; height: number };
type Rect = Extent & { x: number; y: number };
type VoiceStatus = "off" | "connecting" | "listening" | "speaking" | "hearing";
type Caption = { role: "user" | "assistant"; text: string };
export interface BoardModel {
	title: string;
	board: BoardState;
	camera: Camera;
	tool: Tool;
	color: BoardColor;
	loaded: boolean;
	pending: boolean;
	error: string;
	edit: { figure: Note | Link; revision: number } | null;
	ghost: Note | Stroke | null;
	from: string | null;
	confirming: boolean;
	voice: VoiceStatus;
	pace: BoardPace;
	visuals: boolean;
	live: LiveState;
	voices: BoardVoices | null;
	choice: string;
	loadingVoices: boolean;
	thinking: boolean;
	muted: boolean;
	canShareRoom: boolean;
	shareRoom: boolean;
	brief: string;
	shareBrief: boolean;
	project: WhiteboardSource | null;
	shareProject: boolean;
	folder: WhiteboardSource | null;
	picking: boolean;
	inquiries: BoardInvestigation[];
	sharedFiles: readonly { name: string; text: string }[];
	captions: Caption[];
	partial: Partial<Record<Caption["role"], string>>;
	panel: "conversation" | "sources" | "evidence" | "voice" | "visuals" | null;
}

export const WIDTH = 220;
export function lines(text: string, width = 23) {
	const out: string[] = [];
	for (const paragraph of text.split("\n")) {
		let line = "";
		for (let word of paragraph.split(/\s+/u)) {
			if (line && line.length + word.length + 1 > width) {
				out.push(line);
				line = "";
			}
			while (word.length > width) {
				out.push(word.slice(0, width));
				word = word.slice(width);
			}
			if (word) line = line ? `${line} ${word}` : word;
		}
		out.push(line);
	}
	return out;
}
export const rect = (note: Note): Rect => ({
	x: note.x,
	y: note.y,
	width: WIDTH,
	height: Math.max(80, lines(note.text).length * 22 + 32),
});

const center = (a: Rect): BoardPoint => [a.x + a.width / 2, a.y + a.height / 2];
const edge = (a: Rect, to: BoardPoint, gap: number): BoardPoint => {
	const [cx, cy] = center(a);
	const dx = to[0] - cx;
	const dy = to[1] - cy;
	const scale =
		1 / Math.max(Math.abs(dx) / (a.width / 2 + gap), Math.abs(dy) / (a.height / 2 + gap), 0.000001);
	return [cx + dx * scale, cy + dy * scale];
};
export const path = (points: readonly BoardPoint[]) =>
	points.map(([x, y], i) => `${(i ? "L" : "M") + x} ${y}`).join(" ");
export function connector(item: Link, notes: ReadonlyMap<string, Note>) {
	const a = notes.get(item.from);
	const b = notes.get(item.to);
	if (!a || !b) return null;
	const first = rect(a),
		second = rect(b);
	const start = edge(first, center(second), 6);
	const end = edge(second, center(first), 7);
	const angle = Math.atan2(end[1] - start[1], end[0] - start[0]);
	const wing = (d: number): BoardPoint => [
		end[0] - 10 * Math.cos(angle + d),
		end[1] - 10 * Math.sin(angle + d),
	];
	return {
		d: `${path([start, end])} ${path([wing(-0.54), end, wing(0.54)])}`,
		x: (start[0] + end[0]) / 2,
		y: (start[1] + end[1]) / 2,
	};
}

export function moved(item: Note | Stroke, dx: number, dy: number): Note | Stroke {
	if (item.kind === "note") return { ...item, x: item.x + dx, y: item.y + dy };
	return { ...item, points: item.points.map(([x, y]) => [x + dx, y + dy] as const) };
}

export function fit(
	figures: readonly BoardFigure[],
	size: Extent,
	target: string | null = null,
): Camera {
	const chosen = figures.find((f) => f.id === target);
	if (chosen?.kind === "note") {
		const connected = new Set([chosen.id]);
		for (const shape of figures) {
			if (shape.kind !== "arrow") continue;
			if (shape.from === chosen.id) connected.add(shape.to);
			if (shape.to === chosen.id) connected.add(shape.from);
		}
		if (connected.size > 1) {
			const nearby = frameBounds(
				figures.filter((f) => connected.has(f.id)),
				size,
			);
			if (nearby.zoom >= 0.8) return { ...nearby, fitted: chosen.id };
		} else if (figures.length > 1) {
			const overview = frameBounds(figures, size);
			if (overview.zoom >= 0.7) return { ...overview, fitted: chosen.id };
		}
	}
	return frameBounds(figures, size, chosen);
}

function frameBounds(figures: readonly BoardFigure[], size: Extent, chosen?: BoardFigure): Camera {
	const ids = chosen?.kind === "arrow" ? [chosen.from, chosen.to] : chosen ? [chosen.id] : null;
	let left = Infinity,
		right = -Infinity,
		top = Infinity,
		bottom = -Infinity;
	const include = (x: number, y: number) => {
		left = Math.min(left, x);
		right = Math.max(right, x);
		top = Math.min(top, y);
		bottom = Math.max(bottom, y);
	};
	for (const shape of figures) {
		if (ids && !ids.includes(shape.id)) continue;
		if (shape.kind === "note") {
			include(shape.x, shape.y);
			include(shape.x + WIDTH, shape.y + rect(shape).height);
		} else if (shape.kind === "line") {
			for (const [x, y] of shape.points) include(x, y);
		}
	}
	if (left === Infinity)
		return { x: Math.round(size.width / 2), y: Math.round(size.height / 2), zoom: 1, fitted: null };
	const zoom = Math.max(
		0.01,
		Math.min(
			chosen ? 1.35 : 1,
			(size.width - 100) / Math.max(1, right - left),
			Math.max(1, size.height - (size.height < 260 ? 108 : 146)) / Math.max(1, bottom - top),
		),
	);
	return {
		zoom,
		fitted: chosen?.id ?? null,
		x: (size.width - (right + left) * zoom) / 2,
		y: (size.height - (bottom + top) * zoom) / 2,
	};
}

export function zoomAt(cam: Camera, amount: number, x: number, y: number): Camera {
	const zoom = Math.max(0.01, Math.min(3, cam.zoom * amount));
	return { x: x - ((x - cam.x) * zoom) / cam.zoom, y: y - ((y - cam.y) * zoom) / cam.zoom, zoom };
}

export function selected(model: BoardModel) {
	return model.board.document.figures.find((shape) => shape.id === model.board.selection);
}
export const describe = (item: BoardFigure) =>
	item.kind === "line"
		? "Freehand stroke"
		: item.kind === "note"
			? item.text
			: item.text || "Connection";

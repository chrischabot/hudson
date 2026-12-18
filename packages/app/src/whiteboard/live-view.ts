import { type BoardModel, connector, lines, type Note, path, rect } from "./scene.ts";

type Source = "board" | "screen";
export type LiveState = Source | "off" | "starting" | "unavailable" | "ready";
type Capture = { track: MediaStreamTrack; release: () => void };
const colors = {
	blue: "#2458c6",
	green: "#287254",
	amber: "#ad590a",
	plum: "#8348a5",
	slate: "#505668",
};

function boardCapture(node: HTMLDialogElement, m: BoardModel): Capture {
	const canvas = document.createElement("canvas");
	canvas.width = 1280;
	canvas.height = 720;
	const ctx = canvas.getContext("2d", { alpha: false });
	if (!ctx) throw new Error();
	let pointer: { x: number; y: number } | undefined;
	const point = (e: PointerEvent) => {
		pointer =
			e.target instanceof Element && e.target.closest("[data-wb-stage]")
				? { x: e.clientX, y: e.clientY }
				: undefined;
	};
	const clear = () => {
		pointer = undefined;
	};
	const paint = () => {
		const stage = node.querySelector("[data-wb-stage]")?.getBoundingClientRect();
		ctx.resetTransform();
		ctx.fillStyle = "#fafaf8";
		ctx.fillRect(0, 0, 1280, 720);
		if (!stage?.width || !stage.height) return;
		const scale = Math.min(1280 / stage.width, 720 / stage.height);
		ctx.save();
		ctx.translate((1280 - stage.width * scale) / 2, (720 - stage.height * scale) / 2);
		ctx.scale(scale, scale);
		ctx.beginPath();
		ctx.rect(0, 0, stage.width, stage.height);
		ctx.clip();
		ctx.save();
		ctx.translate(m.camera.x, m.camera.y);
		ctx.scale(m.camera.zoom, m.camera.zoom);
		const items = m.board.document.figures;
		const all = m.ghost ? [...items.filter((item) => item.id !== m.ghost?.id), m.ghost] : items;
		const notes = new Map<string, Note>();
		for (const item of all) if (item.kind === "note") notes.set(item.id, item);
		ctx.lineCap = "round";
		ctx.lineJoin = "round";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		for (const item of all) {
			if (item.kind === "note") continue;
			const link = item.kind === "arrow" ? connector(item, notes) : null;
			const d = item.kind === "line" ? path(item.points) : link?.d;
			if (!d) continue;
			ctx.lineWidth = m.board.selection === item.id ? 6 : 3;
			ctx.strokeStyle = colors[item.color];
			ctx.stroke(new Path2D(d));
		}
		for (const note of notes.values()) {
			const { x, y, width, height } = rect(note);
			const color = colors[note.color];
			ctx.beginPath();
			ctx.roundRect(x, y, width, height, 10);
			ctx.fillStyle = "#fff";
			ctx.fill();
			ctx.fillStyle = `${color}15`;
			ctx.fill();
			ctx.lineWidth = m.board.selection === note.id || m.from === note.id ? 5 : 1.5;
			ctx.strokeStyle = color;
			ctx.stroke();
			ctx.fillStyle = "#191a1d";
			ctx.font = "600 17px system-ui";
			const rows = lines(note.text);
			for (const [i, row] of rows.entries())
				ctx.fillText(
					row,
					x + width / 2,
					y + height / 2 + (i - (rows.length - 1) / 2) * 22,
					width - 18,
				);
		}
		for (const item of all) {
			if (item.kind !== "arrow" || !item.text) continue;
			const link = connector(item, notes);
			if (!link) continue;
			ctx.font = "600 16px system-ui";
			const w = Math.min(230, ctx.measureText(item.text).width + 12);
			ctx.fillStyle = "#fafaf8";
			ctx.fillRect(link.x - w / 2, link.y - 13, w, 26);
			ctx.fillStyle = colors[item.color];
			ctx.fillText(item.text, link.x, link.y, w - 10);
		}
		ctx.restore();
		if (pointer) {
			ctx.beginPath();
			ctx.arc(pointer.x - stage.left, pointer.y - stage.top, 9, 0, Math.PI * 2);
			ctx.fillStyle = "#ef452e";
			ctx.fill();
			ctx.strokeStyle = "white";
			ctx.lineWidth = 2;
			ctx.stroke();
		}
		ctx.restore();
	};
	paint();
	const stream = canvas.captureStream(8);
	const track = stream.getVideoTracks()[0];
	if (!track) throw new Error();
	node.addEventListener("pointermove", point);
	node.addEventListener("pointerleave", clear);
	window.addEventListener("blur", clear);
	const timer = window.setInterval(paint, 125);
	return {
		track,
		release: () => {
			track.stop();
			window.clearInterval(timer);
			node.removeEventListener("pointermove", point);
			node.removeEventListener("pointerleave", clear);
			window.removeEventListener("blur", clear);
		},
	};
}

async function screenCapture(): Promise<Capture> {
	const stream = await navigator.mediaDevices.getDisplayMedia({
		video: {
			width: { ideal: 1280, max: 1920 },
			height: { ideal: 720, max: 1080 },
			frameRate: { ideal: 8, max: 15 },
		},
		audio: false,
	});
	const release = () => {
		for (const t of stream.getTracks()) t.stop();
	};
	const track = stream.getVideoTracks()[0];
	if (!track || stream.getTracks().length !== 1) {
		release();
		throw new Error();
	}
	return { track, release };
}

export class LiveView {
	private active: Capture | undefined;
	private pending = false;
	private generation = 0;
	private closed = false;
	constructor(
		private readonly sender: RTCRtpSender,
		private readonly report: (state: Source | "off") => Promise<void>,
		private readonly update: (state: LiveState, error?: string) => void,
	) {}
	async start(source: Source, node: HTMLDialogElement, m: BoardModel) {
		if (this.closed || this.active || this.pending) return;
		const generation = ++this.generation;
		this.pending = true;
		this.update("starting");
		try {
			const capture = source === "board" ? boardCapture(node, m) : await screenCapture();
			if (this.closed || generation !== this.generation) {
				capture.release();
				return;
			}
			this.active = capture;
			capture.track.onended = () => this.stop();
			capture.track.contentHint = "detail";
			await this.report(source);
			if (this.closed || this.active !== capture) return;
			await this.sender.replaceTrack(capture.track);
			if (this.closed || this.active !== capture) return;
			if (capture.track.readyState !== "live") throw new Error();
			this.update(source);
		} catch {
			if (this.closed || generation !== this.generation) return;
			this.stop(
				source === "screen"
					? "Screen sharing didn’t start. Choose a window or check Screen Recording access in System Settings."
					: "Couldn’t share the board. You can keep talking.",
			);
		} finally {
			if (generation === this.generation) this.pending = false;
		}
	}
	stop(error?: string) {
		this.generation++;
		this.pending = false;
		const capture = this.active;
		this.active = undefined;
		if (capture) {
			capture.track.onended = null;
			capture.release();
			void this.sender.replaceTrack(null).catch(() => undefined);
			if (!this.closed) void this.report("off").catch(() => undefined);
		}
		if (!this.closed) this.update("ready", error);
	}
	close() {
		this.closed = true;
		this.stop();
	}
}

import type { BoardFigure, BoardOperation, BoardPoint } from "@hudson/platform/whiteboard";
import {
	type BoardModel,
	type Camera,
	fit as fitDrawing,
	type Link,
	moved,
	type Note,
	selected,
	type Tool,
	tools,
	WIDTH,
	zoomAt,
} from "./scene.ts";

interface Controls {
	readonly model: BoardModel;
	readonly node: HTMLDialogElement;
	readonly signal: AbortSignal;
	readonly refresh: () => void;
	readonly select: (id: string | null) => void;
	readonly apply: (changes: readonly BoardOperation[], revision: number) => Promise<boolean>;
	readonly history: (op: "undo" | "redo" | "clear") => void;
	readonly handle: (action: string) => void;
	readonly ask: (text: string) => Promise<boolean>;
}
type Gesture = {
	pointer: number;
	canvas: HTMLElement;
	item: BoardFigure | undefined;
	tool: Tool;
	cam: Camera;
	revision: number;
	x: number;
	y: number;
	point: BoardPoint;
	moved: boolean;
};

export function frame(node: HTMLDialogElement, m: BoardModel, id: string | null = null) {
	const stage = node.querySelector("[data-wb-stage]");
	if (!stage) return;
	m.camera = fitDrawing(m.board.document.figures, stage.getBoundingClientRect(), id);
}

export function interact(controls: Controls) {
	const { model: m, signal, refresh, node, select, apply, history, handle, ask } = controls;
	let gesture: Gesture | undefined;
	const space = () => node.querySelector<HTMLElement>("[data-wb-stage]");
	const size = () => space()?.getBoundingClientRect() ?? node.getBoundingClientRect();
	const stage = space();
	if (stage) {
		let previous = size();
		const observer = new ResizeObserver(() => {
			const next = size();
			const dx = next.width - previous.width;
			const dy = next.height - previous.height;
			previous = next;
			if (signal.aborted || !m.loaded || gesture || (!dx && !dy)) return;
			const { x, y, zoom, fitted } = m.camera;
			m.camera =
				fitted === undefined
					? { x: x + dx / 2, y: y + dy / 2, zoom }
					: fitDrawing(m.board.document.figures, next, fitted);
			refresh();
		});
		observer.observe(stage);
		signal.addEventListener("abort", () => observer.disconnect(), { once: true });
	}
	const itemAt = (el: EventTarget | null) => {
		const id =
			el instanceof Element ? el.closest("[data-object]")?.getAttribute("data-object") : null;
		return id ? m.board.document.figures.find((f) => f.id === id) : undefined;
	};
	const focusEditor = (initial?: string) => {
		requestAnimationFrame(() => {
			const input = node.querySelector<HTMLTextAreaElement>("[data-wb-text]");
			if (input && initial !== undefined) input.value = initial;
			input?.focus();
			input?.select();
		});
	};
	const edit = (figure: Note | Link) => {
		m.edit = { figure, revision: m.board.document.revision };
		m.confirming = false;
		m.tool = "point";
		m.from = null;
		refresh();
		focusEditor(figure.text);
	};
	const newNote = ([x, y]: BoardPoint) =>
		edit({
			kind: "note",
			id: crypto.randomUUID(),
			text: "",
			x: x - WIDTH / 2,
			y: y - 40,
			color: m.color,
		});
	const world = (x: number, y: number, cam: Camera = m.camera): BoardPoint => [
		Math.round((x - cam.x) / cam.zoom),
		Math.round((y - cam.y) / cam.zoom),
	];
	const remove = (item: BoardFigure) =>
		void apply([{ kind: "remove", id: item.id }], m.board.document.revision);
	const setTool = (tool: Tool) => {
		m.tool = tool;
		m.from = null;
		m.confirming = false;
		refresh();
	};
	const zoom = (amount: number) => {
		const { width, height } = size();
		m.camera = zoomAt(m.camera, amount, width / 2, height / 2);
		refresh();
	};
	const toggle = (action: string, el: HTMLElement) => {
		const item = selected(m);
		const tool = tools.find((t) => t === action);
		if (
			m.edit &&
			action !== "cancel-edit" &&
			action !== "close" &&
			action !== "end" &&
			action !== "mute" &&
			action !== "stop-sharing" &&
			action !== "dismiss-error"
		) {
			focusEditor();
			return;
		}
		if (tool) return setTool(tool);
		switch (action) {
			case "color": {
				const color = el.dataset.color;
				if (
					color !== "blue" &&
					color !== "green" &&
					color !== "amber" &&
					color !== "plum" &&
					color !== "slate"
				)
					return;
				m.color = color;
				if (m.tool === "point" && item && item.color !== color)
					void apply([{ ...item, color }], m.board.document.revision);
				break;
			}
			case "edit":
				if (item && item.kind !== "line") edit(item);
				break;
			case "cancel-edit":
				m.edit = null;
				space()?.focus();
				break;
			case "delete":
				if (item) remove(item);
				break;
			case "clear":
				m.confirming = true;
				break;
			case "cancel-clear":
				m.confirming = false;
				break;
			case "confirm-clear":
				m.confirming = false;
				m.from = null;
				history("clear");
				break;
			case "undo":
			case "redo":
				m.from = null;
				history(action);
				break;
			case "fit":
				frame(node, m);
				break;
			case "in":
				zoom(1.2);
				break;
			case "out":
				zoom(1 / 1.2);
				break;
			case "reset":
				zoom(1 / m.camera.zoom);
				break;
			default:
				handle(action);
				return;
		}
		refresh();
	};
	const connect = (item: BoardFigure | undefined, revision: number) => {
		if (item?.kind !== "note") return;
		if (!m.from || m.from === item.id) {
			m.from = m.from ? null : item.id;
			return;
		}
		const id = crypto.randomUUID();
		void apply(
			[
				{ kind: "arrow", id, from: m.from, to: item.id, text: "", color: m.color },
				{ kind: "focus", id },
			],
			revision,
		);
		setTool("point");
	};
	const point = (item: BoardFigure | undefined) => {
		if (item) m.color = item.color;
		select(item?.id ?? null);
	};
	const cancel = () => {
		if (gesture?.canvas.hasPointerCapture(gesture.pointer))
			gesture.canvas.releasePointerCapture(gesture.pointer);
		gesture = undefined;
		m.ghost = null;
		refresh();
	};
	node.addEventListener(
		"pointerdown",
		(e) => {
			const canvas =
				e.target instanceof Element ? e.target.closest<HTMLElement>("[data-wb-stage]") : null;
			if (!canvas || gesture || m.edit || m.confirming || !m.loaded || m.pending || e.button > 1)
				return;
			e.preventDefault();
			canvas.focus({ preventScroll: true });
			const box = canvas.getBoundingClientRect();
			const tool = e.button === 1 ? "pan" : m.tool;
			const x = e.clientX - box.left,
				y = e.clientY - box.top;
			const at = world(x, y);
			gesture = {
				pointer: e.pointerId,
				canvas,
				item: itemAt(e.target),
				tool,
				cam: m.camera,
				revision: m.board.document.revision,
				x,
				y,
				point: at,
				moved: false,
			};
			canvas.setPointerCapture(e.pointerId);
			if (tool === "pen")
				m.ghost = { kind: "line", id: crypto.randomUUID(), color: m.color, points: [at] };
		},
		{ signal },
	);
	node.addEventListener(
		"pointermove",
		(e) => {
			const g = gesture;
			if (!g || e.pointerId !== g.pointer) return;
			const box = g.canvas.getBoundingClientRect();
			const x = e.clientX - box.left,
				y = e.clientY - box.top;
			const dx = x - g.x,
				dy = y - g.y;
			if (!g.moved && Math.hypot(dx, dy) < 2) return;
			g.moved = true;
			if (g.tool === "pan" || (g.tool === "point" && !g.item)) {
				m.camera = { x: g.cam.x + dx, y: g.cam.y + dy, zoom: g.cam.zoom };
			} else if (g.tool === "point" && g.item && g.item.kind !== "arrow") {
				m.ghost = moved(g.item, Math.round(dx / g.cam.zoom), Math.round(dy / g.cam.zoom));
			} else if (g.tool === "pen" && m.ghost?.kind === "line") {
				const coords = world(x, y, g.cam);
				const last = m.ghost.points.at(-1);
				if (last && last[0] === coords[0] && last[1] === coords[1]) return;
				const points =
					m.ghost.points.length >= 512
						? m.ghost.points.filter((_, i) => i % 2 === 0)
						: m.ghost.points;
				m.ghost = { ...m.ghost, points: [...points, coords] };
			}
			refresh();
		},
		{ signal },
	);
	node.addEventListener(
		"pointercancel",
		(e) => {
			if (gesture?.pointer === e.pointerId) cancel();
		},
		{ signal },
	);
	node.addEventListener(
		"lostpointercapture",
		(e) => {
			if (gesture?.pointer === e.pointerId) cancel();
		},
		{ signal },
	);
	node.addEventListener(
		"pointerup",
		(e) => {
			const g = gesture;
			if (!g || e.pointerId !== g.pointer) return;
			const ghost = m.ghost;
			cancel();
			if (g.tool === "pan") return;
			if (ghost) {
				if (ghost.kind === "line" && ghost.points.length < 2) return;
				const changes: BoardOperation[] = [ghost];
				if (g.tool === "point") changes.push({ kind: "focus", id: ghost.id });
				void apply(changes, g.revision);
				return;
			}
			if (g.moved) return;
			if (g.tool === "note") newNote(g.point);
			else if (g.tool === "arrow") connect(g.item, g.revision);
			else if (g.tool === "erase" && g.item) remove(g.item);
			else if (g.tool === "point") point(g.item);
			refresh();
		},
		{ signal },
	);
	node.addEventListener(
		"dblclick",
		(e) => {
			if (
				m.edit ||
				!m.loaded ||
				m.confirming ||
				m.tool !== "point" ||
				!(e.target instanceof Element) ||
				!e.target.closest("[data-wb-stage]")
			)
				return;
			const item = itemAt(node.ownerDocument.elementFromPoint(e.clientX, e.clientY));
			const box = size();
			if (item && item.kind !== "line") edit(item);
			else if (!item) newNote(world(e.clientX - box.left, e.clientY - box.top));
		},
		{ signal },
	);
	node.addEventListener(
		"wheel",
		(e) => {
			if (
				!(e.target instanceof Element) ||
				!e.target.closest("[data-wb-stage]") ||
				gesture ||
				m.edit
			)
				return;
			e.preventDefault();
			const box = size();
			const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? box.height : 1;
			if (e.ctrlKey || e.metaKey)
				m.camera = zoomAt(
					m.camera,
					Math.exp(-e.deltaY * factor * 0.009),
					e.clientX - box.left,
					e.clientY - box.top,
				);
			else
				m.camera = {
					zoom: m.camera.zoom,
					x: m.camera.x - e.deltaX * factor,
					y: m.camera.y - e.deltaY * factor,
				};
			refresh();
		},
		{ signal, passive: false },
	);
	node.addEventListener(
		"click",
		(e) => {
			const el = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-wb]") : null;
			if (el?.dataset.wb && !el.hasAttribute("disabled")) toggle(el.dataset.wb, el);
			else if (e.detail === 0 && itemAt(e.target)) point(itemAt(e.target));
		},
		{ signal },
	);
	node.addEventListener(
		"submit",
		(e) => {
			e.preventDefault();
			const form = e.target;
			if (!(form instanceof HTMLFormElement)) return;
			if (form.dataset.wbForm === "ask") {
				const input = form.querySelector("input");
				if (!input?.value.trim() || input.readOnly) return;
				input.readOnly = true;
				void ask(input.value.trim()).then((ok) => {
					if (ok) input.value = "";
					input.readOnly = false;
					input.focus();
				});
			} else if (form.dataset.wbForm === "edit" && m.edit && !m.pending) {
				const { figure, revision } = m.edit;
				const text = form.querySelector("textarea")?.value.trim() ?? "";
				if (figure.kind === "note" && !text) {
					focusEditor();
					return;
				}
				void apply(
					[
						{ ...figure, text },
						{ kind: "focus", id: figure.id },
					],
					revision,
				).then((ok) => {
					if (ok) {
						m.edit = null;
						space()?.focus();
						refresh();
					} else if (m.edit && revision !== m.board.document.revision) {
						const next = m.board.document.figures.find((f) => f.id === figure.id);
						if (next && next.kind !== "line")
							m.edit = { figure: next, revision: m.board.document.revision };
						else if (!figure.text) m.edit = { figure, revision: m.board.document.revision };
					}
				});
			}
		},
		{ signal },
	);
	node.addEventListener(
		"cancel",
		(e) => {
			e.preventDefault();
			if (gesture) cancel();
			else if (m.edit) m.edit = null;
			else if (m.confirming) m.confirming = false;
			else if (m.panel) m.panel = null;
			else if (m.tool !== "point") setTool("point");
			else handle("close");
			refresh();
		},
		{ signal },
	);
	node.addEventListener(
		"keydown",
		(e) => {
			e.stopPropagation();
			if (e.isComposing) return;
			if (e.target instanceof HTMLTextAreaElement) {
				if (e.key === "Enter" && !e.shiftKey) {
					e.preventDefault();
					e.target.form?.requestSubmit();
				}
				return;
			}
			if (
				e.target instanceof HTMLInputElement ||
				e.target instanceof HTMLSelectElement ||
				m.edit ||
				m.confirming ||
				!m.loaded
			)
				return;
			const mod = e.ctrlKey || e.metaKey;
			const item = selected(m);
			const key = e.key.toLowerCase();
			if (mod && key === "z") {
				e.preventDefault();
				if (e.shiftKey ? m.board.redo : m.board.undo) history(e.shiftKey ? "redo" : "undo");
			} else if (mod && ["-", "+", "=", "0"].includes(key)) {
				e.preventDefault();
				if (key === "0") {
					frame(node, m);
					refresh();
				} else zoom(key === "-" ? 1 / 1.2 : 1.2);
			} else if (key === "delete" || key === "backspace") {
				if (item) {
					e.preventDefault();
					remove(item);
				}
			} else if (key === "enter" || key === " ") {
				const f = itemAt(e.target);
				if (f) {
					e.preventDefault();
					if (m.tool === "arrow") connect(f, m.board.document.revision);
					else if (key === "enter" && f.kind !== "line") edit(f);
					else point(f);
					refresh();
				} else if (e.target === space() && key === "enter") {
					if (item && item.kind !== "line") edit(item);
					else if (!item) {
						const box = size();
						newNote(world(box.width / 2, box.height / 2));
					}
				}
			} else if (item && item.kind !== "arrow" && key.startsWith("arrow")) {
				e.preventDefault();
				const step = e.shiftKey ? 16 : 2;
				const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0;
				const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0;
				void apply([moved(item, dx, dy)], m.board.document.revision);
			}
		},
		{ signal },
	);
}

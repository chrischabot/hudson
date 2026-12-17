import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import type { BoardChange, MarkBody } from "@hudson/protocol/studio";
import * as Schema from "effect/Schema";
import type { InboxEvent, InboxViewData } from "../inbox/model.ts";
import { previewLink } from "../review/link.ts";
import { type BoardView, frameKey, pathOf, picturesOn, SHARE } from "./model.ts";

const decode: (value: unknown) => SspResult<"studio.board"> = Schema.decodeUnknownSync(
	sspMethodTable["studio.board"].result as Schema.Decoder<SspResult<"studio.board">>,
);
const decodePoster = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.NullOr(Schema.String) }));
const POINTS = 300;
const newMark = () => crypto.randomUUID();

export function attachBoard(host: {
	readonly win: Window;
	readonly doc: Document;
	readonly signal: AbortSignal;
	readonly view: () => InboxViewData;
	readonly patch: (change: Partial<InboxViewData>) => void;
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly mutate: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly post: (path: string, body: unknown) => Promise<Response>;
}) {
	const { doc, signal, win } = host;
	let current: string | null = null;
	const board = () => host.view().board;
	const patchBoard = (change: Partial<BoardView>) => {
		const now = board();
		if (now !== null) host.patch({ board: { ...now, ...change } });
	};
	const focus = (name: string) =>
		win.requestAnimationFrame(() =>
			doc.querySelector<HTMLElement>(`[data-board-focus="${CSS.escape(name)}"]`)?.focus(),
		);

	const posters = async (threadId: string) => {
		const now = board();
		for (const { artifact, body } of now ? picturesOn(now.sitting) : []) {
			if (artifact === null || board()?.posters[body.digest]) continue;
			const url = await host
				.post("/room/preview", { source: artifact.source, digest: body.digest })
				.then(async (response) => decodePoster(await response.json()).url)
				.catch(() => null);
			if (current !== threadId) return;
			patchBoard({ posters: { ...board()?.posters, [body.digest]: url } });
		}
	};
	const show = (threadId: string, value: unknown) => {
		const { sitting } = decode(value);
		if (current !== threadId) return;
		if (sitting === null) return host.patch({ board: null });
		const now = board();
		if (now?.threadId === threadId && now.sitting.revision > sitting.revision) return;
		host.patch({
			board:
				now?.threadId === threadId
					? { ...now, sitting }
					: {
							threadId,
							sitting,
							tool: "look",
							draft: null,
							details: [],
							adding: picturesOn(sitting).length === 0,
							allowing: false,
							posters: {},
							message: null,
						},
		});
		void posters(threadId);
	};
	const load = async (threadId: string) =>
		show(threadId, await host.query("studio.board", { threadId }));
	const follow = (threadId: string | null) => {
		if (threadId === current) return;
		current = threadId;
		if (board() !== null) host.patch({ board: null });
		if (threadId !== null) void load(threadId).catch(() => undefined);
	};
	const change = async (next: BoardChange) => {
		const { threadId } = board() ?? {};
		if (!threadId) return;
		show(threadId, await host.mutate("studio.mark", { threadId, change: next }));
	};
	const add = (body: MarkBody) => change({ do: "add", markId: newMark(), body });

	const describe = async (on: string) => {
		const details = (await previewLink(frameKey(on))?.ask("targets")) ?? [];
		if (board()?.draft?.on === on) patchBoard({ details: details.slice(0, 40) });
	};
	const startNote = (on: string, spot: { x: number; y: number } | null, detail: string) => {
		patchBoard({ draft: { on, spot, detail, text: "" }, details: [], message: null });
		focus("note");
		void describe(on);
	};
	const handle = async (event: InboxEvent): Promise<void> => {
		const now = board();
		if (now === null) return;
		const { id = "", value = "" } = event;
		const { draft, sitting, threadId } = now;
		switch (id) {
			case "tool":
				return patchBoard({ tool: now.tool === value ? "look" : (value as BoardView["tool"]) });
			case "adding":
				return patchBoard({ adding: !now.adding });
			case "allowing":
				return patchBoard({ allowing: !now.allowing });
			case "allow":
				show(
					threadId,
					await host.mutate("studio.allow", { threadId, pictures: Number(value) || 0 }),
				);
				return patchBoard({ allowing: false });
			case "picture": {
				const picture = sitting.pictures.find(({ digest }) => digest === value);
				if (!picture) return;
				const { artifact: _artifact, at, digest, kind, label } = picture;
				await add({
					kind: "picture",
					digest,
					label,
					picture: kind,
					...(at === undefined ? {} : { at }),
				});
				return patchBoard({ adding: false });
			}
			case "note":
				return startNote(value, null, "");
			case "note-where": {
				const spot = now.details[Number(value)];
				const frame = previewLink(frameKey(draft?.on ?? ""))?.frame;
				if (!draft) return;
				return patchBoard({
					draft: {
						...draft,
						detail: spot?.label ?? "",
						spot:
							spot && frame
								? {
										x: Math.round(((spot.left + spot.width / 2) / frame.clientWidth) * SHARE),
										y: Math.round(((spot.top + spot.height / 2) / frame.clientHeight) * SHARE),
									}
								: null,
					},
				});
			}
			case "note-text":
				return draft ? patchBoard({ draft: { ...draft, text: value } }) : undefined;
			case "note-cancel":
				return patchBoard({ draft: null });
			case "note-save": {
				if (!draft?.text.trim()) return;
				const { on, spot, text } = draft;
				const inside = spot && spot.x >= 0 && spot.y >= 0 && spot.x <= SHARE && spot.y <= SHARE;
				await add({
					kind: "note",
					on,
					detail: draft.detail.slice(0, 200),
					spot: inside ? spot : null,
					text: text.trim().slice(0, 1000),
				});
				patchBoard({ draft: null, tool: "look" });
				return void focus(`tile-${on}`);
			}
			case "earlier": {
				const order = picturesOn(sitting).map(({ markId }) => markId);
				const before = order[order.indexOf(value) - 1];
				return before ? change({ do: "move", markId: value, before }) : undefined;
			}
			case "remove":
				return change({ do: "remove", markId: value });
			case "undo":
			case "redo":
				return change({ do: id });
		}
	};
	const run = (event: InboxEvent) =>
		handle(event).catch(() =>
			patchBoard({ message: "That didn’t reach the board. Nothing was changed." }),
		);

	let stroke: { on: string; ink: Element; points: [number, number][] } | undefined;
	const shareAt = (ink: Element, event: PointerEvent): [number, number] => {
		const box = ink.getBoundingClientRect();
		const share = (at: number, size: number) =>
			Math.round(Math.min(1, Math.max(0, at / size)) * SHARE);
		return [share(event.clientX - box.left, box.width), share(event.clientY - box.top, box.height)];
	};
	const inkOf = (event: Event) =>
		(event.target as Element | null)?.closest?.<HTMLElement>('[data-slot="board-ink"]') ?? null;
	const listen = (type: string, handler: (event: PointerEvent) => void) =>
		doc.addEventListener(type, handler as (event: Event) => void, { signal });
	listen("pointerdown", (event) => {
		const ink = inkOf(event);
		const { tool } = board() ?? {};
		const on = ink?.dataset.boardTile;
		if (!ink || !on || event.button !== 0) return;
		const at = shareAt(ink, event);
		if (tool === "draw") {
			event.preventDefault();
			ink.setPointerCapture(event.pointerId);
			stroke = { on, ink, points: [at] };
		} else if (tool === "note") {
			event.preventDefault();
			const link = previewLink(frameKey(on));
			const [x, y] = at;
			const point = {
				x: (x / SHARE) * (link?.frame.clientWidth ?? 0),
				y: (y / SHARE) * (link?.frame.clientHeight ?? 0),
			};
			void Promise.resolve(link?.ask("hit", point)).then((spot) =>
				startNote(on, { x, y }, spot?.label ?? ""),
			);
		}
	});
	listen("pointermove", (event) => {
		if (!stroke) return;
		stroke.points.push(shareAt(stroke.ink, event));
		stroke.ink.querySelector("[data-live]")?.setAttribute("d", pathOf(stroke.points));
	});
	listen("pointerup", () => {
		if (!stroke) return;
		const { ink, on, points } = stroke;
		stroke = undefined;
		const step = Math.max(1, Math.ceil(points.length / POINTS));
		const kept = points.filter((_, index) => index % step === 0 || index === points.length - 1);
		void run({ kind: "board", id: "line" })
			.then(() => (kept.length > 1 ? add({ kind: "line", on, points: kept }) : undefined))
			.catch(() => patchBoard({ message: "That line didn’t reach the board. Draw it again." }))
			.finally(() => ink.querySelector("[data-live]")?.setAttribute("d", ""));
	});

	return {
		follow,
		handle: run,
		refresh: async () => {
			if (current !== null && board() !== null) await load(current).catch(() => undefined);
		},
	};
}

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	BoardDocument,
	type BoardEdit,
	type BoardFigure,
	type BoardState,
} from "@hudson/platform/whiteboard";
import * as Schema from "effect/Schema";
import { writeFileAtomic } from "../native.ts";

type Figures = BoardDocument["figures"];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(BoardDocument), {
	onExcessProperty: "error",
});

export class BoardFault extends Error {}

function validate(figures: Figures) {
	if (figures.length > 160)
		throw new BoardFault("This board has room for 160 objects. Remove a few to keep drawing.");
	const ids = new Set<string>();
	const notes = new Set<string>();
	let points = 0;
	for (const item of figures) {
		if (ids.has(item.id)) throw new BoardFault("Every object on the board needs a distinct name.");
		ids.add(item.id);
		if (item.kind === "note") notes.add(item.id);
		if (item.kind === "line") points += item.points.length;
	}
	if (points > 24000)
		throw new BoardFault("There are too many strokes on this board. Erase some ink first.");
	for (const item of figures) {
		if (
			item.kind === "arrow" &&
			(item.from === item.to || !notes.has(item.from) || !notes.has(item.to))
		)
			throw new BoardFault("An arrow needs two different notes on this board.");
	}
}

export function boardPath(root: string, owner: string, threadId: string) {
	const key = createHash("sha256").update(owner).digest("hex");
	const dir = join(root, "whiteboards", key);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return join(dir, `${threadId}.json`);
}

export class Drawing {
	private document: BoardDocument;
	private selection: string | null = null;
	private past: Figures[] = [];
	private future: Figures[] = [];

	constructor(readonly path: string) {
		if (!existsSync(path)) {
			this.document = { revision: 0, figures: [] };
			return;
		}
		try {
			if (statSync(path).size > 1_500_000) throw new BoardFault("Too large");
			this.document = decode(readFileSync(path, "utf8"));
			validate(this.document.figures);
		} catch {
			throw new BoardFault("Hudson could not read this whiteboard. The saved copy is untouched.");
		}
	}

	state(): BoardState {
		return {
			document: this.document,
			selection: this.selection,
			undo: this.past.length > 0,
			redo: this.future.length > 0,
		};
	}

	select(id: string | null) {
		if (id !== null && !this.document.figures.some((item) => item.id === id))
			throw new BoardFault("That object has been removed. Select another.");
		this.selection = id;
	}

	private check(revision: number) {
		if (this.document.revision !== revision)
			throw new BoardFault("The whiteboard changed. Try that edit again on the latest drawing.");
	}

	private commit(
		figures: Figures,
		selection: string | null,
		operation: "change" | "undo" | "redo",
	) {
		validate(figures);
		if (selection !== null && !figures.some((item) => item.id === selection))
			throw new BoardFault("That object is no longer on the whiteboard.");
		const next = { revision: this.document.revision + 1, figures };
		const previous = this.document.figures;
		try {
			writeFileAtomic(this.path, Buffer.from(JSON.stringify(next)));
		} catch {
			throw new BoardFault("Hudson couldn’t save that edit. Check free space and try again.");
		}
		if (operation === "undo") {
			this.past.pop();
			this.future.push(previous);
		} else {
			if (operation === "redo") this.future.pop();
			else this.future = [];
			this.past.push(previous);
			if (this.past.length > 64) this.past.shift();
		}
		this.document = next;
		this.selection = selection;
	}

	history(op: "undo" | "redo" | "clear", revision: number) {
		this.check(revision);
		const figures = op === "clear" ? [] : op === "undo" ? this.past.at(-1) : this.future.at(-1);
		if (!figures) throw new BoardFault("There is no earlier edit in this direction.");
		this.commit(figures, null, op === "clear" ? "change" : op);
	}

	edit({ revision, changes }: BoardEdit) {
		this.check(revision);
		const current = new Map<string, BoardFigure>(
			this.document.figures.map((item) => [item.id, item]),
		);
		let selected = this.selection;
		let frame = false;
		let changed = false;
		for (const op of changes) {
			if (op.kind === "focus") {
				selected = op.id;
				frame = true;
				continue;
			}
			changed = true;
			const before = current.get(op.id);
			if (op.kind === "remove") {
				if (!before) throw new BoardFault("That object has already been erased.");
				current.delete(op.id);
				for (const [id, f] of current)
					if (f.kind === "arrow" && (f.from === op.id || f.to === op.id)) current.delete(id);
				if (selected && !current.has(selected)) selected = null;
				continue;
			}
			if (before && before.kind !== op.kind)
				throw new BoardFault("An existing object can only be edited as the same kind of object.");
			current.set(op.id, op);
		}
		if (changed) this.commit([...current.values()], selected, "change");
		else this.select(selected);
		return frame;
	}
}

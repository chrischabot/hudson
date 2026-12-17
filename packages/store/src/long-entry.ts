import type { MaterializedTranscriptEntry } from "./transcript.ts";

const FIRST_KEEP = 60_000;
const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

function shortened(value: unknown, keep: number): unknown {
	if (typeof value === "string") {
		if (value.length <= keep) return value;
		const head = value.slice(0, Math.ceil(keep * 0.7)).toWellFormed();
		const tail = value.slice(value.length - Math.floor(keep * 0.3)).toWellFormed();
		const lines = value.slice(head.length, value.length - tail.length).split("\n").length;
		return `${head}\n\n[${lines.toLocaleString("en-GB")} lines in the middle are too much to show here.]\n\n${tail}`;
	}
	if (Array.isArray(value)) return value.map((entry) => shortened(entry, keep));
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [key, shortened(entry, keep)]),
	);
}

// invariant(mission-control-15): one message that is longer than a page must never close the conversation. Its beginning and its end are shown, and it says how much is left out. What is stored stays whole.
export function shortenEntry(
	entry: MaterializedTranscriptEntry,
	maxBytes: number,
): MaterializedTranscriptEntry {
	for (let keep = FIRST_KEEP; keep >= 200; keep = Math.floor(keep / 2)) {
		const short = shortened(entry, keep) as MaterializedTranscriptEntry;
		if (sizeOf(short) <= maxBytes) return short;
	}
	const { model: _model, ...rest } = entry;
	return { ...rest, payload: { v: 1, text: "[This message is too long to show here.]" } };
}

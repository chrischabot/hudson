import { type BoardCitation, privateBoardText } from "@hudson/platform/whiteboard";
import { toToolJsonSchema } from "@hudson/protocol/schema";
import * as Schema from "effect/Schema";
import { BoardFault } from "./document.ts";
import { openingSearch } from "./opening.ts";

export interface SourceIndex {
	readonly paths: readonly string[];
	readonly partial: boolean;
	readonly verify: () => Promise<void>;
	readonly read: (key: string) => Promise<string | undefined>;
}

const filter = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(470)));
const offset = Schema.optionalKey(
	Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24000 })),
);
const List = Schema.Struct({ filter, offset });
const Search = Schema.Struct({
	filter,
	offset,
	query: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(160)),
});
const Read = Schema.Struct({
	path: Schema.NonEmptyString.check(Schema.isMaxLength(470)),
	line: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 524288 })),
});
const tool = (name: string, description: string, schema: Schema.Top) => ({
	type: "function",
	name,
	description,
	deferLoading: false,
	inputSchema: toToolJsonSchema(schema),
});
export const workerTools = [
	tool(
		"list_sources",
		"List relative paths in this assignment. Optional filter matches part of a path. Offset skips paths.",
		List,
	),
	tool(
		"search_sources",
		"Literal, case-insensitive search of source text. Query is a phrase or symbol, not a regex. Optional filter narrows paths. Results include evidence IDs.",
		Search,
	),
	tool(
		"read_source",
		"Read an excerpt at a listed path, starting at line 1 or another line. Returns an evidence ID to cite.",
		Read,
	),
];
const strict = { onExcessProperty: "error" } as const;
const pathsFor = (index: SourceIndex, filter?: string) =>
	filter ? index.paths.filter((p) => p.toLowerCase().includes(filter.toLowerCase())) : index.paths;

export class Evidence {
	private readonly seen = new Map<string, BoardCitation>();
	private readonly cache = new Map<string, Promise<string | undefined>>();
	private characters = 0;
	private calls = 0;
	private sent = 0;
	constructor(
		private readonly index: SourceIndex,
		private readonly signal: AbortSignal,
	) {}

	private async load(key: string) {
		this.signal.throwIfAborted();
		let value = this.cache.get(key);
		if (!value) {
			if (this.characters >= 32 * 1024 * 1024 || this.cache.size >= 8000) return;
			value = this.index.read(key).then((text) => {
				this.characters += text?.length ?? 0;
				return text;
			});
			this.cache.set(key, value);
		}
		return value;
	}

	private cite(path: string, first: number, excerpt: string) {
		const last = first + excerpt.split("\n").length - 1;
		const location = `${path}:${first}${last > first ? `-${last}` : ""}`;
		const evidenceId = `E${this.seen.size + 1}`;
		const citation = { location, excerpt };
		this.seen.set(evidenceId, citation);
		return { evidenceId, ...citation };
	}

	async initial(question: string, hints: readonly string[]) {
		const search = openingSearch(question, hints);
		const paths = search.paths(this.index.paths);
		const scanned = [];
		for (let i = 0; i < paths.length; i += 4) {
			this.signal.throwIfAborted();
			const group = await Promise.all(
				paths.slice(i, i + 4).map(async ({ path, rank }) => {
					const text = await this.load(path).catch(() => undefined);
					return text ? [search.scan(path, rank, text)] : [];
				}),
			);
			scanned.push(...group.flat());
		}
		await this.index.verify();
		this.signal.throwIfAborted();
		const matches = scanned.flatMap(search.excerpts);
		const initial = [];
		let remaining = 4200;
		for (const { path, first, excerpt } of matches.sort((a, b) => b.rank - a.rank)) {
			if (!excerpt || privateBoardText(excerpt) || excerpt.length + path.length > remaining)
				continue;
			initial.push(this.cite(path, first, excerpt));
			remaining -= path.length + excerpt.length;
			if (initial.length === 5) break;
		}
		this.sent += JSON.stringify(initial).length;
		return initial;
	}

	private async lookup(name: string, args: unknown) {
		if (name === "list_sources") {
			const { filter, offset = 0 } = Schema.decodeUnknownSync(List)(args, strict);
			const paths = pathsFor(this.index, filter);
			const listed: string[] = [];
			let length = 0;
			for (const path of paths.slice(offset, offset + 80)) {
				length += path.length;
				if (length > 4800) break;
				listed.push(path);
			}
			return {
				paths: listed,
				next: offset + listed.length < paths.length ? offset + listed.length : null,
				partial: this.index.partial,
			};
		}
		if (name === "read_source") {
			const { path, line } = Schema.decodeUnknownSync(Read)(args, strict);
			if (!this.index.paths.includes(path)) throw new BoardFault("Use a path from list_sources.");
			const text = await this.load(path);
			if (!text) throw new BoardFault("This source is unavailable or private. Choose another.");
			const lines = text.split(/\r?\n/u);
			const excerpt = lines
				.slice(line - 1, line + 38)
				.join("\n")
				.slice(0, 1500)
				.trimEnd();
			if (!excerpt.trim()) throw new BoardFault("No text at this line. Choose another line.");
			return { ...this.cite(path, line, excerpt), totalLines: lines.length };
		}
		if (name !== "search_sources")
			throw new BoardFault("This assignment only allows source reads.");
		const { filter, offset = 0, query } = Schema.decodeUnknownSync(Search)(args, strict);
		const paths = pathsFor(this.index, filter);
		const term = query.toLowerCase();
		if (!term.trim()) throw new BoardFault("Search for a word or symbol.");
		const hits = [];
		let i = offset;
		let partial = this.index.partial;
		for (; i < paths.length && i < offset + 8000 && hits.length < 14; i += 8) {
			this.signal.throwIfAborted();
			if (this.characters >= 32 * 1024 * 1024 || this.cache.size >= 8000) {
				partial = true;
				break;
			}
			const group = paths.slice(i, i + 8);
			const texts = await Promise.all(group.map((path) => this.load(path)));
			for (const [j, path] of group.entries()) {
				const text = texts[j];
				if (!text?.toLowerCase().includes(term)) continue;
				const lines = text.split(/\r?\n/u);
				for (const [number, line] of lines.entries()) {
					const match = line.toLowerCase().indexOf(term);
					if (match < 0) continue;
					hits.push(
						this.cite(
							path,
							number + 1,
							line.slice(Math.max(0, match - 80), match + term.length + 110),
						),
					);
					if (hits.length >= 14) break;
				}
				if (hits.length >= 14) break;
			}
		}
		return {
			hits,
			partial: partial || hits.length >= 14 || i < paths.length,
			next: i < paths.length ? i : null,
		};
	}

	async run(name: string, args: unknown) {
		if (++this.calls > 14 || this.sent > 38000)
			throw new BoardFault("Read budget reached. Report what you verified so far.");
		const output = await this.lookup(name, args);
		await this.index.verify();
		this.signal.throwIfAborted();
		this.sent += JSON.stringify(output).length;
		return output;
	}

	citations(ids: readonly string[]) {
		const citations = [...new Set(ids)].map((id) => {
			const source = this.seen.get(id);
			if (!source || privateBoardText(source.excerpt))
				throw new BoardFault("A worker cited an unverified source.");
			return source;
		});
		return citations;
	}
}

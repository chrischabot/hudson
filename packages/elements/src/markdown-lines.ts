export interface LineSpan {
	readonly text: string;
	readonly start: number;
	readonly end: number;
	readonly hasNewline: boolean;
}

export function scanLines(source: string, fromOffset: number): readonly LineSpan[] {
	const lines: LineSpan[] = [];
	let pos = fromOffset;
	while (pos < source.length) {
		const nl = source.indexOf("\n", pos);
		if (nl === -1) {
			lines.push({
				text: source.slice(pos).replace(/\r$/, ""),
				start: pos,
				end: source.length,
				hasNewline: false,
			});
			break;
		}
		lines.push({
			text: source.slice(pos, nl).replace(/\r$/, ""),
			start: pos,
			end: nl + 1,
			hasNewline: true,
		});
		pos = nl + 1;
	}
	return lines;
}

// invariant(05 §4.2): a line still missing its newline can be reclassified by the next delta, so it never closes or settles a block before finalize
export function isUndecidedLine(line: LineSpan, isFinal: boolean): boolean {
	return !line.hasNewline && !isFinal;
}

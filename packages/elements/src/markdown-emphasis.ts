function wordAt(text: string, index: number) {
	const unit = text.charCodeAt(index);
	const point = text.codePointAt(unit >= 0xdc00 && unit <= 0xdfff ? index - 1 : index);
	return point !== undefined && /[\p{L}\p{M}\p{N}_]/u.test(String.fromCodePoint(point));
}

function opens(text: string, at: number, width: number) {
	const next = text[at + width];
	return next !== undefined && !/[\s_]/u.test(next) && !wordAt(text, at - 1);
}

export function underscoreClose(text: string, start: number, width: number): number {
	if (!opens(text, start, width)) return -1;
	const marker = width === 2 ? "__" : "_";
	let next = start + width;
	while (next < text.length) {
		const index = text.indexOf(marker, next);
		if (index === -1) break;
		next = index + width;
		let before = index;
		while (text[before - 1] === "\\") before--;
		if ((index - before) % 2) continue;
		if (!/[\s_]/u.test(text[index - 1] ?? "") && !wordAt(text, next)) return index;
		if (opens(text, index, width)) break;
	}
	return -1;
}

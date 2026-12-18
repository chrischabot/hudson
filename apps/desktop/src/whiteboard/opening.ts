const common = new Set(
	"about after again also and are before between can check code compare could did does draw evidence file find for from have how into investigate its our please project show than that the their these they this to use was what when where which who why will with would you".split(
		" ",
	),
);

function words(value: string) {
	return (
		value
			.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
			.toLowerCase()
			.match(/[\p{L}\p{N}]{3,}/gu) ?? []
	);
}

export function openingSearch(question: string, hints: readonly string[]) {
	const weights = new Map<string, number>();
	for (const term of words(question)) {
		if (!common.has(term)) weights.set(term, term.length > 5 ? 2 : 1);
		if (weights.size >= 16) break;
	}
	for (const hint of hints) {
		const term = hint.trim().toLowerCase();
		if (term.length >= 2) weights.set(term, 6);
	}
	const terms = Array.from(weights, ([term, weight]) => ({ term, weight, frequency: 0 }));
	const paths = (paths: readonly string[]) =>
		terms.length
			? paths
					.map((path) => {
						const name = path.toLowerCase();
						let rank = 0;
						for (const { term, weight } of terms) if (name.includes(term)) rank += weight;
						return { path, rank };
					})
					.sort((a, b) => b.rank - a.rank)
					.slice(0, 16)
			: [];
	const scan = (path: string, rank: number, text: string) => {
		const lines = text.split(/\r?\n/u, 2048);
		const matches = [];
		for (const [line, content] of lines.entries()) {
			if (!content || content.length > 1000) continue;
			const lower = content.toLowerCase();
			const hits = terms.filter(({ term }) => lower.includes(term));
			if (!hits.length) continue;
			for (const hit of hits) hit.frequency++;
			matches.push({ line, hits, literal: /\d/u.test(content) });
		}
		return { path, rank, lines, matches };
	};
	const excerpts = ({ path, rank, lines, matches }: ReturnType<typeof scan>) => {
		const ranked = matches.map(({ line, hits, literal }) => {
			const score = hits.reduce((n, hit) => n + hit.weight / Math.sqrt(hit.frequency), 0);
			return { line, score: literal ? score * 1.4 : score };
		});
		const result: { path: string; rank: number; first: number; last: number; excerpt: string }[] =
			[];
		for (const match of ranked.sort((a, b) => b.score - a.score)) {
			if (result.some((r) => match.line + 1 >= r.first - 6 && match.line + 1 <= r.last + 6))
				continue;
			let first = match.line;
			let last = first;
			let length = lines[first]?.length ?? 0;
			for (let step = 1; step <= 6; step++) {
				const next = lines[last + 1];
				const previous = lines[first - 1];
				if (next !== undefined && next.length + length + 1 <= 1000) {
					last++;
					length += next.length + 1;
				}
				if (previous !== undefined && previous.length + length + 1 <= 1000) {
					first--;
					length += previous.length + 1;
				}
			}
			const excerpt = lines
				.slice(first, last + 1)
				.join("\n")
				.trimEnd();
			result.push({
				path,
				first: first + 1,
				last: last + 1,
				excerpt,
				rank: match.score * (1 + Math.min(rank, 8) / 16),
			});
			if (result.length === 2) break;
		}
		return result;
	};
	return { paths, scan, excerpts };
}

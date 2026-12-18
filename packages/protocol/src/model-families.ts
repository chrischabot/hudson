export const MODEL_FAMILIES = ["pro", "codex", "vision", "mini"] as const;

interface ParsedModelVersion {
	readonly family: string;
	readonly major: bigint;
	readonly minor: bigint;
}

export function parseModelVersion(slug: string): ParsedModelVersion | undefined {
	const match = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/u.exec(slug);
	if (!match?.[1] || !match[3]) return undefined;
	return { family: match[3], major: BigInt(match[1]), minor: BigInt(match[2] ?? "0") };
}

export function newestFamily<T>(
	models: readonly T[],
	family: string,
	id: (model: T) => string,
): T | undefined {
	let latest: { model: T; major: bigint; minor: bigint } | undefined;
	for (const model of models) {
		const version = parseModelVersion(id(model));
		if (!version || version.family !== family) continue;
		if (
			!latest ||
			version.major > latest.major ||
			(version.major === latest.major && version.minor > latest.minor)
		) {
			latest = { model, major: version.major, minor: version.minor };
		}
	}
	return latest?.model;
}

// invariant(mission-control-10): an account that offers only models released after this build still gets an answer. Providers list the most capable first. An account with any familiar model keeps the rule that nothing stands in for a missing one.
export function unfamiliarModel<T extends { readonly slug: string }>(
	available: readonly T[],
	cheapest = false,
): T | undefined {
	const known: readonly string[] = MODEL_FAMILIES;
	if (available.some(({ slug }) => known.includes(parseModelVersion(slug)?.family ?? "")))
		return undefined;
	return cheapest ? available.at(-1) : available[0];
}

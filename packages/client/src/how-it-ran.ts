import type { RunRecord } from "@hudson/protocol/model-roles";

const EFFORTS: Readonly<Record<string, string>> = { xhigh: "extra high" };
const NOTES: Readonly<Record<NonNullable<RunRecord["note"]>, string>> = {
	fast_unavailable: "Fast isn’t available here, so this ran at the usual speed.",
	fast_limit: "Today’s fast replies are used up, so this ran at the usual speed.",
	fast_unverified: "Hudson couldn’t check your fast limit, so this ran at the usual speed.",
};

const modelName = (slug: string) =>
	slug
		.replace(/^gpt-/u, "GPT-")
		.replace(/-([a-z])/gu, (_, letter: string) => ` ${letter.toUpperCase()}`);

export function howItRan(payload: Readonly<Record<string, unknown>>): string | undefined {
	const run = payload.run as Partial<RunRecord> | undefined;
	if (typeof payload.modelId !== "string" || typeof run?.effort !== "string") return undefined;
	const fast = run.speed === "fast";
	const exception = run.note
		? NOTES[run.note]
		: fast && run.served === "standard"
			? "Fast was asked for. It ran at the usual speed."
			: fast && run.served === "unconfirmed"
				? "Fast was asked for. The speed wasn’t confirmed."
				: "";
	return [
		[
			modelName(payload.modelId),
			`${EFFORTS[run.effort] ?? run.effort} effort`,
			...(run.served === "fast" ? ["fast"] : []),
		].join(" · "),
		exception,
	]
		.filter(Boolean)
		.join("\n");
}

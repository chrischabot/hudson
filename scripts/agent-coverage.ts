import { existsSync, readFileSync, writeFileSync } from "node:fs";

type Receipts = {
	completed: number;
	failed: number;
	bounded: number;
	saved: number;
	times: number[];
};

const emptyReceipts = (): Receipts => ({
	completed: 0,
	failed: 0,
	bounded: 0,
	saved: 0,
	times: [],
});

type JourneyOutcome = {
	journey: string;
	name: string;
	outcome: "failed" | "bounded" | "saved";
	expected: number;
	observed: number;
};

const timing = (times: number[]) => {
	if (!times.length) return undefined;
	const sorted = times.sort((a, b) => a - b);
	const percentile = (fraction: number) => sorted[Math.ceil(fraction * times.length) - 1];
	return { n: times.length, p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) };
};

export function reportAgentCoverage(
	observed: string,
	{
		requiredByRole,
		requiredToolResults: required,
		expectedAgentOutcomes,
	}: typeof import("../e2e/runner/agent-contract.ts"),
	destination?: string,
) {
	const outcomes = new Map<string, JourneyOutcome>();
	const outcomeRow = (journey: string, name: string, outcome: JourneyOutcome["outcome"]) => {
		const key = `${journey}\t${name}\t${outcome}`;
		const current = outcomes.get(key);
		if (current) return current;
		const row = { journey, name, outcome, expected: 0, observed: 0 };
		outcomes.set(key, row);
		return row;
	};
	for (const [file, controls] of Object.entries(expectedAgentOutcomes))
		for (const outcome of ["failed", "bounded", "saved"] as const)
			for (const [name, count] of Object.entries(controls[outcome] ?? {}))
				outcomeRow(file, name, outcome).expected = count;
	const byName = new Map<string, Receipts & { paired: number }>();
	const byJourney = new Map<
		string,
		{ journey: string; name: string; modelResults: number; ownerReceipts: number }
	>();
	const roles = new Map<string, Map<string, Receipts>>();
	const unexpectedCompletions: { journey: string; name: string; role: string }[] = [];
	for (const [role, names] of Object.entries(requiredByRole))
		roles.set(role, new Map(names.map((name) => [name, emptyReceipts()])));
	for (const name of required) byName.set(name, { paired: 0, ...emptyReceipts() });
	const lines = existsSync(observed) ? readFileSync(observed, "utf8").split("\n") : [];
	for (const line of lines) {
		const [status, name, elapsed, output, role, journey, kind] = line.split("\t");
		if (name && journey) {
			const key = `${journey}\t${name}`;
			const calls = byJourney.get(key) ?? { journey, name, modelResults: 0, ownerReceipts: 0 };
			if (status === "paired") calls.modelResults++;
			if (status === "completed" || status === "failed") calls.ownerReceipts++;
			byJourney.set(key, calls);
		}
		if (name && kind !== "wrapper") {
			if (status === "failed") outcomeRow(journey || "unknown", name, "failed").observed++;
			if (status === "completed" && (output === "bounded" || output === "saved"))
				outcomeRow(journey || "unknown", name, output).observed++;
		}
		if (!name) continue;
		const aggregate = byName.get(name);
		if (!aggregate) continue;
		if (status === "paired") aggregate.paired++;
		if (status !== "completed" && status !== "failed") continue;
		const declared = roles.get(role ?? "")?.get(name);
		if (status === "completed" && !declared)
			unexpectedCompletions.push({ journey: journey || "unknown", name, role: role || "unknown" });
		for (const counts of [aggregate, declared]) {
			if (!counts) continue;
			counts[status]++;
			if (status !== "completed") continue;
			if (output === "bounded" || output === "saved") counts[output]++;
			if (elapsed && /^\d+$/u.test(elapsed)) counts.times.push(Number(elapsed));
		}
	}
	const tools = [...byName].map(([name, { times, ...counts }]) => ({
		name,
		...counts,
		unconfirmed: counts.paired - counts.completed - counts.failed,
		elapsedMs: timing(times),
	}));
	const absent = tools.filter((t) => !t.paired).map((t) => t.name);
	const incomplete = tools.filter((t) => !t.completed).map((t) => t.name);
	const failedOnly = tools.filter((t) => t.failed && !t.completed).map((t) => t.name);
	const missing = tools.filter((t) => t.paired && !t.completed && !t.failed).map((t) => t.name);
	const roleCoverage = [...roles].map(([role, receipts]) => {
		const tools = [...receipts].map(([name, { times, ...counts }]) => ({
			name,
			...counts,
			elapsedMs: timing(times),
		}));
		const completedTools = tools.filter((t) => t.completed).map((t) => t.name);
		const missing = tools.filter((t) => !t.completed).map((t) => t.name);
		return {
			role,
			required: tools.length,
			completed: completedTools.length,
			completedTools,
			missing,
			failedOnly: tools.filter((t) => t.failed && !t.completed).map((t) => t.name),
			tools,
		};
	});
	const unconfirmed = tools.filter((t) => t.unconfirmed !== 0);
	const unmatched = [...byJourney.values()].filter(
		(item) => item.modelResults !== item.ownerReceipts,
	);
	const untimed = tools.filter((t) => (t.elapsedMs?.n ?? 0) !== t.completed);
	const journeyOutcomes = [...outcomes.values()];
	const changed = journeyOutcomes.filter((row) => row.expected !== row.observed);
	const summary = {
		required: tools.length,
		paired: tools.length - absent.length,
		completed: tools.length - incomplete.length,
		requiredRoleTools: roleCoverage.reduce((sum, item) => sum + item.required, 0),
		completedRoleTools: roleCoverage.reduce((sum, item) => sum + item.completed, 0),
	};
	console.log(
		`Agent journeys returned results to the model for ${summary.paired}/${summary.required} built-in tool names.`,
	);
	console.log(
		`Owner transcripts confirmed completed calls for ${summary.completed}/${summary.required} built-in tool names.`,
	);
	console.log(
		`Confirmed ${summary.completedRoleTools}/${summary.requiredRoleTools} role and tool combinations.`,
	);
	for (const entry of roleCoverage)
		if (entry.missing.length)
			console.error(`No completed ${entry.role} call for ${entry.missing.join(", ")}.`);
	for (const { journey, role, name } of unexpectedCompletions)
		console.error(`e2e/${journey} completed ${name} outside the declared ${role} toolkit.`);
	if (unconfirmed.length)
		console.error(
			`Calls without matching owner receipts for ${unconfirmed.map((t) => t.name).join(", ")}.`,
		);
	for (const { journey, name, modelResults, ownerReceipts } of unmatched)
		console.error(
			`e2e/${journey} returned ${modelResults} model results for ${name} with ${ownerReceipts} owner receipts.`,
		);
	if (absent.length) console.error(`No paired model call and result for ${absent.join(", ")}.`);
	if (failedOnly.length)
		console.error(`Only error or interruption receipts for ${failedOnly.join(", ")}.`);
	if (missing.length) console.error(`Missing owner receipts for ${missing.join(", ")}.`);
	if (untimed.length)
		console.error(`Missing elapsed times for ${untimed.map((t) => t.name).join(", ")}.`);
	for (const { journey, name, outcome, observed, expected } of changed)
		console.error(
			`e2e/${journey} returned ${observed} ${outcome} results for ${name}, expected ${expected}.`,
		);
	if (!changed.length)
		console.log(
			"Every refusal, interruption, bounded preview and saved result matched its journey.",
		);
	if (destination) {
		writeFileSync(
			destination,
			`${JSON.stringify({ summary, tools, roleCoverage, journeyOutcomes, unmatched, unexpectedCompletions }, null, 2)}\n`,
			{
				flag: "wx",
				mode: 0o600,
			},
		);
		console.log(`Wrote per-tool journey evidence to ${destination}.`);
	}
	return (
		incomplete.length === 0 &&
		absent.length === 0 &&
		unconfirmed.length === 0 &&
		unmatched.length === 0 &&
		unexpectedCompletions.length === 0 &&
		untimed.length === 0 &&
		changed.length === 0 &&
		summary.completedRoleTools === summary.requiredRoleTools
	);
}

import { appendFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { deriveSeed, formatSeed, parseSeed, SimRandom } from "./random.ts";
import { firstDivergence } from "./trace.ts";
import { SimWorld } from "./world.ts";

const repoRoot = resolve(import.meta.dir, "../../..");

interface SimAction<W> {
	readonly name: string;
	readonly weight: number | ((world: W) => number);
	readonly run: (world: W, random: SimRandom) => Promise<void>;
}

export interface SimInvariant<W> {
	readonly name: string;
	readonly check: (world: W) => string | undefined;
}

export interface SimulationSpec<W> {
	readonly name: string;
	readonly file: string;
	readonly defaultRuns: number;
	readonly steps: (random: SimRandom) => number;
	readonly pinnedSeeds?: readonly bigint[];
	readonly setup: (sim: SimWorld) => Promise<W>;
	readonly actions: readonly SimAction<W>[];
	readonly invariants: readonly SimInvariant<W>[];
	readonly observe?: (world: W) => Promise<void>;
	readonly finale?: (world: W) => Promise<void>;
	readonly finalInvariants?: readonly SimInvariant<W>[];
	readonly teardown: (world: W) => Promise<void>;
	readonly simOf: (world: W) => SimWorld;
}

interface SeedRun {
	readonly seed: bigint;
	readonly digest: string;
	readonly steps: number;
	readonly events: number;
	readonly virtualMs: number;
	readonly lines: readonly string[];
	readonly counts: Readonly<Record<string, number>>;
}

class SimulationFailure extends Error {
	override readonly name = "SimulationFailure";
}

function reproCommand(file: string, seed: bigint): string {
	const rel = relative(repoRoot, resolve(file)).replaceAll("\\", "/");
	return `HUDSON_SIM_SEED=${formatSeed(seed)} bun test ${rel}`;
}

interface SeedSelection {
	readonly seeds: readonly bigint[];
	readonly origin: string;
}

function selectSeeds(defaultRuns: number, env: NodeJS.ProcessEnv = process.env): SeedSelection {
	const explicit = env.HUDSON_SIM_SEED;
	if (explicit !== undefined && explicit.trim() !== "") {
		const seed = parseSeed(explicit);
		return { seeds: [seed], origin: `HUDSON_SIM_SEED=${formatSeed(seed)}` };
	}
	const runsText = env.HUDSON_SIM_RUNS;
	const runs = runsText === undefined || runsText.trim() === "" ? defaultRuns : Number(runsText);
	if (!Number.isSafeInteger(runs) || runs < 1) {
		throw new RangeError(`HUDSON_SIM_RUNS must be a positive integer, got ${runsText}`);
	}
	const words = new BigUint64Array(1);
	crypto.getRandomValues(words);
	const base = words[0] ?? 1n;
	return {
		seeds: Array.from({ length: runs }, (_, i) => deriveSeed(base, i)),
		origin: `random base ${formatSeed(base)} (${runs} run${runs === 1 ? "" : "s"})`,
	};
}

export function soakTimeoutMs(
	defaultRuns: number,
	perRunMs: number,
	env: NodeJS.ProcessEnv = process.env,
): number {
	const explicit = env.HUDSON_SIM_SEED;
	if (explicit !== undefined && explicit.trim() !== "") return Math.max(30_000, perRunMs * 2);
	const runs = Number(env.HUDSON_SIM_RUNS ?? defaultRuns);
	return Math.max(
		30_000,
		(Number.isSafeInteger(runs) && runs > 0 ? runs : defaultRuns) * perRunMs + 30_000,
	);
}

const TRACE_LINE_LIMIT = 400;

function clip(line: string): string {
	return line.length <= TRACE_LINE_LIMIT
		? line
		: `${line.slice(0, TRACE_LINE_LIMIT)}... (+${line.length - TRACE_LINE_LIMIT} chars)`;
}

function describeError(error: unknown): string {
	if (error instanceof Error) return `${error.name}: ${error.message}`;
	return String(error);
}

function failureMessage<W>(
	spec: SimulationSpec<W>,
	seed: bigint,
	step: number,
	what: string,
	tail: readonly string[],
): string {
	return [
		`${spec.name} failed at step ${step}: ${what}`,
		"Recent trace:",
		...tail.map((line) => `  ${clip(line)}`),
		`Reproduce: ${reproCommand(spec.file, seed)}`,
	].join("\n");
}

async function runSeed<W>(spec: SimulationSpec<W>, seed: bigint): Promise<SeedRun> {
	const random = new SimRandom(seed);
	const sim = new SimWorld({ random: random.fork("world") });
	const steps = spec.steps(random.fork("steps"));
	const chooser = random.fork("actions");
	const counts: Record<string, number> = {};
	let world: W | undefined;
	let step = 0;
	const fail = (what: string): never => {
		throw new SimulationFailure(failureMessage(spec, seed, step, what, sim.trace.tail(25)));
	};
	const check = (invariants: readonly SimInvariant<W>[], target: W) => {
		for (const invariant of invariants) {
			let verdict: string | undefined;
			try {
				verdict = invariant.check(target);
			} catch (error) {
				verdict = describeError(error);
			}
			if (verdict !== undefined) fail(`invariant "${invariant.name}" violated: ${verdict}`);
		}
	};
	try {
		try {
			world = await spec.setup(sim);
		} catch (error) {
			if (error instanceof SimulationFailure) throw error;
			fail(`setup threw ${describeError(error)}`);
		}
		const target = world as W;
		const observe = async () => {
			if (!spec.observe) return;
			try {
				await spec.observe(target);
			} catch (error) {
				if (error instanceof SimulationFailure) throw error;
				fail(`observation threw ${describeError(error)}`);
			}
		};
		await observe();
		check(spec.invariants, target);
		for (step = 1; step <= steps; step++) {
			const weighted = spec.actions
				.map(
					(action) =>
						[
							action,
							typeof action.weight === "function" ? action.weight(target) : action.weight,
						] as const,
				)
				.filter(([, weight]) => weight > 0);
			const action = chooser.weighted(weighted);
			counts[action.name] = (counts[action.name] ?? 0) + 1;
			sim.trace.record("step", { n: step, action: action.name });
			try {
				await action.run(target, chooser.fork(`step-${step}`));
			} catch (error) {
				if (error instanceof SimulationFailure) throw error;
				fail(`action "${action.name}" threw ${describeError(error)}`);
			}
			await observe();
			check(spec.invariants, target);
		}
		if (spec.finale) {
			sim.trace.record("finale");
			try {
				await spec.finale(target);
			} catch (error) {
				if (error instanceof SimulationFailure) throw error;
				fail(`finale threw ${describeError(error)}`);
			}
			await observe();
			check([...spec.invariants, ...(spec.finalInvariants ?? [])], target);
		}
		return {
			seed,
			digest: sim.trace.digest(),
			steps,
			events: sim.events,
			virtualMs: sim.clock.elapsed(),
			lines: sim.trace.lines(),
			counts,
		};
	} finally {
		const dump = process.env.HUDSON_SIM_TRACE;
		if (dump) {
			appendFileSync(
				dump,
				`# ${spec.name} seed ${formatSeed(seed)}\n${sim.trace.lines().join("\n")}\n`,
			);
		}
		if (world !== undefined) await spec.teardown(world).catch(() => undefined);
	}
}

export async function runSimulation<W>(spec: SimulationSpec<W>): Promise<readonly SeedRun[]> {
	const selection = selectSeeds(spec.defaultRuns);
	const explicit = selection.origin.startsWith("HUDSON_SIM_SEED");
	const seeds = explicit ? selection.seeds : [...(spec.pinnedSeeds ?? []), ...selection.seeds];
	const started = performance.now();
	const runs: SeedRun[] = [];
	for (const seed of seeds) {
		try {
			runs.push(await runSeed(spec, seed));
		} catch (error) {
			const message =
				error instanceof SimulationFailure
					? error.message
					: `${spec.name} crashed: ${describeError(error)}\nReproduce: ${reproCommand(spec.file, seed)}`;
			console.error(message);
			throw new SimulationFailure(message);
		}
	}
	const virtualHours = runs.reduce((sum, run) => sum + run.virtualMs, 0) / 3_600_000;
	console.log(
		`[sim] ${spec.name}: ${runs.length} seed(s) from ${selection.origin}${spec.pinnedSeeds?.length && !explicit ? ` + ${spec.pinnedSeeds.length} pinned` : ""}, ${runs.reduce((sum, run) => sum + run.steps, 0)} steps, ${virtualHours.toFixed(1)} virtual hours in ${((performance.now() - started) / 1000).toFixed(1)}s`,
	);
	return runs;
}

export async function assertDeterministic<W>(
	spec: SimulationSpec<W>,
	seed: bigint,
): Promise<string> {
	const first = await runSeed(spec, seed);
	const second = await runSeed(spec, seed);
	if (first.digest !== second.digest) {
		throw new SimulationFailure(
			[
				`${spec.name} is not deterministic for seed ${formatSeed(seed)}: ${first.digest} != ${second.digest}`,
				firstDivergence(first.lines, second.lines) ?? "traces differ only in hashing",
				`Reproduce: ${reproCommand(spec.file, seed)}`,
			].join("\n"),
		);
	}
	return first.digest;
}

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix, relative, resolve } from "node:path";
import { runGroup } from "./test.ts";

const root = resolve(import.meta.dir, "..");
const BUN = process.execPath;
const EVAL_ENTRY = "scripts/eval-prompts.ts";
const EVAL_EXTRA_INPUTS = new Set(["AGENTS.md"]);
const TLA_ROOT = "specs/tla";
const TLA_RUNNER = "scripts/tlc.ts";
const TLA_MODELLED_SOURCES: Readonly<Record<string, readonly string[]>> = {
	MissionMove: [
		"packages/host/src/custody-authority.ts",
		"packages/host/src/mission-move.ts",
		"packages/host/src/placement-arbiter.ts",
		"packages/host/src/home-maintenance.ts",
		"packages/protocol/src/arbiter.ts",
	],
	SiwcCustody: ["packages/inference/src/custody.ts"],
	SiwcLease: [
		"packages/inference/src/lease.ts",
		"packages/host/src/guests.ts",
		"packages/host/src/inference.ts",
	],
	Release: [
		"apps/cli/src/host-lifecycle.ts",
		"apps/cli/src/verbs/daemon.ts",
		"packages/host/src/service.ts",
		"packages/host/src/daemon/transports.ts",
		"packages/host/src/daemon/primitives.ts",
		"packages/protocol/src/release.ts",
	],
	ChannelDelivery: [
		"packages/channels/src/drain.ts",
		"packages/channels/src/algebra.ts",
		"packages/channels/src/streams.ts",
		"packages/channels/src/outbox.ts",
		"apps/control/src/durable-objects.ts",
	],
	PlanGovernor: [
		"packages/inference/src/governor.ts",
		"packages/inference/src/governor-probe.ts",
		"packages/inference/src/governor-cooldown.ts",
		"packages/host/src/rp/inference.ts",
	],
};
const CONTRACT_INPUTS = [
	"packages/protocol/src/ssp.ts",
	"packages/protocol/src/ssp/",
	"packages/host/src/ssp/",
	"packages/host/src/daemon/dispatch.ts",
	"e2e/replay/",
];
const CONTRACT_SUITE = "e2e/replay/";
const TEST_FILE = /^(?:(?:packages|apps)\/[^/]+\/test\/.+|e2e\/.+)\.test\.(?:ts|mjs)$/;
const LIST_LIMIT = 12;

type StepId = "check" | "tests" | "flake" | "eval:prompts" | "tlc" | "contracts" | "bench";

interface Step {
	readonly id: StepId;
	readonly run: boolean;
	readonly reason: string;
	readonly argv: readonly string[];
	readonly files: readonly string[];
	readonly junit: boolean;
	readonly rerunAll?: string;
}

interface ChangeSet {
	readonly source: string;
	readonly files: readonly string[];
}

interface AffectedReport {
	readonly mode: "everything" | "graph";
	readonly reason: string | null;
	readonly tests: readonly string[];
	readonly totalTests: number;
	readonly reaches: Readonly<Record<string, boolean>>;
}

interface Options {
	readonly base: string | undefined;
	readonly files: readonly string[] | undefined;
	readonly list: boolean;
	readonly json: boolean;
	readonly bench: boolean;
	readonly repeat: number | undefined;
}

interface Outcome {
	readonly step: Step;
	readonly status: "ok" | "fail" | "skip" | "not reached";
	readonly seconds: number;
	readonly detail: string;
	readonly rerun: string | undefined;
}

function usage(): string {
	return [
		"Usage: bun run ready [options]",
		"",
		"Runs the checks a change needs before it is committed, in order, stopping at the first failure:",
		"check, the affected tests, the flake check (--repeat), prompt evals, TLC for the touched",
		"model families, the SSP contract suites, and the bench gate (--bench).",
		"Default change set: staged, unstaged and untracked files.",
		"",
		"Options:",
		"  --base <ref>         Use the diff from merge-base(<ref>, HEAD) to the working tree, plus untracked files",
		"  --files <paths...>   Use these paths as the change set instead of asking git",
		"  --list               Print the plan without running it",
		"  --json               With --list, print the plan as JSON",
		"  --bench              Also run the bench regression gate",
		"  --repeat <n>         Rerun every new or changed test file <n> times and report any that fail once",
		"  -h, --help           Show this help message",
	].join("\n");
}

function failUsage(message: string): never {
	console.error(`ready: ${message}`);
	console.error(usage());
	process.exit(2);
}

function parseOptions(argv: readonly string[]): Options {
	let base: string | undefined;
	let files: string[] | undefined;
	let list = false;
	let json = false;
	let bench = false;
	let repeat: number | undefined;
	const argValue = (i: number, flag: string): string => {
		const value = argv[i];
		if (value === undefined || value.startsWith("--")) failUsage(`${flag} needs a value.`);
		return value;
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] as string;
		if (arg === "--base") base = argValue(++i, arg);
		else if (arg.startsWith("--base=")) base = arg.slice("--base=".length);
		else if (arg === "--repeat" || arg.startsWith("--repeat=")) {
			const raw = arg === "--repeat" ? argValue(++i, arg) : arg.slice("--repeat=".length);
			const parsed = Number(raw);
			if (!Number.isInteger(parsed) || parsed < 2 || parsed > 1000) {
				failUsage(`--repeat needs a whole number from 2 to 1000, got ${raw}.`);
			}
			repeat = parsed;
		} else if (arg === "--files") {
			files ??= [];
			while (i + 1 < argv.length && !(argv[i + 1] as string).startsWith("--")) {
				files.push(argv[++i] as string);
			}
		} else if (arg === "--list") list = true;
		else if (arg === "--json") json = true;
		else if (arg === "--bench") bench = true;
		else if (arg === "-h" || arg === "--help") {
			console.log(usage());
			process.exit(0);
		} else failUsage(`unknown argument ${arg}.`);
	}
	if (base !== undefined && files !== undefined)
		failUsage("--files cannot be combined with --base.");
	if (json && !list) failUsage("--json needs --list.");
	return { base, files, list, json, bench, repeat };
}

function git(args: readonly string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString().trim()}`);
	}
	return proc.stdout.toString();
}

function nulList(text: string): string[] {
	return text.split("\0").filter((entry) => entry.length > 0);
}

function normalize(path: string): string {
	return posix.normalize(relative(root, resolve(process.cwd(), path)).replaceAll("\\", "/"));
}

function isDirectory(rel: string): boolean {
	try {
		return statSync(join(root, rel)).isDirectory();
	} catch {
		return false;
	}
}

function changeSet(options: Options): ChangeSet {
	if (options.files !== undefined) {
		const out = new Set<string>();
		for (const path of options.files) {
			const rel = normalize(path);
			if (rel === ".." || rel.startsWith("../")) failUsage(`${path} is outside the repository.`);
			if (!isDirectory(rel)) {
				out.add(rel);
				continue;
			}
			for (const file of nulList(git(["ls-files", "-co", "--exclude-standard", "-z", "--", rel]))) {
				out.add(file);
			}
		}
		return { source: "--files", files: [...out].sort() };
	}
	const untracked = nulList(git(["ls-files", "--others", "--exclude-standard", "-z"]));
	if (options.base !== undefined) {
		const mergeBase = git(["merge-base", options.base, "HEAD"]).trim();
		const diffed = nulList(git(["diff", "--name-only", "--no-renames", "-z", mergeBase]));
		const files = [...new Set([...diffed, ...untracked])].sort();
		return {
			source: `merge-base(${options.base}, HEAD) ${mergeBase.slice(0, 10)} to the working tree, ${untracked.length} untracked`,
			files,
		};
	}
	const staged = nulList(git(["diff", "--cached", "--name-only", "--no-renames", "-z"]));
	const unstaged = nulList(git(["diff", "--name-only", "--no-renames", "-z"]));
	const files = [...new Set([...staged, ...unstaged, ...untracked])].sort();
	return {
		source: `${staged.length} staged, ${unstaged.length} unstaged, ${untracked.length} untracked`,
		files,
	};
}

function affected(files: readonly string[]): AffectedReport {
	const proc = Bun.spawnSync(
		[BUN, "scripts/affected.ts", "--json", "--reaches", EVAL_ENTRY, "--files", ...files],
		{ cwd: root, stdout: "pipe", stderr: "pipe" },
	);
	if (proc.exitCode !== 0) {
		throw new Error(`scripts/affected.ts failed: ${proc.stderr.toString().trim()}`);
	}
	return JSON.parse(proc.stdout.toString()) as AffectedReport;
}

function tlaModules(): Map<string, string[]> {
	const modules = new Map<string, string[]>();
	const specsDir = join(root, TLA_ROOT);
	if (!existsSync(specsDir)) return modules;
	for (const dir of readdirSync(specsDir).sort()) {
		if (!isDirectory(`${TLA_ROOT}/${dir}`)) continue;
		for (const file of readdirSync(join(specsDir, dir))) {
			if (!file.endsWith(".tla")) continue;
			const list = modules.get(dir) ?? [];
			list.push(basename(file, ".tla"));
			modules.set(dir, list);
		}
	}
	for (const list of modules.values()) list.sort((a, b) => b.length - a.length);
	return modules;
}

function verifyTlaMap(modules: Map<string, string[]>): void {
	const problems: string[] = [];
	const known = new Set([...modules.values()].flat());
	for (const module of known) {
		if (!Object.hasOwn(TLA_MODELLED_SOURCES, module)) {
			problems.push(`model ${module} has no entry in TLA_MODELLED_SOURCES`);
		}
	}
	for (const [module, sources] of Object.entries(TLA_MODELLED_SOURCES)) {
		if (!known.has(module))
			problems.push(`TLA_MODELLED_SOURCES names ${module}, which has no .tla`);
		for (const source of sources) {
			if (!existsSync(join(root, source))) {
				problems.push(`TLA_MODELLED_SOURCES lists ${source} for ${module}, which does not exist`);
			}
		}
	}
	if (problems.length > 0) {
		throw new Error(
			`${problems.join("; ")}. Update TLA_MODELLED_SOURCES in scripts/ready.ts to the files ${TLA_ROOT}/README.md says each model follows.`,
		);
	}
}

function touchedModules(files: readonly string[]): { modules: string[]; why: string[] } {
	const modules = tlaModules();
	verifyTlaMap(modules);
	const out = new Set<string>();
	const why: string[] = [];
	const everyModule = [...modules.values()].flat();
	for (const file of files) {
		if (file === TLA_RUNNER) {
			for (const module of everyModule) out.add(module);
			why.push(`${file} runs every model`);
			continue;
		}
		const spec = file.match(/^specs\/tla\/([^/]+)\/([^/]+)\.(?:tla|cfg)$/);
		if (spec) {
			const name = spec[2] as string;
			const module = (modules.get(spec[1] as string) ?? []).find((candidate) =>
				name.startsWith(candidate),
			);
			if (module !== undefined) {
				out.add(module);
				why.push(file);
			}
			continue;
		}
		for (const [module, sources] of Object.entries(TLA_MODELLED_SOURCES)) {
			if (sources.includes(file)) {
				out.add(module);
				why.push(`${file} (${module})`);
			}
		}
	}
	return { modules: everyModule.filter((module) => out.has(module)), why };
}

function matchesInput(file: string, input: string): boolean {
	return input.endsWith("/") ? file.startsWith(input) : file === input;
}

function describeFiles(files: readonly string[]): string {
	if (files.length <= 3) return files.join(", ");
	return `${files.slice(0, 3).join(", ")} and ${files.length - 3} more`;
}

function plan(options: Options, changes: ChangeSet): Step[] {
	const files = changes.files;
	const report = files.length > 0 ? affected(files) : undefined;
	const steps: Step[] = [];
	const step = (fields: Omit<Step, "files" | "junit"> & Partial<Pick<Step, "files" | "junit">>) =>
		steps.push({ files: [], junit: false, ...fields });

	step({ id: "check", run: true, reason: "always runs", argv: ["run", "check"] });

	const contractFiles = files.filter((file) =>
		CONTRACT_INPUTS.some((input) => matchesInput(file, input)),
	);
	const runContracts = contractFiles.length > 0;
	const allTests = report?.tests ?? [];
	const tests = runContracts
		? allTests.filter((test) => !test.startsWith(CONTRACT_SUITE))
		: [...allTests];
	const movedToContracts = allTests.length - tests.length;
	if (report === undefined) {
		step({ id: "tests", run: false, reason: "nothing changed", argv: [] });
	} else if (tests.length === 0) {
		step({
			id: "tests",
			run: false,
			reason:
				movedToContracts > 0
					? `the only affected tests are in ${CONTRACT_SUITE}, which the contracts step runs`
					: "no test file imports anything that changed",
			argv: [],
		});
	} else {
		const scope =
			report.mode === "everything"
				? `everything selected because ${report.reason}`
				: `${tests.length} of ${report.totalTests} test files reach the change`;
		step({
			id: "tests",
			run: true,
			reason: movedToContracts > 0 ? `${scope}; ${CONTRACT_SUITE} runs in contracts` : scope,
			argv: ["scripts/test.ts"],
			files: tests,
			junit: true,
			rerunAll:
				options.base !== undefined
					? `bun run affected --base ${options.base} --run`
					: options.files !== undefined
						? `bun run affected --run --files ${options.files.join(" ")}`
						: "bun run affected --run",
		});
	}

	const changedTests = files.filter((file) => TEST_FILE.test(file) && existsSync(join(root, file)));
	if (options.repeat === undefined) {
		step({ id: "flake", run: false, reason: "needs --repeat <n>", argv: [] });
	} else if (changedTests.length === 0) {
		step({ id: "flake", run: false, reason: "no new or changed test files", argv: [] });
	} else {
		step({
			id: "flake",
			run: true,
			reason: `${changedTests.length} new or changed test file(s), ${options.repeat} runs each`,
			argv: ["scripts/test.ts", `--rerun-each=${options.repeat}`],
			files: changedTests,
			junit: true,
		});
	}

	const evalTriggers = files.filter((file) => EVAL_EXTRA_INPUTS.has(file));
	const evalReached = report?.reaches[EVAL_ENTRY] === true;
	if (evalReached || evalTriggers.length > 0) {
		step({
			id: "eval:prompts",
			run: true,
			reason: evalReached
				? report?.mode === "everything"
					? `everything selected because ${report.reason}`
					: `the change reaches ${EVAL_ENTRY} (prompts, skills, tools or roles)`
				: `${describeFiles(evalTriggers)} feeds the rule-enforcement check`,
			argv: ["run", "eval:prompts"],
		});
	} else {
		step({
			id: "eval:prompts",
			run: false,
			reason: "no prompt, skill, tool or role input changed",
			argv: [],
		});
	}

	const tla = touchedModules(files);
	if (tla.modules.length > 0) {
		step({
			id: "tlc",
			run: true,
			reason: `${tla.modules.join(", ")} from ${describeFiles(tla.why)}`,
			argv: ["run", "tlc", ...tla.modules.flatMap((module) => ["--spec", module])],
		});
	} else {
		step({ id: "tlc", run: false, reason: "no TLA+ spec or modelled source changed", argv: [] });
	}

	if (runContracts) {
		step({
			id: "contracts",
			run: true,
			reason: `SSP surface changed: ${describeFiles(contractFiles)}`,
			argv: ["run", "contracts:check"],
		});
	} else {
		step({
			id: "contracts",
			run: false,
			reason: "no protocol SSP file or host SSP handler changed",
			argv: [],
		});
	}

	step(
		options.bench
			? { id: "bench", run: true, reason: "--bench", argv: ["run", "bench:gate"] }
			: { id: "bench", run: false, reason: "needs --bench", argv: [] },
	);
	return steps;
}

function display(argv: readonly string[], files: readonly string[]): string {
	return ["bun", ...argv, ...files].join(" ");
}

function shortDisplay(step: Step): string {
	if (step.files.length <= LIST_LIMIT) return display(step.argv, step.files);
	return `${display(step.argv, [])} <${step.files.length} files>`;
}

function unescapeXml(text: string): string {
	return text
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");
}

function failingFiles(xml: string): string[] {
	const failures = new Map<string, number>();
	for (const tag of xml.matchAll(/<testsuite\b[^>]*>/g)) {
		const file = tag[0].match(/\bfile="([^"]*)"/)?.[1];
		const count = Number(tag[0].match(/\bfailures="(\d+)"/)?.[1] ?? "0");
		if (file === undefined) continue;
		const key = unescapeXml(file);
		failures.set(key, Math.max(failures.get(key) ?? 0, count));
	}
	return [...failures].filter(([, count]) => count > 0).map(([file]) => file);
}

async function execute(step: Step, index: number, total: number): Promise<Outcome> {
	console.error(`\nready ${index}/${total} ${step.id}: ${shortDisplay(step)}`);
	const started = performance.now();
	if (!step.junit) {
		const code = await runGroup(step.argv);
		const seconds = (performance.now() - started) / 1000;
		return code === 0
			? { step, status: "ok", seconds, detail: "", rerun: undefined }
			: {
					step,
					status: "fail",
					seconds,
					detail: `exited ${code}`,
					rerun: display(step.argv, step.files),
				};
	}
	const dir = mkdtempSync(join(tmpdir(), "hudson-ready-"));
	try {
		const code = await runGroup([...step.argv, `--junit-dir=${dir}`, ...step.files]);
		const seconds = (performance.now() - started) / 1000;
		const failed = readdirSync(dir).flatMap((name) =>
			failingFiles(readFileSync(join(dir, name), "utf8")),
		);
		if (code === 0 && failed.length === 0) {
			return {
				step,
				status: "ok",
				seconds,
				detail: `${step.files.length} file(s)`,
				rerun: undefined,
			};
		}
		const rerunFiles = failed.length > 0 ? failed : step.files;
		const detail =
			failed.length > 0
				? step.id === "flake"
					? `${failed.length} file(s) did not pass every run: ${failed.join(", ")}`
					: `${failed.length} of ${step.files.length} file(s) failed: ${failed.join(", ")}`
				: `bun test exited ${code} without a failing test; see the output above`;
		return {
			step,
			status: "fail",
			seconds,
			detail,
			rerun:
				rerunFiles.length > LIST_LIMIT && step.rerunAll !== undefined
					? step.rerunAll
					: display(step.argv, rerunFiles),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function printPlan(changes: ChangeSet, steps: readonly Step[]): void {
	const lines = [`ready: ${changes.files.length} changed file(s) (${changes.source})`];
	for (const step of steps) {
		lines.push(
			step.run
				? `  run   ${step.id.padEnd(13)} ${shortDisplay(step)}\n        ${"".padEnd(13)} ${step.reason}`
				: `  skip  ${step.id.padEnd(13)} ${step.reason}`,
		);
		if (step.run && step.files.length > LIST_LIMIT) {
			for (const file of step.files.slice(0, LIST_LIMIT))
				lines.push(`        ${"".padEnd(13)}   ${file}`);
			lines.push(`        ${"".padEnd(13)}   and ${step.files.length - LIST_LIMIT} more`);
		}
	}
	console.log(lines.join("\n"));
}

function printSummary(
	changes: ChangeSet,
	outcomes: readonly Outcome[],
	totalSeconds: number,
): void {
	const lines = [
		"",
		`ready summary: ${changes.files.length} changed file(s) (${changes.source}), ${totalSeconds.toFixed(1)}s`,
	];
	for (const outcome of outcomes) {
		const status = outcome.status === "fail" ? "FAIL" : outcome.status;
		const timing =
			outcome.status === "ok" || outcome.status === "fail" ? `${outcome.seconds.toFixed(1)}s` : "";
		const detail =
			outcome.status === "skip"
				? outcome.step.reason
				: outcome.status === "not reached"
					? "stopped at the first failure"
					: outcome.detail || outcome.step.reason;
		lines.push(
			`  ${status.padEnd(11)} ${outcome.step.id.padEnd(13)} ${timing.padStart(7)}  ${detail}`,
		);
		if (outcome.rerun) lines.push(`  ${"".padEnd(11)} rerun: ${outcome.rerun}`);
	}
	const failed = outcomes.find((outcome) => outcome.status === "fail");
	lines.push(failed ? `ready: FAILED at ${failed.step.id}` : "ready: all planned steps passed");
	console.error(lines.join("\n"));
}

async function main(): Promise<number> {
	const options = parseOptions(process.argv.slice(2));
	const changes = changeSet(options);
	const steps = plan(options, changes);
	if (options.list) {
		if (options.json) {
			console.log(
				JSON.stringify(
					{
						changed: changes,
						steps: steps.map((step) => ({
							id: step.id,
							run: step.run,
							reason: step.reason,
							command: step.run ? display(step.argv, step.files) : null,
							files: step.files,
						})),
					},
					null,
					2,
				),
			);
		} else {
			printPlan(changes, steps);
		}
		return 0;
	}
	const started = performance.now();
	const runnable = steps.filter((step) => step.run);
	const outcomes: Outcome[] = [];
	let stopped = false;
	let index = 0;
	for (const step of steps) {
		if (!step.run) {
			outcomes.push({ step, status: "skip", seconds: 0, detail: "", rerun: undefined });
			continue;
		}
		if (stopped) {
			outcomes.push({ step, status: "not reached", seconds: 0, detail: "", rerun: undefined });
			continue;
		}
		index += 1;
		const outcome = await execute(step, index, runnable.length);
		outcomes.push(outcome);
		if (outcome.status === "fail") stopped = true;
	}
	printSummary(changes, outcomes, (performance.now() - started) / 1000);
	return stopped ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(error: unknown) => {
		console.error(`ready: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	},
);

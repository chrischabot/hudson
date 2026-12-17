import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reportAgentCoverage } from "./agent-coverage.ts";
import { JOURNEYS, SUITES } from "./journey-catalog.ts";
import { runTests } from "./test.ts";

const root = resolve(import.meta.dir, "..");
const byId = new Map(JOURNEYS.map((entry) => [entry.id, entry]));
const suiteById = new Map(SUITES.map((entry) => [entry.id, entry]));
const suiteNames = ["journeys", "full", ...SUITES.map((entry) => entry.id)];

function formatUsage(): string {
	return [
		"Usage: bun run journeys [options]",
		"",
		"Options:",
		"  --list                 List all core journeys",
		"  --json                 Emit JSON for --list or --check-coverage",
		"  --journey <UJ-NN>      Run one or more specific UJ-* journeys (repeatable)",
		"  --suite <name>         Run a named E2E suite (repeatable)",
		"  --all                  Run the full suite (all e2e/**/*.test.ts files)",
		"  --agent-report <file>  Write per-tool results and timings when running all of UJ-30",
		"  --check-coverage       Verify every journey names test files that exist",
		"  -h, --help             Show this help message",
		"",
		`Available suites: ${suiteNames.join(", ")}`,
	].join("\n");
}

function failUsage(message?: string): never {
	if (message) {
		console.error(message);
	}
	console.error(formatUsage());
	process.exit(2);
}

function runCheckCoverage(emitJson: boolean): never {
	const onDisk = new Set(SUITES.flatMap((suite) => suite.files));
	const inJourneys = new Set(JOURNEYS.flatMap((entry) => entry.files));
	const stale = [...inJourneys].filter((file) => !onDisk.has(file)).sort();
	if (emitJson) {
		console.log(
			JSON.stringify(
				{
					totalOnDisk: onDisk.size,
					coveredByJourneys: inJourneys.size,
					staleJourneys: stale,
					suites: SUITES.map((suite) => ({ id: suite.id, count: suite.files.length })),
				},
				null,
				2,
			),
		);
	} else {
		console.log(
			`E2E coverage: ${onDisk.size} files in ${SUITES.length} suites (${inJourneys.size} in ${JOURNEYS.length} core journeys).`,
		);
		if (stale.length > 0)
			console.error(`Stale journey entries (${stale.length}):\n  ${stale.join("\n  ")}`);
	}
	process.exit(stale.length === 0 ? 0 : 1);
}

const rawArgs = process.argv.slice(2);
let list = false;
let all = false;
let json = false;
let help = false;
let checkCoverage = false;
let agentReport: string | undefined;
const requestedJourneys: string[] = [];
const requestedSuites: string[] = [];

for (let i = 0; i < rawArgs.length; i++) {
	const arg = rawArgs[i];
	if (arg === "--list") {
		list = true;
	} else if (arg === "--all") {
		all = true;
	} else if (arg === "--json") {
		json = true;
	} else if (arg === "--agent-report") {
		agentReport = rawArgs[++i];
		if (!agentReport || agentReport.startsWith("-")) failUsage("Missing path for --agent-report.");
		if (existsSync(agentReport)) failUsage("Choose a new path for --agent-report.");
	} else if (arg === "--check-coverage") {
		checkCoverage = true;
	} else if (arg === "--journey") {
		const value = rawArgs[++i];
		if (!value) failUsage("Missing value for --journey.");
		requestedJourneys.push(value.toUpperCase());
	} else if (arg?.startsWith("--journey=")) {
		const value = arg.slice("--journey=".length);
		if (!value) failUsage("Missing value for --journey.");
		requestedJourneys.push(value.toUpperCase());
	} else if (arg === "--suite") {
		const value = rawArgs[++i];
		if (!value) failUsage("Missing value for --suite.");
		requestedSuites.push(value.toLowerCase());
	} else if (arg?.startsWith("--suite=")) {
		const value = arg.slice("--suite=".length);
		if (!value) failUsage("Missing value for --suite.");
		requestedSuites.push(value.toLowerCase());
	} else if (arg === "-h" || arg === "--help") {
		help = true;
	} else {
		failUsage(`Unknown argument: ${String(arg)}`);
	}
}

if (help) {
	console.log(formatUsage());
	process.exit(0);
}

if (checkCoverage) {
	runCheckCoverage(json);
}

if (list) {
	if (json) {
		console.log(
			JSON.stringify(
				JOURNEYS.map((entry) => ({
					id: entry.id,
					title: entry.title,
					files: entry.files,
				})),
				null,
				2,
			),
		);
	} else {
		for (const entry of JOURNEYS) {
			console.log(`${entry.id}  ${entry.title}  [${entry.files.join(", ")}]`);
		}
	}
	process.exit(0);
}

const selectedFiles: string[] = [];

if (all) {
	for (const suite of SUITES) {
		selectedFiles.push(...suite.files);
	}
}

for (const suiteName of requestedSuites) {
	if (suiteName === "journeys") {
		for (const journey of JOURNEYS) {
			selectedFiles.push(...journey.files);
		}
	} else if (suiteName === "full") {
		for (const suite of SUITES) {
			selectedFiles.push(...suite.files);
		}
	} else {
		const found = suiteById.get(suiteName);
		if (!found) {
			failUsage(`Unknown suite: ${suiteName}.`);
		}
		selectedFiles.push(...found.files);
	}
}

for (const id of requestedJourneys) {
	const found = byId.get(id);
	if (!found) {
		console.error(`Unknown journey: ${id}. Use --list to inspect the journey catalog.`);
		process.exit(2);
	}
	selectedFiles.push(...found.files);
}

if (!all && requestedSuites.length === 0 && requestedJourneys.length === 0) {
	for (const journey of JOURNEYS) {
		selectedFiles.push(...journey.files);
	}
}

const files = [...new Set(selectedFiles)];
const missing = files.filter((file) => !existsSync(resolve(root, file)));
if (missing.length > 0) {
	console.error(`Missing journey test files:\n${missing.map((f) => `  - ${f}`).join("\n")}`);
	process.exit(1);
}

const agent = byId.get("UJ-30");
const agentFiles = new Set(agent?.files.every((file) => files.includes(file)) ? agent.files : []);
if (agentReport && !agentFiles.size) failUsage("--agent-report requires all of UJ-30.");

if (agentFiles.size) {
	const contract = await import("../e2e/runner/agent-contract.ts");
	const reports = mkdtempSync(join(tmpdir(), "hh-journey-tools-"));
	try {
		const observed = join(reports, "names");
		process.exitCode = await runTests([...agentFiles], { HUDSON_AGENT_OBSERVED: observed });
		if (!reportAgentCoverage(observed, contract, agentReport)) process.exitCode = 1;
	} finally {
		rmSync(reports, { recursive: true, force: true });
	}
}
const remaining = files.filter((file) => !agentFiles.has(file));
if (remaining.length) process.exitCode = (await runTests(remaining)) || process.exitCode || 0;

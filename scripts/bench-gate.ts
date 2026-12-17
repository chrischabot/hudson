import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, cpus, loadavg, platform, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { killProcessGroup, trackSubprocess } from "../e2e/process-group.ts";

const root = resolve(import.meta.dir, "..");
const BASELINE_VERSION = 2;
const DEFAULT_TIME_FACTOR = 2;
const MEMORY_FACTOR = 1.5;
const BENCH_TIMEOUT_MS = 240_000;
const MAX_HOST_SLOWDOWN = 4;

type MetricRule =
	| { readonly kind: "time"; readonly path: string }
	| { readonly kind: "memory"; readonly path: string }
	| { readonly kind: "count"; readonly path: string }
	| { readonly kind: "throughput"; readonly path: string }
	| { readonly kind: "equals"; readonly path: string; readonly value: unknown }
	| { readonly kind: "atMost"; readonly path: string; readonly value: number }
	| { readonly kind: "atLeast"; readonly path: string; readonly value: number };

interface BenchSpec {
	readonly id: string;
	readonly script: string;
	readonly args: readonly string[];
	readonly metrics: readonly MetricRule[];
}

interface Exclusion {
	readonly script: string;
	readonly reason: string;
}

const BENCHES: readonly BenchSpec[] = [
	{
		id: "w1-startup",
		script: "bench/runner/w1-startup.ts",
		args: [],
		metrics: [
			{ kind: "count", path: "waterfall.s1FirstPartyModules.max" },
			{ kind: "count", path: "waterfall.s1VendorModules.max" },
			{ kind: "equals", path: "checks.firstPartyStaticModulesWithinBudget", value: true },
			{ kind: "equals", path: "checks.vendorStaticModulesWithinBudget", value: true },
			{ kind: "count", path: "waterfall.s3DynamicEvalModules.max" },
			{ kind: "count", path: "waterfall.s3WorkspaceModules.max" },
			{ kind: "equals", path: "waterfall.forbiddenBeforeS4Count", value: 0 },
			{ kind: "equals", path: "waterfall.monotonicWriterEpochs", value: true },
			{ kind: "equals", path: "runs", value: 40 },
			{ kind: "time", path: "waterfall.s3WallMs.p95" },
			{ kind: "time", path: "waterfall.s3CpuMs.p95" },
			{ kind: "time", path: "waterfall.s4WallMs.p95" },
			{ kind: "memory", path: "waterfall.s3RssBytes.p95" },
			{ kind: "memory", path: "waterfall.s5RssBytes.p95" },
		],
	},
	{
		id: "w2-subscribers",
		script: "bench/host/w2-subscribers.ts",
		args: [],
		metrics: [
			{ kind: "equals", path: "sidAndSharedPayload.distinctSidsVerified", value: true },
			{ kind: "equals", path: "sidAndSharedPayload.sharedBodyRefVerified", value: true },
			{ kind: "equals", path: "rss.retainedAfterDisconnect", value: 0 },
			{ kind: "atMost", path: "rss.medianBytesPerSubscriber", value: 32 * 1024 },
			{ kind: "atMost", path: "rss.heapDeltaBytesPerSubscriber", value: 32 * 1024 },
			{ kind: "atLeast", path: "slowPeerIsolation.rows[subscribers=1].slowPeerDrops", value: 1 },
			{ kind: "atLeast", path: "slowPeerIsolation.rows[subscribers=10].slowPeerDrops", value: 1 },
			{ kind: "atLeast", path: "slowPeerIsolation.rows[subscribers=50].slowPeerDrops", value: 1 },
			{
				kind: "equals",
				path: "slowPeerIsolation.rows[subscribers=50].retainedAfterDisconnect",
				value: 0,
			},
			{ kind: "time", path: "slowPeerIsolation.rows[subscribers=1].baselineP99Us" },
			{ kind: "time", path: "slowPeerIsolation.rows[subscribers=10].baselineP99Us" },
			{ kind: "time", path: "slowPeerIsolation.rows[subscribers=50].baselineP99Us" },
			{ kind: "time", path: "slowPeerIsolation.rows[subscribers=50].withSlowPeerP99Us" },
		],
	},
	{
		id: "w4-integrated",
		script: "bench/host/w4-integrated.ts",
		args: [],
		metrics: [
			{ kind: "equals", path: "runners.pass", value: true },
			{ kind: "equals", path: "runners.finalEntrySum", value: 40 },
			{ kind: "equals", path: "burst.logicalOps", value: 40 },
			{ kind: "atMost", path: "burst.sqliteCommits", value: 16 },
			{ kind: "equals", path: "concurrentOsReader.pass", value: true },
			{ kind: "equals", path: "isolatedReader.pass", value: true },
			{ kind: "time", path: "burst.elapsedMs" },
			{ kind: "time", path: "serialDeliveryAck.p50Ms" },
			{ kind: "time", path: "serialDeliveryAck.p99Ms" },
		],
	},
	{
		id: "w5-flood",
		script: "bench/project/w5-flood.ts",
		args: [],
		metrics: [
			{ kind: "equals", path: "flood.ingestedEvents", value: 10_000 },
			{ kind: "equals", path: "flood.totalDrainedEventCount", value: 10_000 },
			{ kind: "equals", path: "flood.independentlyRetrievedIds", value: 10_000 },
			{ kind: "atMost", path: "flood.drainBatchesMs", value: 3_000 },
			{ kind: "atMost", path: "flood.maxBoundedItemCount", value: 40 },
			{ kind: "equals", path: "quietSoak12h.sweepChecks", value: 12 },
			{ kind: "equals", path: "quietSoak12h.accumulation.openBatches", value: 0 },
			{ kind: "equals", path: "quietSoak12h.accumulation.heldRows", value: 0 },
			{ kind: "equals", path: "quietSoak12h.accumulation.pendingLedgerRows", value: 0 },
			{ kind: "equals", path: "standingMemoryCache.hardForgetInvalidated", value: true },
			{ kind: "equals", path: "standingMemoryCache.scopeRevocationInvalidated", value: true },
		],
	},
	{
		id: "w6-preflight",
		script: "bench/policy/w6-preflight.ts",
		args: [],
		metrics: [
			{ kind: "equals", path: "fixture1_unflagged_5000.promiseAllocations", value: 0 },
			{ kind: "equals", path: "fixture2_mixed_2000.promiseAllocations", value: 0 },
			{ kind: "equals", path: "fixture1_unflagged_5000.calls", value: 5000 },
			{ kind: "equals", path: "fixture2_mixed_2000.calls", value: 2000 },
			{ kind: "time", path: "fixture1_unflagged_5000.p99Us" },
			{ kind: "time", path: "fixture2_mixed_2000.toolP99Us" },
			{ kind: "time", path: "fixture2_mixed_2000.shellP99Us" },
		],
	},
	{
		id: "w7-browse",
		script: "bench/broker/w7-browse.ts",
		args: [],
		metrics: [
			{ kind: "equals", path: "liveView.coalescing.published", value: 20 },
			{ kind: "count", path: "liveView.coalescing.delivered" },
			{ kind: "equals", path: "liveView.coalescing.controlsOrdered", value: true },
			{ kind: "equals", path: "liveView.coalescing.liveBuffersAfterDisconnect", value: 0 },
			{ kind: "equals", path: "liveView.coalescing.activeCapturesAfterDisconnect", value: 0 },
			{ kind: "count", path: "liveView.binary.wireBytesAvg" },
			{ kind: "equals", path: "computerBridge.helperDeath.unknownScriptAfterSend", value: true },
			{ kind: "equals", path: "computerBridge.helperDeath.replayed", value: false },
			{ kind: "time", path: "liveView.binary.p95Ms" },
			{ kind: "time", path: "pageFact.p95Ms" },
			{ kind: "time", path: "computerBridge.addedOverhead.p50Ms" },
		],
	},
	{
		id: "w8-full",
		script: "bench/ring6b/full-w8.ts",
		args: [],
		metrics: [
			{ kind: "equals", path: "duplicateSendCount", value: 0 },
			{ kind: "equals", path: "uniqueWireSends", value: 3 },
			{ kind: "equals", path: "previousLeaderFenced", value: true },
			{ kind: "equals", path: "tuiExit", value: 0 },
			{ kind: "equals", path: "settled.desktopA.stable", value: true },
			{ kind: "equals", path: "settled.desktopB.stable", value: true },
			{ kind: "equals", path: "settled.desktopA.rerenders", value: 0 },
			{ kind: "equals", path: "settled.desktopB.rerenders", value: 0 },
			{ kind: "time", path: "durationMs" },
		],
	},
	{
		id: "unix-framing",
		script: "bench/protocol/unix-framing.ts",
		args: ["--json"],
		metrics: [
			{ kind: "equals", path: "mode", value: "two-process" },
			{ kind: "throughput", path: "results[cell=64 B x 1].throughputFramesPerSec" },
			{ kind: "throughput", path: "results[cell=10 KiB x 1].throughputFramesPerSec" },
			{ kind: "throughput", path: "results[cell=10 KiB x 16].throughputFramesPerSec" },
			{ kind: "throughput", path: "results[cell=64 B x 16].throughputFramesPerSec" },
			{ kind: "time", path: "results[cell=64 B x 1].p95Us" },
			{ kind: "time", path: "results[cell=10 KiB x 16].p95Us" },
		],
	},
];

const EXCLUSIONS: readonly Exclusion[] = [
	{
		script: "bench/ring6b/head-to-head.ts",
		reason:
			"renderer head-to-head comparison that records a promotion receipt; it is a decision record, not a regression measurement",
	},
	{
		script: "bench/ring6b/promotion.ts",
		reason: "promotion decision tooling over head-to-head receipts, no workload of its own",
	},
	{
		script: "scripts/eval-executive.ts",
		reason: "executive evaluation needs live subscription model calls",
	},
];

type Measurement = number | string | boolean | null;

interface BaselineMetric {
	readonly kind: "time" | "memory" | "count" | "throughput";
	readonly max?: number;
	readonly min?: number;
	readonly measured: number;
}

interface HostCalibration {
	readonly cpuMs: number;
	readonly commitMs: number;
}

interface BaselineFile {
	readonly version: number;
	readonly platform: string;
	readonly arch: string;
	readonly generatedAt: string;
	readonly bun: string;
	readonly host: { readonly cpus: number; readonly cpuModel: string; readonly memoryBytes: number };
	readonly calibration: HostCalibration;
	readonly runs: number;
	readonly timeFactor: number;
	readonly memoryFactor: number;
	readonly benches: Readonly<Record<string, Readonly<Record<string, BaselineMetric>>>>;
}

interface MetricResult {
	readonly path: string;
	readonly kind: MetricRule["kind"];
	readonly measured: Measurement;
	readonly limit: string | null;
	readonly status: "pass" | "fail" | "unbaselined";
	readonly detail?: string;
}

interface BenchResult {
	readonly id: string;
	readonly script: string;
	readonly exitCode: number | null;
	readonly durationMs: number;
	readonly error?: string;
	readonly metrics: readonly MetricResult[];
}

function usage(): string {
	return [
		"Usage: bun scripts/bench-gate.ts [options]",
		"",
		"Runs the CI-stable benches and compares them with bench/baselines/<platform>.json.",
		"",
		"Options:",
		"  --update             Rewrite the platform baseline from a fresh run",
		"  --runs <n>           Runs per bench (worst run is kept; default 1)",
		"  --time-factor <x>    Headroom for time budgets on --update (default 2)",
		"  --only <id[,id]>     Run only these benches (repeatable)",
		"  --baseline <file>    Use this baseline file instead of the platform default",
		"  --json               Emit a JSON report",
		"  --list               List benches, metrics and exclusions",
		"  -h, --help           Show this help message",
	].join("\n");
}

function failUsage(message: string): never {
	console.error(message);
	console.error(usage());
	process.exit(2);
}

function readPath(value: unknown, path: string): Measurement | undefined {
	let current: unknown = value;
	const tokens = path.match(/[^.[\]]+|\[[^\]]*\]/g) ?? [];
	for (const token of tokens) {
		if (current === null || current === undefined) return undefined;
		if (token.startsWith("[")) {
			const inner = token.slice(1, -1);
			if (!Array.isArray(current)) return undefined;
			const eq = inner.indexOf("=");
			if (eq < 0) {
				current = current[Number(inner)];
				continue;
			}
			const key = inner.slice(0, eq);
			const wanted = inner.slice(eq + 1);
			current = current.find(
				(row) =>
					row !== null &&
					typeof row === "object" &&
					String((row as Record<string, unknown>)[key]) === wanted,
			);
			continue;
		}
		if (typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[token];
	}
	if (
		current === null ||
		typeof current === "number" ||
		typeof current === "string" ||
		typeof current === "boolean"
	) {
		return current;
	}
	return undefined;
}

function parseReport(stdout: string): unknown {
	const start = stdout.search(/^\{\s*$/m);
	if (start < 0) throw new Error("bench printed no JSON report");
	return JSON.parse(stdout.slice(start));
}

function benchEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || /API_KEY$/u.test(key)) continue;
		env[key] = value;
	}
	return env;
}

async function runBench(spec: BenchSpec): Promise<{
	readonly report?: unknown;
	readonly exitCode: number | null;
	readonly durationMs: number;
	readonly error?: string;
}> {
	const started = performance.now();
	const proc = Bun.spawn([process.execPath, spec.script, ...spec.args], {
		cwd: root,
		detached: true,
		env: benchEnv(),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	trackSubprocess(proc);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		killProcessGroup(proc.pid, "SIGKILL");
	}, BENCH_TIMEOUT_MS);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	clearTimeout(timer);
	killProcessGroup(proc.pid, "SIGKILL");
	const durationMs = Math.round(performance.now() - started);
	if (timedOut) {
		return { exitCode, durationMs, error: `timed out after ${BENCH_TIMEOUT_MS / 1000}s` };
	}
	try {
		return { report: parseReport(stdout), exitCode, durationMs };
	} catch (error) {
		const tail = stderr.trim().split("\n").slice(-8).join("\n");
		const message = error instanceof Error ? error.message : String(error);
		return { exitCode, durationMs, error: `${message} (exit ${exitCode})\n${tail}` };
	}
}

function fastest(rounds: number, work: () => void): number {
	let best = Number.POSITIVE_INFINITY;
	for (let attempt = 0; attempt < rounds; attempt++) {
		const started = performance.now();
		work();
		best = Math.min(best, performance.now() - started);
	}
	return round(best);
}

function calibrateHost(): HostCalibration {
	const block = new Uint8Array(1 << 20).fill(0x5a);
	const record = {
		id: "calibration",
		values: Array.from({ length: 256 }, (_, i) => ({ i, s: `v${i}` })),
	};
	const cpuMs = fastest(5, () => {
		for (let i = 0; i < 32; i++) new Bun.CryptoHasher("sha256").update(block).digest();
		for (let i = 0; i < 400; i++) JSON.parse(JSON.stringify(record));
	});
	const dir = mkdtempSync(join(tmpdir(), "hudson-bench-calibration-"));
	try {
		const db = new Database(join(dir, "calibration.sqlite"), { create: true });
		try {
			db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
			db.exec("CREATE TABLE commits (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
			const insert = db.prepare("INSERT INTO commits (body) VALUES (?)");
			const commitMs = fastest(3, () => {
				for (let i = 0; i < 100; i++) insert.run(`commit ${i}`);
			});
			return { cpuMs, commitMs };
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function hostSlowdown(current: HostCalibration, recorded: HostCalibration | undefined): number {
	if (!recorded) return 1;
	const ratio = Math.max(current.cpuMs / recorded.cpuMs, current.commitMs / recorded.commitMs);
	return Number(Math.min(MAX_HOST_SLOWDOWN, Math.max(1, ratio)).toFixed(3));
}

function worse(kind: BaselineMetric["kind"], a: number, b: number): number {
	return kind === "throughput" ? Math.min(a, b) : Math.max(a, b);
}

function round(value: number): number {
	return Number(value.toPrecision(6));
}

function evaluate(
	spec: BenchSpec,
	reports: readonly unknown[],
	baseline: Readonly<Record<string, BaselineMetric>> | undefined,
	slowdown: number,
): { readonly metrics: MetricResult[]; readonly measured: Record<string, number> } {
	const metrics: MetricResult[] = [];
	const measured: Record<string, number> = {};
	for (const rule of spec.metrics) {
		const values = reports.map((report) => readPath(report, rule.path));
		const missing = values.some((value) => value === undefined);
		if (missing) {
			metrics.push({
				path: rule.path,
				kind: rule.kind,
				measured: null,
				limit: null,
				status: "fail",
				detail: "metric missing from the bench report",
			});
			continue;
		}
		const present = values as Measurement[];
		if (rule.kind === "equals") {
			const bad = present.find((value) => value !== rule.value);
			metrics.push({
				path: rule.path,
				kind: rule.kind,
				measured: bad === undefined ? (present[0] ?? null) : bad,
				limit: `== ${JSON.stringify(rule.value)}`,
				status: bad === undefined ? "pass" : "fail",
			});
			continue;
		}
		const numbers = present.map(Number);
		if (numbers.some((value) => !Number.isFinite(value))) {
			metrics.push({
				path: rule.path,
				kind: rule.kind,
				measured: present[0] ?? null,
				limit: null,
				status: "fail",
				detail: "metric is not a finite number",
			});
			continue;
		}
		if (rule.kind === "atMost" || rule.kind === "atLeast") {
			const value = rule.kind === "atMost" ? Math.max(...numbers) : Math.min(...numbers);
			const ok = rule.kind === "atMost" ? value <= rule.value : value >= rule.value;
			metrics.push({
				path: rule.path,
				kind: rule.kind,
				measured: value,
				limit: `${rule.kind === "atMost" ? "<=" : ">="} ${rule.value}`,
				status: ok ? "pass" : "fail",
			});
			continue;
		}
		const value = numbers.reduce((acc, next) => worse(rule.kind, acc, next));
		measured[rule.path] = value;
		const entry = baseline?.[rule.path];
		if (!entry) {
			metrics.push({
				path: rule.path,
				kind: rule.kind,
				measured: value,
				limit: null,
				status: "unbaselined",
			});
			continue;
		}
		if (entry.min !== undefined) {
			const min = round(entry.min / slowdown);
			metrics.push({
				path: rule.path,
				kind: rule.kind,
				measured: value,
				limit: `>= ${min}`,
				status: value >= min ? "pass" : "fail",
			});
		} else {
			const max =
				entry.kind === "time" && entry.max !== undefined
					? round(entry.max * slowdown)
					: (entry.max ?? Number.POSITIVE_INFINITY);
			metrics.push({
				path: rule.path,
				kind: rule.kind,
				measured: value,
				limit: `<= ${max}`,
				status: value <= max ? "pass" : "fail",
			});
		}
	}
	return { metrics, measured };
}

function budgetFor(
	kind: BaselineMetric["kind"],
	value: number,
	timeFactor: number,
): BaselineMetric {
	switch (kind) {
		case "time":
			return { kind, max: round(value * timeFactor), measured: value };
		case "memory":
			return { kind, max: Math.ceil(value * MEMORY_FACTOR), measured: value };
		case "count":
			return { kind, max: value, measured: value };
		case "throughput":
			return { kind, min: Math.floor(value / timeFactor), measured: value };
	}
}

const rawArgs = process.argv.slice(2);
let update = false;
let emitJson = false;
let list = false;
let runs = 1;
let timeFactor = DEFAULT_TIME_FACTOR;
let baselinePath: string | undefined;
const only: string[] = [];
for (let i = 0; i < rawArgs.length; i++) {
	const arg = rawArgs[i] as string;
	const takeValue = (): string => {
		const value = rawArgs[++i];
		if (!value || value.startsWith("--")) failUsage(`Missing value for ${arg}.`);
		return value;
	};
	if (arg === "--update") update = true;
	else if (arg === "--json") emitJson = true;
	else if (arg === "--list") list = true;
	else if (arg === "--runs") runs = Number(takeValue());
	else if (arg === "--time-factor") timeFactor = Number(takeValue());
	else if (arg === "--only")
		only.push(
			...takeValue()
				.split(",")
				.filter((id) => id.length > 0),
		);
	else if (arg === "--baseline") baselinePath = resolve(takeValue());
	else if (arg === "-h" || arg === "--help") {
		console.log(usage());
		process.exit(0);
	} else failUsage(`Unknown argument: ${arg}`);
}
if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) failUsage("--runs must be 1..10.");
if (!Number.isFinite(timeFactor) || timeFactor < 1 || timeFactor > 10) {
	failUsage("--time-factor must be between 1 and 10.");
}
const unknownOnly = only.filter((id) => !BENCHES.some((bench) => bench.id === id));
if (unknownOnly.length > 0) failUsage(`Unknown bench: ${unknownOnly.join(", ")}`);
if (update && only.length > 0) failUsage("--update rewrites the whole baseline; drop --only.");

if (list) {
	for (const bench of BENCHES) {
		console.log(`${bench.id}  ${bench.script} ${bench.args.join(" ")}`.trimEnd());
		for (const metric of bench.metrics) {
			const fixed = "value" in metric ? ` ${JSON.stringify(metric.value)}` : "";
			console.log(`  ${metric.kind.padEnd(10)} ${metric.path}${fixed}`);
		}
	}
	console.log("\nExcluded:");
	for (const exclusion of EXCLUSIONS) console.log(`  ${exclusion.script}: ${exclusion.reason}`);
	process.exit(0);
}

const platformName = platform();
const baselineFile = baselinePath ?? join(root, "bench", "baselines", `${platformName}.json`);
let baseline: BaselineFile | undefined;
if (!update && existsSync(baselineFile)) {
	baseline = JSON.parse(readFileSync(baselineFile, "utf8")) as BaselineFile;
	if (baseline.version !== BASELINE_VERSION) {
		console.error(
			`bench-gate: ${baselineFile} has version ${baseline.version}, expected ${BASELINE_VERSION}.`,
		);
		process.exit(2);
	}
}

if (!emitJson) console.error("bench-gate: calibrating host...");
const calibration = calibrateHost();
const slowdown = hostSlowdown(calibration, baseline?.calibration);

const selected = only.length > 0 ? BENCHES.filter((bench) => only.includes(bench.id)) : BENCHES;
const results: BenchResult[] = [];
const freshBenches: Record<string, Record<string, BaselineMetric>> = {};
for (const spec of selected) {
	const reports: unknown[] = [];
	let exitCode: number | null = 0;
	let durationMs = 0;
	let error: string | undefined;
	for (let run = 0; run < runs; run++) {
		if (!emitJson) console.error(`bench-gate: running ${spec.id} (${run + 1}/${runs})...`);
		const outcome = await runBench(spec);
		durationMs += outcome.durationMs;
		if (outcome.exitCode !== 0) exitCode = outcome.exitCode;
		if (outcome.error) {
			error = outcome.error;
			break;
		}
		reports.push(outcome.report);
	}
	if (error) {
		results.push({ id: spec.id, script: spec.script, exitCode, durationMs, error, metrics: [] });
		continue;
	}
	const { metrics, measured } = evaluate(spec, reports, baseline?.benches[spec.id], slowdown);
	results.push({ id: spec.id, script: spec.script, exitCode, durationMs, metrics });
	const fresh: Record<string, BaselineMetric> = {};
	for (const rule of spec.metrics) {
		if (rule.kind === "equals" || rule.kind === "atMost" || rule.kind === "atLeast") continue;
		const value = measured[rule.path];
		if (value !== undefined) fresh[rule.path] = budgetFor(rule.kind, value, timeFactor);
	}
	freshBenches[spec.id] = fresh;
}

const crashed = results.filter((result) => result.error !== undefined);
const invariantFailures = results.flatMap((result) =>
	result.metrics
		.filter(
			(metric) =>
				metric.status === "fail" &&
				(metric.kind === "equals" ||
					metric.kind === "atMost" ||
					metric.kind === "atLeast" ||
					metric.limit === null),
		)
		.map((metric) => ({ id: result.id, ...metric })),
);
const budgetFailures = results.flatMap((result) =>
	result.metrics
		.filter(
			(metric) =>
				metric.status === "fail" &&
				metric.limit !== null &&
				metric.kind !== "equals" &&
				metric.kind !== "atMost" &&
				metric.kind !== "atLeast",
		)
		.map((metric) => ({ id: result.id, ...metric })),
);

const archMismatch = baseline !== undefined && baseline.arch !== arch();
const enforcedBudgetFailures = archMismatch
	? budgetFailures.filter((failure) => failure.kind === "count")
	: budgetFailures;
const advisoryBudgetFailures = budgetFailures.length - enforcedBudgetFailures.length;

let wroteBaseline = false;
if (update && crashed.length === 0 && invariantFailures.length === 0) {
	const file: BaselineFile = {
		version: BASELINE_VERSION,
		platform: platformName,
		arch: arch(),
		generatedAt: new Date().toISOString(),
		bun: Bun.revision ? `${Bun.version}+${Bun.revision.slice(0, 9)}` : Bun.version,
		host: { cpus: cpus().length, cpuModel: cpus()[0]?.model ?? "unknown", memoryBytes: totalmem() },
		calibration,
		runs,
		timeFactor,
		memoryFactor: MEMORY_FACTOR,
		benches: freshBenches,
	};
	mkdirSync(dirname(baselineFile), { recursive: true });
	writeFileSync(baselineFile, `${JSON.stringify(file, null, "\t")}\n`);
	wroteBaseline = true;
}

const missingBaseline = !update && baseline === undefined;
const failed =
	crashed.length > 0 ||
	invariantFailures.length > 0 ||
	(update ? !wroteBaseline : enforcedBudgetFailures.length > 0);

if (emitJson) {
	console.log(
		JSON.stringify(
			{
				platform: platformName,
				baseline: missingBaseline ? null : baselineFile,
				update,
				wroteBaseline,
				passed: !failed,
				calibration,
				hostSlowdown: slowdown,
				archMismatch: archMismatch ? { baseline: baseline?.arch, host: arch() } : null,
				advisoryBudgetFailures,
				hostLoadAvg: loadavg().map((value) => Number(value.toFixed(2))),
				results,
				excluded: EXCLUSIONS,
			},
			null,
			2,
		),
	);
} else {
	for (const result of results) {
		const seconds = (result.durationMs / 1000).toFixed(1);
		if (result.error) {
			console.log(`FAIL ${result.id} (${seconds}s): ${result.error}`);
			continue;
		}
		const advisory = (metric: MetricResult): boolean =>
			archMismatch &&
			(metric.kind === "time" || metric.kind === "throughput" || metric.kind === "memory");
		const bad = result.metrics.filter(
			(metric) => metric.status === "fail" && !advisory(metric),
		).length;
		console.log(`${bad > 0 ? "FAIL" : "ok  "} ${result.id} (${seconds}s)`);
		for (const metric of result.metrics) {
			const mark =
				metric.status === "fail"
					? advisory(metric)
						? "~"
						: "x"
					: metric.status === "unbaselined"
						? "?"
						: " ";
			const limit = metric.limit ?? "(no baseline)";
			const detail = metric.detail ? `  ${metric.detail}` : "";
			console.log(
				`  ${mark} ${metric.path} = ${JSON.stringify(metric.measured)}  ${limit}${detail}`,
			);
		}
	}
	if (baseline !== undefined) {
		console.log(
			`\nbench-gate: host calibration cpu ${calibration.cpuMs} ms, commit ${calibration.commitMs} ms against baseline ${baseline.calibration.cpuMs} ms, ${baseline.calibration.commitMs} ms; time and throughput budgets scaled by ${slowdown}.`,
		);
	}
	if (missingBaseline) {
		console.log(
			[
				"",
				"!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
				`!! bench-gate: NO BASELINE for ${platformName} at ${baselineFile}`,
				"!! Budgets were not enforced; only crashes and fixed invariants can fail.",
				`!! Generate it on this platform with: bun scripts/bench-gate.ts --update --runs 3`,
				"!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
			].join("\n"),
		);
	}
	if (archMismatch) {
		console.log(
			[
				"",
				`!! bench-gate: baseline ${baselineFile} was measured on ${baseline?.arch}, this host is ${arch()}.`,
				"!! Time, throughput and memory budgets are advisory here; counts and invariants still gate.",
				`!! ${advisoryBudgetFailures} advisory budget miss(es). Regenerate on this architecture with --update.`,
			].join("\n"),
		);
	}
	if (update) {
		console.log(
			wroteBaseline
				? `\nbench-gate: wrote ${baselineFile} (${runs} run(s), time factor ${timeFactor}).`
				: "\nbench-gate: baseline NOT written because a bench crashed or broke an invariant.",
		);
	}
	console.log(
		failed
			? `\nbench-gate: FAILED (${crashed.length} crashed, ${invariantFailures.length} invariant, ${update ? 0 : enforcedBudgetFailures.length} budget).`
			: "\nbench-gate: passed.",
	);
	console.log(
		`Excluded: ${EXCLUSIONS.map((exclusion) => exclusion.script).join(", ")} (see --list).`,
	);
}
process.exit(failed ? 1 : 0);

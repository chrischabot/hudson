import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, normalize, resolve } from "node:path";
import { killProcessGroup, trackSubprocess } from "../e2e/process-group.ts";

const root = resolve(import.meta.dir, "..");
const TIMINGS = ".cache/test-timings.json";
const MEASURES_SPEED = new Set([
	"apps/cli/test/cli-invariants.test.ts",
	"apps/workbench/test/workbench-gate.test.ts",
	"e2e/executive/p3/capacity.test.ts",
	"e2e/mission-control/answer-pace.test.ts",
	"e2e/mission-control/live-pace.test.ts",
	"e2e/mission-control/pace.test.ts",
	"e2e/mission-control/view-pace.test.ts",
	"packages/elements/test/elements-invariants.test.ts",
	"packages/events/test/events-invariants.test.ts",
	"packages/policy/test/preflight-latency.test.ts",
]);

function testFiles(path: string): string[] {
	const rel = normalize(path).replace(/\/$/u, "");
	if (/\.test\.(?:ts|mjs)$/u.test(rel)) return [rel];
	const found = [...new Bun.Glob(`${rel}/**/*.test.{ts,mjs}`).scanSync({ cwd: root })].filter(
		(file) => !/(?:^|\/)(?:node_modules|dist|out|vendor)\//u.test(file),
	);
	if (found.length === 0) throw new Error(`test: ${path} holds no test file`);
	return found;
}

export async function runGroup(
	argv: readonly string[],
	env: Readonly<Record<string, string>> = {},
): Promise<number> {
	const proc = Bun.spawn([process.execPath, ...argv], {
		cwd: root,
		env: { ...process.env, ...env },
		detached: true,
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	const forward = (signal: NodeJS.Signals) => {
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigTerm);
		killProcessGroup(proc.pid, signal);
	};
	const onSigInt = () => forward("SIGINT");
	const onSigTerm = () => forward("SIGTERM");
	process.on("SIGINT", onSigInt);
	process.on("SIGTERM", onSigTerm);
	trackSubprocess(proc);
	try {
		return await proc.exited;
	} finally {
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigTerm);
	}
}

export async function runTests(
	args: readonly string[],
	env?: Readonly<Record<string, string>>,
): Promise<number> {
	const junitDir = args.find((arg) => arg.startsWith("--junit-dir="))?.slice("--junit-dir=".length);
	const flags = args.filter((arg) => arg.startsWith("--") && !arg.startsWith("--junit-dir="));
	const files = [...new Set(args.filter((arg) => !arg.startsWith("--")).flatMap(testFiles))];
	if (files.length === 0) throw new Error("test: name at least one test file or folder");
	mkdirSync(join(root, ".cache"), { recursive: true });
	const capacity = Math.max(1, Math.floor(availableParallelism() / 2));
	const limit = Number(process.env.HUDSON_TEST_WORKERS ?? capacity);
	if (!Number.isSafeInteger(limit) || limit < 1)
		throw new Error("HUDSON_TEST_WORKERS must be a positive integer.");
	const workers = Math.min(capacity, limit);
	const passes = [
		{ name: "together", workers, files: files.filter((file) => !MEASURES_SPEED.has(file)) },
		{ name: "alone", workers: 1, files: files.filter((file) => MEASURES_SPEED.has(file)) },
	];
	let status = 0;
	for (const pass of passes) {
		if (pass.files.length === 0) continue;
		const junit = junitDir
			? ["--reporter=junit", `--reporter-outfile=${join(junitDir, `${pass.name}.xml`)}`]
			: [];
		const code = await runGroup(
			[
				"test",
				"--no-orphans",
				"--timeout=30000",
				`--parallel=${pass.workers}`,
				`--timings=${TIMINGS}`,
				"--update-timings",
				...junit,
				...flags,
				...pass.files.map((file) => `./${file}`),
			],
			env,
		);
		if (code !== 0) status = code;
	}
	return status;
}

if (import.meta.main) process.exit(await runTests(process.argv.slice(2)));

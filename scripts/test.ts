import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, normalize, resolve } from "node:path";
import { killProcessGroup, trackSubprocess } from "../e2e/process-group.ts";

const root = resolve(import.meta.dir, "..");
const TIMINGS = ".cache/test-timings.json";
const MEASURES_SPEED = new Set([
	"apps/cli/test/cli-invariants.test.ts",
	"apps/workbench/test/workbench-gate.test.ts",
	"e2e/executive/p3/capacity.test.ts",
	"e2e/mission-control/live-pace.test.ts",
	"e2e/mission-control/pace.test.ts",
	"packages/elements/test/elements-invariants.test.ts",
	"packages/policy/test/preflight-latency.test.ts",
]);

const PACE_TEST_RE = /\.pace\.test\.(?:ts|mjs)$/u;

const measuresSpeed = (file: string): boolean =>
	MEASURES_SPEED.has(file) || PACE_TEST_RE.test(file);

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

const SERVICE_MANAGER_SHIMS = [
	"systemctl",
	"systemd-run",
	"launchctl",
	"loginctl",
	"busctl",
] as const;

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
		{ name: "together", workers, files: files.filter((file) => !measuresSpeed(file)) },
		{ name: "alone", workers: 1, files: files.filter((file) => measuresSpeed(file)) },
	];
	const guardDir = mkdtempSync(join(tmpdir(), "hudson-test-guard-"));
	const shimDir = join(guardDir, "shims");
	const canaryHome = join(guardDir, "inherited-canary");
	const shimLog = join(guardDir, "shim.log");
	mkdirSync(shimDir, { recursive: true });
	mkdirSync(canaryHome, { recursive: true });
	for (const cmd of SERVICE_MANAGER_SHIMS) {
		const shimPath = join(shimDir, cmd);
		writeFileSync(
			shimPath,
			`#!/bin/sh\nprintf '%s %s\\n' '${cmd}' "$*" >> "\${HUDSON_TEST_SHIM_LOG:-${shimLog}}"\nexit 97\n`,
		);
		chmodSync(shimPath, 0o755);
	}
	const basePath = env?.PATH ?? process.env.PATH ?? "";
	const guardedEnv: Record<string, string> = {
		...(env ?? {}),
		PATH: `${shimDir}:${basePath}`,
		HUDSON_TEST_SHIM_LOG: env?.HUDSON_TEST_SHIM_LOG ?? process.env.HUDSON_TEST_SHIM_LOG ?? shimLog,
		...(env?.HUDSON_HOME === undefined && process.env.HUDSON_HOME === undefined
			? { HUDSON_HOME: canaryHome }
			: {}),
	};
	let status = 0;
	try {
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
				guardedEnv,
			);
			if (code !== 0) status = code;
		}
		if (readdirSync(canaryHome).length > 0) {
			console.error(`test: HUDSON_HOME canary was mutated at ${canaryHome}`);
			status = 1;
		}
		if (existsSync(shimLog)) {
			const calls = readFileSync(shimLog, "utf8").trim();
			if (calls.length > 0) {
				console.error(`test: unexpected live service manager call(s):\n${calls}`);
				status = 1;
			}
		}
	} finally {
		rmSync(guardDir, { recursive: true, force: true });
	}
	return status;
}

if (import.meta.main) process.exit(await runTests(process.argv.slice(2)));

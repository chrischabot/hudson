import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { killProcessGroup, trackSubprocess } from "../e2e/process-group.ts";

const root = resolve(import.meta.dir, "..");
const logs = join(root, ".cache/full");
const seed = String(1 + Math.floor(Math.random() * 2_147_483_646));

const STEPS: Readonly<Record<string, readonly string[]>> = {
	check: ["run", "check"],
	coverage: ["run", "journeys", "--check-coverage"],
	evals: ["run", "eval:prompts"],
	budget: ["run", "budget:web"],
	audit: ["audit", "--audit-level=high", "--ignore=GHSA-mrhx-c7xc-m3w5"],
	licenses: ["run", "licenses"],
	tlc: ["run", "tlc"],
	mutate: [
		"run",
		"mutate",
		"--max-mutants",
		"80",
		"--seed",
		"1",
		"--workers",
		"4",
		"--min-score",
		"45",
	],
	bench: ["run", "bench:gate"],
	native: ["run", "test:native"],
	shuffled: ["scripts/test.ts", "--randomize", `--seed=${seed}`, "./packages", "./apps"],
	verify: ["run", "verify"],
	soak: ["scripts/test.ts", "e2e/simulation"],
};

const args = process.argv.slice(2);
const at = args.indexOf("--only");
const only = at < 0 ? Object.keys(STEPS) : (args[at + 1] ?? "").split(",");
const unknown = only.filter((id) => !Object.hasOwn(STEPS, id));
if (unknown.length > 0 || args.length > (at < 0 ? 0 : 2)) {
	console.error(`Usage: bun run full [--only ${Object.keys(STEPS).join(",")}]`);
	process.exit(2);
}

mkdirSync(logs, { recursive: true });
const failed: string[] = [];
for (const id of only) {
	const argv = STEPS[id] ?? [];
	const started = performance.now();
	const log = join(logs, `${id}.log`);
	const child = Bun.spawn(["sh", "-c", 'exec "$@" > "$0" 2>&1', log, process.execPath, ...argv], {
		cwd: root,
		detached: true,
		stdin: "ignore",
		env: { ...process.env, ...(id === "soak" ? { HUDSON_SIM_RUNS: "200" } : {}) },
	});
	trackSubprocess(child);
	const code = await child.exited;
	killProcessGroup(child.pid, "SIGKILL");
	if (code !== 0) failed.push(id);
	console.log(
		`${code === 0 ? "ok  " : "FAIL"} ${id.padEnd(9)} ${Math.round((performance.now() - started) / 1000)}s  ${code === 0 ? "" : `bun ${argv.join(" ")}  (${log})`}`,
	);
}
console.log(failed.length > 0 ? `Failed: ${failed.join(", ")}` : "Everything passed.");
process.exit(failed.length > 0 ? 1 : 0);

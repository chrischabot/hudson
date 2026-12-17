import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planned } from "./mission-control.ts";
import { testOf } from "./mission-coverage.ts";

const root = join(import.meta.dir, "..");
const [only = ""] = process.argv.slice(2).filter((arg) => arg !== "all");
if (only && !/^MC\d\d(?:-(?:base|A\d\d))?$/u.test(only))
	throw new Error("Use: bun scripts/mission-qualify.ts [MCnn | MCnn-base | MCnn-Ann]");
const git = (...args: string[]) => {
	try {
		return execFileSync("git", ["-C", root, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return "";
	}
};

const runs = planned().filter(({ id }) => id.startsWith(only));
if (runs.length === 0) throw new Error(`${only} is not in the plan.`);
const files = [...new Set(runs.flatMap(({ tests }) => tests.map((test) => testOf(test).file)))];
const folder = mkdtempSync(join(tmpdir(), "hudson-qualify-"));
type Outcome = "passed" | "failed" | "not run";
const outcomes = new Map<string, ReadonlyMap<string, Outcome>>();

const decode = (text: string) =>
	text
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&#39;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");
for (const [index, file] of files.entries()) {
	const report = join(folder, `${index}.xml`);
	const started = performance.now();
	spawnSync(
		process.execPath,
		["test", `./${file}`, "--reporter=junit", `--reporter-outfile=${report}`],
		{
			cwd: root,
			env: { ...process.env, HUDSON_TORRENT: "10000" },
			stdio: "ignore",
			timeout: 15 * 60_000,
		},
	);
	const seen = new Map<string, Outcome>();
	try {
		for (const [, name = "", rest = ""] of readFileSync(report, "utf8").matchAll(
			/<testcase name="([^"]*)"([\s\S]*?)(?=<testcase|<\/testsuite>)/gu,
		))
			seen.set(
				decode(name),
				/<failure|<error/u.test(rest) ? "failed" : /<skipped/u.test(rest) ? "not run" : "passed",
			);
	} catch {
		seen.clear();
	}
	outcomes.set(file, seen);
	const failed = [...seen.values()].filter((outcome) => outcome === "failed").length;
	console.log(
		`${index + 1}/${files.length} ${file}: ${seen.size === 0 ? "no report" : failed > 0 ? `${failed} of ${seen.size} failed` : `${seen.size} passed`} in ${Math.round((performance.now() - started) / 1000)} s`,
	);
}
rmSync(folder, { recursive: true, force: true });

const outcomeOf = (reference: string): Outcome => {
	const { file, title } = testOf(reference);
	const named = [...(outcomes.get(file) ?? [])].filter(
		([name]) => title === null || name.startsWith(title),
	);
	return named.length === 0
		? "not run"
		: named.some(([, outcome]) => outcome === "failed")
			? "failed"
			: named.every(([, outcome]) => outcome === "passed")
				? "passed"
				: "not run";
};

// invariant(mission-control-journeys): a planned run passes only when every test tied to it passed and nothing it asks for is missing. A run with a gap is reported with the gap, however many of its tests passed.
const results = runs.map(({ id, missing, tests }) => {
	const checked = tests.map((test) => ({ test, outcome: outcomeOf(test) }));
	const all = (wanted: Outcome) => checked.every(({ outcome }) => outcome === wanted);
	return {
		id,
		result:
			checked.length === 0
				? "open"
				: checked.some(({ outcome }) => outcome === "failed")
					? "failed"
					: !all("passed")
						? "not run"
						: missing
							? "passed with a gap"
							: "passed",
		missing,
		tests: checked,
	};
});
const counts = Object.fromEntries(
	["passed", "passed with a gap", "failed", "not run", "open"].map((wanted) => [
		wanted,
		results.filter(({ result }) => result === wanted).length,
	]),
);
const at = new Date().toISOString();
const evidence = join(root, "out/mission-control/evidence");
mkdirSync(evidence, { recursive: true });
const path = join(evidence, `qualification-${at.replaceAll(/[:.]/gu, "-")}.json`);
writeFileSync(
	path,
	JSON.stringify(
		{
			at,
			kind: "scripted",
			scope: only || "all",
			build: {
				commit: git("rev-parse", "HEAD") || (process.env.HUDSON_BUILD ?? "unversioned copy"),
				changed: git("status", "--porcelain").split("\n").filter(Boolean).length,
				runtime: `bun ${Bun.version}`,
				platform: `${process.platform} ${process.arch}`,
			},
			counts,
			results,
		},
		null,
		"\t",
	),
);
for (const { id, result, tests } of results)
	if (result === "failed" || result === "not run")
		console.log(
			`${id} ${result}: ${tests
				.filter(({ outcome }) => outcome !== "passed")
				.map(({ outcome, test }) => `${test} (${outcome})`)
				.join("; ")}`,
		);
console.log(counts, path);
process.exitCode = counts.failed || counts["not run"] ? 1 : 0;

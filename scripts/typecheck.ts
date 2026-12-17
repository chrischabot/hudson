import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { version } from "typescript";

const root = resolve(import.meta.dir, "..");
const cache = join(root, ".cache/tsc", version);
const LARGEST_FIRST = ["e2e", "bench", "apps/cli", "apps/web", "packages/app", "packages/host"];
const rank = (rel: string) => LARGEST_FIRST.indexOf(dirname(rel)) + 1 || LARGEST_FIRST.length + 1;

function projects(): string[] {
	const found = ["{packages,apps}/*/tsconfig.json", "{e2e,bench,scripts}/tsconfig.json"].flatMap(
		(pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })],
	);
	if (found.length === 0) throw new Error("typecheck: found no tsconfig.json to check");
	return found.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

async function errorsOf(project: string): Promise<readonly string[]> {
	const proc = Bun.spawn(
		[
			join(root, "node_modules/.bin/tsc"),
			"--noEmit",
			"--pretty",
			"false",
			"--checkers",
			"2",
			"--incremental",
			"--tsBuildInfoFile",
			join(cache, `${dirname(project).replaceAll("/", "_")}.tsbuildinfo`),
			"-p",
			project,
		],
		{ cwd: root, stdout: "pipe", stderr: "pipe" },
	);
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code === 0) return [];
	const errors = out.split(/\r?\n/u).filter((line) => /\berror TS\d+:/u.test(line));
	// external(vendor/effect-ui): the pinned @effect/ui source fails this repository's stricter compiler options.
	const own = errors.filter((line) => !line.startsWith("vendor/effect-ui/"));
	return errors.length > 0 ? own : [`${project}: tsc exited ${code}\n${out}${err}`.trim()];
}

export async function typecheckAll(): Promise<{
	readonly projects: number;
	readonly failures: readonly string[];
}> {
	mkdirSync(cache, { recursive: true });
	const queue = projects();
	const count = queue.length;
	const failures = new Set<string>();
	const work = async () => {
		for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
			for (const error of await errorsOf(next)) failures.add(error);
		}
	};
	await Promise.all(Array.from({ length: Math.ceil(availableParallelism() / 2) }, work));
	return { projects: count, failures: [...failures] };
}

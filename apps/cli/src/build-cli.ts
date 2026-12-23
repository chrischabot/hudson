import { join } from "node:path";

export const cliEntrypoints = (root: string) => [
	join(root, "apps/cli/src/main.ts"),
	join(root, "packages/agent/src/codemode-worker.ts"),
];

export function compileCli(root: string, output: string, version?: string) {
	const build = Bun.spawnSync(
		[
			process.execPath,
			"build",
			"--compile",
			"--bytecode",
			"--minify",
			"--keep-names",
			"--splitting",
			"--format=esm",
			"--root",
			root,
			...cliEntrypoints(root),
			...(version === undefined ? [] : ["--define", `HUDSON_VERSION=${JSON.stringify(version)}`]),
			"--outfile",
			output,
		],
		{ cwd: root, stdout: "pipe", stderr: "pipe" },
	);
	if (build.exitCode !== 0) throw new Error(build.stderr.toString());
}

if (import.meta.main)
	compileCli(join(import.meta.dir, "../../.."), join(import.meta.dir, "../dist/hudson"));

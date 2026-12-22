import { join } from "node:path";

export const cliEntrypoints = (root: string) => [
	join(root, "apps/cli/src/main.ts"),
	join(root, "packages/agent/src/codemode-worker.ts"),
];

export function compileCli(root: string, output: string) {
	const build = Bun.spawnSync(
		[
			process.execPath,
			"build",
			"--compile",
			"--bytecode",
			"--splitting",
			"--format=esm",
			"--external",
			"web-tree-sitter",
			"--external",
			"web-tree-sitter/*",
			"--root",
			root,
			...cliEntrypoints(root),
			"--outfile",
			output,
		],
		{ cwd: root, stdout: "pipe", stderr: "pipe" },
	);
	if (build.exitCode !== 0) throw new Error(build.stderr.toString());
}

if (import.meta.main)
	compileCli(join(import.meta.dir, "../../.."), join(import.meta.dir, "../dist/hudson"));

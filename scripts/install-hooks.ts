import { chmodSync, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const HOOKS_DIR = ".githooks";

function git(args: readonly string[]): { readonly ok: boolean; readonly out: string } {
	try {
		const proc = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
		return { ok: proc.exitCode === 0, out: proc.stdout.toString().trim() };
	} catch {
		return { ok: false, out: "" };
	}
}

function sameDirectory(a: string, b: string): boolean {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

function main(): number {
	const hooks = join(root, HOOKS_DIR);
	if (!existsSync(hooks)) return 0;
	const topLevel = git(["rev-parse", "--show-toplevel"]);
	if (!topLevel.ok || !sameDirectory(topLevel.out, root)) return 0;
	for (const entry of readdirSync(hooks)) {
		const path = join(hooks, entry);
		const stat = statSync(path);
		if (stat.isFile() && (stat.mode & 0o111) !== 0o111) chmodSync(path, stat.mode | 0o755);
	}
	const current = git(["config", "--local", "--get", "core.hooksPath"]);
	if (current.ok && current.out === HOOKS_DIR) return 0;
	const set = git(["config", "--local", "core.hooksPath", HOOKS_DIR]);
	if (!set.ok) {
		console.error(
			`install-hooks: could not set core.hooksPath to ${HOOKS_DIR}; run git config core.hooksPath ${HOOKS_DIR}`,
		);
		return 0;
	}
	console.error(
		current.ok && current.out.length > 0
			? `install-hooks: core.hooksPath was ${current.out}; it is now ${HOOKS_DIR}`
			: `install-hooks: core.hooksPath set to ${HOOKS_DIR}`,
	);
	return 0;
}

process.exit(main());

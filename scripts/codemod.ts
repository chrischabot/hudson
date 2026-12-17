import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import type ts from "typescript-ast";
import {
	type CodemodContext,
	CodemodError,
	type CodemodFactory,
	parseSource,
	type TextEdit,
} from "./codemods/_lib.ts";
import { loadProject } from "./deadcode.ts";

const root = resolve(import.meta.dir, "..");
const codemodDir = join(import.meta.dir, "codemods");

function availableTransforms(): string[] {
	return readdirSync(codemodDir)
		.filter((name) => name.endsWith(".ts") && !name.startsWith("_"))
		.map((name) => name.slice(0, -3))
		.sort();
}

function usage(): string {
	return [
		"usage: bun scripts/codemod.ts <transform> [--write] [--<arg> <value> ...] [--exclude <path>] [paths...]",
		`transforms: ${availableTransforms().join(", ")}`,
	].join("\n");
}

function parseArgv(argv: readonly string[]): {
	readonly transform: string | undefined;
	readonly args: Map<string, string[]>;
	readonly flags: Set<string>;
	readonly paths: string[];
} {
	const args = new Map<string, string[]>();
	const flags = new Set<string>();
	const paths: string[] = [];
	let transform: string | undefined;
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i] ?? "";
		if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			const key = eq > 0 ? token.slice(2, eq) : token.slice(2);
			const next = argv[i + 1];
			const value =
				eq > 0
					? token.slice(eq + 1)
					: next !== undefined && !next.startsWith("--")
						? next
						: undefined;
			if (value === undefined) {
				flags.add(key);
				continue;
			}
			if (eq < 0) i += 1;
			const list = args.get(key) ?? [];
			list.push(value);
			args.set(key, list);
		} else if (transform === undefined) {
			transform = token;
		} else {
			paths.push(resolve(token));
		}
	}
	return { transform, args, flags, paths };
}

function applyEdits(text: string, edits: readonly TextEdit[]): string {
	const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
	let out = text;
	let floor = Number.POSITIVE_INFINITY;
	for (const edit of sorted) {
		if (edit.end > floor) {
			throw new CodemodError(`overlapping edits at offset ${edit.start}-${edit.end}`);
		}
		out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
		floor = edit.start;
	}
	return out;
}

async function unifiedDiff(rel: string, before: string, after: string): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "hudson-codemod-"));
	try {
		const a = join(dir, "a");
		const b = join(dir, "b");
		writeFileSync(a, before);
		writeFileSync(b, after);
		const proc = Bun.spawn(["diff", "-u", "--label", `a/${rel}`, "--label", `b/${rel}`, a, b], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const out = await new Response(proc.stdout).text();
		await proc.exited;
		return out;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function main(): Promise<number> {
	const { transform, args, flags, paths } = parseArgv(process.argv.slice(2));
	if (transform === undefined || flags.has("help")) {
		console.log(usage());
		return transform === undefined ? 1 : 0;
	}
	if (!availableTransforms().includes(transform)) {
		console.error(`unknown transform "${transform}"\n${usage()}`);
		return 1;
	}
	const mod = (await import(`./codemods/${transform}.ts`)) as {
		readonly createCodemod?: CodemodFactory;
	};
	if (typeof mod.createCodemod !== "function") {
		console.error(`scripts/codemods/${transform}.ts must export createCodemod`);
		return 1;
	}
	const project = loadProject();
	const cache = new Map<string, ts.SourceFile>();
	const warnings: string[] = [];
	const context: CodemodContext = {
		root,
		args,
		flags,
		project,
		parse: (path) => {
			const hit = cache.get(path);
			if (hit) return hit;
			const sf = parseSource(path);
			cache.set(path, sf);
			return sf;
		},
		warn: (message) => warnings.push(message),
	};
	const excludes = (args.get("exclude") ?? []).map((pattern) => new Bun.Glob(pattern));
	const inScope = (path: string): boolean => {
		const rel = relative(root, path);
		return (
			(paths.length === 0 || paths.some((p) => path === p || path.startsWith(`${p}/`))) &&
			!excludes.some((glob) => glob.match(rel) || glob.match(`${rel}/`))
		);
	};
	let codemod: ReturnType<CodemodFactory>;
	try {
		codemod = mod.createCodemod(context);
	} catch (error) {
		if (error instanceof CodemodError) {
			console.error(`codemod ${transform}: ${error.message}`);
			return 1;
		}
		throw error;
	}
	const candidates = [...new Set([...project.sourcePaths, ...(codemod.extraFiles ?? [])])].filter(
		inScope,
	);
	const changed: Array<{ readonly path: string; readonly before: string; readonly after: string }> =
		[];
	for (const path of candidates.sort()) {
		const sf = context.parse(path);
		let edits: readonly TextEdit[];
		try {
			edits = codemod.transform(sf);
		} catch (error) {
			if (error instanceof CodemodError) {
				console.error(`codemod ${transform}: ${relative(root, path)}: ${error.message}`);
				return 1;
			}
			throw error;
		}
		if (edits.length === 0) continue;
		let after: string;
		try {
			after = applyEdits(sf.text, edits);
		} catch (error) {
			if (error instanceof CodemodError) {
				console.error(`codemod ${transform}: ${relative(root, path)}: ${error.message}`);
				return 1;
			}
			throw error;
		}
		if (after !== sf.text) changed.push({ path, before: sf.text, after });
	}
	for (const warning of warnings) console.error(`warning: ${warning}`);
	if (changed.length === 0) {
		console.log(`codemod ${transform}: no changes`);
		return 0;
	}
	if (!flags.has("write")) {
		for (const file of changed) {
			process.stdout.write(await unifiedDiff(relative(root, file.path), file.before, file.after));
		}
		console.log(
			`codemod ${transform}: ${changed.length} file(s) would change (dry run; pass --write to apply)`,
		);
		return 0;
	}
	for (const file of changed) {
		mkdirSync(dirname(file.path), { recursive: true });
		if (file.after.trim() === "") rmSync(file.path, { force: true });
		else writeFileSync(file.path, file.after);
	}
	const written = changed.filter((file) => file.after.trim() !== "").map((file) => file.path);
	if (written.length > 0) {
		const biome = Bun.spawn(["bunx", "biome", "check", "--write", ...written], {
			cwd: root,
			stdout: "inherit",
			stderr: "inherit",
		});
		await biome.exited;
	}
	for (const file of changed)
		console.log(`${file.after.trim() === "" ? "deleted" : "wrote"} ${relative(root, file.path)}`);
	console.log(`codemod ${transform}: ${changed.length} file(s) changed`);
	return 0;
}

if (import.meta.main) process.exit(await main());

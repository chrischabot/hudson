import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript-ast";
import {
	checkClientDomFree,
	checkComments,
	checkDagAndGuards,
	checkPackageNames,
	checkRuleAsts,
} from "./check-rules.ts";
import { typecheckAll } from "./typecheck.ts";

const root = resolve(import.meta.dir, "..");
const args = new Set(process.argv.slice(2));
const typecheckOnly = args.has("--typecheck-only");

function walkTs(dir: string, out: string[] = []): string[] {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (
			name === "node_modules" ||
			name === "dist" ||
			name === "out" ||
			name === "vendor" ||
			name === ".scratch" ||
			name === ".cache"
		)
			continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walkTs(full, out);
		else if ((name.endsWith(".ts") || name.endsWith(".tsx")) && !name.endsWith(".d.ts")) {
			out.push(full);
		}
	}
	return out;
}

let ok = true;

const typecheck = typecheckAll();
async function passes(...argv: readonly string[]): Promise<boolean> {
	const proc = Bun.spawn([process.execPath, ...argv], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) console.error(`${out}${err}`.trim());
	return code === 0;
}

if (!typecheckOnly) {
	const others = [
		passes("run", "lint"),
		passes("scripts/tlc.ts", "--check-parity"),
		...["deadcode", "type-escapes", "module-size", "test-waits", "secrets", "doc-refs"].map(
			(name) => passes(`scripts/${name}.ts`, "--check"),
		),
	];
	const files = [
		...walkTs(join(root, "packages")),
		...walkTs(join(root, "apps")),
		...walkTs(join(root, "e2e")),
		...walkTs(join(root, "bench")),
		...walkTs(join(root, "scripts")),
	];
	const sources = new Map<string, string>();
	const asts = new Map<string, ts.SourceFile>();
	for (const file of files) {
		const rel = relative(root, file);
		const source = readFileSync(file, "utf8");
		sources.set(file, source);
		asts.set(
			file,
			ts.createSourceFile(
				rel,
				source,
				ts.ScriptTarget.Latest,
				rel.startsWith("packages/client/src/"),
				file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
			),
		);
	}
	for (const e of [
		...checkComments(files, sources, asts),
		...checkDagAndGuards(files, sources),
		...checkClientDomFree(files, sources, asts),
		...checkPackageNames(),
		...checkRuleAsts(files, asts),
	]) {
		console.error(e);
		ok = false;
	}
	for (const passed of await Promise.all(others)) if (!passed) ok = false;
}

const { projects, failures } = await typecheck;
for (const failure of failures) {
	console.error(failure);
	ok = false;
}

if (!ok) process.exit(1);
console.log(`hudson-hawk check passed (${projects} tsconfigs checked).`);

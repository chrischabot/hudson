import { readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { JOURNEYS, SUITES } from "./journey-catalog.ts";
import { runTests } from "./test.ts";

const root = resolve(import.meta.dir, "..");

const GLOBAL_TRIGGERS = new Set([
	"package.json",
	"bun.lock",
	"biome.json",
	"bunfig.toml",
	".bun-version",
	"scripts/check.ts",
]);
const GLOBAL_TRIGGER_PATTERN = /^tsconfig[^/]*\.json$/;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];
const TEST_FILE_PATTERN = /^(?:(?:packages|apps)\/[^/]+\/test\/.+|e2e\/.+)\.test\.(?:ts|mjs)$/;
const EXTRA_SCAN_ROOTS = ["bench", "scripts"];
const REPO_PATH_LITERAL =
	/["'`]((?:packages|apps|e2e|bench|scripts|vendor|native|docs|assets)\/[^"'`\s$*{}]+)["'`]/g;
const ASSERTION_CALLEES = new Set([
	"toContain",
	"toMatch",
	"toBe",
	"toEqual",
	"toStrictEqual",
	"includes",
	"startsWith",
	"endsWith",
	"indexOf",
	"push",
	"log",
	"error",
	"warn",
]);
const STATIC_IMPORT = /\b(?:import|export)\s+(?:type\s+)?[\w*${}\s,]*?\bfrom\s*["']([^"'\n]+)["']/g;
const SIDE_EFFECT_IMPORT = /\bimport\s*["']([^"'\n]+)["']/g;
const CALL_IMPORT = /\b(?:import|require|require\.resolve)\s*\(\s*["']([^"'\n]+)["']/g;
const STRING_ARGS = /^(?:\s*,\s*(?:"[^"\n]*"|'[^'\n]*'))*/;
const META_DIR_CALL =
	/\b(?:path\.)?(?:join|resolve)\(\s*import\.meta\.(?:dir|dirname)\b((?:\s*,\s*(?:"[^"\n]*"|'[^'\n]*'))*)\s*([,)])/g;
const META_URL = /\bnew URL\(\s*("[^"\n]*"|'[^'\n]*')\s*,\s*import\.meta\.url\s*\)/g;
const ROOT_BINDING =
	/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:realpathSync\(\s*)?(?:(?:path\.)?(?:join|resolve)\(\s*import\.meta\.(?:dir|dirname)\b((?:\s*,\s*(?:"[^"\n]*"|'[^'\n]*'))*)\s*\)|import\.meta\.(?:dir|dirname)\b(?!\s*[,)]))/g;

interface Workspace {
	readonly name: string;
	readonly dir: string;
	readonly exports: unknown;
}

interface DirEdge {
	readonly dir: string;
	readonly from: string;
	readonly broad: boolean;
}

interface Graph {
	readonly files: ReadonlySet<string>;
	readonly tests: readonly string[];
	readonly reverse: ReadonlyMap<string, ReadonlySet<string>>;
	readonly dirEdges: readonly DirEdge[];
	readonly unresolved: ReadonlyMap<string, ReadonlySet<string>>;
	readonly workspaces: readonly Workspace[];
}

interface Selection {
	readonly mode: "everything" | "graph";
	readonly reason: string | null;
	readonly changed: readonly string[];
	readonly tests: readonly string[];
	readonly parents: ReadonlyMap<string, string>;
	readonly unowned: readonly string[];
	readonly fallbacks: readonly string[];
}

function usage(): string {
	return [
		"Usage: bun scripts/affected.ts [options]",
		"",
		"Selects the test files affected by a change by walking the import graph in reverse.",
		"Default change set: working tree vs HEAD plus untracked files.",
		"",
		"Options:",
		"  --base <rev>         Diff from merge-base(<rev>, HEAD) to the working tree (or --head)",
		"  --head <rev>         With --base, diff <base>...<head> instead of the working tree",
		"  --files <paths...>   Use these paths as the change set (repo-relative or absolute)",
		"  --json               Emit a JSON report",
		"  --run                Run the selected tests in parallel",
		"  --why <test>         Print the dependency chain that selected <test>",
		"  --reaches <path>     With --json, report whether the change reaches <path> (repeatable)",
		"  -h, --help           Show this help message",
	].join("\n");
}

function failUsage(message: string): never {
	console.error(message);
	console.error(usage());
	process.exit(2);
}

function git(args: readonly string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString().trim()}`);
	}
	return proc.stdout.toString();
}

function lines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

const statCache = new Map<string, "file" | "dir" | "none">();
function kind(rel: string): "file" | "dir" | "none" {
	const cached = statCache.get(rel);
	if (cached) return cached;
	let result: "file" | "dir" | "none" = "none";
	try {
		const stat = statSync(join(root, rel));
		result = stat.isFile() ? "file" : stat.isDirectory() ? "dir" : "none";
	} catch {}
	statCache.set(rel, result);
	return result;
}

function normalize(rel: string): string {
	return posix.normalize(rel.replaceAll("\\", "/")).replace(/\/$/, "");
}

function toRepoRelative(path: string): string {
	return normalize(relative(root, resolve(root, path)));
}

function isInsideRepo(rel: string): boolean {
	return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/");
}

function resolveCandidate(base: string): string | undefined {
	if (kind(base) === "file") return base;
	const jsSwap = base.match(/^(.*)\.(?:js|mjs|cjs|jsx)$/);
	if (jsSwap?.[1]) {
		for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
			if (kind(jsSwap[1] + ext) === "file") return jsSwap[1] + ext;
		}
	}
	for (const ext of RESOLVE_EXTENSIONS) {
		if (kind(base + ext) === "file") return base + ext;
	}
	if (kind(base) === "dir") {
		for (const ext of RESOLVE_EXTENSIONS) {
			const index = `${base}/index${ext}`;
			if (kind(index) === "file") return index;
		}
	}
	return undefined;
}

function stringLeaves(value: unknown, out: string[]): void {
	if (typeof value === "string") {
		out.push(value);
	} else if (Array.isArray(value)) {
		for (const item of value) stringLeaves(item, out);
	} else if (value !== null && typeof value === "object") {
		for (const item of Object.values(value)) stringLeaves(item, out);
	}
}

function exportTargets(exportsField: unknown, subpath: string): string[] | null {
	if (exportsField === undefined || exportsField === null) {
		return subpath === "." ? ["./src/index.ts", "./index.ts"] : [subpath];
	}
	if (typeof exportsField === "string" || Array.isArray(exportsField)) {
		if (subpath !== ".") return null;
		const out: string[] = [];
		stringLeaves(exportsField, out);
		return out;
	}
	const map = exportsField as Record<string, unknown>;
	const keys = Object.keys(map);
	if (!keys.some((key) => key.startsWith("."))) {
		if (subpath !== ".") return null;
		const out: string[] = [];
		stringLeaves(map, out);
		return out;
	}
	if (Object.hasOwn(map, subpath)) {
		const value = map[subpath];
		if (value === null) return null;
		const out: string[] = [];
		stringLeaves(value, out);
		return out;
	}
	let best: { key: string; match: string } | undefined;
	for (const key of keys) {
		const star = key.indexOf("*");
		if (star < 0) continue;
		const prefix = key.slice(0, star);
		const suffix = key.slice(star + 1);
		if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
		if (subpath.length < prefix.length + suffix.length) continue;
		if (
			best === undefined ||
			prefix.length > best.key.indexOf("*") ||
			(prefix.length === best.key.indexOf("*") && key.length > best.key.length)
		) {
			best = { key, match: subpath.slice(prefix.length, subpath.length - suffix.length) };
		}
	}
	if (!best) return null;
	const value = map[best.key];
	if (value === null) return null;
	const out: string[] = [];
	stringLeaves(value, out);
	const match = best.match;
	return out.map((target) => target.replaceAll("*", match));
}

function expandWorkspaces(): Workspace[] {
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
		workspaces?: { packages?: string[] } | string[];
	};
	const patterns = Array.isArray(pkg.workspaces)
		? pkg.workspaces
		: (pkg.workspaces?.packages ?? []);
	const dirs = new Set<string>();
	for (const pattern of patterns) {
		const glob = new Bun.Glob(`${pattern}/package.json`);
		for (const match of glob.scanSync({ cwd: root, onlyFiles: true })) {
			dirs.add(normalize(dirname(match)));
		}
	}
	const out: Workspace[] = [];
	for (const dir of [...dirs].sort()) {
		const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
			name?: string;
			exports?: unknown;
		};
		if (manifest.name) out.push({ name: manifest.name, dir, exports: manifest.exports });
	}
	return out;
}

function bareSpecifier(spec: string): { readonly name: string; readonly subpath: string } {
	const parts = spec.split("/");
	const nameParts = spec.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1);
	const rest = parts.slice(nameParts.length);
	return { name: nameParts.join("/"), subpath: rest.length === 0 ? "." : `./${rest.join("/")}` };
}

function buildGraph(): Graph {
	const workspaces = expandWorkspaces();
	const byName = new Map(workspaces.map((ws) => [ws.name, ws]));
	const scanRoots = [...workspaces.map((ws) => ws.dir), ...EXTRA_SCAN_ROOTS];
	const allFiles = lines(
		git(["ls-files", "-co", "--exclude-standard", "-z"]).replaceAll("\0", "\n"),
	);
	const sources = allFiles.filter(
		(file) =>
			SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext)) &&
			!file.endsWith(".d.ts") &&
			scanRoots.some((dir) => file === dir || file.startsWith(`${dir}/`)) &&
			kind(file) === "file",
	);
	const files = new Set(sources);
	const reverse = new Map<string, Set<string>>();
	const unresolved = new Map<string, Set<string>>();
	const dirEdges: DirEdge[] = [];
	const addEdge = (from: string, to: string) => {
		if (from === to) return;
		let set = reverse.get(to);
		if (!set) {
			set = new Set();
			reverse.set(to, set);
		}
		set.add(from);
	};
	const addUnresolved = (from: string, base: string) => {
		let set = unresolved.get(base);
		if (!set) {
			set = new Set();
			unresolved.set(base, set);
		}
		set.add(from);
	};
	const addPathReference = (from: string, target: string, partial: boolean) => {
		if (!isInsideRepo(target)) return;
		const targetKind = kind(target);
		if (targetKind === "file" && !partial) {
			addEdge(from, target);
		} else if (targetKind === "dir") {
			dirEdges.push({ dir: target === "." ? "" : target, from, broad: target === "." });
		} else if (targetKind === "file") {
			const dir = normalize(posix.dirname(target));
			dirEdges.push({ dir: dir === "." ? "" : dir, from, broad: dir === "." });
		} else {
			addUnresolved(from, target);
		}
	};
	const literalSegments = (raw: string): string[] =>
		[...raw.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((m) => m[1] ?? m[2] ?? "");

	for (const file of sources) {
		const text = readFileSync(join(root, file), "utf8");
		const fileDir = posix.dirname(file);
		const specs = new Set<string>();
		for (const pattern of [STATIC_IMPORT, SIDE_EFFECT_IMPORT, CALL_IMPORT]) {
			for (const match of text.matchAll(pattern)) {
				if (match[1]) specs.add(match[1]);
			}
		}
		for (const spec of specs) {
			if (spec.startsWith(".") || spec.startsWith("/")) {
				const base = normalize(
					spec.startsWith("/") ? relative(root, spec) : posix.join(fileDir, spec),
				);
				const target = resolveCandidate(base);
				if (target) addEdge(file, target);
				else addUnresolved(file, base);
				continue;
			}
			if (spec.startsWith("node:") || spec.startsWith("bun:")) continue;
			const { name, subpath } = bareSpecifier(spec);
			const ws = byName.get(name);
			if (!ws) continue;
			const targets = exportTargets(ws.exports, subpath);
			if (!targets) continue;
			for (const target of targets) {
				const base = normalize(posix.join(ws.dir, target));
				const resolved = resolveCandidate(base);
				if (resolved) addEdge(file, resolved);
				else addUnresolved(file, base);
			}
		}
		for (const match of text.matchAll(META_DIR_CALL)) {
			if (text.slice(0, match.index).endsWith("relative(")) continue;
			const segments = literalSegments(match[1] ?? "");
			addPathReference(file, normalize(posix.join(fileDir, ...segments)), match[2] === ",");
		}
		for (const match of text.matchAll(META_URL)) {
			const [segment] = literalSegments(match[1] ?? "");
			addPathReference(file, normalize(posix.join(fileDir, segment ?? ".")), false);
		}
		for (const match of text.matchAll(ROOT_BINDING)) {
			const name = match[1];
			if (!name) continue;
			const base = normalize(posix.join(fileDir, ...literalSegments(match[2] ?? "")));
			const escaped = name.replaceAll("$", "\\$");
			const uses = new RegExp(`\\b(?:path\\.)?(?:join|resolve)\\(\\s*${escaped}\\b`, "g");
			let narrowed = false;
			for (const use of text.matchAll(uses)) {
				const after = text.slice((use.index ?? 0) + use[0].length);
				const argText = after.match(STRING_ARGS)?.[0] ?? "";
				const segments = literalSegments(argText);
				const terminator = after.slice(argText.length).trimStart()[0];
				if (segments.length === 0) continue;
				narrowed = true;
				addPathReference(file, normalize(posix.join(base, ...segments)), terminator !== ")");
			}
			const bare = new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])`, "g");
			const total = [...text.matchAll(bare)].length;
			const joined = [...text.matchAll(uses)].length;
			if (total - 1 - joined > 0 || !narrowed) {
				addPathReference(file, base, false);
			}
		}
		for (const match of text.matchAll(REPO_PATH_LITERAL)) {
			const literal = match[1];
			if (!literal) continue;
			const before = text.slice(Math.max(0, (match.index ?? 0) - 80), match.index ?? 0);
			const callee = before.match(/([A-Za-z_$][\w$]*)\s*\(\s*$/)?.[1];
			if (callee && ASSERTION_CALLEES.has(callee)) continue;
			const target = normalize(literal);
			if (kind(target) !== "none") addPathReference(file, target, false);
		}
	}

	const tests = allFiles.filter((file) => TEST_FILE_PATTERN.test(file) && files.has(file)).sort();
	return { files, tests, reverse, dirEdges, unresolved, workspaces };
}

function changedFiles(base: string | undefined, head: string | undefined): string[] {
	const out = new Set<string>();
	if (base && head) {
		for (const file of lines(git(["diff", "--name-only", "--no-renames", `${base}...${head}`]))) {
			out.add(file);
		}
		return [...out].sort();
	}
	const from = base ? lines(git(["merge-base", base, "HEAD"]))[0] : "HEAD";
	if (!from) throw new Error(`Could not compute merge-base for ${base}`);
	for (const file of lines(git(["diff", "--name-only", "--no-renames", from]))) out.add(file);
	for (const file of lines(git(["ls-files", "--others", "--exclude-standard"]))) out.add(file);
	return [...out].sort();
}

function expandExplicit(paths: readonly string[]): string[] {
	const out = new Set<string>();
	for (const path of paths) {
		const rel = toRepoRelative(path);
		if (kind(rel) !== "dir") {
			out.add(rel);
			continue;
		}
		for (const file of lines(git(["ls-files", "-co", "--exclude-standard", "--", rel]))) {
			out.add(file);
		}
	}
	return [...out].sort();
}

function owningUnit(file: string, graph: Graph): string | undefined {
	if (file.startsWith("e2e/")) {
		const segments = file.split("/");
		if (segments.length > 2 && kind(`e2e/${segments[1]}`) === "dir") return `e2e/${segments[1]}`;
		return "e2e";
	}
	let best: string | undefined;
	for (const ws of graph.workspaces) {
		if (file.startsWith(`${ws.dir}/`) && (!best || ws.dir.length > best.length)) best = ws.dir;
	}
	if (best) return best;
	for (const dir of EXTRA_SCAN_ROOTS) {
		if (file.startsWith(`${dir}/`)) {
			const segments = file.split("/");
			return segments.length > 2 ? `${dir}/${segments[1]}` : dir;
		}
	}
	return undefined;
}

function underDir(file: string, dir: string): boolean {
	return dir === "" || file === dir || file.startsWith(`${dir}/`);
}

function select(graph: Graph, changed: readonly string[]): Selection {
	for (const file of changed) {
		if (GLOBAL_TRIGGERS.has(file) || GLOBAL_TRIGGER_PATTERN.test(file)) {
			return {
				mode: "everything",
				reason: `${file} is a global input`,
				changed,
				tests: graph.tests,
				parents: new Map(),
				unowned: [],
				fallbacks: [],
			};
		}
	}
	const parents = new Map<string, string>();
	const queue: string[] = [];
	const unowned: string[] = [];
	const fallbacks: string[] = [];
	const visit = (node: string, parent: string) => {
		if (parents.has(node)) return;
		parents.set(node, parent);
		queue.push(node);
	};
	const narrowEdges = graph.dirEdges.filter((edge) => !edge.broad);
	for (const file of changed) {
		visit(file, "");
		if (kind(file) !== "file") {
			const stem = file.replace(/\.[^./]+$/, "");
			for (const candidate of [file, stem]) {
				for (const importer of graph.unresolved.get(candidate) ?? []) visit(importer, file);
			}
			continue;
		}
		if (graph.files.has(file)) continue;
		const unit = owningUnit(file, graph);
		const specific =
			graph.reverse.has(file) ||
			narrowEdges.some(
				(edge) => underDir(file, edge.dir) && unit !== undefined && underDir(edge.dir, unit),
			);
		if (specific) continue;
		if (!unit) {
			unowned.push(file);
			continue;
		}
		fallbacks.push(`${file} -> ${unit}`);
		for (const source of graph.files) {
			if (underDir(source, unit)) visit(source, file);
		}
	}
	while (queue.length > 0) {
		const node = queue.shift() as string;
		if (TEST_FILE_PATTERN.test(node)) continue;
		for (const importer of graph.reverse.get(node) ?? []) visit(importer, node);
		for (const edge of narrowEdges) {
			if (underDir(node, edge.dir)) visit(edge.from, node);
		}
	}
	const testSet = new Set(graph.tests);
	const tests = [...parents.keys()].filter((node) => testSet.has(node)).sort();
	return { mode: "graph", reason: null, changed, tests, parents, unowned, fallbacks };
}

function chain(selection: Selection, test: string): string[] {
	const out: string[] = [];
	let node: string | undefined = test;
	const seen = new Set<string>();
	while (node && !seen.has(node)) {
		seen.add(node);
		out.push(node);
		const parent = selection.parents.get(node);
		if (parent === undefined || parent === "") break;
		node = parent;
	}
	return out.reverse();
}

function affectedJourneys(tests: readonly string[]) {
	const set = new Set(tests);
	return {
		journeys: JOURNEYS.filter((entry) => entry.files.some((file) => set.has(file))).map(
			(entry) => ({
				id: entry.id,
				title: entry.title,
			}),
		),
		suites: SUITES.filter((entry) => entry.files.some((file) => set.has(file))).map(
			(entry) => entry.id,
		),
	};
}

const rawArgs = process.argv.slice(2);
let base: string | undefined;
let head: string | undefined;
let explicitFiles: string[] | undefined;
let emitJson = false;
let run = false;
let why: string | undefined;
const reachTargets: string[] = [];
for (let i = 0; i < rawArgs.length; i++) {
	const arg = rawArgs[i] as string;
	if (arg === "--base" || arg === "--head" || arg === "--why" || arg === "--reaches") {
		const value = rawArgs[++i];
		if (!value || value.startsWith("--")) failUsage(`Missing value for ${arg}.`);
		if (arg === "--base") base = value;
		else if (arg === "--head") head = value;
		else if (arg === "--reaches") reachTargets.push(toRepoRelative(value));
		else why = toRepoRelative(value);
	} else if (arg.startsWith("--base=")) {
		base = arg.slice("--base=".length);
	} else if (arg.startsWith("--head=")) {
		head = arg.slice("--head=".length);
	} else if (arg === "--files") {
		explicitFiles ??= [];
		while (i + 1 < rawArgs.length && !(rawArgs[i + 1] as string).startsWith("--")) {
			explicitFiles.push(rawArgs[++i] as string);
		}
	} else if (arg === "--json") {
		emitJson = true;
	} else if (arg === "--run") {
		run = true;
	} else if (arg === "-h" || arg === "--help") {
		console.log(usage());
		process.exit(0);
	} else {
		failUsage(`Unknown argument: ${arg}`);
	}
}
if (head && !base) failUsage("--head requires --base.");
if (explicitFiles && base) failUsage("--files cannot be combined with --base.");
if (emitJson && run) failUsage("--json cannot be combined with --run.");
if (reachTargets.length > 0 && !emitJson) failUsage("--reaches needs --json.");

const started = performance.now();
const changed = explicitFiles ? expandExplicit(explicitFiles) : changedFiles(base, head);
const graph = buildGraph();
const graphMs = performance.now() - started;
const selection = select(graph, changed);
const totalMs = performance.now() - started;
const { journeys, suites } = affectedJourneys(selection.tests);

if (why) {
	if (!selection.tests.includes(why)) {
		console.error(`${why} is not selected by this change set.`);
		process.exit(1);
	}
	if (selection.mode === "everything") {
		console.log(`${why} is selected because ${selection.reason}.`);
	} else {
		console.log(chain(selection, why).join("\n  <- needed by "));
	}
	process.exit(0);
}

if (emitJson) {
	console.log(
		JSON.stringify(
			{
				mode: selection.mode,
				reason: selection.reason,
				changed: selection.changed,
				tests: selection.tests,
				totalTests: graph.tests.length,
				journeys,
				suites,
				fallbacks: selection.fallbacks,
				unowned: selection.unowned,
				reaches: Object.fromEntries(
					reachTargets.map((target) => [
						target,
						selection.mode === "everything" || selection.parents.has(target),
					]),
				),
				timingMs: { graph: Math.round(graphMs), total: Math.round(totalMs) },
			},
			null,
			2,
		),
	);
	process.exit(0);
}

const summary = [
	`affected: ${selection.changed.length} changed file(s) -> ${selection.tests.length}/${graph.tests.length} test file(s) in ${Math.round(totalMs)}ms`,
];
if (selection.reason) summary.push(`  everything selected: ${selection.reason}`);
for (const fallback of selection.fallbacks)
	summary.push(`  no importers, owning unit used: ${fallback}`);
if (selection.unowned.length > 0) {
	summary.push(`  outside every package (no tests): ${selection.unowned.join(", ")}`);
}
summary.push(
	journeys.length > 0
		? `  journeys: ${journeys.map((entry) => `${entry.id} ${entry.title}`).join("; ")}`
		: "  journeys: none",
);
if (suites.length > 0) summary.push(`  e2e suites: ${suites.join(", ")}`);
console.error(summary.join("\n"));

if (run) {
	if (selection.tests.length > 0) process.exit(await runTests(selection.tests));
	console.error("affected: no test files selected; nothing to run.");
	process.exit(0);
}
for (const test of selection.tests) console.log(test);

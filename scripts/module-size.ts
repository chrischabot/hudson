import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dir, "..");
const baselinePath = join(root, "scripts", "module-size-baseline.json");
const baselineRel = "scripts/module-size-baseline.json";

const CAP = 800;
const HYSTERESIS = 50;
const SKIP_DIRS = new Set(["node_modules", "dist", "out", "vendor", ".scratch", ".cache"]);
const SOURCE_RE = /\.(?:ts|tsx|mts|cts)$/u;
const SPLIT_ADVICE =
	"split it into cohesive sibling modules behind a thin facade that re-exports the unchanged public surface (the pattern of `git show ab0d67e`), using `bun scripts/codemod.ts move-export` for the moves";

type Measurement = { readonly file: string; readonly lines: number };

type Report = {
	readonly files: readonly Measurement[];
	readonly scanned: number;
	readonly ms: number;
};

type Baseline = { readonly cap: number; readonly files: Readonly<Record<string, number>> };

function walk(dir: string, out: string[]): void {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walk(full, out);
		else if (SOURCE_RE.test(name) && !name.endsWith(".d.ts")) out.push(full);
	}
}

function sourceFiles(): string[] {
	const out: string[] = [];
	for (const top of ["packages", "apps"]) {
		let names: string[] = [];
		try {
			names = readdirSync(join(root, top));
		} catch {}
		for (const name of names.sort()) walk(join(root, top, name, "src"), out);
	}
	walk(join(root, "scripts"), out);
	return out.sort();
}

function lineCount(text: string): number {
	if (text.length === 0) return 0;
	let lines = 0;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines += 1;
	return text.endsWith("\n") ? lines : lines + 1;
}

function analyze(): Report {
	const started = performance.now();
	const paths = sourceFiles();
	const files = paths.map((path) => ({
		file: relative(root, path).split(sep).join("/"),
		lines: lineCount(readFileSync(path, "utf8")),
	}));
	return { files, scanned: paths.length, ms: Math.round(performance.now() - started) };
}

function oversized(report: Report): Record<string, number> {
	const out: Record<string, number> = {};
	for (const { file, lines } of report.files) if (lines > CAP) out[file] = lines;
	return out;
}

function readPerPackageBaselines(): Record<string, number> {
	const merged: Record<string, number> = {};
	for (const top of ["packages", "apps"]) {
		let names: string[] = [];
		try {
			names = readdirSync(join(root, top));
		} catch {}
		for (const name of names.sort()) {
			const pkgBasePath = join(root, top, name, ".module-size.json");
			if (!existsSync(pkgBasePath)) continue;
			const parsed = JSON.parse(readFileSync(pkgBasePath, "utf8")) as {
				readonly files?: Readonly<Record<string, number>>;
			};
			for (const [file, lines] of Object.entries(parsed.files ?? {})) {
				const relPath = file.startsWith(`${top}/${name}/`) ? file : `${top}/${name}/${file}`;
				if (Number.isInteger(lines) && lines > CAP) merged[relPath] = lines;
			}
		}
	}
	return merged;
}

function readBaseline(): Baseline | undefined {
	const perPkg = readPerPackageBaselines();
	if (!existsSync(baselinePath)) {
		return Object.keys(perPkg).length > 0 ? { cap: CAP, files: perPkg } : undefined;
	}
	const parsed: unknown = JSON.parse(readFileSync(baselinePath, "utf8"));
	if (parsed === null || typeof parsed !== "object" || !("files" in parsed) || !("cap" in parsed))
		throw new Error(`${baselineRel} must be an object with "cap" and "files"`);
	const { cap, files } = parsed;
	if (cap !== CAP)
		throw new Error(
			`${baselineRel} records cap ${String(cap)} but scripts/module-size.ts enforces ${CAP}; the cap only moves down, and moving it means regenerating the baseline in the same change`,
		);
	if (files === null || typeof files !== "object" || Array.isArray(files))
		throw new Error(`${baselineRel}: "files" must map paths to line counts`);
	const out: Record<string, number> = { ...perPkg };
	for (const [file, lines] of Object.entries(files)) {
		if (!Number.isInteger(lines) || lines <= CAP)
			throw new Error(`${baselineRel}: ${file} must record an integer line count above ${CAP}`);
		out[file] = out[file] !== undefined ? Math.min(out[file], lines) : lines;
	}
	return { cap, files: out };
}

function writeBaseline(files: Readonly<Record<string, number>>): void {
	const sorted = Object.fromEntries(
		Object.keys(files)
			.sort()
			.map((file) => [file, files[file]]),
	);
	writeFileSync(baselinePath, `${JSON.stringify({ cap: CAP, files: sorted }, null, "\t")}\n`);
	Bun.spawnSync(["bunx", "biome", "format", "--write", baselinePath], {
		cwd: root,
		stdout: "ignore",
		stderr: "ignore",
	});
}

type Verdict = { readonly growth: readonly string[]; readonly stale: readonly string[] };

function compare(report: Report, baseline: Baseline): Verdict {
	const growth: string[] = [];
	const stale: string[] = [];
	const current = new Map(report.files.map(({ file, lines }) => [file, lines]));
	for (const { file, lines } of report.files) {
		if (lines <= CAP) continue;
		const allowed = baseline.files[file];
		if (allowed === undefined)
			growth.push(
				`${file} has ${lines} lines, over the ${CAP}-line cap for new modules: ${SPLIT_ADVICE}`,
			);
		else if (lines > allowed)
			growth.push(
				`${file} grew from ${allowed} to ${lines} lines; modules over the ${CAP}-line cap may only shrink. Move the new code into a sibling module, or ${SPLIT_ADVICE}`,
			);
	}
	for (const [file, allowed] of Object.entries(baseline.files)) {
		const lines = current.get(file);
		if (lines === undefined) stale.push(`${file} no longer exists`);
		else if (lines <= CAP) stale.push(`${file} is now ${lines} lines, within the ${CAP}-line cap`);
		else if (allowed - lines >= HYSTERESIS)
			stale.push(`${file} shrank from ${allowed} to ${lines} lines (>= ${HYSTERESIS}-line step)`);
	}
	return { growth, stale };
}

function check(report: Report): boolean {
	const baseline = readBaseline() ?? { cap: CAP, files: {} };
	const { growth, stale } = compare(report, baseline);
	for (const line of growth) console.error(`module-size: ${line}`);
	for (const line of stale)
		console.error(
			`module-size: ${line}; lock in the improvement with bun run module-size --update-baseline`,
		);
	if (growth.length > 0)
		console.error(
			`module-size: do not raise entries in ${baselineRel} by hand; the baseline only shrinks.`,
		);
	return growth.length === 0 && stale.length === 0;
}

function update(report: Report): boolean {
	const baseline = readBaseline();
	const next = oversized(report);
	if (baseline !== undefined) {
		const { growth } = compare(report, baseline);
		if (growth.length > 0) {
			for (const line of growth) console.error(`module-size: ${line}`);
			console.error(
				`module-size: refusing to grow ${baselineRel}; --update-baseline only records shrinkage. Shrink the modules above first.`,
			);
			return false;
		}
	}
	writeBaseline(next);
	const was = baseline === undefined ? "none" : String(Object.keys(baseline.files).length);
	console.log(
		`module-size: baseline written (${Object.keys(next).length} files over ${CAP} lines; was ${was})`,
	);
	return true;
}

function printReport(report: Report): void {
	const over = Object.entries(oversized(report)).sort((a, b) => b[1] - a[1]);
	for (const [file, lines] of over) console.log(`  ${file} ${lines}`);
	const sizes = report.files.map(({ lines }) => lines).sort((a, b) => a - b);
	const at = (q: number): number =>
		sizes[Math.min(sizes.length - 1, Math.floor(sizes.length * q))] ?? 0;
	console.log(
		`module-size: ${over.length} of ${report.scanned} files over the ${CAP}-line cap (p50 ${at(0.5)}, p75 ${at(0.75)}, p90 ${at(0.9)}, max ${sizes.at(-1) ?? 0}; ${report.ms}ms)`,
	);
}

function readPackageExportTargets(): Set<string> {
	const targets = new Set<string>();
	for (const top of ["packages", "apps"]) {
		let names: string[] = [];
		try {
			names = readdirSync(join(root, top));
		} catch {}
		for (const name of names) {
			const pkgPath = join(root, top, name, "package.json");
			if (!existsSync(pkgPath)) continue;
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
					readonly exports?: Readonly<Record<string, unknown>>;
				};
				for (const target of Object.values(pkg.exports ?? {})) {
					if (typeof target === "string" && target.startsWith("./")) {
						targets.add(`${top}/${name}/${target.slice(2)}`);
					}
				}
			} catch {}
		}
	}
	return targets;
}

function detectTinySingleCallerSplits(report: Report): readonly string[] {
	const exportTargets = readPackageExportTargets();
	const tinyCandidates = report.files.filter(
		({ file, lines }) =>
			lines > 0 &&
			lines < 40 &&
			(file.startsWith("packages/") || file.startsWith("apps/")) &&
			!file.endsWith("/index.ts") &&
			!file.endsWith("/types.ts") &&
			!exportTargets.has(file),
	);
	if (tinyCandidates.length === 0) return [];
	const allTexts = report.files.map(({ file }) => ({
		file,
		text: readFileSync(join(root, file), "utf8"),
	}));
	const flagged: string[] = [];
	for (const { file, lines } of tinyCandidates) {
		const content = readFileSync(join(root, file), "utf8").trim();
		if (/^\s*export\s+\*\s+from\b/mu.test(content)) continue;
		if (/^export\s+\{[\s\S]*\}\s+from\s+["'][^"']+["'];?$/u.test(content)) continue;
		const base = file.split("/").at(-1) ?? file;
		const stem = base.replace(/\.(?:ts|tsx|mts|cts)$/u, "");
		const refRe = new RegExp(`["']\\.[^"']*/?${stem}(?:\\.ts)?["']`, "u");
		const callers = allTexts.filter((other) => other.file !== file && refRe.test(other.text));
		if (callers.length === 1) {
			flagged.push(`${file} (${lines} lines, single caller: ${callers[0]?.file})`);
		}
	}
	return flagged;
}

if (import.meta.main) {
	const flags = new Set(process.argv.slice(2));
	const report = analyze();
	if (flags.has("--check-splits")) {
		const flagged = detectTinySingleCallerSplits(report);
		console.log(`module-size: ${flagged.length} tiny (<40 LOC) single-caller non-facade modules`);
		for (const item of flagged) console.log(`  ${item}`);
	} else if (flags.has("--update-baseline")) {
		if (!update(report)) process.exit(1);
	} else if (flags.has("--check")) {
		if (!check(report)) process.exit(1);
		console.log(`module-size: no module grew past its limit (${report.scanned} source files)`);
	} else if (flags.has("--json")) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		printReport(report);
	}
}

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import ts from "typescript-ast";

const root = resolve(import.meta.dir, "..");
const baselinePath = join(root, "scripts", "type-escapes-baseline.json");
const baselineRel = "scripts/type-escapes-baseline.json";

const SKIP_DIRS = new Set(["node_modules", "dist", "out", "vendor", ".scratch", ".cache"]);
const SOURCE_RE = /\.(?:ts|tsx|mts|cts)$/u;
const SUPPRESSION_RE = /^(?:\/\/|\/\*)(?:\/|\*)*\s*@(ts-expect-error|ts-ignore)\b/u;

const KINDS = ["any", "double-assertion", "ts-expect-error", "non-null"] as const;
type Kind = (typeof KINDS)[number];
type Counts = Partial<Record<Kind, number>>;

type Hit = { readonly kind: Kind | "ts-ignore"; readonly line: number };

type FileReport = { readonly file: string; readonly hits: readonly Hit[] };

type Report = {
	readonly files: readonly FileReport[];
	readonly scanned: number;
	readonly ms: number;
};

type Baseline = Readonly<Record<string, Counts>>;

const ADVICE: Readonly<Record<Kind | "ts-ignore", string>> = {
	any: "give it a precise type, a generic parameter, or `unknown` narrowed by a type guard or Schema decode",
	"double-assertion":
		"decode the value with Schema, narrow it with a type guard, or fix the source type instead of `as unknown as T`",
	"ts-expect-error": "fix the type error the directive suppresses",
	"non-null":
		"narrow explicitly (an `if`/`throw`, `??`, optional chaining or an Option) instead of `x!`",
	"ts-ignore":
		"`@ts-ignore` is banned; fix the error, or as a last resort use `@ts-expect-error <reason>`, which counts against this ratchet",
};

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

function stripParens(node: ts.Expression): ts.Expression {
	let at = node;
	while (ts.isParenthesizedExpression(at)) at = at.expression;
	return at;
}

function isUnknownAssertion(node: ts.Expression): boolean {
	const inner = stripParens(node);
	return (
		(ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
		inner.type.kind === ts.SyntaxKind.UnknownKeyword
	);
}

function scanFile(path: string): FileReport {
	const text = readFileSync(path, "utf8");
	const rel = relative(root, path).split(sep).join("/");
	const sf = ts.createSourceFile(
		rel,
		text,
		ts.ScriptTarget.Latest,
		false,
		path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const hits: Hit[] = [];
	const lineAt = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
	const seenComments = new Set<number>();
	const scanTrivia = (pos: number): void => {
		for (const range of ts.getLeadingCommentRanges(text, pos) ?? []) {
			if (seenComments.has(range.pos)) continue;
			seenComments.add(range.pos);
			const match = SUPPRESSION_RE.exec(text.slice(range.pos, range.end));
			if (match?.[1] === "ts-ignore") hits.push({ kind: "ts-ignore", line: lineAt(range.pos) });
			else if (match?.[1] === "ts-expect-error")
				hits.push({ kind: "ts-expect-error", line: lineAt(range.pos) });
		}
	};
	const visit = (node: ts.Node): void => {
		scanTrivia(node.pos);
		if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
			return;
		if (node.kind === ts.SyntaxKind.AnyKeyword) {
			hits.push({ kind: "any", line: lineAt(node.getStart(sf)) });
		} else if (ts.isNonNullExpression(node)) {
			hits.push({ kind: "non-null", line: lineAt(node.expression.getEnd()) });
		} else if (
			(ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
			node.type.kind !== ts.SyntaxKind.UnknownKeyword &&
			isUnknownAssertion(node.expression)
		) {
			hits.push({ kind: "double-assertion", line: lineAt(node.getStart(sf)) });
		}
		for (const child of node.getChildren(sf)) visit(child);
	};
	visit(sf);
	hits.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
	return { file: rel, hits };
}

function analyze(): Report {
	const started = performance.now();
	const paths = sourceFiles();
	const files = paths.map(scanFile).filter((report) => report.hits.length > 0);
	return { files, scanned: paths.length, ms: Math.round(performance.now() - started) };
}

function countsOf(report: FileReport): Counts {
	const out: Counts = {};
	for (const hit of report.hits) {
		if (hit.kind === "ts-ignore") continue;
		out[hit.kind] = (out[hit.kind] ?? 0) + 1;
	}
	return out;
}

function baselineOf(report: Report): Record<string, Counts> {
	const out: Record<string, Counts> = {};
	for (const file of report.files) {
		const counts = countsOf(file);
		if (KINDS.some((kind) => (counts[kind] ?? 0) > 0)) out[file.file] = counts;
	}
	return out;
}

function totals(baseline: Baseline): Record<Kind, number> {
	const out: Record<Kind, number> = {
		any: 0,
		"double-assertion": 0,
		"ts-expect-error": 0,
		"non-null": 0,
	};
	for (const counts of Object.values(baseline))
		for (const kind of KINDS) out[kind] += counts[kind] ?? 0;
	return out;
}

function formatTotals(baseline: Baseline): string {
	const sum = totals(baseline);
	return KINDS.map((kind) => `${sum[kind]} ${kind}`).join(", ");
}

function isCounts(value: unknown): value is Counts {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.entries(value).every(
		([kind, count]) =>
			(KINDS as readonly string[]).includes(kind) && Number.isInteger(count) && count >= 0,
	);
}

function readBaseline(): Baseline | undefined {
	if (!existsSync(baselinePath)) return undefined;
	const parsed: unknown = JSON.parse(readFileSync(baselinePath, "utf8"));
	const files =
		parsed !== null && typeof parsed === "object" && "files" in parsed ? parsed.files : undefined;
	if (files === null || typeof files !== "object" || Array.isArray(files))
		throw new Error(`${baselineRel} must be an object with a "files" map`);
	const out: Record<string, Counts> = {};
	for (const [file, counts] of Object.entries(files)) {
		if (!isCounts(counts))
			throw new Error(
				`${baselineRel}: entry for ${file} must map ${KINDS.join("|")} to non-negative integers`,
			);
		out[file] = counts;
	}
	return out;
}

function writeBaseline(baseline: Baseline): void {
	const sorted = Object.fromEntries(
		Object.keys(baseline)
			.sort()
			.map((file) => [file, baseline[file]]),
	);
	writeFileSync(baselinePath, `${JSON.stringify({ files: sorted }, null, "\t")}\n`);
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
	const current = new Map(report.files.map((file) => [file.file, file]));
	for (const file of report.files) {
		for (const hit of file.hits) {
			if (hit.kind !== "ts-ignore") continue;
			growth.push(`${file.file}:${hit.line} @ts-ignore: ${ADVICE["ts-ignore"]}`);
		}
		const counts = countsOf(file);
		const known = baseline[file.file] ?? {};
		for (const kind of KINDS) {
			const now = counts[kind] ?? 0;
			const allowed = known[kind] ?? 0;
			if (now <= allowed) continue;
			const lines = file.hits.filter((hit) => hit.kind === kind).map((hit) => hit.line);
			growth.push(
				`${file.file}: ${kind} rose from ${allowed} to ${now} (lines ${lines.join(", ")}): ${ADVICE[kind]}`,
			);
		}
	}
	for (const [file, known] of Object.entries(baseline)) {
		const counts = current.has(file) ? countsOf(current.get(file) as FileReport) : {};
		for (const kind of KINDS) {
			const now = counts[kind] ?? 0;
			const allowed = known[kind] ?? 0;
			if (now < allowed) stale.push(`${file}: ${kind} fell from ${allowed} to ${now}`);
		}
	}
	return { growth, stale };
}

function check(report: Report): boolean {
	const baseline = readBaseline() ?? {};
	const { growth, stale } = compare(report, baseline);
	for (const line of growth) console.error(`type-escapes: ${line}`);
	for (const line of stale)
		console.error(
			`type-escapes: ${line}; lock in the improvement with bun run type-escapes --update-baseline`,
		);
	if (growth.length > 0) {
		console.error(
			`type-escapes: new type escape hatches are not allowed. Remove them rather than editing ${baselineRel}; the baseline only shrinks.`,
		);
	}
	return growth.length === 0 && stale.length === 0;
}

function update(report: Report): boolean {
	const baseline = readBaseline();
	const next = baselineOf(report);
	if (baseline !== undefined) {
		const { growth } = compare(report, baseline);
		if (growth.length > 0) {
			for (const line of growth) console.error(`type-escapes: ${line}`);
			console.error(
				`type-escapes: refusing to grow ${baselineRel}; --update-baseline only records removals. Remove the new escape hatches first.`,
			);
			return false;
		}
	}
	writeBaseline(next);
	const before = baseline === undefined ? "none" : formatTotals(baseline);
	console.log(`type-escapes: baseline written (${formatTotals(next)}; was ${before})`);
	return true;
}

function printReport(report: Report): void {
	const baseline = baselineOf(report);
	const ranked = report.files
		.map((file) => ({ file: file.file, total: file.hits.length, counts: countsOf(file) }))
		.sort((a, b) => b.total - a.total || a.file.localeCompare(b.file));
	for (const entry of ranked) {
		const parts = KINDS.filter((kind) => (entry.counts[kind] ?? 0) > 0).map(
			(kind) => `${kind}=${entry.counts[kind]}`,
		);
		console.log(`  ${entry.file} ${parts.join(" ")}`);
	}
	const ignores = report.files.flatMap((file) =>
		file.hits.filter((hit) => hit.kind === "ts-ignore").map((hit) => `${file.file}:${hit.line}`),
	);
	for (const at of ignores) console.log(`  ${at} @ts-ignore (banned)`);
	console.log(
		`type-escapes: ${formatTotals(baseline)}, ${ignores.length} ts-ignore across ${report.files.length} files (${report.scanned} scanned, ${report.ms}ms)`,
	);
}

if (import.meta.main) {
	const flags = new Set(process.argv.slice(2));
	const report = analyze();
	if (flags.has("--update-baseline")) {
		if (!update(report)) process.exit(1);
	} else if (flags.has("--check")) {
		if (!check(report)) process.exit(1);
		console.log(
			`type-escapes: no new type escape hatches (${report.scanned} source files, ${report.ms}ms)`,
		);
	} else if (flags.has("--json")) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		printReport(report);
	}
}

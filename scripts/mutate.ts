import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import ts from "typescript-ast";

type OperatorName =
	| "relational"
	| "equality"
	| "boolean-literal"
	| "logical"
	| "arithmetic"
	| "remove-not"
	| "conditional-swap"
	| "early-return"
	| "string-empty"
	| "off-by-one";

interface Mutant {
	readonly id: string;
	readonly file: string;
	readonly operator: OperatorName;
	readonly start: number;
	readonly end: number;
	readonly original: string;
	readonly replacement: string;
	readonly line: number;
	readonly column: number;
}

interface TargetConfig {
	readonly file: string;
	readonly tests: readonly string[];
}

interface EquivalentEntry {
	readonly file: string;
	readonly id: string;
	readonly reason: string;
}

interface TargetsFile {
	readonly targets: readonly TargetConfig[];
	readonly equivalent: readonly EquivalentEntry[];
}

type MutantStatus = "killed" | "survived" | "timeout" | "error";

interface MutantResult {
	readonly mutant: Mutant;
	readonly status: MutantStatus;
	readonly ms: number;
}

interface Options {
	readonly files: readonly string[];
	readonly maxMutants: number | undefined;
	readonly seed: number;
	readonly json: boolean;
	readonly minScore: number | undefined;
	readonly workers: number;
	readonly timeoutMs: number | undefined;
	readonly list: boolean;
	readonly workDir: string | undefined;
	readonly config: string;
}

const root = resolve(import.meta.dir, "..");

function usage(): string {
	return [
		"Usage: bun scripts/mutate.ts [options]",
		"",
		"Options:",
		"  --file <path>          Mutate only this target (repeatable; must be listed in the config)",
		"  --max-mutants <n>      Sample at most n mutants per file (seeded)",
		"  --seed <n>             Sampling seed (default 1)",
		"  --workers <n>          Parallel workers, each with its own isolated copy",
		"  --timeout <ms>         Per-mutant timeout (default max(15000, 4 x baseline))",
		"  --min-score <pct>      Exit 1 when any file's mutation score is below pct",
		"  --json                 Emit the report as JSON on stdout",
		"  --list                 List generated mutants without running them",
		"  --work-dir <dir>       Parent directory for isolated copies (default OS tmpdir)",
		"  --config <path>        Targets file (default scripts/mutation-targets.json)",
		"  -h, --help             Show this help",
	].join("\n");
}

function fail(message: string): never {
	console.error(message);
	console.error("");
	console.error(usage());
	process.exit(2);
}

function parseNumber(flag: string, raw: string | undefined): number {
	const value = Number(raw);
	if (raw === undefined || !Number.isFinite(value)) fail(`${flag} expects a number`);
	return value;
}

function parseArgs(argv: readonly string[]): Options {
	const files: string[] = [];
	let maxMutants: number | undefined;
	let seed = 1;
	let json = false;
	let minScore: number | undefined;
	let workers = Math.max(1, Math.min(8, availableParallelism() - 2));
	let timeoutMs: number | undefined;
	let list = false;
	let workDir: string | undefined;
	let config = join(root, "scripts/mutation-targets.json");
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = (): string | undefined => argv[++i];
		switch (arg) {
			case "--file": {
				const value = next();
				if (value === undefined) fail("--file expects a path");
				files.push(relative(root, resolve(root, value)));
				break;
			}
			case "--max-mutants":
				maxMutants = Math.floor(parseNumber(arg, next()));
				if (maxMutants < 1) fail("--max-mutants must be at least 1");
				break;
			case "--seed":
				seed = Math.floor(parseNumber(arg, next()));
				break;
			case "--workers":
				workers = Math.floor(parseNumber(arg, next()));
				if (workers < 1) fail("--workers must be at least 1");
				break;
			case "--timeout":
				timeoutMs = Math.floor(parseNumber(arg, next()));
				break;
			case "--min-score":
				minScore = parseNumber(arg, next());
				break;
			case "--json":
				json = true;
				break;
			case "--list":
				list = true;
				break;
			case "--work-dir": {
				const value = next();
				if (value === undefined) fail("--work-dir expects a path");
				workDir = resolve(value);
				break;
			}
			case "--config": {
				const value = next();
				if (value === undefined) fail("--config expects a path");
				config = resolve(root, value);
				break;
			}
			case "-h":
			case "--help":
				console.log(usage());
				process.exit(0);
				break;
			default:
				fail(`Unknown argument: ${arg}`);
		}
	}
	return { files, maxMutants, seed, json, minScore, workers, timeoutMs, list, workDir, config };
}

function loadConfig(path: string): TargetsFile {
	const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<TargetsFile>;
	if (!Array.isArray(raw.targets)) throw new Error(`${path}: "targets" must be an array`);
	const equivalent = Array.isArray(raw.equivalent) ? raw.equivalent : [];
	for (const target of raw.targets) {
		if (typeof target.file !== "string" || !Array.isArray(target.tests)) {
			throw new Error(`${path}: every target needs "file" and "tests"`);
		}
		if (!existsSync(join(root, target.file))) throw new Error(`${target.file}: target missing`);
		for (const test of target.tests) {
			if (!existsSync(join(root, test))) throw new Error(`${test}: test file missing`);
			if (packageOf(test) !== packageOf(target.file)) {
				throw new Error(`${test}: tests must live in the same package as ${target.file}`);
			}
		}
	}
	for (const entry of equivalent) {
		if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
			throw new Error(`${path}: equivalent mutant ${entry.id} needs a reason`);
		}
	}
	return { targets: raw.targets, equivalent };
}

function packageOf(file: string): string {
	const parts = file.split("/");
	if (parts[0] !== "packages" || parts[1] === undefined) {
		throw new Error(`${file}: mutation targets and tests must live under packages/<name>/`);
	}
	return parts[1];
}

function isTypePosition(node: ts.Node): boolean {
	for (let current = node.parent; current !== undefined; current = current.parent) {
		if (ts.isExpressionWithTypeArguments(current)) return false;
		if (ts.isTypeNode(current)) return true;
		if (
			ts.isImportDeclaration(current) ||
			ts.isExportDeclaration(current) ||
			ts.isImportEqualsDeclaration(current) ||
			ts.isExternalModuleReference(current)
		) {
			return true;
		}
		if (ts.isModuleDeclaration(current) || ts.isInterfaceDeclaration(current)) return true;
		if (ts.isTypeAliasDeclaration(current)) return true;
	}
	return false;
}

function isPropertyName(node: ts.Node): boolean {
	const parent = node.parent;
	if (parent === undefined) return false;
	if (
		(ts.isPropertyAssignment(parent) ||
			ts.isPropertyDeclaration(parent) ||
			ts.isMethodDeclaration(parent) ||
			ts.isEnumMember(parent) ||
			ts.isPropertySignature(parent) ||
			ts.isGetAccessorDeclaration(parent) ||
			ts.isSetAccessorDeclaration(parent)) &&
		parent.name === node
	) {
		return true;
	}
	return ts.isComputedPropertyName(parent);
}

function scopeName(node: ts.Node): string {
	const names: string[] = [];
	for (let current = node.parent; current !== undefined; current = current.parent) {
		if (
			(ts.isFunctionDeclaration(current) ||
				ts.isMethodDeclaration(current) ||
				ts.isClassDeclaration(current) ||
				ts.isGetAccessorDeclaration(current) ||
				ts.isSetAccessorDeclaration(current)) &&
			current.name !== undefined
		) {
			names.unshift(current.name.getText());
		} else if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
			names.unshift(current.name.text);
		} else if (ts.isPropertyAssignment(current) && ts.isIdentifier(current.name)) {
			names.unshift(current.name.text);
		}
	}
	return names.length === 0 ? "<module>" : names.join(".");
}

function isStringish(node: ts.Expression, checker: ts.TypeChecker | undefined): boolean {
	if (
		ts.isStringLiteral(node) ||
		ts.isNoSubstitutionTemplateLiteral(node) ||
		ts.isTemplateExpression(node)
	) {
		return true;
	}
	if (checker === undefined) return false;
	try {
		const type = checker.getTypeAtLocation(node);
		return (type.flags & ts.TypeFlags.StringLike) !== 0;
	} catch {
		return false;
	}
}

function defaultReturnFor(type: ts.Type, checker: ts.TypeChecker): string | undefined {
	const flags = type.flags;
	if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return undefined;
	if (flags & ts.TypeFlags.Void) return "return;";
	const members = type.isUnion() ? type.types : [type];
	const has = (mask: ts.TypeFlags): boolean => members.some((member) => member.flags & mask);
	const all = (mask: ts.TypeFlags): boolean => members.every((member) => member.flags & mask);
	if (has(ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return "return undefined;";
	if (has(ts.TypeFlags.Null)) return "return null;";
	if (all(ts.TypeFlags.BooleanLike)) return "return false;";
	if (all(ts.TypeFlags.NumberLike)) return "return 0;";
	if (all(ts.TypeFlags.BigIntLike)) return "return 0n;";
	if (all(ts.TypeFlags.StringLike)) return 'return "";';
	if (members.every((member) => checker.isArrayType(member) || checker.isTupleType(member))) {
		return "return [];";
	}
	return undefined;
}

function offByOne(node: ts.NumericLiteral | ts.BigIntLiteral): string[] {
	const text = node.text.replace(/_/g, "");
	if (ts.isBigIntLiteral(node)) {
		const value = BigInt(text.slice(0, -1));
		return [value + 1n, value - 1n].map((v) => (v < 0n ? `(${v}n)` : `${v}n`));
	}
	const value = Number(text);
	if (!Number.isFinite(value) || Math.abs(value) >= Number.MAX_SAFE_INTEGER) return [];
	return [value + 1, value - 1].map((v) => (v < 0 ? `(${v})` : `${v}`));
}

const relationalFlip: ReadonlyMap<ts.SyntaxKind, string> = new Map([
	[ts.SyntaxKind.LessThanToken, "<="],
	[ts.SyntaxKind.LessThanEqualsToken, "<"],
	[ts.SyntaxKind.GreaterThanToken, ">="],
	[ts.SyntaxKind.GreaterThanEqualsToken, ">"],
]);

const equalityFlip: ReadonlyMap<ts.SyntaxKind, string> = new Map([
	[ts.SyntaxKind.EqualsEqualsEqualsToken, "!=="],
	[ts.SyntaxKind.ExclamationEqualsEqualsToken, "==="],
	[ts.SyntaxKind.EqualsEqualsToken, "!="],
	[ts.SyntaxKind.ExclamationEqualsToken, "=="],
]);

const logicalFlip: ReadonlyMap<ts.SyntaxKind, string> = new Map([
	[ts.SyntaxKind.AmpersandAmpersandToken, "||"],
	[ts.SyntaxKind.BarBarToken, "&&"],
	[ts.SyntaxKind.AmpersandAmpersandEqualsToken, "||="],
	[ts.SyntaxKind.BarBarEqualsToken, "&&="],
]);

const arithmeticFlip: ReadonlyMap<ts.SyntaxKind, string> = new Map([
	[ts.SyntaxKind.PlusToken, "-"],
	[ts.SyntaxKind.MinusToken, "+"],
	[ts.SyntaxKind.AsteriskToken, "/"],
	[ts.SyntaxKind.SlashToken, "*"],
	[ts.SyntaxKind.PercentToken, "*"],
	[ts.SyntaxKind.PlusEqualsToken, "-="],
	[ts.SyntaxKind.MinusEqualsToken, "+="],
	[ts.SyntaxKind.AsteriskEqualsToken, "/="],
	[ts.SyntaxKind.SlashEqualsToken, "*="],
]);

function analyse(absolute: string): { program: ts.Program; checker: ts.TypeChecker } | undefined {
	try {
		const base = ts.readConfigFile(join(root, "tsconfig.base.json"), ts.sys.readFile);
		const parsed = ts.parseJsonConfigFileContent(base.config ?? {}, ts.sys, root);
		const program = ts.createProgram([absolute], { ...parsed.options, noEmit: true });
		return { program, checker: program.getTypeChecker() };
	} catch {
		return undefined;
	}
}

function generateMutants(file: string): Mutant[] {
	const absolute = join(root, file);
	const text = readFileSync(absolute, "utf8");
	const analysis = analyse(absolute);
	const sourceFile =
		analysis?.program.getSourceFile(absolute) ??
		ts.createSourceFile(absolute, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const usable = sourceFile.getFullText() === text ? analysis?.checker : undefined;
	const drafts: Array<Omit<Mutant, "id" | "line" | "column"> & { readonly scope: string }> = [];
	const add = (
		node: ts.Node,
		operator: OperatorName,
		start: number,
		end: number,
		replacement: string,
	): void => {
		drafts.push({
			file,
			operator,
			start,
			end,
			original: text.slice(start, end),
			replacement,
			scope: scopeName(node),
		});
	};
	const visit = (node: ts.Node): void => {
		if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
		if (isTypePosition(node) && !ts.isSourceFile(node)) return;
		if (ts.isBinaryExpression(node)) {
			const kind = node.operatorToken.kind;
			const start = node.operatorToken.getStart(sourceFile);
			const end = node.operatorToken.end;
			const relational = relationalFlip.get(kind);
			if (relational !== undefined) add(node, "relational", start, end, relational);
			const equality = equalityFlip.get(kind);
			if (equality !== undefined) {
				add(node, "equality", start, end, equality);
				for (const side of [node.left, node.right]) {
					if (ts.isStringLiteral(side) && side.text !== "") {
						add(side, "string-empty", side.getStart(sourceFile), side.end, '""');
					}
				}
			}
			const logical = logicalFlip.get(kind);
			if (logical !== undefined) add(node, "logical", start, end, logical);
			const arithmetic = arithmeticFlip.get(kind);
			if (arithmetic !== undefined) {
				const additive =
					kind === ts.SyntaxKind.PlusToken ||
					kind === ts.SyntaxKind.PlusEqualsToken ||
					kind === ts.SyntaxKind.MinusToken ||
					kind === ts.SyntaxKind.MinusEqualsToken;
				const stringy =
					additive && (isStringish(node.left, usable) || isStringish(node.right, usable));
				if (!stringy) add(node, "arithmetic", start, end, arithmetic);
			}
		} else if (ts.isPrefixUnaryExpression(node)) {
			if (node.operator === ts.SyntaxKind.ExclamationToken) {
				add(
					node,
					"remove-not",
					node.getStart(sourceFile),
					node.end,
					node.operand.getText(sourceFile),
				);
			} else if (
				node.operator === ts.SyntaxKind.PlusPlusToken ||
				node.operator === ts.SyntaxKind.MinusMinusToken
			) {
				const start = node.getStart(sourceFile);
				add(
					node,
					"arithmetic",
					start,
					start + 2,
					node.operator === ts.SyntaxKind.PlusPlusToken ? "--" : "++",
				);
			}
		} else if (ts.isPostfixUnaryExpression(node)) {
			add(
				node,
				"arithmetic",
				node.end - 2,
				node.end,
				node.operator === ts.SyntaxKind.PlusPlusToken ? "--" : "++",
			);
		} else if (
			node.kind === ts.SyntaxKind.TrueKeyword ||
			node.kind === ts.SyntaxKind.FalseKeyword
		) {
			add(
				node,
				"boolean-literal",
				node.getStart(sourceFile),
				node.end,
				node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true",
			);
		} else if (ts.isConditionalExpression(node)) {
			const whenTrue = node.whenTrue.getText(sourceFile);
			const whenFalse = node.whenFalse.getText(sourceFile);
			if (whenTrue !== whenFalse) {
				add(
					node,
					"conditional-swap",
					node.getStart(sourceFile),
					node.end,
					`${node.condition.getText(sourceFile)} ? ${whenFalse} : ${whenTrue}`,
				);
			}
		} else if (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) {
			if (!isPropertyName(node)) {
				for (const replacement of offByOne(node)) {
					add(node, "off-by-one", node.getStart(sourceFile), node.end, replacement);
				}
			}
		} else if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) {
			if (node.expression.text !== "") {
				add(
					node.expression,
					"string-empty",
					node.expression.getStart(sourceFile),
					node.expression.end,
					'""',
				);
			}
		}
		if (
			(ts.isFunctionDeclaration(node) ||
				ts.isMethodDeclaration(node) ||
				ts.isFunctionExpression(node) ||
				ts.isArrowFunction(node) ||
				ts.isGetAccessorDeclaration(node)) &&
			node.body !== undefined &&
			ts.isBlock(node.body) &&
			node.body.statements.length > 0 &&
			node.asteriskToken === undefined &&
			!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Async) &&
			usable !== undefined
		) {
			const first = node.body.statements[0];
			const signature = usable.getSignatureFromDeclaration(node);
			const replacement =
				signature === undefined
					? undefined
					: defaultReturnFor(usable.getReturnTypeOfSignature(signature), usable);
			if (
				first !== undefined &&
				replacement !== undefined &&
				first.getText(sourceFile) !== replacement
			) {
				const at = first.getStart(sourceFile);
				drafts.push({
					file,
					operator: "early-return",
					start: at,
					end: at,
					original: "",
					replacement: `${replacement} `,
					scope: `${scopeName(node.body)}`,
				});
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	drafts.sort((a, b) => a.start - b.start || a.end - b.end);
	const seen = new Map<string, number>();
	const unique = new Set<string>();
	const mutants: Mutant[] = [];
	for (const draft of drafts) {
		const signature = `${draft.start}:${draft.end}:${draft.replacement}`;
		if (unique.has(signature)) continue;
		unique.add(signature);
		const digest = createHash("sha1")
			.update(`${draft.original}\u0000${draft.replacement}`)
			.digest("hex")
			.slice(0, 8);
		const base = `${draft.operator}:${draft.scope}:${digest}`;
		const occurrence = seen.get(base) ?? 0;
		seen.set(base, occurrence + 1);
		const position = sourceFile.getLineAndCharacterOfPosition(draft.start);
		mutants.push({
			id: `${base}:${occurrence}`,
			file: draft.file,
			operator: draft.operator,
			start: draft.start,
			end: draft.end,
			original: draft.original,
			replacement: draft.replacement,
			line: position.line + 1,
			column: position.character + 1,
		});
	}
	return mutants;
}

function applyMutant(text: string, mutant: Mutant): string {
	return text.slice(0, mutant.start) + mutant.replacement + text.slice(mutant.end);
}

function mutantDiff(text: string, mutant: Mutant): string {
	const mutated = applyMutant(text, mutant);
	const lineStart = text.lastIndexOf("\n", mutant.start - 1) + 1;
	const originalEndBreak = text.indexOf("\n", mutant.end);
	const originalEnd = originalEndBreak === -1 ? text.length : originalEndBreak;
	const delta = mutant.replacement.length - (mutant.end - mutant.start);
	const mutatedEndBreak = mutated.indexOf("\n", mutant.start + mutant.replacement.length);
	const mutatedEnd = mutatedEndBreak === -1 ? mutated.length : mutatedEndBreak;
	const before = text.slice(lineStart, originalEnd).split("\n");
	const after = mutated.slice(lineStart, Math.max(mutatedEnd, originalEnd + delta)).split("\n");
	const width = String(mutant.line + Math.max(before.length, after.length)).length;
	const render = (sign: string, lines: readonly string[]): string[] =>
		lines.map((line, index) => `${sign} ${String(mutant.line + index).padStart(width)} | ${line}`);
	return [...render("-", before), ...render("+", after)].join("\n");
}

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function sample(mutants: readonly Mutant[], limit: number | undefined, seed: number): Mutant[] {
	if (limit === undefined || mutants.length <= limit) return [...mutants];
	const random = mulberry32(seed);
	const copy = [...mutants];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		const swap = copy[i] as Mutant;
		copy[i] = copy[j] as Mutant;
		copy[j] = swap;
	}
	return copy.slice(0, limit).sort((a, b) => a.start - b.start || a.end - b.end);
}

const activeChildren = new Set<ChildProcess>();
let workRoot: string | undefined;
let keepWorkRoot = false;

function killChild(child: ChildProcess): void {
	if (child.pid === undefined) return;
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {}
	}
}

function cleanup(): void {
	for (const child of activeChildren) killChild(child);
	activeChildren.clear();
	if (workRoot !== undefined && !keepWorkRoot) {
		rmSync(workRoot, { recursive: true, force: true });
		workRoot = undefined;
	}
}

function installSignalGuards(): void {
	const onSignal = (signal: NodeJS.Signals, code: number) => () => {
		cleanup();
		process.stderr.write(`\nmutate: interrupted by ${signal}; isolated copies removed\n`);
		process.exit(code);
	};
	process.once("SIGINT", onSignal("SIGINT", 130));
	process.once("SIGTERM", onSignal("SIGTERM", 143));
	process.once("SIGHUP", onSignal("SIGHUP", 129));
	process.once("exit", cleanup);
}

function linkEntries(sourceDir: string, targetDir: string, skip: ReadonlySet<string>): void {
	mkdirSync(targetDir, { recursive: true });
	for (const name of readdirSync(sourceDir)) {
		if (skip.has(name)) continue;
		const source = join(sourceDir, name);
		let real: string;
		try {
			real = realpathSync(source);
		} catch {
			continue;
		}
		if (real === realpathSync(sourceDir)) continue;
		symlinkSync(real, join(targetDir, name));
	}
}

function createWorkspace(dir: string, packages: readonly string[]): void {
	mkdirSync(dir, { recursive: true });
	for (const name of ["package.json", "bunfig.toml", "tsconfig.base.json"]) {
		if (existsSync(join(root, name))) cpSync(join(root, name), join(dir, name));
	}
	const rootModules = join(root, "node_modules");
	linkEntries(rootModules, join(dir, "node_modules"), new Set(["@hudson"]));
	const hudsonModules = join(dir, "node_modules/@hudson");
	if (existsSync(join(rootModules, "@hudson"))) {
		linkEntries(join(rootModules, "@hudson"), hudsonModules, new Set(packages));
	}
	mkdirSync(hudsonModules, { recursive: true });
	for (const pkg of packages) {
		const source = join(root, "packages", pkg);
		const target = join(dir, "packages", pkg);
		cpSync(source, target, {
			recursive: true,
			filter: (path) => !relative(source, path).split("/").includes("node_modules"),
		});
		if (existsSync(join(source, "node_modules"))) {
			symlinkSync(realpathSync(join(source, "node_modules")), join(target, "node_modules"));
		}
		symlinkSync(target, join(hudsonModules, pkg));
	}
}

interface RunOutcome {
	readonly status: "pass" | "fail" | "timeout" | "error";
	readonly ms: number;
	readonly output: string;
}

function runTests(cwd: string, tests: readonly string[], timeoutMs: number): Promise<RunOutcome> {
	return new Promise((resolvePromise) => {
		const started = performance.now();
		const child = spawn(process.execPath, ["test", "--bail", ...tests], {
			cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" },
		});
		activeChildren.add(child);
		let output = "";
		const capture = (chunk: Buffer): void => {
			output = (output + chunk.toString("utf8")).slice(-8192);
		};
		child.stdout?.on("data", capture);
		child.stderr?.on("data", capture);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killChild(child);
		}, timeoutMs);
		const finish = (code: number | null): void => {
			clearTimeout(timer);
			activeChildren.delete(child);
			const ms = performance.now() - started;
			if (timedOut) resolvePromise({ status: "timeout", ms, output });
			else if (code === null) resolvePromise({ status: "error", ms, output });
			else resolvePromise({ status: code === 0 ? "pass" : "fail", ms, output });
		};
		child.once("error", (error) => {
			output += String(error);
			finish(null);
		});
		child.once("close", (code, signal) => finish(signal === null ? code : null));
	});
}

interface FileReport {
	readonly file: string;
	readonly tests: readonly string[];
	readonly baseline: { readonly ok: boolean; readonly ms: number; readonly output?: string };
	readonly generated: number;
	readonly sampled: number;
	readonly equivalent: number;
	readonly killed: number;
	readonly timedOut: number;
	readonly survived: number;
	readonly errors: number;
	readonly score: number | null;
	readonly survivors: ReadonlyArray<{
		readonly id: string;
		readonly operator: OperatorName;
		readonly location: string;
		readonly diff: string;
	}>;
	readonly staleEquivalents: readonly string[];
}

function formatScore(score: number | null): string {
	return score === null ? "n/a" : `${score.toFixed(1)}%`;
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	const config = loadConfig(options.config);
	const selected =
		options.files.length === 0
			? config.targets
			: options.files.map((file) => {
					const target = config.targets.find((entry) => entry.file === file);
					if (target === undefined) fail(`${file} is not listed in ${options.config}`);
					return target;
				});
	const generated = new Map<string, Mutant[]>();
	for (const target of selected) {
		generated.set(target.file, generateMutants(target.file));
	}
	if (options.list) {
		for (const target of selected) {
			const mutants = generated.get(target.file) ?? [];
			console.log(`${target.file}: ${mutants.length} mutants`);
			for (const mutant of mutants) {
				console.log(
					`  ${mutant.line}:${mutant.column} ${mutant.id}  ${JSON.stringify(mutant.original)} -> ${JSON.stringify(mutant.replacement)}`,
				);
			}
		}
		return;
	}
	installSignalGuards();
	const parent = options.workDir ?? tmpdir();
	mkdirSync(parent, { recursive: true });
	workRoot = mkdtempSync(join(parent, "hudson-mutate-"));
	keepWorkRoot = process.env.HUDSON_MUTATE_KEEP === "1";
	const packages = [...new Set(selected.map((target) => packageOf(target.file)))];
	const workspaces: string[] = [];
	for (let i = 0; i < options.workers; i++) {
		const dir = join(workRoot, `w${i}`);
		createWorkspace(dir, packages);
		workspaces.push(dir);
	}
	const log = (message: string): void => {
		process.stderr.write(`${message}\n`);
	};
	const equivalentIds = new Map<string, Set<string>>();
	for (const entry of config.equivalent) {
		const set = equivalentIds.get(entry.file) ?? new Set<string>();
		set.add(entry.id);
		equivalentIds.set(entry.file, set);
	}
	const baselines = new Map<string, RunOutcome>();
	const queue: Array<{ readonly mutant: Mutant; readonly timeoutMs: number }> = [];
	const plan = new Map<
		string,
		{ sampled: Mutant[]; equivalent: number; stale: string[]; texts: string }
	>();
	for (const target of selected) {
		const workspace = workspaces[0] as string;
		const baseline = await runTests(workspace, target.tests, options.timeoutMs ?? 300_000);
		baselines.set(target.file, baseline);
		log(
			`baseline ${target.file}: ${baseline.status} in ${Math.round(baseline.ms)} ms via ${target.tests.join(", ")}`,
		);
		const all = generated.get(target.file) ?? [];
		const ids = equivalentIds.get(target.file) ?? new Set<string>();
		const present = new Set(all.map((mutant) => mutant.id));
		const stale = [...ids].filter((id) => !present.has(id));
		const candidates = all.filter((mutant) => !ids.has(mutant.id));
		const sampled = sample(candidates, options.maxMutants, options.seed);
		plan.set(target.file, {
			sampled,
			equivalent: all.length - candidates.length,
			stale,
			texts: readFileSync(join(root, target.file), "utf8"),
		});
		if (baseline.status !== "pass") continue;
		const timeoutMs = options.timeoutMs ?? Math.max(15_000, Math.ceil(baseline.ms * 4));
		for (const mutant of sampled) queue.push({ mutant, timeoutMs });
	}
	const results = new Map<string, MutantResult[]>();
	let done = 0;
	const total = queue.length;
	const started = performance.now();
	const testsFor = new Map(selected.map((target) => [target.file, target.tests]));
	await Promise.all(
		workspaces.map(async (workspace) => {
			for (;;) {
				const job = queue.shift();
				if (job === undefined) return;
				const { mutant, timeoutMs } = job;
				const original = plan.get(mutant.file)?.texts as string;
				const path = join(workspace, mutant.file);
				writeFileSync(path, applyMutant(original, mutant));
				let outcome: RunOutcome;
				try {
					outcome = await runTests(workspace, testsFor.get(mutant.file) ?? [], timeoutMs);
				} finally {
					writeFileSync(path, original);
				}
				const status: MutantStatus =
					outcome.status === "pass"
						? "survived"
						: outcome.status === "fail"
							? "killed"
							: outcome.status;
				const list = results.get(mutant.file) ?? [];
				list.push({ mutant, status, ms: outcome.ms });
				results.set(mutant.file, list);
				done++;
				const elapsed = ((performance.now() - started) / 1000).toFixed(0);
				if (process.stderr.isTTY) {
					process.stderr.write(`\r${done}/${total} mutants (${elapsed} s)   `);
				} else if (done % 100 === 0 || done === total) {
					process.stderr.write(`${done}/${total} mutants (${elapsed} s)\n`);
				}
			}
		}),
	);
	if (process.stderr.isTTY && total > 0) process.stderr.write("\n");
	const reports: FileReport[] = selected.map((target) => {
		const entry = plan.get(target.file);
		const baseline = baselines.get(target.file);
		const list = (results.get(target.file) ?? []).sort(
			(a, b) => a.mutant.start - b.mutant.start || a.mutant.end - b.mutant.end,
		);
		const count = (status: MutantStatus): number =>
			list.filter((result) => result.status === status).length;
		const killed = count("killed");
		const timedOut = count("timeout");
		const survived = count("survived");
		const errors = count("error");
		const denominator = killed + timedOut + survived;
		return {
			file: target.file,
			tests: target.tests,
			baseline: {
				ok: baseline?.status === "pass",
				ms: Math.round(baseline?.ms ?? 0),
				...(baseline?.status === "pass" ? {} : { output: baseline?.output ?? "" }),
			},
			generated: generated.get(target.file)?.length ?? 0,
			sampled: entry?.sampled.length ?? 0,
			equivalent: entry?.equivalent ?? 0,
			killed,
			timedOut,
			survived,
			errors,
			score: denominator === 0 ? null : ((killed + timedOut) / denominator) * 100,
			survivors: list
				.filter((result) => result.status === "survived")
				.map((result) => ({
					id: result.mutant.id,
					operator: result.mutant.operator,
					location: `${result.mutant.file}:${result.mutant.line}:${result.mutant.column}`,
					diff: mutantDiff(entry?.texts ?? "", result.mutant),
				})),
			staleEquivalents: entry?.stale ?? [],
		};
	});
	const killedAll = reports.reduce((sum, report) => sum + report.killed + report.timedOut, 0);
	const measuredAll = reports.reduce(
		(sum, report) => sum + report.killed + report.timedOut + report.survived,
		0,
	);
	const overall = measuredAll === 0 ? null : (killedAll / measuredAll) * 100;
	const failures: string[] = [];
	for (const report of reports) {
		if (!report.baseline.ok) failures.push(`${report.file}: baseline tests fail without mutation`);
		if (
			options.minScore !== undefined &&
			report.score !== null &&
			report.score < options.minScore
		) {
			failures.push(
				`${report.file}: score ${formatScore(report.score)} is below --min-score ${options.minScore}%`,
			);
		}
	}
	if (options.json) {
		console.log(
			JSON.stringify(
				{
					seed: options.seed,
					workers: options.workers,
					maxMutants: options.maxMutants ?? null,
					minScore: options.minScore ?? null,
					seconds: Math.round((performance.now() - started) / 1000),
					overall,
					files: reports,
					failures,
				},
				null,
				2,
			),
		);
	} else {
		console.log("");
		for (const report of reports) {
			for (const survivor of report.survivors) {
				console.log(`SURVIVED ${survivor.location} ${survivor.operator} [${survivor.id}]`);
				console.log(survivor.diff);
				console.log("");
			}
		}
		console.log("Mutation score per file");
		for (const report of reports) {
			const baselineNote = report.baseline.ok ? "" : "  BASELINE FAILED (skipped)";
			console.log(
				`  ${report.file}  ${formatScore(report.score)}  killed ${report.killed}  timeout ${report.timedOut}  survived ${report.survived}  equivalent ${report.equivalent}  ran ${report.sampled}/${report.generated}${baselineNote}`,
			);
			for (const stale of report.staleEquivalents) {
				console.log(`    stale equivalent entry (no such mutant): ${stale}`);
			}
		}
		console.log(
			`Overall ${formatScore(overall)} over ${measuredAll} mutants in ${Math.round((performance.now() - started) / 1000)} s (seed ${options.seed}, ${options.workers} workers)`,
		);
		for (const failure of failures) console.error(`FAIL ${failure}`);
	}
	cleanup();
	if (failures.length > 0) process.exit(1);
}

await main();

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript-ast";

const root = resolve(import.meta.dir, "..");
const baselinePath = join(root, "scripts", "deadcode-baseline.json");

const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u;
const FILE_REF_RE = /^(?:\.{1,2}\/|\/)?[\w@.$-]+(?:\/[\w@.$-]+)*\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u;
const SKIP_DIRS = new Set([
	"node_modules",
	"dist",
	"out",
	"vendor",
	".scratch",
	".cache",
	"receipts",
]);
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs|cjs)$/u;
const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const CONFIG_REF_RE =
	/(?:^|["'`=\s(])((?:\.{1,2}\/|\/)?[\w@.$-]+(?:\/[\w@.$-]+)*\.(?:ts|tsx|mts|cts|mjs|cjs|js))(?=["'`\s)]|$)/gmu;
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const DEP_BINARIES: Readonly<Record<string, readonly string[]>> = {
	"@biomejs/biome": ["biome"],
	typescript: ["tsc"],
};

type PackageJson = {
	readonly name?: string;
	readonly bin?: string | Record<string, string>;
	readonly main?: string;
	readonly exports?: unknown;
	readonly scripts?: Record<string, string>;
	readonly [field: string]: unknown;
};

type Workspace = {
	readonly name: string;
	readonly dir: string;
	readonly rel: string;
	readonly pkg: PackageJson | undefined;
	readonly pkgPath: string | undefined;
	readonly exportEntries: ReadonlyArray<readonly [string, string]>;
	readonly deps: ReadonlyMap<string, string>;
	readonly usedPackages: Set<string>;
};

type NamedImport = { readonly imported: string; readonly typeOnly: boolean };

type ImportKind = "named" | "namespace" | "side" | "file-ref";

type ImportRecord = {
	readonly spec: string;
	readonly kind: ImportKind;
	readonly names: readonly NamedImport[];
	readonly line: number;
};

type TemplateRef = { readonly dir: string; readonly prefix: string; readonly suffix: string };

type LocalExport = { readonly line: number; readonly declaration: string };

type FileInfo = {
	readonly path: string;
	readonly rel: string;
	readonly ws: Workspace;
	readonly text: string;
	readonly imports: ImportRecord[];
	readonly templateRefs: TemplateRef[];
	readonly literalRefs: string[];
	readonly localExports: Map<string, LocalExport>;
	readonly reexportNamed: Map<
		string,
		{ readonly spec: string; readonly imported: string; readonly line: number }
	>;
	readonly reexportNamespace: Map<string, { readonly spec: string; readonly line: number }>;
	readonly reexportAll: string[];
	readonly generatedNames: string[];
	readonly memberNames: Set<string>;
};

type Resolved =
	| { readonly kind: "file"; readonly path: string }
	| { readonly kind: "package"; readonly name: string }
	| { readonly kind: "ignore" };

export type DeadExport = {
	readonly file: string;
	readonly name: string;
	readonly line: number;
	readonly declaration: string;
	readonly usedInFile: boolean;
	readonly guardsAmbiguity: boolean;
};
type DeadDependency = {
	readonly workspace: string;
	readonly name: string;
	readonly field: string;
};
type DeadcodeReport = {
	readonly exports: readonly DeadExport[];
	readonly files: readonly string[];
	readonly dependencies: readonly DeadDependency[];
	readonly stats: { readonly files: number; readonly workspaces: number; readonly ms: number };
};

function readJson(path: string): PackageJson | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
	} catch {
		return undefined;
	}
}

function walk(dir: string, out: string[], match: (name: string) => boolean, skip?: string): void {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
		const full = join(dir, name);
		if (skip !== undefined && full === skip) continue;
		const st = statSync(full);
		if (st.isDirectory()) walk(full, out, match, skip);
		else if (match(name)) out.push(full);
	}
}

function exportTarget(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const conditions = value as Record<string, unknown>;
	for (const key of ["bun", "import", "default", "types", "require"]) {
		const target = exportTarget(conditions[key]);
		if (target !== undefined) return target;
	}
	return undefined;
}

function exportEntriesOf(pkg: PackageJson | undefined): Array<readonly [string, string]> {
	const out: Array<readonly [string, string]> = [];
	const exportsField = pkg?.exports;
	if (exportsField === undefined) {
		if (typeof pkg?.main === "string") out.push([".", pkg.main]);
		return out;
	}
	const direct = exportTarget(exportsField);
	if (direct !== undefined) {
		out.push([".", direct]);
		return out;
	}
	if (exportsField === null || typeof exportsField !== "object") return out;
	for (const [key, value] of Object.entries(exportsField as Record<string, unknown>)) {
		const target = exportTarget(value);
		if (target !== undefined) out.push([key, target]);
	}
	return out;
}

function makeWorkspace(dir: string, pkgPath: string | undefined, fallbackName: string): Workspace {
	const pkg = pkgPath === undefined ? undefined : readJson(pkgPath);
	const deps = new Map<string, string>();
	for (const field of DEP_FIELDS) {
		const record = pkg?.[field];
		if (record === null || typeof record !== "object") continue;
		for (const name of Object.keys(record as Record<string, unknown>)) {
			if (!deps.has(name)) deps.set(name, field);
		}
	}
	return {
		name: pkg?.name ?? fallbackName,
		dir,
		rel: relative(root, dir) || ".",
		pkg,
		pkgPath,
		exportEntries: exportEntriesOf(pkg),
		deps,
		usedPackages: new Set(),
	};
}

function discoverWorkspaces(): Workspace[] {
	const out: Workspace[] = [makeWorkspace(root, join(root, "package.json"), "hudson-hawk")];
	for (const top of ["packages", "apps"]) {
		let names: string[] = [];
		try {
			names = readdirSync(join(root, top));
		} catch {}
		for (const name of names.sort()) {
			const dir = join(root, top, name);
			const pkgPath = join(dir, "package.json");
			if (existsSync(pkgPath)) out.push(makeWorkspace(dir, pkgPath, name));
		}
	}
	const e2e = join(root, "e2e");
	if (existsSync(join(e2e, "package.json")))
		out.push(makeWorkspace(e2e, join(e2e, "package.json"), "e2e"));
	return out;
}

function packageNameOf(spec: string): string {
	const parts = spec.split("/");
	return spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? spec);
}

function scriptKind(path: string): ts.ScriptKind {
	if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
	if (/\.(?:js|mjs|cjs)$/u.test(path)) return ts.ScriptKind.JS;
	return ts.ScriptKind.TS;
}

function isTypeOnlyExportDeclaration(node: ts.Node): boolean {
	return ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
}

function bindingNames(name: ts.BindingName, out: string[]): void {
	if (ts.isIdentifier(name)) {
		out.push(name.text);
		return;
	}
	for (const element of name.elements) {
		if (ts.isBindingElement(element)) bindingNames(element.name, out);
	}
}

function stringValue(node: ts.Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
	return undefined;
}

function isImportCall(node: ts.Node): node is ts.CallExpression {
	return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

function unwrapAwait(node: ts.Expression): ts.Expression {
	let at = node;
	while (ts.isParenthesizedExpression(at) || ts.isAwaitExpression(at) || ts.isAsExpression(at)) {
		at = at.expression;
	}
	return at;
}

function isResolveCall(node: ts.CallExpression): boolean {
	const callee = node.expression;
	if (!ts.isPropertyAccessExpression(callee)) return false;
	const method = callee.name.text;
	const target = callee.expression;
	if (method === "resolve" && ts.isIdentifier(target) && target.text === "require") return true;
	if (method === "resolveSync" && ts.isIdentifier(target) && target.text === "Bun") return true;
	return (
		(method === "resolve" || method === "resolveSync") &&
		ts.isMetaProperty(target) &&
		target.keywordToken === ts.SyntaxKind.ImportKeyword
	);
}

const GENERATED_IMPORT_RE =
	/(?:import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*(?:["']([^"'$]*)["']|["']?$)|\{([^}]*)\}\s*=\s*await\s+import\(\s*["']?(?:([^"'$)]*)["']\s*\)|$))/gu;

function collectGenerated(text: string, info: FileInfo): void {
	if (text.includes(".")) {
		for (const match of text.matchAll(/\.([A-Za-z_$][\w$]*)/gu))
			if (match[1]) info.memberNames.add(match[1]);
	}
	if (!text.includes("import")) return;
	for (const match of text.matchAll(GENERATED_IMPORT_RE)) {
		const names = (match[1] ?? match[3] ?? "")
			.split(",")
			.map(
				(part) =>
					part
						.trim()
						.replace(/^type\s+/u, "")
						.split(/\s+as\s+|\s*:\s*/u)[0]
						?.trim() ?? "",
			)
			.filter((name) => /^[A-Za-z_$][\w$]*$/u.test(name));
		const spec = match[2] ?? match[4];
		if (spec) {
			info.imports.push({
				spec,
				kind: "named",
				names: names.map((imported) => ({ imported, typeOnly: false })),
				line: 0,
			});
		} else {
			info.generatedNames.push(...names);
		}
	}
}

function parseFile(path: string, ws: Workspace): FileInfo {
	const text = readFileSync(path, "utf8");
	const rel = relative(root, path);
	const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false, scriptKind(path));
	const info: FileInfo = {
		path,
		rel,
		ws,
		text,
		imports: [],
		templateRefs: [],
		literalRefs: [],
		localExports: new Map(),
		reexportNamed: new Map(),
		reexportNamespace: new Map(),
		reexportAll: [],
		generatedNames: [],
		memberNames: new Set(),
	};
	const lineOf = (node: ts.Node): number =>
		sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
	const handled = new Set<ts.Node>();
	const addLocal = (name: string, node: ts.Node, declaration: string): void => {
		if (!info.localExports.has(name))
			info.localExports.set(name, { line: lineOf(node), declaration });
	};
	const hasExportModifier = (node: ts.Node): boolean =>
		ts.canHaveModifiers(node) &&
		(ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
	const hasDefaultModifier = (node: ts.Node): boolean =>
		ts.canHaveModifiers(node) &&
		(ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

	for (const statement of sf.statements) {
		if (ts.isImportDeclaration(statement)) {
			const spec = stringValue(statement.moduleSpecifier);
			if (spec === undefined) continue;
			const clause = statement.importClause;
			if (clause === undefined) {
				info.imports.push({ spec, kind: "side", names: [], line: lineOf(statement) });
				continue;
			}
			const typeOnly = clause.isTypeOnly;
			const names: NamedImport[] = [];
			if (clause.name) names.push({ imported: "default", typeOnly });
			const bindings = clause.namedBindings;
			if (bindings && ts.isNamespaceImport(bindings)) {
				info.imports.push({ spec, kind: "namespace", names: [], line: lineOf(statement) });
			} else if (bindings) {
				for (const element of bindings.elements) {
					names.push({
						imported: (element.propertyName ?? element.name).text,
						typeOnly: typeOnly || element.isTypeOnly,
					});
				}
			}
			if (names.length > 0 || !bindings || !ts.isNamespaceImport(bindings)) {
				info.imports.push({ spec, kind: "named", names, line: lineOf(statement) });
			}
			continue;
		}
		if (ts.isImportEqualsDeclaration(statement)) {
			const ref = statement.moduleReference;
			if (ts.isExternalModuleReference(ref)) {
				const spec = stringValue(ref.expression);
				if (spec !== undefined)
					info.imports.push({ spec, kind: "namespace", names: [], line: lineOf(statement) });
			}
			continue;
		}
		if (ts.isExportDeclaration(statement)) {
			const spec = stringValue(statement.moduleSpecifier);
			const clause = statement.exportClause;
			if (spec !== undefined) {
				if (clause === undefined) info.reexportAll.push(spec);
				else if (ts.isNamespaceExport(clause))
					info.reexportNamespace.set(clause.name.text, { spec, line: lineOf(clause) });
				else
					for (const element of clause.elements) {
						info.reexportNamed.set(element.name.text, {
							spec,
							imported: (element.propertyName ?? element.name).text,
							line: lineOf(element),
						});
					}
				continue;
			}
			if (clause && ts.isNamedExports(clause)) {
				for (const element of clause.elements) addLocal(element.name.text, element, "export-list");
			}
			continue;
		}
		if (ts.isExportAssignment(statement)) {
			if (!statement.isExportEquals) addLocal("default", statement, "default");
			continue;
		}
		if (!hasExportModifier(statement)) continue;
		if (hasDefaultModifier(statement)) {
			addLocal("default", statement, "default");
			continue;
		}
		if (ts.isVariableStatement(statement)) {
			for (const decl of statement.declarationList.declarations) {
				const names: string[] = [];
				bindingNames(decl.name, names);
				for (const name of names) addLocal(name, decl, "variable");
			}
			continue;
		}
		if (
			(ts.isFunctionDeclaration(statement) ||
				ts.isClassDeclaration(statement) ||
				ts.isInterfaceDeclaration(statement) ||
				ts.isTypeAliasDeclaration(statement) ||
				ts.isEnumDeclaration(statement) ||
				ts.isModuleDeclaration(statement)) &&
			statement.name &&
			ts.isIdentifier(statement.name)
		) {
			const kind = isTypeOnlyExportDeclaration(statement)
				? "type"
				: ts.isFunctionDeclaration(statement)
					? "function"
					: ts.isClassDeclaration(statement)
						? "class"
						: ts.isEnumDeclaration(statement)
							? "enum"
							: "namespace";
			addLocal(statement.name.text, statement, kind);
		}
	}

	const visit = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			node.initializer &&
			ts.isObjectBindingPattern(node.name)
		) {
			const call = unwrapAwait(node.initializer);
			if (isImportCall(call)) {
				const spec = stringValue(call.arguments[0]);
				const restless = node.name.elements.every((e) => e.dotDotDotToken === undefined);
				if (spec !== undefined && restless) {
					handled.add(call);
					info.imports.push({
						spec,
						kind: "named",
						names: node.name.elements.map((e) => ({
							imported: ((e.propertyName as ts.Identifier | undefined) ?? (e.name as ts.Identifier))
								.text,
							typeOnly: false,
						})),
						line: lineOf(call),
					});
				}
			}
		} else if (ts.isPropertyAccessExpression(node)) {
			info.memberNames.add(node.name.text);
			const call = unwrapAwait(node.expression);
			if (isImportCall(call) && !handled.has(call)) {
				const spec = stringValue(call.arguments[0]);
				if (spec !== undefined) {
					handled.add(call);
					info.imports.push({
						spec,
						kind: "named",
						names: [{ imported: node.name.text, typeOnly: false }],
						line: lineOf(call),
					});
				}
			}
		} else if (ts.isImportTypeNode(node)) {
			const arg = node.argument;
			const spec =
				ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal) ? arg.literal.text : undefined;
			if (spec !== undefined) {
				const qualifier = node.qualifier;
				if (qualifier !== undefined) {
					let first: ts.EntityName = qualifier;
					while (ts.isQualifiedName(first)) first = first.left;
					info.imports.push({
						spec,
						kind: "named",
						names: [{ imported: first.text, typeOnly: true }],
						line: lineOf(node),
					});
				} else {
					info.imports.push({ spec, kind: "namespace", names: [], line: lineOf(node) });
				}
			}
		} else if (ts.isCallExpression(node)) {
			const first = node.arguments[0];
			const spec = stringValue(first);
			if (isImportCall(node) && !handled.has(node)) {
				if (spec !== undefined) {
					info.imports.push({ spec, kind: "namespace", names: [], line: lineOf(node) });
				} else if (first && ts.isTemplateExpression(first)) {
					const head = first.head.text;
					const lastSpan = first.templateSpans[first.templateSpans.length - 1];
					const tail = lastSpan ? lastSpan.literal.text : "";
					const slash = head.lastIndexOf("/");
					if (head.startsWith(".") && slash >= 0 && first.templateSpans.length === 1) {
						info.templateRefs.push({
							dir: resolve(dirname(path), head.slice(0, slash + 1)),
							prefix: head.slice(slash + 1),
							suffix: tail,
						});
					}
				}
			} else if (
				spec !== undefined &&
				((ts.isIdentifier(node.expression) && node.expression.text === "require") ||
					isResolveCall(node))
			) {
				info.imports.push({
					spec,
					kind: isResolveCall(node) ? "file-ref" : "namespace",
					names: [],
					line: lineOf(node),
				});
			}
		} else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			if (FILE_REF_RE.test(node.text)) info.literalRefs.push(node.text);
			else collectGenerated(node.text, info);
		} else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
			for (const match of node.text.matchAll(CONFIG_REF_RE)) {
				if (match[1]) info.literalRefs.push(match[1]);
			}
			collectGenerated(node.text, info);
		} else if (ts.isQualifiedName(node)) {
			info.memberNames.add(node.right.text);
		} else if (ts.isElementAccessExpression(node)) {
			const key = stringValue(node.argumentExpression);
			if (key !== undefined) info.memberNames.add(key);
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return info;
}

function collectUsedBareNamesFromCss(path: string, ws: Workspace): void {
	const text = readFileSync(path, "utf8");
	for (const match of text.matchAll(/(?:@import\s+(?:url\()?|url\()["']([^"']+)["']/gu)) {
		const spec = match[1] ?? "";
		if (!/^(?:[./#]|[a-z]+:)/u.test(spec)) {
			ws.usedPackages.add(packageNameOf(spec));
		}
	}
}

function isProductionPath(rel: string): boolean {
	const parts = rel.split("/");
	return (
		(parts[0] === "packages" || parts[0] === "apps") &&
		(parts[2] === "src" || parts[2] === "worker")
	);
}

function countTokens(text: string): Map<string, number> {
	const out = new Map<string, number>();
	for (const match of text.matchAll(/[A-Za-z_$][\w$]*/gu)) {
		out.set(match[0], (out.get(match[0]) ?? 0) + 1);
	}
	return out;
}

export type Project = {
	readonly workspaces: readonly Workspace[];
	readonly rootWorkspace: Workspace;
	readonly sourcePaths: readonly string[];
	readonly cssPaths: readonly string[];
	readonly configPaths: readonly string[];
	readonly ownerOf: (path: string) => Workspace;
	readonly resolveFile: (base: string) => string | undefined;
	readonly resolveSpec: (spec: string, from: string) => Resolved;
};

export function loadProject(): Project {
	const workspaces = discoverWorkspaces();
	const rootWs = workspaces[0] as Workspace;
	const byName = new Map(workspaces.map((ws) => [ws.name, ws]));
	const owned = workspaces.slice(1);
	const ownerOf = (path: string): Workspace => {
		let best = rootWs;
		for (const ws of owned) {
			if (path.startsWith(ws.dir + sep) && ws.dir.length > best.dir.length) best = ws;
		}
		return best;
	};
	const sourcePaths: string[] = [];
	const cssPaths: string[] = [];
	const configPaths: string[] = [];
	const isSource = (name: string): boolean => SOURCE_EXT_RE.test(name) && !name.endsWith(".d.ts");
	for (const ws of owned) {
		walk(ws.dir, sourcePaths, isSource);
		walk(ws.dir, cssPaths, (name) => name.endsWith(".css"));
		walk(ws.dir, configPaths, (name) =>
			/^(?:wrangler.*\.jsonc?|index\.html|capacitor\.config\.json)$/u.test(name),
		);
	}
	walk(join(root, "scripts"), sourcePaths, isSource);
	walk(join(root, "bench"), sourcePaths, isSource);
	if (existsSync(join(root, "bunfig.toml"))) configPaths.push(join(root, "bunfig.toml"));
	for (const ws of workspaces) if (ws.pkgPath) configPaths.push(ws.pkgPath);
	const known = new Set(sourcePaths);

	const resolveFile = (base: string): string | undefined => {
		const candidates = [base];
		if (/\.(?:js|mjs|cjs)$/u.test(base)) candidates.push(base.replace(/\.(?:js|mjs|cjs)$/u, ".ts"));
		candidates.push(`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx"));
		return candidates.find((candidate) => known.has(candidate));
	};

	const resolveWorkspaceSpec = (ws: Workspace, spec: string): string | undefined => {
		const sub = spec === ws.name ? "." : `.${spec.slice(ws.name.length)}`;
		let target: string | undefined;
		let bestLen = -1;
		for (const [key, value] of ws.exportEntries) {
			if (key === sub) {
				target = value;
				break;
			}
			const star = key.indexOf("*");
			if (star < 0) continue;
			const prefix = key.slice(0, star);
			const suffix = key.slice(star + 1);
			if (
				sub.startsWith(prefix) &&
				sub.endsWith(suffix) &&
				sub.length >= prefix.length + suffix.length &&
				prefix.length > bestLen
			) {
				bestLen = prefix.length;
				target = value.replace("*", sub.slice(prefix.length, sub.length - suffix.length));
			}
		}
		if (target === undefined)
			return sub === "." ? resolveFile(join(ws.dir, "src", "index.ts")) : undefined;
		return resolveFile(resolve(ws.dir, target));
	};

	const cache = new Map<string, Resolved>();
	const resolveSpec = (spec: string, from: string): Resolved => {
		const relativeSpec = spec.startsWith(".") || spec.startsWith("/");
		const key = relativeSpec ? `${dirname(from)}\0${spec}` : spec;
		const hit = cache.get(key);
		if (hit) return hit;
		let out: Resolved;
		if (relativeSpec) {
			const path = resolveFile(resolve(dirname(from), spec.split("?")[0] ?? spec));
			out = path ? { kind: "file", path } : { kind: "ignore" };
		} else if (BUILTINS.has(spec) || spec === "bun" || spec.startsWith("bun:")) {
			out = { kind: "ignore" };
		} else {
			const name = packageNameOf(spec);
			const ws = byName.get(name);
			const path = ws && ws !== rootWs ? resolveWorkspaceSpec(ws, spec) : undefined;
			out = path ? { kind: "file", path } : { kind: "package", name };
		}
		cache.set(key, out);
		return out;
	};

	return {
		workspaces,
		rootWorkspace: rootWs,
		sourcePaths,
		cssPaths,
		configPaths,
		ownerOf,
		resolveFile,
		resolveSpec,
	};
}

export function analyze(): DeadcodeReport {
	const started = performance.now();
	const project = loadProject();
	const { workspaces, ownerOf, resolveSpec, configPaths } = project;
	const resolveFileCandidate = project.resolveFile;
	const rootWs = project.rootWorkspace;
	const owned = workspaces.slice(1);
	const files = new Map<string, FileInfo>();
	for (const path of project.sourcePaths) files.set(path, parseFile(path, ownerOf(path)));
	for (const path of project.cssPaths) collectUsedBareNamesFromCss(path, ownerOf(path));

	const used = new Map<string, Set<string>>();
	const markedNames = new Set<string>();
	const exportNameMemo = new Map<string, ReadonlySet<string>>();
	const allExportNames = (path: string, stack = new Set<string>()): ReadonlySet<string> => {
		const memo = exportNameMemo.get(path);
		if (memo) return memo;
		const info = files.get(path);
		const out = new Set<string>();
		if (!info || stack.has(path)) return out;
		stack.add(path);
		for (const name of info.localExports.keys()) out.add(name);
		for (const name of info.reexportNamed.keys()) out.add(name);
		for (const name of info.reexportNamespace.keys()) out.add(name);
		for (const spec of info.reexportAll) {
			const target = resolveSpec(spec, path);
			if (target.kind !== "file") continue;
			for (const name of allExportNames(target.path, stack)) if (name !== "default") out.add(name);
		}
		stack.delete(path);
		exportNameMemo.set(path, out);
		return out;
	};
	const markName = (path: string, name: string): void => {
		const key = `${path}\0${name}`;
		if (markedNames.has(key)) return;
		markedNames.add(key);
		const info = files.get(path);
		if (!info) return;
		let set = used.get(path);
		if (!set) {
			set = new Set();
			used.set(path, set);
		}
		if (info.localExports.has(name)) set.add(name);
		const named = info.reexportNamed.get(name);
		if (named) {
			set.add(name);
			const target = resolveSpec(named.spec, path);
			if (target.kind === "file") markName(target.path, named.imported);
			return;
		}
		const ns = info.reexportNamespace.get(name);
		if (ns) {
			set.add(name);
			const target = resolveSpec(ns.spec, path);
			if (target.kind === "file") markAll(target.path);
			return;
		}
		if (info.localExports.has(name) || name === "default") return;
		for (const spec of info.reexportAll) {
			const target = resolveSpec(spec, path);
			if (target.kind === "file" && allExportNames(target.path).has(name))
				markName(target.path, name);
		}
	};
	const markAll = (path: string): void => {
		for (const name of allExportNames(path)) markName(path, name);
	};

	const edges = new Map<string, Set<string>>();
	const addEdge = (from: string, to: string): void => {
		let set = edges.get(from);
		if (!set) {
			set = new Set();
			edges.set(from, set);
		}
		set.add(to);
	};
	const entryFiles = new Set<string>();
	const fullyUsed = new Set<string>();
	const addFileRef = (path: string): void => {
		entryFiles.add(path);
		fullyUsed.add(path);
	};
	const resolveLiteralRef = (ref: string, info: FileInfo): string | undefined => {
		const clean = ref.replace(/^\//u, "");
		const bases = ref.startsWith(".")
			? [dirname(info.path)]
			: [dirname(info.path), info.ws.dir, root];
		for (const base of bases) {
			const hit = resolveFileCandidate(resolve(base, ref.startsWith(".") ? ref : clean));
			if (hit) return hit;
		}
		if (!ref.includes("/")) {
			const subtree = `${dirname(info.path)}${sep}`;
			return byBasename.get(ref)?.find((path) => path.startsWith(subtree));
		}
		return undefined;
	};
	const byBasename = new Map<string, string[]>();
	for (const path of files.keys()) {
		const base = path.slice(path.lastIndexOf(sep) + 1);
		const list = byBasename.get(base) ?? [];
		list.push(path);
		byBasename.set(base, list);
	}

	for (const info of files.values()) {
		for (const record of info.imports) {
			const target = resolveSpec(record.spec, info.path);
			if (target.kind === "package") {
				info.ws.usedPackages.add(target.name);
				continue;
			}
			if (target.kind !== "file") continue;
			if (!record.spec.startsWith(".") && !record.spec.startsWith("/")) {
				info.ws.usedPackages.add(packageNameOf(record.spec));
			}
			addEdge(info.path, target.path);
			if (record.kind === "namespace") markAll(target.path);
			else if (record.kind === "file-ref") addFileRef(target.path);
			else for (const name of record.names) markName(target.path, name.imported);
		}
		for (const spec of [
			...info.reexportAll,
			...[...info.reexportNamespace.values()].map((ns) => ns.spec),
		]) {
			const target = resolveSpec(spec, info.path);
			if (target.kind === "file") addEdge(info.path, target.path);
			else if (target.kind === "package") info.ws.usedPackages.add(target.name);
		}
		for (const { spec } of info.reexportNamed.values()) {
			const target = resolveSpec(spec, info.path);
			if (target.kind === "file") addEdge(info.path, target.path);
			else if (target.kind === "package") info.ws.usedPackages.add(target.name);
		}
		for (const ref of info.literalRefs) {
			const hit = resolveLiteralRef(ref, info);
			if (hit && hit !== info.path) {
				addEdge(info.path, hit);
				entryFiles.add(hit);
			}
		}
		for (const tpl of info.templateRefs) {
			for (const candidate of files.keys()) {
				if (dirname(candidate) !== tpl.dir.replace(/\/$/u, "")) continue;
				const base = candidate.slice(tpl.dir.replace(/\/$/u, "").length + 1);
				if (base.startsWith(tpl.prefix) && base.endsWith(tpl.suffix)) {
					addEdge(info.path, candidate);
					addFileRef(candidate);
				}
			}
		}
	}

	for (const configPath of configPaths) {
		const text = readFileSync(configPath, "utf8");
		const ws = ownerOf(configPath);
		for (const match of text.matchAll(CONFIG_REF_RE)) {
			const ref = match[1] ?? "";
			const clean = ref.replace(/^\//u, "");
			for (const base of [dirname(configPath), ws.dir, root]) {
				const hit = resolveFileCandidate(resolve(base, clean));
				if (hit) {
					entryFiles.add(hit);
					break;
				}
			}
		}
	}
	for (const ws of workspaces) {
		const bin = ws.pkg?.bin;
		for (const target of typeof bin === "string" ? [bin] : Object.values(bin ?? {})) {
			const hit = resolveFileCandidate(resolve(ws.dir, target));
			if (hit) entryFiles.add(hit);
		}
		for (const [key, target] of ws.exportEntries) {
			if (key.includes("*")) continue;
			const hit = resolveFileCandidate(resolve(ws.dir, target));
			if (hit) entryFiles.add(hit);
		}
	}
	for (const info of files.values()) {
		const top = info.rel.split("/")[0];
		if (/\.config\.(?:ts|mts|js|mjs)$/u.test(info.rel)) addFileRef(info.path);
		const isRunnable =
			TEST_FILE_RE.test(info.rel) ||
			(top === "scripts" && dirname(info.rel) === "scripts") ||
			(top === "bench" &&
				(info.text.includes("import.meta.main") || !info.text.includes("export "))) ||
			(!isProductionPath(info.rel) &&
				info.localExports.size === 0 &&
				info.reexportNamed.size === 0 &&
				info.reexportAll.length === 0);
		if (isRunnable) entryFiles.add(info.path);
	}
	for (const path of fullyUsed) markAll(path);
	const generatedNames = new Set<string>();
	const memberNames = new Map<string, Set<string>>();
	for (const info of files.values()) {
		for (const name of info.generatedNames) generatedNames.add(name);
		for (const name of info.memberNames) {
			let owners = memberNames.get(name);
			if (!owners) {
				owners = new Set();
				memberNames.set(name, owners);
			}
			owners.add(info.path);
		}
	}
	const accessedElsewhere = (name: string, path: string): boolean => {
		const owners = memberNames.get(name);
		return owners !== undefined && (owners.size > 1 || !owners.has(path));
	};

	const reachable = new Set<string>();
	const queue = [...entryFiles];
	while (queue.length > 0) {
		const path = queue.pop() as string;
		if (reachable.has(path)) continue;
		reachable.add(path);
		for (const next of edges.get(path) ?? []) if (!reachable.has(next)) queue.push(next);
	}

	const deadExports: DeadExport[] = [];
	const deadFiles: string[] = [];
	for (const info of files.values()) {
		if (!reachable.has(info.path)) {
			deadFiles.push(info.rel);
			continue;
		}
		if (fullyUsed.has(info.path)) continue;
		const usedNames = used.get(info.path);
		let tokens: Map<string, number> | undefined;
		for (const [name, local] of info.localExports) {
			if (usedNames?.has(name) || generatedNames.has(name)) continue;
			if (local.declaration !== "type" && accessedElsewhere(name, info.path)) continue;
			tokens ??= countTokens(info.text);
			deadExports.push({
				file: info.rel,
				name,
				line: local.line,
				declaration: local.declaration,
				usedInFile: name !== "default" && (tokens.get(name) ?? 0) > 1,
				guardsAmbiguity: false,
			});
		}
		for (const [name, entry] of [...info.reexportNamed, ...info.reexportNamespace]) {
			if (usedNames?.has(name) || generatedNames.has(name)) continue;
			const starProviders = info.reexportAll.filter((spec) => {
				const target = resolveSpec(spec, info.path);
				return target.kind === "file" && allExportNames(target.path).has(name);
			}).length;
			deadExports.push({
				file: info.rel,
				name,
				line: entry.line,
				declaration: "re-export",
				usedInFile: false,
				guardsAmbiguity: starProviders >= 2,
			});
		}
	}

	const deadDeps: DeadDependency[] = [];
	const scriptText = (ws: Workspace): string => Object.values(ws.pkg?.scripts ?? {}).join("\n");
	const rootScripts = scriptText(rootWs);
	const typesOf = (ws: Workspace): Set<string> => {
		const out = new Set<string>();
		for (const config of [join(ws.dir, "tsconfig.json"), join(root, "tsconfig.base.json")]) {
			try {
				const parsed = ts.parseConfigFileTextToJson(config, readFileSync(config, "utf8"))
					.config as {
					compilerOptions?: { types?: string[] };
				};
				for (const type of parsed?.compilerOptions?.types ?? []) out.add(`@types/${type}`);
			} catch {}
		}
		return out;
	};
	for (const ws of workspaces) {
		const scripts = `${scriptText(ws)}\n${rootScripts}`;
		const types = typesOf(ws);
		const usedHere = new Set(ws.usedPackages);
		if (ws === rootWs) {
			for (const other of owned)
				for (const name of other.usedPackages) usedHere.add(`hoisted:${name}`);
		}
		for (const [name, field] of ws.deps) {
			if (usedHere.has(name) || types.has(name)) continue;
			if (
				name.startsWith("@types/") &&
				usedHere.has(name.slice(7).replace(/^(.+)__(.+)$/u, "@$1/$2"))
			)
				continue;
			const binaries = DEP_BINARIES[name] ?? [name.split("/").pop() ?? name];
			if (
				binaries.some((bin) => new RegExp(`(?:^|[\\s/"'])${bin}(?:[\\s"']|$)`, "mu").test(scripts))
			)
				continue;
			if (ws === rootWs && (name.startsWith("@types/") || usedHere.has(`hoisted:${name}`)))
				continue;
			deadDeps.push({ workspace: ws.rel, name, field });
		}
	}

	deadExports.sort(
		(a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name),
	);
	deadFiles.sort();
	deadDeps.sort((a, b) => a.workspace.localeCompare(b.workspace) || a.name.localeCompare(b.name));
	return {
		exports: deadExports,
		files: deadFiles,
		dependencies: deadDeps,
		stats: {
			files: files.size,
			workspaces: workspaces.length,
			ms: Math.round(performance.now() - started),
		},
	};
}

type Baseline = {
	readonly exports: string[];
	readonly files: string[];
	readonly dependencies: string[];
};

function keysOf(report: DeadcodeReport): Baseline {
	return {
		exports: report.exports.map((e) => `${e.file}#${e.name}`),
		files: [...report.files],
		dependencies: report.dependencies.map((d) => `${d.workspace}:${d.name}`),
	};
}

function readBaseline(): Baseline {
	try {
		const parsed = JSON.parse(readFileSync(baselinePath, "utf8")) as Partial<Baseline>;
		return {
			exports: parsed.exports ?? [],
			files: parsed.files ?? [],
			dependencies: parsed.dependencies ?? [],
		};
	} catch {
		return { exports: [], files: [], dependencies: [] };
	}
}

function printReport(report: DeadcodeReport): void {
	const lines: string[] = [];
	if (report.files.length > 0) {
		lines.push(`Unreachable files (${report.files.length}):`);
		for (const file of report.files) lines.push(`  ${file}`);
	}
	if (report.exports.length > 0) {
		lines.push(`Unused exports (${report.exports.length}):`);
		for (const e of report.exports) {
			const note = e.usedInFile ? " (used inside its own file: drop the export keyword)" : "";
			lines.push(`  ${e.file}:${e.line} ${e.name} [${e.declaration}]${note}`);
		}
	}
	if (report.dependencies.length > 0) {
		lines.push(`Unused dependencies (${report.dependencies.length}):`);
		for (const d of report.dependencies)
			lines.push(`  ${d.workspace}/package.json ${d.field}: ${d.name}`);
	}
	lines.push(
		`deadcode: ${report.files.length} files, ${report.exports.length} exports, ${report.dependencies.length} dependencies (${report.stats.files} source files, ${report.stats.ms}ms)`,
	);
	console.log(lines.join("\n"));
}

function check(report: DeadcodeReport): boolean {
	const current = keysOf(report);
	const baseline = readBaseline();
	let ok = true;
	for (const kind of ["files", "exports", "dependencies"] as const) {
		const known = new Set(baseline[kind]);
		const now = new Set(current[kind]);
		const fresh = current[kind].filter((key) => !known.has(key));
		const stale = baseline[kind].filter((key) => !now.has(key));
		for (const key of fresh) {
			ok = false;
			console.error(`deadcode: new unused ${kind.replace(/s$/u, "")}: ${key}`);
		}
		for (const key of stale) {
			ok = false;
			console.error(
				`deadcode: ${key} is no longer dead; remove it from scripts/deadcode-baseline.json (bun scripts/deadcode.ts --update-baseline)`,
			);
		}
	}
	if (!ok) {
		console.error(
			"deadcode: delete the dead code, or for a genuine external entrypoint teach scripts/deadcode.ts about it.",
		);
	}
	return ok;
}

if (import.meta.main) {
	const flags = new Set(process.argv.slice(2));
	const report = analyze();
	if (flags.has("--update-baseline")) {
		writeFileSync(baselinePath, `${JSON.stringify(keysOf(report), null, "\t")}\n`);
		Bun.spawnSync(["bunx", "biome", "format", "--write", baselinePath], { cwd: root });
		console.log(
			`deadcode: baseline written (${report.files.length} files, ${report.exports.length} exports, ${report.dependencies.length} dependencies)`,
		);
	} else if (flags.has("--check")) {
		if (!check(report)) process.exit(1);
		console.log(
			`deadcode: no new dead code (${report.stats.files} source files, ${report.stats.ms}ms)`,
		);
	} else if (flags.has("--json")) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		printReport(report);
	}
}

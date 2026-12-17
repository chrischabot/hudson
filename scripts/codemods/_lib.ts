import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript-ast";
import type { Project } from "../deadcode.ts";

export type TextEdit = { readonly start: number; readonly end: number; readonly text: string };

export type CodemodContext = {
	readonly root: string;
	readonly args: ReadonlyMap<string, readonly string[]>;
	readonly flags: ReadonlySet<string>;
	readonly project: Project;
	readonly parse: (path: string) => ts.SourceFile;
	readonly warn: (message: string) => void;
};

export type Codemod = {
	readonly extraFiles?: readonly string[];
	readonly transform: (sf: ts.SourceFile) => readonly TextEdit[];
};

export type CodemodFactory = (context: CodemodContext) => Codemod;

export class CodemodError extends Error {}

export function parseSource(path: string): ts.SourceFile {
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	return ts.createSourceFile(
		path,
		text,
		ts.ScriptTarget.Latest,
		true,
		path.endsWith(".tsx")
			? ts.ScriptKind.TSX
			: /\.(?:js|mjs|cjs)$/u.test(path)
				? ts.ScriptKind.JS
				: ts.ScriptKind.TS,
	);
}

export function requireArg(context: CodemodContext, key: string): string {
	const value = context.args.get(key)?.[0];
	if (value === undefined || value === "") throw new CodemodError(`missing --${key}`);
	return value;
}

export function splitTarget(value: string): { readonly module: string; readonly names: string[] } {
	const at = value.lastIndexOf(":");
	if (at <= 0) throw new CodemodError(`expected <module>:<Name>, got "${value}"`);
	return {
		module: value.slice(0, at),
		names: value
			.slice(at + 1)
			.split(",")
			.map((name) => name.trim())
			.filter(Boolean),
	};
}

export function resolveModule(context: CodemodContext, module: string): string {
	const asPath = resolve(context.root, module);
	const direct = context.project.resolveFile(asPath);
	if (direct) return direct;
	const resolved = context.project.resolveSpec(module, resolve(context.root, "package.json"));
	if (resolved.kind === "file") return resolved.path;
	if (!module.startsWith(".") && !module.startsWith("@") && !existsSync(asPath)) {
		return asPath;
	}
	throw new CodemodError(`cannot resolve module "${module}"`);
}

export function moduleSpecifierText(node: ts.Node | undefined): string | undefined {
	if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)))
		return node.text;
	return undefined;
}

export function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
	return (
		ts.canHaveModifiers(node) &&
		(ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind)
	);
}

export function declaredNames(statement: ts.Statement): string[] {
	if (ts.isVariableStatement(statement)) {
		const out: string[] = [];
		const visit = (name: ts.BindingName): void => {
			if (ts.isIdentifier(name)) out.push(name.text);
			else
				for (const element of name.elements) if (ts.isBindingElement(element)) visit(element.name);
		};
		for (const decl of statement.declarationList.declarations) visit(decl.name);
		return out;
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
		return [statement.name.text];
	}
	return [];
}

export function isTypeDeclaration(statement: ts.Statement): boolean {
	return ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement);
}

export function isDeclarationName(id: ts.Identifier): boolean {
	const parent = id.parent;
	return (
		(ts.isVariableDeclaration(parent) ||
			ts.isFunctionDeclaration(parent) ||
			ts.isClassDeclaration(parent) ||
			ts.isInterfaceDeclaration(parent) ||
			ts.isTypeAliasDeclaration(parent) ||
			ts.isEnumDeclaration(parent) ||
			ts.isModuleDeclaration(parent) ||
			ts.isParameter(parent) ||
			ts.isTypeParameterDeclaration(parent) ||
			ts.isFunctionExpression(parent) ||
			ts.isClassExpression(parent) ||
			ts.isImportClause(parent) ||
			ts.isNamespaceImport(parent) ||
			ts.isImportEqualsDeclaration(parent) ||
			(ts.isImportSpecifier(parent) && parent.name === id) ||
			(ts.isBindingElement(parent) && parent.name === id)) &&
		(parent as ts.NamedDeclaration).name === id
	);
}

export function isReference(id: ts.Identifier): boolean {
	const parent = id.parent;
	if (isDeclarationName(id)) return false;
	if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false;
	if (ts.isQualifiedName(parent) && parent.right === id) return false;
	if (
		(ts.isPropertyAssignment(parent) ||
			ts.isPropertyDeclaration(parent) ||
			ts.isPropertySignature(parent) ||
			ts.isMethodDeclaration(parent) ||
			ts.isMethodSignature(parent) ||
			ts.isGetAccessorDeclaration(parent) ||
			ts.isSetAccessorDeclaration(parent) ||
			ts.isEnumMember(parent) ||
			ts.isPropertyAccessExpression(parent) ||
			ts.isJsxAttribute(parent) ||
			ts.isLabeledStatement(parent) ||
			ts.isBreakOrContinueStatement(parent) ||
			ts.isNamedTupleMember(parent)) &&
		(parent as { name?: ts.Node; label?: ts.Node }).name === id
	) {
		return false;
	}
	if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
	if (ts.isBindingElement(parent) && parent.propertyName === id) return false;
	if (ts.isImportSpecifier(parent)) return false;
	if (ts.isExportSpecifier(parent)) {
		const decl = parent.parent.parent;
		if (decl.moduleSpecifier !== undefined) return false;
		return (parent.propertyName ?? parent.name) === id;
	}
	return true;
}

export function forEachIdentifier(node: ts.Node, visit: (id: ts.Identifier) => void): void {
	const walk = (at: ts.Node): void => {
		if (ts.isIdentifier(at)) visit(at);
		ts.forEachChild(at, walk);
	};
	walk(node);
}

export function referencedNames(nodes: readonly ts.Node[]): Set<string> {
	const out = new Set<string>();
	for (const node of nodes) forEachIdentifier(node, (id) => isReference(id) && out.add(id.text));
	return out;
}

export function lineStart(text: string, pos: number): number {
	const at = text.lastIndexOf("\n", pos - 1);
	return at < 0 ? 0 : at + 1;
}

export function statementRange(sf: ts.SourceFile, statement: ts.Statement): TextEdit {
	const text = sf.text;
	let start = statement.getStart(sf);
	for (const range of ts.getLeadingCommentRanges(text, statement.pos) ?? []) {
		start = Math.min(start, range.pos);
		break;
	}
	start = lineStart(text, start);
	let end = statement.end;
	while (end < text.length && (text[end] === " " || text[end] === "\t")) end += 1;
	if (text[end] === "\n") end += 1;
	return { start, end, text: "" };
}

export function listRemoval(
	sf: ts.SourceFile,
	list: ts.NodeArray<ts.Node>,
	element: ts.Node,
): TextEdit {
	const index = list.indexOf(element);
	const next = list[index + 1];
	const previous = list[index - 1];
	if (next) return { start: element.getStart(sf), end: next.getStart(sf), text: "" };
	if (previous) return { start: previous.end, end: element.end, text: "" };
	return { start: element.getStart(sf), end: element.end, text: "" };
}

export function importSpecifierFor(
	project: Project,
	fromFile: string,
	toFile: string,
	preferPackage: boolean,
): string {
	const fromWs = project.ownerOf(fromFile);
	const toWs = project.ownerOf(toFile);
	if (preferPackage || fromWs !== toWs) {
		const spec = packageSpecifierFor(project, toFile);
		if (spec && (fromWs !== toWs || preferPackage)) return spec;
	}
	let rel = relative(dirname(fromFile), toFile).split(sep).join("/");
	if (!rel.startsWith(".")) rel = `./${rel}`;
	return rel;
}

export function packageSpecifierFor(project: Project, file: string): string | undefined {
	const ws = project.ownerOf(file);
	if (ws === project.rootWorkspace || ws.pkg?.name === undefined) return undefined;
	const rel = `./${relative(ws.dir, file).split(sep).join("/")}`;
	let best: string | undefined;
	for (const [key, target] of ws.exportEntries) {
		if (target === rel && !key.includes("*"))
			return key === "." ? ws.name : `${ws.name}/${key.slice(2)}`;
		const star = target.indexOf("*");
		if (star < 0 || !key.includes("*")) continue;
		const prefix = target.slice(0, star);
		const suffix = target.slice(star + 1);
		if (rel.startsWith(prefix) && rel.endsWith(suffix)) {
			const middle = rel.slice(prefix.length, rel.length - suffix.length);
			const candidate = key.replace("*", middle);
			best ??= candidate === "." ? ws.name : `${ws.name}/${candidate.slice(2)}`;
		}
	}
	return best;
}

export function isPackageSpecifier(spec: string): boolean {
	return !spec.startsWith(".") && !spec.startsWith("/");
}

export function lastImportEnd(sf: ts.SourceFile): number {
	let end = 0;
	for (const statement of sf.statements) {
		if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement))
			end = statement.end;
		else break;
	}
	return end;
}

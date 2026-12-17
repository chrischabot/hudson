import { relative } from "node:path";
import ts from "typescript-ast";
import { analyze, type DeadExport } from "../deadcode.ts";
import {
	CodemodError,
	type CodemodFactory,
	declaredNames,
	forEachIdentifier,
	hasModifier,
	isReference,
	statementRange,
	type TextEdit,
} from "./_lib.ts";

type Removal = { readonly start: number; readonly end: number };
type Space = "type" | "value" | "both";
type Group = { readonly name: string; space: Space; readonly statements: ts.Statement[] };

function spaceOf(statement: ts.Statement): Space {
	if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return "type";
	if (ts.isVariableStatement(statement) || ts.isFunctionDeclaration(statement)) return "value";
	return "both";
}

function inTypePosition(id: ts.Identifier): boolean {
	for (let at: ts.Node = id.parent; !ts.isSourceFile(at); at = at.parent) {
		if (ts.isTypeQueryNode(at)) return false;
		if (ts.isHeritageClause(at)) {
			return at.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(at.parent);
		}
		if (ts.isExpressionWithTypeArguments(at)) continue;
		if (ts.isTypeNode(at)) return true;
		if (ts.isStatement(at) || ts.isBlock(at)) return false;
	}
	return false;
}

export const createCodemod: CodemodFactory = (context) => {
	const mode = context.args.get("mode")?.[0] ?? "all";
	if (!["all", "dead", "local"].includes(mode))
		throw new CodemodError("--mode must be all, dead or local");
	const report = analyze();
	const byFile = new Map<string, DeadExport[]>();
	for (const entry of report.exports) {
		const list = byFile.get(entry.file) ?? [];
		list.push(entry);
		byFile.set(entry.file, list);
	}
	return {
		transform(sf) {
			const rel = relative(context.root, sf.fileName);
			const entries = byFile.get(rel);
			if (!entries) return [];
			return pruneFile(sf, entries, mode, context.warn);
		},
	};
};

function pruneFile(
	sf: ts.SourceFile,
	entries: readonly DeadExport[],
	mode: string,
	warn: (message: string) => void,
): TextEdit[] {
	const dead = new Set(
		entries.filter((e) => e.name !== "default" && !e.guardsAmbiguity).map((e) => e.name),
	);
	const edits: TextEdit[] = [];
	const removed: Removal[] = [];
	const listRemovals = new Map<ts.NodeArray<ts.Node>, Set<ts.Node>>();
	const removeFromList = (list: ts.NodeArray<ts.Node>, element: ts.Node): void => {
		const set = listRemovals.get(list) ?? new Set<ts.Node>();
		set.add(element);
		listRemovals.set(list, set);
		removed.push({ start: element.getStart(sf), end: element.end });
	};
	const unexported = new Set<string>();
	const groupsByName = new Map<string, Group[]>();
	for (const statement of sf.statements) {
		const space = spaceOf(statement);
		const key = space === "type" ? "type" : "value";
		for (const name of declaredNames(statement)) {
			const groups = groupsByName.get(name) ?? [];
			let group = groups.find((g) => (g.space === "type" ? "type" : "value") === key);
			if (!group) {
				group = { name, space, statements: [] };
				groups.push(group);
			}
			if (space === "both") group.space = "both";
			group.statements.push(statement);
			groupsByName.set(name, groups);
		}
	}
	const occurrences = new Map<string, ts.Identifier[]>();
	forEachIdentifier(sf, (id) => {
		if (!isReference(id)) return;
		const list = occurrences.get(id.text) ?? [];
		list.push(id);
		occurrences.set(id.text, list);
	});
	const isRemoved = (pos: number): boolean => removed.some((r) => pos >= r.start && pos < r.end);
	const statementRemovals: Removal[] = [];
	const isRemovedStatementRange = (pos: number): boolean =>
		statementRemovals.some((r) => pos >= r.start && pos < r.end);
	const usedOutside = (name: string, own: readonly ts.Node[], space: Space = "both"): boolean =>
		(occurrences.get(name) ?? []).some((id) => {
			const pos = id.getStart(sf);
			if (isRemoved(pos)) return false;
			if (space === "type" && !inTypePosition(id)) return false;
			if (space === "value" && inTypePosition(id)) return false;
			return !own.some((node) => pos >= node.getStart(sf) && pos < node.end);
		});
	const removeStatement = (statement: ts.Statement): void => {
		const range = statementRange(sf, statement);
		if (isRemoved(range.start)) return;
		edits.push(range);
		removed.push(range);
		statementRemovals.push(range);
	};
	const dropExport = (statement: ts.Statement): void => {
		const modifier = (
			ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : []
		).find((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		if (!modifier) return;
		let end = modifier.end;
		while (sf.text[end] === " ") end += 1;
		edits.push({ start: modifier.getStart(sf), end, text: "" });
	};

	const removeSpecifiers = (declaration: ts.ExportDeclaration, names: Set<string>): void => {
		const clause = declaration.exportClause;
		if (!clause || !ts.isNamedExports(clause)) return;
		const doomed = clause.elements.filter((element) => names.has(element.name.text));
		if (doomed.length === 0) return;
		if (doomed.length === clause.elements.length) {
			removeStatement(declaration);
			return;
		}
		for (const element of doomed) removeFromList(clause.elements, element);
	};

	const removesDead = mode !== "local";
	const dropsLocal = mode !== "dead";
	for (const statement of sf.statements) {
		if (!ts.isExportDeclaration(statement)) continue;
		const clause = statement.exportClause;
		if (!clause) continue;
		if (ts.isNamespaceExport(clause)) {
			if (dead.has(clause.name.text) && removesDead) removeStatement(statement);
			continue;
		}
		const doomed = new Set<string>();
		for (const element of clause.elements) {
			if (!dead.has(element.name.text)) continue;
			if (statement.moduleSpecifier !== undefined) {
				if (removesDead) doomed.add(element.name.text);
				continue;
			}
			const local = (element.propertyName ?? element.name).text;
			const localUse = (occurrences.get(local) ?? []).some(
				(id) => id.getStart(sf) < statement.getStart(sf) || id.getStart(sf) >= statement.end,
			);
			if (localUse ? dropsLocal : removesDead) {
				doomed.add(element.name.text);
				unexported.add(local);
			}
		}
		removeSpecifiers(statement, doomed);
	}

	for (const entry of entries) {
		if (
			entry.name === "default" ||
			entry.declaration === "re-export" ||
			entry.declaration === "export-list"
		)
			continue;
		for (const group of groupsByName.get(entry.name) ?? []) {
			const { statements } = group;
			if (
				statements.some(
					(statement) =>
						ts.isVariableStatement(statement) &&
						declaredNames(statement).some((name) => name !== entry.name),
				)
			) {
				if (
					statements.every((statement) => declaredNames(statement).every((name) => dead.has(name)))
				) {
					if (removesDead) for (const statement of statements) removeStatement(statement);
				} else {
					warn(`${sf.fileName}: ${entry.name} shares a declaration list; left in place`);
				}
				continue;
			}
			if (usedOutside(entry.name, statements, group.space)) {
				if (!dropsLocal) continue;
				for (const statement of statements)
					if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) dropExport(statement);
				unexported.add(entry.name);
				continue;
			}
			if (removesDead) for (const statement of statements) removeStatement(statement);
		}
	}

	let changed = true;
	while (changed) {
		changed = false;
		for (const statement of sf.statements) {
			if (isRemoved(statement.getStart(sf))) continue;
			if (ts.isImportDeclaration(statement)) {
				const clause = statement.importClause;
				if (!clause) continue;
				const locals: Array<{ readonly name: string; readonly node: ts.Node }> = [];
				if (clause.name) locals.push({ name: clause.name.text, node: clause.name });
				const bindings = clause.namedBindings;
				if (bindings && ts.isNamespaceImport(bindings))
					locals.push({ name: bindings.name.text, node: bindings });
				else if (bindings)
					for (const el of bindings.elements) locals.push({ name: el.name.text, node: el });
				const unused = locals.filter(
					(local) => !usedOutside(local.name, [statement]) && !isRemoved(local.node.getStart(sf)),
				);
				if (unused.length === 0) continue;
				const alive = locals.filter(
					(local) => !unused.includes(local) && !isRemoved(local.node.getStart(sf)),
				);
				if (alive.length === 0) {
					removeStatement(statement);
					changed = true;
					continue;
				}
				if (bindings && ts.isNamedImports(bindings)) {
					for (const local of unused) {
						if (!ts.isImportSpecifier(local.node)) continue;
						removeFromList(bindings.elements, local.node);
						changed = true;
					}
				}
			}
		}
		for (const groups of groupsByName.values()) {
			for (const group of groups) {
				const first = group.statements[0];
				if (!first || isRemoved(first.getStart(sf))) continue;
				if (group.statements.some((statement) => declaredNames(statement).length !== 1)) continue;
				const exported = group.statements.some((statement) =>
					hasModifier(statement, ts.SyntaxKind.ExportKeyword),
				);
				if (exported && !unexported.has(group.name)) continue;
				if (
					group.statements.some(
						(statement) =>
							ts.isModuleDeclaration(statement) &&
							hasModifier(statement, ts.SyntaxKind.DeclareKeyword),
					)
				)
					continue;
				if (usedOutside(group.name, group.statements, group.space)) continue;
				if (exportedViaList(sf, group.name, removed)) continue;
				for (const statement of group.statements) removeStatement(statement);
				changed = true;
			}
		}
	}
	for (const [list, doomed] of listRemovals) {
		const first = list[0];
		const last = list[list.length - 1];
		if (!first || !last || isRemovedStatementRange(first.getStart(sf))) continue;
		const kept = list
			.filter((element) => !doomed.has(element))
			.map((element) => element.getText(sf));
		if (kept.length === 0) continue;
		edits.push({ start: first.getStart(sf), end: last.end, text: kept.join(", ") });
	}
	return edits.filter(
		(edit, index) =>
			!edits.some(
				(other, j) =>
					j !== index &&
					other.start <= edit.start &&
					edit.end <= other.end &&
					(other.end - other.start > edit.end - edit.start || j < index),
			),
	);
}

function exportedViaList(sf: ts.SourceFile, name: string, removed: readonly Removal[]): boolean {
	for (const statement of sf.statements) {
		if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier !== undefined) continue;
		const clause = statement.exportClause;
		if (!clause || !ts.isNamedExports(clause)) continue;
		for (const element of clause.elements) {
			const pos = element.getStart(sf);
			if (removed.some((r) => pos >= r.start && pos < r.end)) continue;
			if ((element.propertyName ?? element.name).text === name) return true;
		}
	}
	return false;
}

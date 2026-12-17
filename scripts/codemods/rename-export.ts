import ts from "typescript-ast";
import {
	type CodemodContext,
	CodemodError,
	type CodemodFactory,
	declaredNames,
	forEachIdentifier,
	isDeclarationName,
	isReference,
	moduleSpecifierText,
	requireArg,
	resolveModule,
	splitTarget,
	type TextEdit,
} from "./_lib.ts";

const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/u;

export const createCodemod: CodemodFactory = (context) => {
	const { module, names } = splitTarget(requireArg(context, "from"));
	const from = names[0];
	const to = requireArg(context, "to");
	if (from === undefined || names.length !== 1)
		throw new CodemodError("--from takes exactly one name");
	if (!IDENTIFIER_RE.test(to)) throw new CodemodError(`"${to}" is not an identifier`);
	const entry = resolveModule(context, module);
	const declaring = findDeclaration(context, entry, from, new Set());
	if (declaring === undefined) throw new CodemodError(`${module} does not export ${from}`);

	const resolveFrom = (sf: ts.SourceFile, spec: string): string | undefined => {
		const target = context.project.resolveSpec(spec, sf.fileName);
		return target.kind === "file" ? target.path : undefined;
	};
	const carriers = new Set<string>([declaring]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const path of context.project.sourcePaths) {
			if (carriers.has(path)) continue;
			const sf = context.parse(path);
			if (exportsName(sf, from, (spec) => resolveFrom(sf, spec), carriers)) {
				carriers.add(path);
				grew = true;
			}
		}
	}
	for (const carrier of carriers) {
		const sf = context.parse(carrier);
		if (localExportNames(sf).has(to)) {
			throw new CodemodError(`${carrier} already exports ${to}`);
		}
	}

	return {
		transform(sf) {
			const edits: TextEdit[] = [];
			const resolvesToCarrier = (spec: string | undefined): boolean => {
				if (spec === undefined) return false;
				const path = resolveFrom(sf, spec);
				return path !== undefined && carriers.has(path);
			};
			let renameLocals = sf.fileName === declaring;
			const namespaces = new Set<string>();
			for (const statement of sf.statements) {
				if (ts.isImportDeclaration(statement)) {
					if (!resolvesToCarrier(moduleSpecifierText(statement.moduleSpecifier))) continue;
					const bindings = statement.importClause?.namedBindings;
					if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
					if (!bindings || !ts.isNamedImports(bindings)) continue;
					for (const element of bindings.elements) {
						const imported = element.propertyName ?? element.name;
						if (imported.text !== from) continue;
						if (element.propertyName) {
							edits.push(replace(sf, element.propertyName, to));
						} else {
							renameLocals = true;
						}
					}
				} else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
					if (!resolvesToCarrier(moduleSpecifierText(statement.moduleSpecifier))) continue;
					const clause = statement.exportClause;
					if (!clause || !ts.isNamedExports(clause)) continue;
					for (const element of clause.elements) {
						const imported = element.propertyName ?? element.name;
						if (imported.text !== from) continue;
						edits.push(replace(sf, imported, to));
					}
				}
			}
			if (renameLocals) {
				const declarations: ts.Identifier[] = [];
				forEachIdentifier(sf, (id) => {
					if (id.text === from && isDeclarationName(id)) declarations.push(id);
				});
				const topLevel = declarations.filter((id) => isTopLevelBinding(id));
				if (declarations.length !== topLevel.length) {
					throw new CodemodError(
						`${from} is shadowed by a nested declaration; rename it by hand first`,
					);
				}
				forEachIdentifier(sf, (id) => {
					if (id.text !== from) return;
					const parent = id.parent;
					if (ts.isShorthandPropertyAssignment(parent)) {
						edits.push({ start: id.getStart(sf), end: id.end, text: `${from}: ${to}` });
					} else if (ts.isImportSpecifier(parent) && parent.name === id && !parent.propertyName) {
						edits.push(replace(sf, id, to));
					} else if (isDeclarationName(id) || isReference(id)) {
						edits.push(replace(sf, id, to));
					}
				});
			}
			if (namespaces.size > 0) {
				forEachIdentifier(sf, (id) => {
					if (id.text !== from) return;
					const parent = id.parent;
					const owner = ts.isPropertyAccessExpression(parent)
						? parent.name === id
							? parent.expression
							: undefined
						: ts.isQualifiedName(parent) && parent.right === id
							? parent.left
							: undefined;
					if (owner && ts.isIdentifier(owner) && namespaces.has(owner.text)) {
						edits.push(replace(sf, id, to));
					}
				});
			}
			const visitDynamic = (node: ts.Node): void => {
				if (
					ts.isCallExpression(node) &&
					node.expression.kind === ts.SyntaxKind.ImportKeyword &&
					resolvesToCarrier(moduleSpecifierText(node.arguments[0]))
				) {
					context.warn(
						`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: dynamic import of a module exporting ${from}; check member accesses by hand`,
					);
				}
				ts.forEachChild(node, visitDynamic);
			};
			visitDynamic(sf);
			return dedupe(edits);
		},
	};
};

function replace(sf: ts.SourceFile, node: ts.Node, text: string): TextEdit {
	return { start: node.getStart(sf), end: node.end, text };
}

function dedupe(edits: readonly TextEdit[]): TextEdit[] {
	const seen = new Set<string>();
	return edits.filter((edit) => {
		const key = `${edit.start}:${edit.end}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

function isTopLevelBinding(id: ts.Identifier): boolean {
	let at: ts.Node = id.parent;
	while (!ts.isSourceFile(at.parent)) {
		if (
			ts.isImportDeclaration(at) ||
			ts.isVariableStatement(at) ||
			ts.isVariableDeclarationList(at) ||
			ts.isVariableDeclaration(at) ||
			ts.isImportClause(at) ||
			ts.isNamedImports(at) ||
			ts.isImportSpecifier(at) ||
			ts.isBindingElement(at) ||
			ts.isObjectBindingPattern(at) ||
			ts.isArrayBindingPattern(at)
		) {
			at = at.parent;
			continue;
		}
		return false;
	}
	return true;
}

function localExportNames(sf: ts.SourceFile): Set<string> {
	const out = new Set<string>();
	for (const statement of sf.statements) {
		if (ts.isExportDeclaration(statement)) {
			const clause = statement.exportClause;
			if (clause && ts.isNamedExports(clause))
				for (const el of clause.elements) out.add(el.name.text);
			continue;
		}
		const exported =
			ts.canHaveModifiers(statement) &&
			(ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		if (exported) for (const name of declaredNames(statement)) out.add(name);
	}
	return out;
}

function exportsName(
	sf: ts.SourceFile,
	name: string,
	resolve: (spec: string) => string | undefined,
	carriers: ReadonlySet<string>,
): boolean {
	const declaresLocally = sf.statements.some(
		(statement) =>
			ts.canHaveModifiers(statement) &&
			(ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
			declaredNames(statement).includes(name),
	);
	const importedFromCarrier = new Set<string>();
	for (const statement of sf.statements) {
		if (ts.isImportDeclaration(statement)) {
			const spec = moduleSpecifierText(statement.moduleSpecifier);
			const target = spec === undefined ? undefined : resolve(spec);
			const bindings = statement.importClause?.namedBindings;
			if (!target || !carriers.has(target) || !bindings || !ts.isNamedImports(bindings)) continue;
			for (const el of bindings.elements) {
				if ((el.propertyName ?? el.name).text === name && !el.propertyName)
					importedFromCarrier.add(name);
			}
			continue;
		}
		if (!ts.isExportDeclaration(statement)) continue;
		const clause = statement.exportClause;
		if (!statement.moduleSpecifier) {
			if (clause && ts.isNamedExports(clause)) {
				for (const el of clause.elements) {
					if (!el.propertyName && el.name.text === name && importedFromCarrier.has(name))
						return true;
				}
			}
			continue;
		}
		const spec = moduleSpecifierText(statement.moduleSpecifier);
		const target = spec === undefined ? undefined : resolve(spec);
		if (!target || !carriers.has(target)) continue;
		if (!clause) {
			if (!declaresLocally) return true;
			continue;
		}
		if (ts.isNamedExports(clause)) {
			for (const el of clause.elements) {
				if (!el.propertyName && el.name.text === name) return true;
			}
		}
	}
	return false;
}

function findDeclaration(
	context: CodemodContext,
	path: string,
	name: string,
	seen: Set<string>,
): string | undefined {
	if (seen.has(path)) return undefined;
	seen.add(path);
	const sf = context.parse(path);
	for (const statement of sf.statements) {
		const exported =
			ts.canHaveModifiers(statement) &&
			(ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		if (exported && declaredNames(statement).includes(name)) return path;
		if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier) {
			const clause = statement.exportClause;
			if (
				clause &&
				ts.isNamedExports(clause) &&
				clause.elements.some((el) => el.name.text === name)
			) {
				const local = clause.elements.find((el) => el.name.text === name);
				if (local?.propertyName) {
					throw new CodemodError(`${path} exports ${name} as an alias; rename the alias by hand`);
				}
				return path;
			}
		}
	}
	for (const statement of sf.statements) {
		if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier) continue;
		const spec = moduleSpecifierText(statement.moduleSpecifier);
		if (spec === undefined) continue;
		const target = context.project.resolveSpec(spec, path);
		if (target.kind !== "file") continue;
		const clause = statement.exportClause;
		if (clause && ts.isNamedExports(clause)) {
			const el = clause.elements.find((e) => e.name.text === name);
			if (!el) continue;
			if (el.propertyName) {
				throw new CodemodError(
					`${path} re-exports ${name} under an alias; rename the alias by hand`,
				);
			}
			return findDeclaration(context, target.path, name, seen);
		}
		if (!clause) {
			const found = findDeclaration(context, target.path, name, seen);
			if (found) return found;
		}
	}
	return undefined;
}

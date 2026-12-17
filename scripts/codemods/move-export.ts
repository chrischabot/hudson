import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript-ast";
import {
	CodemodError,
	type CodemodFactory,
	declaredNames,
	forEachIdentifier,
	hasModifier,
	importSpecifierFor,
	isPackageSpecifier,
	isReference,
	isTypeDeclaration,
	lastImportEnd,
	moduleSpecifierText,
	referencedNames,
	requireArg,
	resolveModule,
	splitTarget,
	statementRange,
	type TextEdit,
} from "./_lib.ts";

type ImportLine = {
	readonly spec: string;
	readonly elements: Set<string>;
	defaultName?: string;
	namespaceName?: string;
	typeOnly: boolean;
};

type Binding =
	| {
			readonly kind: "import";
			readonly spec: string;
			readonly element: string;
			readonly style: "named" | "default" | "namespace";
			readonly typeOnly: boolean;
	  }
	| { readonly kind: "local"; readonly statement: ts.Statement; readonly isType: boolean };

class ImportSet {
	readonly lines = new Map<string, ImportLine>();

	add(
		spec: string,
		element: string,
		style: "named" | "default" | "namespace",
		typeOnly: boolean,
	): void {
		const key = style === "named" ? `${spec}\0named\0${typeOnly}` : `${spec}\0${style}\0${element}`;
		const line = this.lines.get(key) ?? { spec, elements: new Set<string>(), typeOnly };
		if (style === "named") line.elements.add(element);
		else if (style === "default") line.defaultName = element;
		else line.namespaceName = element;
		this.lines.set(key, line);
	}

	render(): string {
		const out: string[] = [];
		for (const line of this.lines.values()) {
			const prefix = line.typeOnly ? "import type" : "import";
			if (line.namespaceName) out.push(`${prefix} * as ${line.namespaceName} from "${line.spec}";`);
			else if (line.defaultName) out.push(`${prefix} ${line.defaultName} from "${line.spec}";`);
			else out.push(`${prefix} { ${[...line.elements].join(", ")} } from "${line.spec}";`);
		}
		return out.join("\n");
	}
}

export const createCodemod: CodemodFactory = (context) => {
	const { module, names } = splitTarget(requireArg(context, "from"));
	const source = resolveModule(context, module);
	const toArg = requireArg(context, "to");
	const destination =
		context.project.resolveFile(resolve(context.root, toArg)) ?? resolve(context.root, toArg);
	if (!destination.endsWith(".ts")) throw new CodemodError("--to must name a .ts module");
	if (destination === source) throw new CodemodError("--from and --to are the same module");
	const destinationExists = existsSync(destination);
	const exportDeps = context.flags.has("export-deps");
	const sfA = context.parse(source);

	const moved: ts.Statement[] = [];
	for (const name of names) {
		const statements = sfA.statements.filter((statement) =>
			declaredNames(statement).includes(name),
		);
		if (statements.length === 0)
			throw new CodemodError(`${module} has no top-level declaration ${name}`);
		for (const statement of statements) {
			const extra = declaredNames(statement).filter((declared) => !names.includes(declared));
			if (extra.length > 0) {
				throw new CodemodError(
					`${name} shares its declaration with ${extra.join(", ")}; move them together`,
				);
			}
			if (!moved.includes(statement)) moved.push(statement);
		}
	}
	moved.sort((a, b) => a.pos - b.pos);
	const movedNames = new Set(moved.flatMap((statement) => declaredNames(statement)));
	const typeNames = new Set(
		moved.filter((statement) => isTypeDeclaration(statement)).flatMap((s) => declaredNames(s)),
	);

	const bindings = new Map<string, Binding>();
	for (const statement of sfA.statements) {
		if (ts.isImportDeclaration(statement)) {
			const spec = moduleSpecifierText(statement.moduleSpecifier);
			const clause = statement.importClause;
			if (spec === undefined || !clause) continue;
			const typeOnly = clause.isTypeOnly;
			if (clause.name) {
				bindings.set(clause.name.text, {
					kind: "import",
					spec,
					element: clause.name.text,
					style: "default",
					typeOnly,
				});
			}
			const named = clause.namedBindings;
			if (named && ts.isNamespaceImport(named)) {
				bindings.set(named.name.text, {
					kind: "import",
					spec,
					element: named.name.text,
					style: "namespace",
					typeOnly,
				});
			} else if (named) {
				for (const el of named.elements) {
					bindings.set(el.name.text, {
						kind: "import",
						spec,
						element: el.getText(sfA),
						style: "named",
						typeOnly,
					});
				}
			}
			continue;
		}
		for (const name of declaredNames(statement)) {
			if (!movedNames.has(name))
				bindings.set(name, { kind: "local", statement, isType: isTypeDeclaration(statement) });
		}
	}

	const destinationImports = new ImportSet();
	const unexportedDeps: string[] = [];
	const depsToExport = new Set<ts.Statement>();
	const sourceSpecFromDestination = importSpecifierFor(context.project, destination, source, false);
	let destinationNeedsSource = false;
	const respecify = (spec: string): string | undefined => {
		if (isPackageSpecifier(spec)) return spec;
		const target = context.project.resolveSpec(spec, source);
		if (target.kind !== "file") {
			const rel = relative(resolve(destination, ".."), resolve(source, "..", spec))
				.split("\\")
				.join("/");
			return rel.startsWith(".") ? rel : `./${rel}`;
		}
		if (target.path === destination) return undefined;
		return importSpecifierFor(context.project, destination, target.path, false);
	};
	for (const name of referencedNames(moved)) {
		if (movedNames.has(name)) continue;
		const binding = bindings.get(name);
		if (!binding) continue;
		if (binding.kind === "import") {
			const spec = respecify(binding.spec);
			if (spec !== undefined)
				destinationImports.add(spec, binding.element, binding.style, binding.typeOnly);
			continue;
		}
		if (!hasModifier(binding.statement, ts.SyntaxKind.ExportKeyword)) {
			if (!exportDeps) {
				unexportedDeps.push(name);
				continue;
			}
			depsToExport.add(binding.statement);
		}
		destinationNeedsSource = true;
		destinationImports.add(
			sourceSpecFromDestination,
			binding.isType ? `type ${name}` : name,
			"named",
			false,
		);
	}
	if (unexportedDeps.length > 0) {
		throw new CodemodError(
			`moved code uses non-exported ${unexportedDeps.join(", ")}; move them too (--from ${module}:${[...names, ...unexportedDeps].join(",")}) or pass --export-deps`,
		);
	}

	const movedRanges = moved.map((statement) => statementRange(sfA, statement));
	const insideMoved = (pos: number): boolean =>
		movedRanges.some((r) => pos >= r.start && pos < r.end);
	const stillUsedInSource = new Set<string>();
	forEachIdentifier(sfA, (id) => {
		if (movedNames.has(id.text) && isReference(id) && !insideMoved(id.getStart(sfA)))
			stillUsedInSource.add(id.text);
	});
	const destinationSpecFromSource = importSpecifierFor(context.project, source, destination, false);
	if (destinationNeedsSource && stillUsedInSource.size > 0) {
		context.warn(
			`${relative(context.root, source)} and ${relative(context.root, destination)} would import each other (biome noImportCycles); move the shared dependencies as well`,
		);
	}

	const movedText = moved
		.map((statement, index) => {
			const range = movedRanges[index] as TextEdit;
			let text = sfA.text.slice(range.start, range.end).replace(/\s+$/u, "");
			const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
			if (!exported && declaredNames(statement).some((name) => stillUsedInSource.has(name))) {
				const start = statement.getStart(sfA) - range.start;
				text = `${text.slice(0, start)}export ${text.slice(start)}`;
			}
			return text;
		})
		.join("\n\n");

	const resolvesTo = (sf: ts.SourceFile, spec: string | undefined, target: string): boolean => {
		if (spec === undefined) return false;
		const resolved = context.project.resolveSpec(spec, sf.fileName);
		return resolved.kind === "file" && resolved.path === target;
	};
	const specFor = (from: string, original: string): string =>
		importSpecifierFor(context.project, from, destination, isPackageSpecifier(original));

	const rewriteConsumer = (sf: ts.SourceFile, edits: TextEdit[], isDestination: boolean): void => {
		const additions: string[] = [];
		let hasStarFromDestination = false;
		for (const statement of sf.statements) {
			if (
				ts.isExportDeclaration(statement) &&
				!statement.exportClause &&
				resolvesTo(sf, moduleSpecifierText(statement.moduleSpecifier), destination)
			) {
				hasStarFromDestination = true;
			}
		}
		for (const statement of sf.statements) {
			const spec =
				ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)
					? moduleSpecifierText(statement.moduleSpecifier)
					: undefined;
			if (spec === undefined || !resolvesTo(sf, spec, source)) continue;
			if (ts.isImportDeclaration(statement)) {
				const clause = statement.importClause;
				const named = clause?.namedBindings;
				if (named && ts.isNamespaceImport(named)) {
					context.warn(
						`${relative(context.root, sf.fileName)}: namespace import of ${module}; update member accesses by hand`,
					);
					continue;
				}
				if (!named || !ts.isNamedImports(named)) continue;
				const hit = named.elements.filter((el) =>
					movedNames.has((el.propertyName ?? el.name).text),
				);
				if (hit.length === 0) continue;
				const kept = named.elements.filter((el) => !hit.includes(el));
				if (kept.length === 0 && !clause?.name) edits.push(statementRange(sf, statement));
				else {
					const first = named.elements[0] as ts.ImportSpecifier;
					const last = named.elements[named.elements.length - 1] as ts.ImportSpecifier;
					edits.push({
						start: first.getStart(sf),
						end: last.end,
						text: kept.map((el) => el.getText(sf)).join(", "),
					});
				}
				if (!isDestination) {
					const prefix = clause?.isTypeOnly ? "import type" : "import";
					additions.push(
						`${prefix} { ${hit.map((el) => el.getText(sf)).join(", ")} } from "${specFor(sf.fileName, spec)}";`,
					);
				}
				continue;
			}
			if (!ts.isExportDeclaration(statement)) continue;
			const clause = statement.exportClause;
			if (!clause) {
				if (!hasStarFromDestination && !isDestination) {
					additions.push(
						destinationExists
							? `export { ${[...movedNames].map((name) => (typeNames.has(name) ? `type ${name}` : name)).join(", ")} } from "${specFor(sf.fileName, spec)}";`
							: `export * from "${specFor(sf.fileName, spec)}";`,
					);
					hasStarFromDestination = true;
				}
				continue;
			}
			if (!ts.isNamedExports(clause)) continue;
			const hit = clause.elements.filter((el) => movedNames.has((el.propertyName ?? el.name).text));
			if (hit.length === 0) continue;
			const kept = clause.elements.filter((el) => !hit.includes(el));
			if (kept.length === 0) edits.push(statementRange(sf, statement));
			else {
				const first = clause.elements[0] as ts.ExportSpecifier;
				const last = clause.elements[clause.elements.length - 1] as ts.ExportSpecifier;
				edits.push({
					start: first.getStart(sf),
					end: last.end,
					text: kept.map((el) => el.getText(sf)).join(", "),
				});
			}
			if (!isDestination) {
				const prefix = statement.isTypeOnly ? "export type" : "export";
				additions.push(
					`${prefix} { ${hit.map((el) => el.getText(sf)).join(", ")} } from "${specFor(sf.fileName, spec)}";`,
				);
			}
		}
		if (additions.length > 0) {
			const at = lastImportEnd(sf);
			edits.push({
				start: at,
				end: at,
				text: `${at === 0 ? "" : "\n"}${additions.join("\n")}${at === 0 ? "\n" : ""}`,
			});
		}
	};

	return {
		extraFiles: [destination],
		transform(sf) {
			const edits: TextEdit[] = [];
			if (sf.fileName === source) {
				edits.push(...movedRanges);
				for (const statement of depsToExport) {
					edits.push({
						start: statement.getStart(sf),
						end: statement.getStart(sf),
						text: "export ",
					});
				}
				if (stillUsedInSource.size > 0) {
					const at = lastImportEnd(sf);
					const list = [...stillUsedInSource].map((name) =>
						typeNames.has(name) ? `type ${name}` : name,
					);
					edits.push({
						start: at,
						end: at,
						text: `${at === 0 ? "" : "\n"}import { ${list.join(", ")} } from "${destinationSpecFromSource}";${at === 0 ? "\n" : ""}`,
					});
				}
				return edits;
			}
			if (sf.fileName === destination) {
				rewriteConsumer(sf, edits, true);
				const imports = destinationImports.render();
				if (!destinationExists || sf.text.trim() === "") {
					edits.push({
						start: 0,
						end: sf.text.length,
						text: `${imports}${imports ? "\n\n" : ""}${movedText}\n`,
					});
					return edits;
				}
				const at = lastImportEnd(sf);
				if (imports)
					edits.push({
						start: at,
						end: at,
						text: `${at === 0 ? "" : "\n"}${imports}${at === 0 ? "\n" : ""}`,
					});
				edits.push({
					start: sf.text.length,
					end: sf.text.length,
					text: `${sf.text.endsWith("\n") ? "" : "\n"}\n${movedText}\n`,
				});
				return edits;
			}
			rewriteConsumer(sf, edits, false);
			const visit = (node: ts.Node): void => {
				if (
					ts.isCallExpression(node) &&
					node.expression.kind === ts.SyntaxKind.ImportKeyword &&
					resolvesTo(sf, moduleSpecifierText(node.arguments[0]), source)
				) {
					context.warn(
						`${relative(context.root, sf.fileName)}: dynamic import of ${module}; check member accesses by hand`,
					);
				}
				ts.forEachChild(node, visit);
			};
			visit(sf);
			return edits;
		},
	};
};

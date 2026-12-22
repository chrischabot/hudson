import { dirname } from "node:path";

interface ProdReachableFile {
	readonly path: string;
	readonly rel: string;
	readonly imports: readonly {
		readonly spec: string;
		readonly kind: "named" | "namespace" | "side" | "file-ref";
		readonly names: readonly { readonly imported: string }[];
	}[];
	readonly localExports: ReadonlyMap<
		string,
		{ readonly line: number; readonly declaration: string }
	>;
	readonly reexportNamed: ReadonlyMap<string, { readonly spec: string; readonly imported: string }>;
	readonly reexportNamespace: ReadonlyMap<string, { readonly spec: string }>;
	readonly reexportAll: readonly string[];
	readonly memberNames: ReadonlySet<string>;
}

export interface TestOnlyExport {
	readonly file: string;
	readonly name: string;
	readonly line: number;
	readonly declaration: string;
}

export function computeTestOnlyExports(input: {
	readonly files: ReadonlyMap<string, ProdReachableFile>;
	readonly used: ReadonlyMap<string, ReadonlySet<string>>;
	readonly fullyUsed: ReadonlySet<string>;
	readonly isProductionPath: (rel: string) => boolean;
	readonly resolveSpec: (
		spec: string,
		from: string,
	) => { readonly kind: string; readonly path?: string };
	readonly allExportNames: (path: string) => ReadonlySet<string>;
}): readonly TestOnlyExport[] {
	const { files, used, fullyUsed, isProductionPath, resolveSpec, allExportNames } = input;
	const prodUsed = new Map<string, Set<string>>();
	const prodMarked = new Set<string>();
	const prodMemberOwners = new Map<string, Set<string>>();

	for (const info of files.values()) {
		if (!isProductionPath(info.rel)) continue;
		for (const name of info.memberNames) {
			let owners = prodMemberOwners.get(name);
			if (!owners) {
				owners = new Set();
				prodMemberOwners.set(name, owners);
			}
			owners.add(info.path);
		}
	}

	const markProdName = (path: string, name: string): void => {
		const key = `${path}\0${name}`;
		if (prodMarked.has(key)) return;
		prodMarked.add(key);
		const info = files.get(path);
		if (!info) return;
		let set = prodUsed.get(path);
		if (!set) {
			set = new Set();
			prodUsed.set(path, set);
		}
		if (info.localExports.has(name)) set.add(name);
		const named = info.reexportNamed.get(name);
		if (named) {
			set.add(name);
			const target = resolveSpec(named.spec, path);
			if (target.kind === "file" && target.path) markProdName(target.path, named.imported);
			return;
		}
		const ns = info.reexportNamespace.get(name);
		if (ns) {
			set.add(name);
			const target = resolveSpec(ns.spec, path);
			if (target.kind === "file" && target.path) markProdAll(target.path);
			return;
		}
		if (info.localExports.has(name) || name === "default") return;
		for (const spec of info.reexportAll) {
			const target = resolveSpec(spec, path);
			if (target.kind === "file" && target.path && allExportNames(target.path).has(name)) {
				markProdName(target.path, name);
			}
		}
	};

	const markProdAll = (path: string): void => {
		for (const name of allExportNames(path)) markProdName(path, name);
	};

	for (const info of files.values()) {
		if (!isProductionPath(info.rel) && !info.rel.startsWith("scripts/")) continue;
		for (const record of info.imports) {
			const target = resolveSpec(record.spec, info.path);
			if (target.kind !== "file" || !target.path) continue;
			if (record.kind === "namespace" || record.kind === "file-ref") markProdAll(target.path);
			else for (const name of record.names) markProdName(target.path, name.imported);
		}
	}

	const out: TestOnlyExport[] = [];
	for (const info of files.values()) {
		if (!isProductionPath(info.rel) || fullyUsed.has(info.path)) continue;
		if (dirname(info.rel).endsWith("/test")) continue;
		const usedInAll = used.get(info.path);
		const usedInProd = prodUsed.get(info.path);
		for (const [name, local] of info.localExports) {
			if (local.declaration === "type") continue;
			if (!usedInAll?.has(name)) continue;
			if (usedInProd?.has(name)) continue;
			const owners = prodMemberOwners.get(name);
			if (owners !== undefined && (owners.size > 1 || !owners.has(info.path))) continue;
			out.push({ file: info.rel, name, line: local.line, declaration: local.declaration });
		}
	}
	out.sort(
		(a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name),
	);
	return out;
}

export function formatDeadcodeReport(report: {
	readonly files: readonly string[];
	readonly exports: readonly {
		readonly file: string;
		readonly line: number;
		readonly name: string;
		readonly declaration: string;
		readonly usedInFile: boolean;
	}[];
	readonly dependencies: readonly {
		readonly workspace: string;
		readonly field: string;
		readonly name: string;
	}[];
	readonly testOnlyExports: readonly TestOnlyExport[];
	readonly stats: { readonly files: number; readonly ms: number };
}): string {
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
	if (report.testOnlyExports.length > 0) {
		lines.push(`Test-only production exports (${report.testOnlyExports.length}):`);
		for (const e of report.testOnlyExports.slice(0, 40)) {
			lines.push(`  ${e.file}:${e.line} ${e.name} [${e.declaration}]`);
		}
	}
	lines.push(
		`deadcode: ${report.files.length} files, ${report.exports.length} exports, ${report.dependencies.length} dependencies, ${report.testOnlyExports.length} test-only (${report.stats.files} source files, ${report.stats.ms}ms)`,
	);
	return lines.join("\n");
}

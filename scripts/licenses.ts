import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const lockPath = join(root, "bun.lock");
const policyRel = "scripts/license-policy.json";
const policyPath = join(root, policyRel);
const storeDir = join(root, "node_modules", ".bun");
const args = new Set(process.argv.slice(2));
const jsonOutput = args.has("--json");
const listAll = args.has("--list");

const PERMISSIVE = [
	"0BSD",
	"Apache-2.0",
	"Artistic-2.0",
	"BlueOak-1.0.0",
	"BSD-1-Clause",
	"BSD-2-Clause",
	"BSD-3-Clause",
	"BSD-3-Clause-Clear",
	"BSL-1.0",
	"CC-BY-3.0",
	"CC-BY-4.0",
	"CC0-1.0",
	"ISC",
	"MIT",
	"MIT-0",
	"MPL-2.0",
	"PSF-2.0",
	"Python-2.0",
	"Unicode-3.0",
	"Unicode-DFS-2016",
	"Unlicense",
	"WTFPL",
	"X11",
	"Zlib",
] as const;

const WEAK_COPYLEFT = [
	"CDDL-1.0",
	"CDDL-1.1",
	"EPL-1.0",
	"EPL-2.0",
	"LGPL-2.0-only",
	"LGPL-2.0-or-later",
	"LGPL-2.1-only",
	"LGPL-2.1-or-later",
	"LGPL-3.0-only",
	"LGPL-3.0-or-later",
	"MPL-1.1",
	"OFL-1.1",
] as const;

const STRONG_COPYLEFT = [
	"AGPL-1.0-only",
	"AGPL-3.0-only",
	"AGPL-3.0-or-later",
	"EUPL-1.1",
	"EUPL-1.2",
	"GPL-1.0-only",
	"GPL-2.0-only",
	"GPL-2.0-or-later",
	"GPL-3.0-only",
	"GPL-3.0-or-later",
	"OSL-3.0",
	"SSPL-1.0",
] as const;

const PERMISSIVE_SET = new Set<string>(PERMISSIVE);
const CANONICAL = new Map<string, string>(
	[...PERMISSIVE, ...WEAK_COPYLEFT, ...STRONG_COPYLEFT].map((id) => [id.toLowerCase(), id]),
);

const ALIASES: Readonly<Record<string, string>> = {
	"apache 2": "Apache-2.0",
	"apache 2.0": "Apache-2.0",
	"apache license 2.0": "Apache-2.0",
	"apache license, version 2.0": "Apache-2.0",
	"apache license version 2.0": "Apache-2.0",
	"apache-2": "Apache-2.0",
	apache2: "Apache-2.0",
	"bsd 2-clause": "BSD-2-Clause",
	"bsd 3-clause": "BSD-3-Clause",
	"bsd-2": "BSD-2-Clause",
	"bsd-3": "BSD-3-Clause",
	"bsd-new": "BSD-3-Clause",
	"new bsd": "BSD-3-Clause",
	"simplified bsd": "BSD-2-Clause",
	freebsd: "BSD-2-Clause",
	cc0: "CC0-1.0",
	"cc0 1.0": "CC0-1.0",
	"isc license": "ISC",
	"mit license": "MIT",
	"the mit license": "MIT",
	"mit/x11": "MIT",
	"mpl 2.0": "MPL-2.0",
	"mpl-2": "MPL-2.0",
	"the unlicense": "Unlicense",
	"zlib license": "Zlib",
	"gpl-1.0": "GPL-1.0-only",
	"gpl-2.0": "GPL-2.0-only",
	"gpl-2.0+": "GPL-2.0-or-later",
	"gpl-3.0": "GPL-3.0-only",
	"gpl-3.0+": "GPL-3.0-or-later",
	gplv2: "GPL-2.0-only",
	gplv3: "GPL-3.0-only",
	"agpl-3.0": "AGPL-3.0-only",
	"agpl-3.0+": "AGPL-3.0-or-later",
	"lgpl-2.0": "LGPL-2.0-only",
	"lgpl-2.0+": "LGPL-2.0-or-later",
	"lgpl-2.1": "LGPL-2.1-only",
	"lgpl-2.1+": "LGPL-2.1-or-later",
	"lgpl-3.0": "LGPL-3.0-only",
	"lgpl-3.0+": "LGPL-3.0-or-later",
};

type LicenseExpr =
	| { readonly kind: "id"; readonly id: string; readonly known: boolean }
	| { readonly kind: "with"; readonly license: LicenseExpr; readonly exception: string }
	| {
			readonly kind: "and" | "or";
			readonly left: LicenseExpr;
			readonly right: LicenseExpr;
	  };

type LockPackageInfo = {
	readonly dependencies?: Readonly<Record<string, string>>;
	readonly optionalDependencies?: Readonly<Record<string, string>>;
	readonly peerDependencies?: Readonly<Record<string, string>>;
	readonly os?: string | readonly string[];
	readonly cpu?: string | readonly string[];
	readonly libc?: string | readonly string[];
};

type LockFile = {
	readonly workspaces: Readonly<
		Record<
			string,
			{
				readonly name?: string;
				readonly dependencies?: Readonly<Record<string, string>>;
				readonly devDependencies?: Readonly<Record<string, string>>;
				readonly optionalDependencies?: Readonly<Record<string, string>>;
				readonly peerDependencies?: Readonly<Record<string, string>>;
			}
		>
	>;
	readonly packages: Readonly<Record<string, readonly unknown[]>>;
};

type PolicyException = {
	readonly license: string | null;
	readonly reason: string;
};

type Verdict = "permissive" | "exception" | "violation" | "not-installed";

type PackageReport = {
	readonly name: string;
	readonly version: string;
	readonly key: string;
	readonly license: string | null;
	readonly normalized: string | null;
	readonly verdict: Verdict;
	readonly detail: string;
};

const normalizeId = (raw: string): { id: string; known: boolean } => {
	const lower = raw.toLowerCase();
	const alias = ALIASES[lower];
	if (alias !== undefined) return { id: alias, known: true };
	const canonical = CANONICAL.get(lower);
	if (canonical !== undefined) return { id: canonical, known: true };
	if (lower.endsWith("+")) {
		const base = CANONICAL.get(lower.slice(0, -1));
		if (base !== undefined) return { id: `${base}-or-later`, known: false };
	}
	return { id: raw, known: false };
};

const tokenize = (expression: string): string[] =>
	expression.replace(/\(/gu, " ( ").replace(/\)/gu, " ) ").split(/\s+/u).filter(Boolean);

const parseExpression = (expression: string): LicenseExpr => {
	const whole = ALIASES[expression.trim().toLowerCase()];
	if (whole !== undefined) return { kind: "id", id: whole, known: true };
	const tokens = tokenize(expression);
	let pos = 0;
	const peek = (): string | undefined => tokens[pos];
	const keyword = (token: string | undefined, word: string): boolean =>
		token !== undefined && token.toUpperCase() === word;
	const parseAtom = (): LicenseExpr => {
		const token = tokens[pos];
		if (token === undefined) throw new Error(`unexpected end of "${expression}"`);
		pos += 1;
		if (token === "(") {
			const inner = parseOr();
			if (tokens[pos] !== ")") throw new Error(`unbalanced parentheses in "${expression}"`);
			pos += 1;
			return inner;
		}
		if (token === ")" || ["AND", "OR", "WITH"].includes(token.toUpperCase())) {
			throw new Error(`unexpected "${token}" in "${expression}"`);
		}
		const words = [token];
		while (
			peek() !== undefined &&
			peek() !== "(" &&
			peek() !== ")" &&
			!["AND", "OR", "WITH"].includes((peek() ?? "").toUpperCase())
		) {
			words.push(tokens[pos] ?? "");
			pos += 1;
		}
		const { id, known } = normalizeId(words.join(" "));
		return { kind: "id", id, known };
	};
	const parseWith = (): LicenseExpr => {
		const license = parseAtom();
		if (keyword(peek(), "WITH")) {
			pos += 1;
			const exception = tokens[pos];
			if (exception === undefined) throw new Error(`missing exception in "${expression}"`);
			pos += 1;
			return { kind: "with", license, exception };
		}
		return license;
	};
	const parseAnd = (): LicenseExpr => {
		let left = parseWith();
		while (keyword(peek(), "AND")) {
			pos += 1;
			left = { kind: "and", left, right: parseWith() };
		}
		return left;
	};
	const parseOr = (): LicenseExpr => {
		let left = parseAnd();
		while (keyword(peek(), "OR")) {
			pos += 1;
			left = { kind: "or", left, right: parseAnd() };
		}
		return left;
	};
	const result = parseOr();
	if (pos !== tokens.length) throw new Error(`trailing "${tokens[pos]}" in "${expression}"`);
	return result;
};

const render = (expr: LicenseExpr, parent?: "and" | "or"): string => {
	if (expr.kind === "id") return expr.id;
	if (expr.kind === "with") return `${render(expr.license)} WITH ${expr.exception}`;
	const text = `${render(expr.left, expr.kind)} ${expr.kind.toUpperCase()} ${render(expr.right, expr.kind)}`;
	return parent !== undefined && parent !== expr.kind ? `(${text})` : text;
};

const classify = (id: string): string => {
	if (PERMISSIVE_SET.has(id)) return "permissive";
	if ((WEAK_COPYLEFT as readonly string[]).includes(id)) return "weak copyleft";
	if ((STRONG_COPYLEFT as readonly string[]).includes(id)) return "strong copyleft";
	return "unknown";
};

const evaluate = (expr: LicenseExpr): { pass: boolean; offending: string[] } => {
	if (expr.kind === "id") {
		return PERMISSIVE_SET.has(expr.id)
			? { pass: true, offending: [] }
			: { pass: false, offending: [`${expr.id} (${classify(expr.id)})`] };
	}
	if (expr.kind === "with") return evaluate(expr.license);
	const left = evaluate(expr.left);
	const right = evaluate(expr.right);
	if (expr.kind === "or") {
		return left.pass || right.pass
			? { pass: true, offending: [] }
			: { pass: false, offending: [...left.offending, ...right.offending] };
	}
	return { pass: left.pass && right.pass, offending: [...left.offending, ...right.offending] };
};

const declaredLicense = (pkg: Record<string, unknown>): string | null => {
	const license = pkg.license;
	if (typeof license === "string" && license.trim().length > 0) return license.trim();
	if (license !== null && typeof license === "object") {
		const type = (license as { readonly type?: unknown }).type;
		if (typeof type === "string" && type.trim().length > 0) return type.trim();
	}
	const licenses = pkg.licenses;
	if (Array.isArray(licenses)) {
		const types = licenses
			.map((entry: unknown) =>
				typeof entry === "string"
					? entry
					: entry !== null && typeof entry === "object"
						? (entry as { readonly type?: unknown }).type
						: undefined,
			)
			.filter((type): type is string => typeof type === "string" && type.trim().length > 0);
		if (types.length === 1) return types[0] ?? null;
		if (types.length > 1) return `(${types.join(" OR ")})`;
	}
	return null;
};

const splitKey = (key: string): string[] => {
	const parts = key.split("/");
	const out: string[] = [];
	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i] ?? "";
		if (part.startsWith("@") && i + 1 < parts.length) {
			out.push(`${part}/${parts[i + 1]}`);
			i += 1;
		} else {
			out.push(part);
		}
	}
	return out;
};

const splitIdent = (ident: string): { name: string; version: string } => {
	const at = ident.indexOf("@", 1);
	return at < 0
		? { name: ident, version: "" }
		: { name: ident.slice(0, at), version: ident.slice(at + 1) };
};

const loadPolicy = (): { exceptions: Map<string, PolicyException>; errors: string[] } => {
	const exceptions = new Map<string, PolicyException>();
	if (!existsSync(policyPath)) return { exceptions, errors: [] };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(policyPath, "utf8"));
	} catch (cause) {
		return { exceptions, errors: [`${policyRel}: invalid JSON (${String(cause)})`] };
	}
	const table = (raw as { readonly exceptions?: unknown }).exceptions;
	if (table === null || typeof table !== "object" || Array.isArray(table)) {
		return { exceptions, errors: [`${policyRel}: expected {"exceptions": {"<package>": {...}}}`] };
	}
	const errors: string[] = [];
	for (const [name, value] of Object.entries(table as Record<string, unknown>)) {
		const entry = value as Partial<Record<keyof PolicyException, unknown>>;
		if (entry === null || typeof entry !== "object") {
			errors.push(`${policyRel}: exceptions["${name}"] must be an object`);
			continue;
		}
		if (entry.license !== null && typeof entry.license !== "string") {
			errors.push(
				`${policyRel}: exceptions["${name}"].license must be the declared licence string, or null when the package declares none`,
			);
			continue;
		}
		if (typeof entry.reason !== "string" || entry.reason.trim().length < 20) {
			errors.push(
				`${policyRel}: exceptions["${name}"].reason must explain why the licence is acceptable`,
			);
			continue;
		}
		exceptions.set(name, { license: entry.license, reason: entry.reason });
	}
	return { exceptions, errors };
};

const storeIndex = (): Map<string, string> => {
	const index = new Map<string, string>();
	if (!existsSync(storeDir)) return index;
	for (const entry of readdirSync(storeDir).sort()) {
		const at = entry.indexOf("@", 1);
		if (at < 0) continue;
		const name = entry.slice(0, at).replace("+", "/");
		const version = entry.slice(at + 1).replace(/\+[0-9a-f]{16}$/u, "");
		const key = `${name}@${version}`;
		if (!index.has(key)) index.set(key, join(storeDir, entry, "node_modules", name));
	}
	return index;
};

const readPackageJson = (dir: string): Record<string, unknown> | undefined => {
	const file = join(dir, "package.json");
	if (!existsSync(file)) return undefined;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch {
		return undefined;
	}
};

const locateInstall = (
	index: ReadonlyMap<string, string>,
	key: string,
	name: string,
	version: string,
): Record<string, unknown> | undefined => {
	const candidates = [
		index.get(`${name}@${version}`),
		join(
			root,
			"node_modules",
			...splitKey(key).flatMap((segment, i) => (i === 0 ? [segment] : ["node_modules", segment])),
		),
		join(root, "node_modules", name),
	];
	for (const dir of candidates) {
		if (dir === undefined) continue;
		const pkg = readPackageJson(dir);
		if (pkg !== undefined && pkg.name === name && (version === "" || pkg.version === version)) {
			return pkg;
		}
	}
	return undefined;
};

if (!existsSync(lockPath)) {
	console.error("licenses: bun.lock not found; run bun install first.");
	process.exit(1);
}

const lock = Bun.JSONC.parse(readFileSync(lockPath, "utf8")) as LockFile;
const { exceptions, errors } = loadPolicy();
const index = storeIndex();

const resolveKey = (parentKey: string, dep: string): string | undefined => {
	const segments = parentKey === "" ? [] : splitKey(parentKey);
	for (let i = segments.length; i >= 0; i -= 1) {
		const candidate = [...segments.slice(0, i), dep].join("/");
		if (lock.packages[candidate] !== undefined) return candidate;
	}
	return undefined;
};

const optionalByKey = new Map<string, boolean>();
const queue: string[] = [];
const enqueue = (key: string, optional: boolean): void => {
	const previous = optionalByKey.get(key);
	if (previous === undefined) {
		optionalByKey.set(key, optional);
		queue.push(key);
	} else if (previous && !optional) {
		optionalByKey.set(key, false);
	}
};

for (const workspace of Object.values(lock.workspaces)) {
	const parent = workspace.name ?? "";
	for (const [field, optional] of [
		["dependencies", false],
		["devDependencies", false],
		["optionalDependencies", true],
		["peerDependencies", true],
	] as const) {
		for (const dep of Object.keys(workspace[field] ?? {})) {
			const key = resolveKey(parent, dep);
			if (key !== undefined) enqueue(key, optional);
			else if (!optional)
				errors.push(
					`bun.lock: workspace "${parent}" depends on "${dep}" but the lockfile has no entry for it`,
				);
		}
	}
}

const reports: PackageReport[] = [];
const seenExceptionNames = new Set<string>();
const usedExceptions = new Set<string>();

while (queue.length > 0) {
	const key = queue.shift() ?? "";
	const entry = lock.packages[key] ?? [];
	const ident = typeof entry[0] === "string" ? entry[0] : key;
	if (ident.includes("@workspace:")) continue;
	const info = (entry.find((item, i) => i > 0 && item !== null && typeof item === "object") ??
		{}) as LockPackageInfo;
	for (const [field, optional] of [
		["dependencies", false],
		["optionalDependencies", true],
		["peerDependencies", true],
	] as const) {
		for (const dep of Object.keys(info[field] ?? {})) {
			const child = resolveKey(key, dep);
			if (child !== undefined) enqueue(child, optional || (optionalByKey.get(key) ?? false));
		}
	}
	const { name, version } = splitIdent(ident);
	seenExceptionNames.add(name);
	const pkg = locateInstall(index, key, name, version);
	if (pkg === undefined) {
		const platformBound =
			info.os !== undefined || info.cpu !== undefined || info.libc !== undefined;
		if (platformBound || optionalByKey.get(key) === true) {
			reports.push({
				name,
				version,
				key,
				license: null,
				normalized: null,
				verdict: "not-installed",
				detail: platformBound
					? "platform-specific, not installed on this machine"
					: "optional, not installed",
			});
		} else {
			errors.push(
				`${name}@${version}: in bun.lock but not installed; run bun install --frozen-lockfile`,
			);
		}
		continue;
	}
	const declared = declaredLicense(pkg);
	const exception = exceptions.get(name);
	let normalized: string | null = null;
	let verdict: Verdict;
	let detail: string;
	if (declared === null) {
		verdict = "violation";
		detail = "declares no licence";
	} else if (/^see licen[cs]e in\b/iu.test(declared)) {
		verdict = "violation";
		detail = `licence is "${declared}", not an SPDX expression (unknown)`;
	} else {
		try {
			const expr = parseExpression(declared);
			normalized = render(expr);
			const result = evaluate(expr);
			verdict = result.pass ? "permissive" : "violation";
			detail = result.pass
				? normalized
				: expr.kind === "id"
					? result.offending.join(", ")
					: `${normalized}: ${result.offending.join(", ")}`;
		} catch (cause) {
			verdict = "violation";
			detail = `unparseable licence "${declared}" (${cause instanceof Error ? cause.message : String(cause)})`;
		}
	}
	if (verdict === "violation" && exception !== undefined) {
		if (exception.license === declared) {
			verdict = "exception";
			detail = `${detail}; reason in ${policyRel}`;
			usedExceptions.add(name);
		} else {
			detail = `${detail}; ${policyRel} accepts "${exception.license ?? "no licence"}" for ${name}, but it now declares "${declared ?? "no licence"}"; review the new licence`;
			usedExceptions.add(name);
		}
	}
	reports.push({ name, version, key, license: declared, normalized, verdict, detail });
}

for (const name of exceptions.keys()) {
	if (!seenExceptionNames.has(name)) {
		errors.push(
			`${policyRel}: exception for ${name} matches no package reachable from the workspaces; remove it`,
		);
		continue;
	}
	const installed = reports.filter(
		(report) => report.name === name && report.verdict !== "not-installed",
	);
	if (installed.length > 0 && !usedExceptions.has(name)) {
		errors.push(
			`${policyRel}: exception for ${name} is no longer needed (${installed.map((report) => `${report.version} is ${report.normalized}`).join(", ")}); remove it`,
		);
	}
}

reports.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const violations = reports.filter((report) => report.verdict === "violation");
const accepted = reports.filter((report) => report.verdict === "exception");
const notInstalled = reports.filter((report) => report.verdict === "not-installed");
const checked = reports.filter((report) => report.verdict !== "not-installed");

if (jsonOutput) {
	console.log(
		JSON.stringify(
			{
				checked: checked.length,
				violations,
				accepted,
				notInstalled,
				errors,
				packages: listAll ? reports : undefined,
			},
			null,
			2,
		),
	);
} else {
	if (listAll) {
		for (const report of reports) {
			console.log(
				`${report.name}@${report.version}\t${report.verdict}\t${report.normalized ?? report.license ?? "-"}`,
			);
		}
	}
	for (const report of accepted) {
		console.log(
			`licenses: accepted by exception ${report.name}@${report.version}: ${report.detail}`,
		);
	}
	for (const error of errors) console.error(`licenses: ${error}`);
	for (const report of violations) {
		console.error(`licenses: ${report.name}@${report.version}: ${report.detail}`);
	}
	if (violations.length > 0) {
		console.error(
			[
				`licenses: ${violations.length} package(s) outside the licence policy.`,
				"licenses: replace the dependency, or, after legal review, record it in",
				`licenses: ${policyRel} as "exceptions": {"<package>": {"license": "<declared licence>", "reason": "<why it is acceptable>"}}`,
			].join("\n"),
		);
	}
	if (violations.length === 0 && errors.length === 0) {
		console.log(
			`licenses: ${checked.length} installed packages checked, ${checked.length - accepted.length} permissive, ${accepted.length} accepted by exception, ${notInstalled.length} platform-specific or optional packages not installed here.`,
		);
	}
}

if (violations.length > 0 || errors.length > 0) process.exit(1);

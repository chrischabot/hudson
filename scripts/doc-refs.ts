import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const allowlistRel = "scripts/doc-refs-allowlist.json";
const allowlistPath = join(root, allowlistRel);
const args = new Set(process.argv.slice(2));
const jsonOutput = args.has("--json");

const EXCLUDED_PREFIXES = ["vendor/", "node_modules/", "dist/", "out/"];
const EXCLUDED_SEGMENTS = new Set([
	"node_modules",
	"dist",
	"out",
	".cache",
	".scratch",
	".git",
	"target",
	".turbo",
	".wrangler",
]);

type RefKind = "link" | "anchor" | "path" | "line" | "script";

type Problem = {
	readonly path: string;
	readonly line: number;
	readonly kind: RefKind;
	readonly ref: string;
	readonly message: string;
	readonly targets: readonly string[];
	readonly missing: boolean;
};

type AllowEntry = {
	readonly path: string;
	readonly kind: RefKind;
	readonly ref: string;
	readonly reason: string;
};

type PackageScripts = {
	readonly dir: string;
	readonly scripts: ReadonlySet<string>;
};

const git = (gitArgs: readonly string[]): string => {
	const proc = Bun.spawnSync(["git", ...gitArgs], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) {
		throw new Error(
			`doc-refs: git ${gitArgs.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`,
		);
	}
	return new TextDecoder().decode(proc.stdout);
};

const walkReleaseFiles = (dir: string, base = ""): string[] => {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (
			EXCLUDED_SEGMENTS.has(entry) ||
			entry === ".DS_Store" ||
			entry.endsWith(".tsbuildinfo") ||
			entry.endsWith(".sqlite") ||
			entry.endsWith(".sqlite-wal") ||
			entry.endsWith(".sqlite-shm")
		)
			continue;
		const rel = base ? `${base}/${entry}` : entry;
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) out.push(...walkReleaseFiles(full, rel));
		else if (st.isFile()) out.push(rel);
	}
	return out;
};

const hasGit = existsSync(join(root, ".git"));
const listed = hasGit
	? git(["ls-files", "-z", "-c", "-o", "--exclude-standard"])
			.split("\0")
			.filter((rel) => rel.length > 0 && existsSync(join(root, rel)))
	: walkReleaseFiles(root).sort();
const knownFiles = new Set(listed);
const knownDirs = new Set<string>([""]);
for (const rel of listed) {
	let dir = posix.dirname(rel);
	while (dir !== "." && !knownDirs.has(dir)) {
		knownDirs.add(dir);
		dir = posix.dirname(dir);
	}
}
const topLevel = new Set(listed.map((rel) => rel.split("/")[0] ?? ""));

const markdownFiles = listed
	.filter(
		(rel) =>
			/\.md$/iu.test(rel) &&
			!EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix)) &&
			!rel.split("/").some((segment) => EXCLUDED_SEGMENTS.has(segment)),
	)
	.sort();

const ignoredPaths = (paths: readonly string[]): Set<string> => {
	if (paths.length === 0 || !hasGit) return new Set();
	const proc = Bun.spawnSync(["git", "check-ignore", "--no-index", "-z", "--stdin"], {
		cwd: root,
		stdin: new TextEncoder().encode(`${paths.join("\0")}\0`),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0 && proc.exitCode !== 1) {
		throw new Error(`doc-refs: git check-ignore failed: ${new TextDecoder().decode(proc.stderr)}`);
	}
	return new Set(new TextDecoder().decode(proc.stdout).split("\0").filter(Boolean));
};

const exists = (rel: string): "file" | "dir" | undefined => {
	const clean = rel.replace(/\/+$/u, "");
	if (knownFiles.has(clean)) return "file";
	if (knownDirs.has(clean)) return "dir";
	return undefined;
};

const lineCountCache = new Map<string, number>();
const lineCount = (rel: string): number => {
	const cached = lineCountCache.get(rel);
	if (cached !== undefined) return cached;
	const text = readFileSync(join(root, rel), "utf8");
	const count = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
	lineCountCache.set(rel, count);
	return count;
};

const slugify = (heading: string): string =>
	heading
		.replace(/<[^>]+>/gu, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
		.replace(/`([^`]*)`/gu, "$1")
		.replace(/(^|[^\w])_{1,2}([^_]+?)_{1,2}(?=[^\w]|$)/gu, "$1$2")
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
		.replace(/ /gu, "-");

type Fence = { readonly char: string; readonly length: number };

const fenceOpen = (line: string): Fence | undefined => {
	const match = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
	if (match === null) return undefined;
	const marker = match[1] ?? "";
	if (marker.startsWith("`") && line.slice(match[0].length).includes("`")) return undefined;
	return { char: marker[0] ?? "`", length: marker.length };
};

const fenceCloses = (line: string, fence: Fence): boolean => {
	const match = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line);
	return (
		match !== null &&
		(match[1] ?? "").startsWith(fence.char) &&
		(match[1] ?? "").length >= fence.length
	);
};

type ParsedDoc = {
	readonly prose: ReadonlyArray<{ readonly line: number; readonly text: string }>;
	readonly codeSpans: ReadonlyArray<{ readonly line: number; readonly text: string }>;
	readonly fenced: ReadonlyArray<{ readonly line: number; readonly text: string }>;
	readonly anchors: ReadonlySet<string>;
};

const parseCache = new Map<string, ParsedDoc>();

const parseDoc = (rel: string): ParsedDoc => {
	const cached = parseCache.get(rel);
	if (cached !== undefined) return cached;
	const lines = readFileSync(join(root, rel), "utf8").split(/\r?\n/u);
	const prose: Array<{ line: number; text: string }> = [];
	const codeSpans: Array<{ line: number; text: string }> = [];
	const fenced: Array<{ line: number; text: string }> = [];
	const anchors = new Set<string>();
	const slugCounts = new Map<string, number>();
	const addHeading = (text: string): void => {
		const base = slugify(text);
		const seen = slugCounts.get(base) ?? 0;
		slugCounts.set(base, seen + 1);
		anchors.add(seen === 0 ? base : `${base}-${seen}`);
	};
	let fence: Fence | undefined;
	let inFrontMatter = lines[0]?.trim() === "---";
	let previousText = "";
	lines.forEach((raw, index) => {
		const lineNo = index + 1;
		if (inFrontMatter) {
			if (index > 0 && raw.trim() === "---") inFrontMatter = false;
			return;
		}
		if (fence !== undefined) {
			if (fenceCloses(raw, fence)) fence = undefined;
			else fenced.push({ line: lineNo, text: raw });
			previousText = "";
			return;
		}
		const opened = fenceOpen(raw);
		if (opened !== undefined) {
			fence = opened;
			previousText = "";
			return;
		}
		for (const match of raw.matchAll(/<a\s[^>]*?(?:id|name)\s*=\s*["']([^"']+)["']/giu)) {
			anchors.add(match[1] ?? "");
		}
		const atx = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/u.exec(raw);
		if (atx !== null) addHeading(atx[2] ?? "");
		else if (/^ {0,3}=+\s*$/u.test(raw) && previousText.trim().length > 0) addHeading(previousText);
		else if (
			/^ {0,3}-+\s*$/u.test(raw) &&
			previousText.trim().length > 0 &&
			!/^\s*(?:[-*+]|\d+[.)])\s/u.test(previousText) &&
			!previousText.includes("|")
		) {
			addHeading(previousText);
		}
		let text = raw;
		for (const match of raw.matchAll(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/gu)) {
			codeSpans.push({ line: lineNo, text: match[2] ?? "" });
			text = text.replace(match[0], " ".repeat(match[0].length));
		}
		prose.push({ line: lineNo, text });
		previousText = raw;
	});
	const parsed = { prose, codeSpans, fenced, anchors };
	parseCache.set(rel, parsed);
	return parsed;
};

const packageScriptsCache = new Map<string, PackageScripts | undefined>();
const packageScripts = (dirRel: string): PackageScripts | undefined => {
	if (packageScriptsCache.has(dirRel)) return packageScriptsCache.get(dirRel);
	const file = join(root, dirRel, "package.json");
	let result: PackageScripts | undefined;
	if (existsSync(file)) {
		try {
			const pkg = JSON.parse(readFileSync(file, "utf8")) as {
				readonly scripts?: Record<string, string>;
			};
			result = { dir: dirRel, scripts: new Set(Object.keys(pkg.scripts ?? {})) };
		} catch {
			result = undefined;
		}
	}
	packageScriptsCache.set(dirRel, result);
	return result;
};

const workspaceScriptSets = (): PackageScripts[] =>
	listed
		.filter((rel) => rel.endsWith("/package.json") && !rel.includes("node_modules/"))
		.map((rel) => packageScripts(posix.dirname(rel)))
		.filter((entry): entry is PackageScripts => entry !== undefined);

const enclosingPackages = (docRel: string): PackageScripts[] => {
	const out: PackageScripts[] = [];
	let dir = posix.dirname(docRel);
	while (true) {
		const scripts = packageScripts(dir === "." ? "" : dir);
		if (scripts !== undefined) out.push(scripts);
		if (dir === "." || dir === "") break;
		dir = posix.dirname(dir);
	}
	return out;
};

const normalizeRel = (base: string, target: string): string | undefined => {
	const joined = target.startsWith("/") ? target.slice(1) : posix.join(base, target);
	const normal = posix.normalize(joined);
	if (normal === ".." || normal.startsWith("../")) return undefined;
	return normal === "." ? "" : normal.replace(/\/+$/u, "");
};

const LINE_ANCHOR_RE = /^L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/u;

const problems: Problem[] = [];
const report = (
	path: string,
	line: number,
	kind: RefKind,
	ref: string,
	message: string,
	targets: readonly string[] = [],
	missing = false,
): void => {
	problems.push({ path, line, kind, ref, message, targets, missing });
};

const checkLineRange = (
	doc: string,
	line: number,
	ref: string,
	target: string,
	start: number,
	end: number,
): void => {
	if (exists(target) !== "file") {
		report(
			doc,
			line,
			"line",
			ref,
			`${target} is a directory, so a line number cannot point inside it`,
			[target],
		);
		return;
	}
	const count = lineCount(target);
	if (start < 1 || end < start || end > count) {
		report(
			doc,
			line,
			"line",
			ref,
			`${target} has ${count} lines, so ${start === end ? `line ${start}` : `lines ${start}-${end}`} is outside the file`,
			[target],
		);
	}
};

const checkLink = (doc: string, line: number, rawTarget: string): void => {
	const target = rawTarget.trim();
	if (target.length === 0) return;
	if (/^[a-z][a-z0-9+.-]*:/iu.test(target) || target.startsWith("//")) return;
	let decoded: string;
	try {
		decoded = decodeURIComponent(target);
	} catch {
		decoded = target;
	}
	const hashAt = decoded.indexOf("#");
	const pathPart = (hashAt < 0 ? decoded : decoded.slice(0, hashAt)).replace(/\?.*$/u, "");
	const anchor = hashAt < 0 ? undefined : decoded.slice(hashAt + 1);
	const docDir = posix.dirname(doc) === "." ? "" : posix.dirname(doc);
	let resolved = doc;
	if (pathPart.length > 0) {
		const normal = normalizeRel(docDir, pathPart);
		if (normal === undefined) {
			report(doc, line, "link", target, "link escapes the repository root");
			return;
		}
		if (exists(normal) === undefined) {
			report(
				doc,
				line,
				"link",
				target,
				`link target ${normal || "/"} does not exist`,
				[normal],
				true,
			);
			return;
		}
		resolved = normal;
	}
	if (anchor === undefined || anchor.length === 0) return;
	const lineAnchor = LINE_ANCHOR_RE.exec(anchor);
	if (lineAnchor !== null) {
		const start = Number(lineAnchor[1]);
		const end = lineAnchor[2] === undefined ? start : Number(lineAnchor[2]);
		checkLineRange(doc, line, target, resolved, start, end);
		return;
	}
	if (/\.md$/iu.test(resolved) && exists(resolved) === "file") {
		if (
			!parseDoc(resolved).anchors.has(anchor.toLowerCase()) &&
			!parseDoc(resolved).anchors.has(anchor)
		) {
			report(doc, line, "anchor", target, `${resolved} has no heading or anchor "#${anchor}"`, [
				resolved,
			]);
		}
	}
};

const PATH_SPAN_RE =
	/^((?:\.{1,2}\/)*)([A-Za-z0-9_.-][A-Za-z0-9_.@+-]*(?:\/[A-Za-z0-9_.@+-]+)*)(\/?)(?::(\d+)(?:-(\d+))?(?::\d+)?)?(?:#L(\d+)(?:-L(\d+))?)?$/u;

const checkPathSpan = (doc: string, line: number, span: string): void => {
	const text = span.trim();
	const match = PATH_SPAN_RE.exec(text);
	if (match === null) return;
	const prefix = match[1] ?? "";
	const body = match[2] ?? "";
	const trailingSlash = match[3] ?? "";
	const startText = match[4] ?? match[6];
	const endText = match[5] ?? match[7];
	const segments = body.split("/");
	const first = segments[0] ?? "";
	const hasExtension = /\.[A-Za-z0-9]+$/u.test(body);
	const docDir = posix.dirname(doc) === "." ? "" : posix.dirname(doc);
	if (prefix.length > 0) return;
	const pathLike = segments.length > 1 || hasExtension || trailingSlash.length > 0;
	if (!pathLike) return;
	const candidates: string[] = [];
	if (topLevel.has(first)) candidates.push(body);
	if (docDir.length > 0 && exists(posix.join(docDir, first)) !== undefined && segments.length > 1) {
		candidates.push(posix.join(docDir, body));
	}
	if (candidates.length === 0) return;
	const hit = candidates.find((candidate) => exists(candidate) !== undefined);
	if (hit === undefined) {
		report(doc, line, "path", text, `${candidates[0]} does not exist`, candidates, true);
		return;
	}
	if (startText !== undefined) {
		const start = Number(startText);
		const end = endText === undefined ? start : Number(endText);
		checkLineRange(doc, line, text, hit, start, end);
	}
};

const BUN_RUN_RE =
	/\bbun\s+run\s+((?:(?:--cwd|--filter|-F|--env-file|--elide-lines|--config|-c|--preload|-r)[= ](?!-)[^\s`'";|&)]+\s+|-{1,2}[A-Za-z][\w-]*\s+)*)([^\s`'";|&)]+)/gu;

const checkBunRun = (doc: string, line: number, text: string): void => {
	for (const match of text.matchAll(BUN_RUN_RE)) {
		const options = match[1] ?? "";
		const name = (match[2] ?? "").replace(/[.,:;]+$/u, "");
		if (name.length === 0 || /^[<${[]/u.test(name)) continue;
		const ref = match[0].trim().replace(/[.,:;]+$/u, "");
		const cwdMatch = /--cwd[= ](\S+)/u.exec(options);
		const filtered = /(?:--filter|-F)[= ]\S+/u.test(options);
		const cwd = cwdMatch === null ? undefined : normalizeRel("", cwdMatch[1] ?? "");
		if (/\//u.test(name) || /\.(?:ts|tsx|js|mjs|cjs|sh)$/u.test(name)) {
			const base = cwd ?? "";
			const target = normalizeRel(base, name);
			if (target === undefined || exists(target) !== "file") {
				report(
					doc,
					line,
					"script",
					ref,
					`bun run target ${target ?? name} is not a file in the repository`,
					target === undefined ? [] : [target],
					true,
				);
			}
			continue;
		}
		let sets: PackageScripts[];
		if (cwd !== undefined) {
			const scripts = packageScripts(cwd);
			if (scripts === undefined) {
				report(
					doc,
					line,
					"script",
					ref,
					`bun run --cwd ${cwd} names a directory without a package.json`,
				);
				continue;
			}
			sets = [scripts];
		} else if (filtered) {
			sets = workspaceScriptSets();
		} else {
			sets = enclosingPackages(doc);
		}
		if (!sets.some((set) => set.scripts.has(name))) {
			const where = sets.map((set) => `${set.dir || "."}/package.json`).join(" or ");
			report(
				doc,
				line,
				"script",
				ref,
				`"${name}" is not a script in ${where || "any package.json"}`,
			);
		}
	}
};

const LINK_RE =
	/!?\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/gu;
const REF_DEF_RE = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/u;
const HTML_REF_RE = /<(?:a|img|source)\s[^>]*?(?:href|src)\s*=\s*["']([^"']+)["']/giu;

for (const doc of markdownFiles) {
	const parsed = parseDoc(doc);
	for (const { line, text } of parsed.prose) {
		for (const match of text.matchAll(LINK_RE)) {
			checkLink(doc, line, (match[1] ?? "").replace(/^<|>$/gu, ""));
		}
		const def = REF_DEF_RE.exec(text);
		if (def !== null) checkLink(doc, line, (def[1] ?? "").replace(/^<|>$/gu, ""));
		for (const match of text.matchAll(HTML_REF_RE)) checkLink(doc, line, match[1] ?? "");
	}
	for (const { line, text } of parsed.codeSpans) {
		checkPathSpan(doc, line, text);
		checkBunRun(doc, line, text);
	}
	for (const { line, text } of parsed.fenced) checkBunRun(doc, line, text);
}

type Snapshot = {
	readonly prefix: string;
	readonly scope: "all" | "outside";
	readonly reason: string;
};

const loadAllowlist = (): { entries: AllowEntry[]; snapshots: Snapshot[]; errors: string[] } => {
	if (!existsSync(allowlistPath)) return { entries: [], snapshots: [], errors: [] };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(allowlistPath, "utf8"));
	} catch (cause) {
		return {
			entries: [],
			snapshots: [],
			errors: [`${allowlistRel}: invalid JSON (${String(cause)})`],
		};
	}
	const list = (raw as { readonly entries?: unknown }).entries ?? [];
	const snapshotList = (raw as { readonly snapshots?: unknown }).snapshots ?? [];
	if (!Array.isArray(list) || !Array.isArray(snapshotList)) {
		return {
			entries: [],
			snapshots: [],
			errors: [`${allowlistRel}: expected {"snapshots": [...], "entries": [...]}`],
		};
	}
	const entries: AllowEntry[] = [];
	const snapshots: Snapshot[] = [];
	const errors: string[] = [];
	snapshotList.forEach((item: unknown, index) => {
		const entry = item as Partial<Record<keyof Snapshot, unknown>>;
		const where = `${allowlistRel} snapshots[${index}]`;
		if (
			typeof entry.prefix !== "string" ||
			typeof entry.reason !== "string" ||
			(entry.scope !== "all" && entry.scope !== "outside")
		) {
			errors.push(`${where}: needs string prefix and reason, and scope "all" or "outside"`);
			return;
		}
		if (!entry.prefix.endsWith("/") || exists(entry.prefix) !== "dir") {
			errors.push(`${where}: prefix "${entry.prefix}" must be an existing directory ending in /`);
			return;
		}
		if (entry.reason.trim().length < 40) {
			errors.push(`${where}: reason must explain which other tree the documents describe`);
			return;
		}
		snapshots.push({ prefix: entry.prefix, scope: entry.scope, reason: entry.reason });
	});
	snapshots.sort((a, b) => b.prefix.length - a.prefix.length);
	const kinds = new Set<string>(["link", "anchor", "path", "line", "script"]);
	list.forEach((item: unknown, index) => {
		const entry = item as Partial<Record<keyof AllowEntry, unknown>>;
		const where = `${allowlistRel} entries[${index}]`;
		if (
			typeof entry.path !== "string" ||
			typeof entry.kind !== "string" ||
			typeof entry.ref !== "string" ||
			typeof entry.reason !== "string"
		) {
			errors.push(`${where}: needs string path, kind, ref and reason`);
			return;
		}
		if (!kinds.has(entry.kind)) {
			errors.push(`${where}: kind must be one of ${[...kinds].join(", ")}`);
			return;
		}
		if (/[*?]/u.test(entry.path) || exists(entry.path) !== "file") {
			errors.push(`${where}: path "${entry.path}" must name one existing Markdown file`);
			return;
		}
		if (entry.reason.trim().length < 12) {
			errors.push(`${where}: reason must explain why the reference stays broken`);
			return;
		}
		entries.push({
			path: entry.path,
			kind: entry.kind as RefKind,
			ref: entry.ref,
			reason: entry.reason,
		});
	});
	return { entries, snapshots, errors };
};

const allowKey = (path: string, kind: string, ref: string): string => `${path}\0${kind}\0${ref}`;
const { entries: allowEntries, snapshots, errors: allowErrors } = loadAllowlist();
if (knownDirs.has("docs/mission-control") || knownFiles.has("scripts/mission-control.ts")) {
	try {
		const { checkMissionControl } = await import("./mission-control.ts");
		checkMissionControl();
	} catch (error) {
		allowErrors.push(error instanceof Error ? error.message : String(error));
	}
}
const allowed = new Set(allowEntries.map((entry) => allowKey(entry.path, entry.kind, entry.ref)));
const usedAllow = new Set<string>();
const ignored = ignoredPaths([
	...new Set(problems.filter((problem) => problem.missing).flatMap((problem) => problem.targets)),
]);
const snapshotSkips = new Map<string, number>();
const failures = problems.filter((problem) => {
	if (problem.missing && problem.targets.some((candidate) => ignored.has(candidate))) return false;
	const snapshot = snapshots.find((entry) => problem.path.startsWith(entry.prefix));
	if (
		snapshot !== undefined &&
		(snapshot.scope === "all" ||
			!problem.targets.some((target) => target.startsWith(snapshot.prefix)))
	) {
		snapshotSkips.set(snapshot.prefix, (snapshotSkips.get(snapshot.prefix) ?? 0) + 1);
		return false;
	}
	const key = allowKey(problem.path, problem.kind, problem.ref);
	if (!allowed.has(key)) return true;
	usedAllow.add(key);
	return false;
});
for (const snapshot of snapshots) {
	if (!markdownFiles.some((doc) => doc.startsWith(snapshot.prefix))) {
		allowErrors.push(
			`${allowlistRel}: snapshot ${snapshot.prefix} holds no Markdown files any more; remove it`,
		);
	}
}
const stale = allowEntries.filter(
	(entry) => !usedAllow.has(allowKey(entry.path, entry.kind, entry.ref)),
);

if (jsonOutput) {
	console.log(
		JSON.stringify(
			{
				documents: markdownFiles.length,
				allowlisted: usedAllow.size,
				snapshotSkips: Object.fromEntries(snapshotSkips),
				failures,
				stale: stale.map(({ path, kind, ref }) => ({ path, kind, ref })),
				errors: allowErrors,
			},
			null,
			2,
		),
	);
} else {
	for (const error of allowErrors) console.error(`doc-refs: ${error}`);
	for (const problem of failures) {
		console.error(
			`doc-refs: ${problem.path}:${problem.line} broken ${problem.kind} \`${problem.ref}\`: ${problem.message}`,
		);
	}
	for (const entry of stale) {
		console.error(
			`doc-refs: stale allowlist entry ${entry.path} ${entry.kind} \`${entry.ref}\`; the reference is fixed or gone, remove the entry from ${allowlistRel}`,
		);
	}
	if (failures.length > 0) {
		console.error(
			[
				`doc-refs: ${failures.length} broken reference(s). Point each at the file, heading, line or script that exists now, or delete it.`,
				`doc-refs: a reference that must stay as written (a protected or historical document) gets an entry in ${allowlistRel}:`,
				'doc-refs:   {"path": "<doc>", "kind": "<kind>", "ref": "<ref>", "reason": "<why it stays>"}',
			].join("\n"),
		);
	}
	if (failures.length === 0 && stale.length === 0 && allowErrors.length === 0) {
		const skipped = [...snapshotSkips].map(([prefix, count]) => `${count} in ${prefix}`);
		console.log(
			`doc-refs: ${markdownFiles.length} Markdown files checked, ${usedAllow.size} allowlisted reference(s), no broken references.${skipped.length > 0 ? ` Unchecked references into other trees from snapshot documents: ${skipped.join(", ")}.` : ""}`,
		);
	}
}

if (failures.length > 0 || stale.length > 0 || allowErrors.length > 0) process.exit(1);

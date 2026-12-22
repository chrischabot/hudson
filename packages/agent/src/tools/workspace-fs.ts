import {
	closeSync,
	type Dirent,
	fstatSync,
	lstatSync,
	readdirSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { PrivatePathError } from "@hudson/store/errors";
import { isWithinCanonicalRoot, openWorkspaceFileNoFollowFd } from "@hudson/store/fs";
import { ToolExecutionError } from "../types.ts";
import { MAX_READ_FILE_BYTES } from "./shared.ts";

export function hasBinaryNul(bytes: Uint8Array): boolean {
	const inspect = Math.min(bytes.byteLength, 8_192);
	for (let i = 0; i < inspect; i++) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

type SafeReadDescriptorResult =
	| { readonly kind: "missing" }
	| { readonly kind: "directory" }
	| { readonly kind: "file"; readonly bytes: Buffer };

type SafeOpenStreamResult =
	| { readonly kind: "missing" }
	| { readonly kind: "directory" }
	| { readonly kind: "file"; readonly fd: number; readonly size: number };

export function openRegularFileOrDirStream(
	toolName: string,
	absolutePath: string,
	displayPath: string,
	maxFileBytes: number,
	workspaceRoot?: string,
): SafeOpenStreamResult {
	const existing = lstatSync(absolutePath, { throwIfNoEntry: false });
	if (!existing) return { kind: "missing" };
	if (existing.isSymbolicLink()) {
		throw new ToolExecutionError({
			code: "invalid_arguments",
			toolName,
			message: `Refusing to read non-regular file ${displayPath}.`,
		});
	}
	if (existing.isDirectory()) return { kind: "directory" };
	if (!existing.isFile()) {
		throw new ToolExecutionError({
			code: "invalid_arguments",
			toolName,
			message: `Refusing to read non-regular file ${displayPath}.`,
		});
	}
	let openRoot = dirname(absolutePath);
	let openSegments: readonly string[] = [basename(absolutePath)];
	if (workspaceRoot !== undefined) {
		try {
			const realRoot = realpathSync(workspaceRoot);
			if (isWithinCanonicalRoot(absolutePath, realRoot) && absolutePath !== realRoot) {
				openRoot = realRoot;
				openSegments = relative(realRoot, absolutePath).split(sep).filter(Boolean);
			}
		} catch {}
	}
	let fd: number;
	try {
		fd = openWorkspaceFileNoFollowFd(openRoot, openSegments, false, { allowHardLinks: true });
	} catch (error) {
		const cause = error instanceof PrivatePathError ? error.cause : error;
		const code =
			cause instanceof Error && "code" in cause && typeof cause.code === "string"
				? cause.code
				: undefined;
		if (code === "ENOENT") return { kind: "missing" };
		if (code === "ENXIO" || code === "EOPNOTSUPP" || error instanceof PrivatePathError) {
			throw new ToolExecutionError({
				code: "invalid_arguments",
				toolName,
				message: `Refusing to read non-regular file ${displayPath}.`,
			});
		}
		throw new ToolExecutionError({
			code: "failed",
			toolName,
			message: `Unable to open ${displayPath}: ${error instanceof Error ? error.message : String(error)}`,
		});
	}

	try {
		const st = fstatSync(fd);
		if (st.isDirectory()) {
			closeSync(fd);
			return { kind: "directory" };
		}
		if (!st.isFile()) {
			closeSync(fd);
			throw new ToolExecutionError({
				code: "invalid_arguments",
				toolName,
				message: `Refusing to read non-regular file ${displayPath}.`,
			});
		}
		if (st.size > maxFileBytes) {
			closeSync(fd);
			throw new ToolExecutionError({
				code: "failed",
				toolName,
				message: `File ${displayPath} (${st.size} bytes) exceeds maximum readable size of ${maxFileBytes} bytes.`,
			});
		}
		return { kind: "file", fd, size: st.size };
	} catch (error) {
		try {
			closeSync(fd);
		} catch {}
		throw error;
	}
}

export function readRegularFileOrDir(
	toolName: string,
	absolutePath: string,
	displayPath: string,
	maxFileBytes: number,
	workspaceRoot?: string,
): SafeReadDescriptorResult {
	const opened = openRegularFileOrDirStream(
		toolName,
		absolutePath,
		displayPath,
		maxFileBytes,
		workspaceRoot,
	);
	if (opened.kind !== "file") return opened;
	const { fd, size } = opened;
	// invariant(07 §4): validate regular file type via fstat on the non-blocking descriptor and cap bytes before reading so FIFOs and multi-GB files never hang or OOM the event loop
	try {
		const chunks: Buffer[] = [];
		let totalRead = 0;
		const chunkSize = Math.min(65_536, Math.max(4_096, size > 0 ? Math.min(size, 65_536) : 65_536));
		for (;;) {
			const remaining = maxFileBytes - totalRead + 1;
			const toRead = Math.min(chunkSize, remaining);
			const chunk = Buffer.allocUnsafe(toRead);
			const n = readSync(fd, chunk, 0, toRead, null);
			if (n === 0) break;
			totalRead += n;
			if (totalRead > maxFileBytes) {
				throw new ToolExecutionError({
					code: "failed",
					toolName,
					message: `File ${displayPath} exceeds maximum readable size of ${maxFileBytes} bytes.`,
				});
			}
			chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
		}
		const bytes = chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks, totalRead);
		return { kind: "file", bytes };
	} finally {
		closeSync(fd);
	}
}

type IgnoreRule = {
	readonly glob: Bun.Glob;
	readonly directoryOnly: boolean;
	readonly ignored: boolean;
	readonly base?: string;
};

function loadIgnoreRules(directory: string, inherited: readonly IgnoreRule[]) {
	const ignore = join(directory, ".gitignore");
	const file = readRegularFileOrDir("list_files", ignore, ".gitignore", MAX_READ_FILE_BYTES);
	if (file.kind !== "file") return inherited;
	const rules = [...inherited];
	for (const line of file.bytes
		.toString("utf8")
		.replace(/^\uFEFF/u, "")
		.split(/\r?\n/u)) {
		if (!line || line.startsWith("#")) continue;
		const ignored = !line.startsWith("!");
		const body = (ignored ? line : line.slice(1)).replace(/(?<!\\) +$/u, "");
		const directoryOnly = body.endsWith("/");
		const pattern = directoryOnly ? body.slice(0, -1) : body;
		if (!pattern) continue;
		const match = pattern.replace(/^\//u, "").replace(/(?<!\\)[{}]/gu, "\\$&");
		rules.push({
			glob: new Bun.Glob(match.startsWith("!") ? `\\${match}` : match),
			directoryOnly,
			ignored,
			...(pattern.includes("/") ? { base: directory } : {}),
		});
	}
	return rules;
}

function ignoredEntry(rules: readonly IgnoreRule[], full: string, entry: Dirent<string>) {
	for (let i = rules.length - 1; i >= 0; i--) {
		const rule = rules[i];
		if (!rule || (rule.directoryOnly && !entry.isDirectory())) continue;
		const path = rule.base ? relative(rule.base, full).split(sep).join("/") : entry.name;
		if (rule.glob.match(path)) return rule.ignored;
	}
	return false;
}

export function fileSelector(root: string, pattern?: string) {
	if (!pattern) return undefined;
	const glob = new Bun.Glob(pattern);
	const byPath = pattern.includes("/");
	return (path: string) =>
		glob.match(
			byPath && path !== root ? relative(root, path).split(sep).join("/") : basename(path),
		);
}

export function collectFiles(
	targetAbs: string,
	options: {
		readonly glob?: string;
		readonly workspaceRoot?: string;
		readonly maxDepth?: number;
		readonly hidden: boolean;
		readonly limit: number;
		readonly offset?: number;
		readonly failOnError?: boolean;
	},
): {
	readonly files: readonly string[];
	readonly totalMatched: number;
	readonly skipped: number;
	readonly unreadable: number;
} {
	const files: string[] = [];
	let totalMatched = 0;
	let skipped = 0;
	let unreadable = 0;
	const selected = fileSelector(targetAbs, options.glob);
	const st = lstatSync(targetAbs);
	if (st.isSymbolicLink()) {
		return { files: [], totalMatched: 0, skipped: 1, unreadable: 0 };
	}
	if (st.isFile()) {
		const matched = !selected || selected(targetAbs);
		return {
			files: !matched || options.offset ? [] : [targetAbs],
			totalMatched: matched ? 1 : 0,
			skipped: 0,
			unreadable: 0,
		};
	}
	let parentRules: readonly IgnoreRule[] = [];
	const root = options.workspaceRoot;
	if (!options.hidden && root && targetAbs.startsWith(root.endsWith(sep) ? root : root + sep)) {
		let parent = root;
		for (const child of relative(root, targetAbs).split(sep)) {
			if (lstatSync(join(parent, ".gitignore"), { throwIfNoEntry: false })?.isFile())
				parentRules = loadIgnoreRules(parent, parentRules);
			parent = join(parent, child);
		}
	}

	const walk = (dir: string, depth: number, inherited: readonly IgnoreRule[]): void => {
		if (options.maxDepth !== undefined && depth > options.maxDepth) return;
		let entries: Dirent<string>[];
		try {
			entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
				a.name.localeCompare(b.name),
			);
		} catch (error) {
			if (options.failOnError) throw error;
			unreadable++;
			return;
		}
		const rules =
			!options.hidden && entries.some((entry) => entry.name === ".gitignore" && entry.isFile())
				? loadIgnoreRules(dir, inherited)
				: inherited;
		for (const entry of entries) {
			if (!options.hidden && (entry.name.startsWith(".") || entry.name === "node_modules")) {
				skipped++;
				continue;
			}
			const full = join(dir, entry.name);
			if (ignoredEntry(rules, full, entry)) {
				skipped++;
				continue;
			}
			if (entry.isDirectory()) {
				walk(full, depth + 1, rules);
			} else if (entry.isFile()) {
				if (selected && !selected(full)) continue;
				totalMatched++;
				if (totalMatched > (options.offset ?? 0) && files.length < options.limit) {
					files.push(full);
				}
			}
		}
	};

	walk(targetAbs, 1, parentRules);
	return { files, totalMatched, skipped, unreadable };
}

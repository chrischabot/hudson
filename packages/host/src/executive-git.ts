import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExecutiveAction } from "@hudson/policy/executive-floors";
import { sha256Hex } from "@hudson/protocol/canonical";
import { containsCommitCredential } from "@hudson/telemetry/redact";

export const SAFE_GIT_ENV_BASE = {
	LC_ALL: "C",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
	GIT_NO_LAZY_FETCH: "1",
	GIT_ALLOW_PROTOCOL: "",
} as const;

export const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
	"--no-replace-objects",
	"-c",
	"protocol.file.allow=never",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.untrackedCache=false",
	"-c",
	"commit.gpgSign=false",
	"-c",
	"tag.gpgSign=false",
	"-c",
	"core.sshCommand=false",
	"-c",
	"core.askPass=",
	"-c",
	"core.pager=cat",
	"-c",
	"core.editor=false",
	"-c",
	"core.gitProxy=",
	"-c",
	"core.alternateRefsCommand=",
	"-c",
	"diff.external=",
	"-c",
	"credential.helper=",
];

const DISALLOWED_GIT_CONFIG_KEY_PATTERNS: readonly RegExp[] = [
	/^filter\..*\.(clean|smudge|process)$/su,
	/^diff\.external$/u,
	/^diff\..*\.(command|textconv)$/su,
	/^merge\..*\.driver$/su,
	/^core\.(fsmonitor|hookspath|sshcommand|askpass|editor|alternaterefscommand|gitproxy|worktree)$/u,
];

const UNSAFE_GIT_CONFIG_MESSAGE = "Repository defines disallowed executable git configuration.";
const UNSAFE_GIT_ALTERNATES_MESSAGE =
	"Repository defines disallowed external git references or alternates.";
const UNAUTHORIZED_REPO_MESSAGE = "Predecessor root is not authorized for this thread.";
const MAX_DOT_GIT_FILE_BYTES = 16 * 1024;

const isDisallowedGitConfigKey = (key: string): boolean => {
	const normalized = key.trim().toLowerCase();
	return DISALLOWED_GIT_CONFIG_KEY_PATTERNS.some((pattern) => pattern.test(normalized));
};

const isIncludePathKey = (key: string): boolean => {
	const normalized = key.trim().toLowerCase();
	return normalized === "include.path" || /^includeif\..*\.path$/su.test(normalized);
};

export const isContainedPath = (rootReal: string, candidateReal: string): boolean => {
	const rel = relative(rootReal, candidateReal);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
};

export const resolveCanonicalPath = (targetPath: string): string | null => {
	if (!targetPath || targetPath.includes("\0")) return null;
	let cur = resolve(targetPath);
	const tail: string[] = [];
	for (;;) {
		let exists = false;
		try {
			lstatSync(cur);
			exists = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
		}
		if (exists) {
			try {
				const real = realpathSync(cur);
				return tail.length === 0 ? real : join(real, ...tail.reverse());
			} catch {
				return null;
			}
		}
		const parent = dirname(cur);
		if (parent === cur) return null;
		tail.push(basename(cur));
		cur = parent;
	}
};

const gitEnv: NodeJS.ProcessEnv = {
	PATH: process.env.PATH,
	...SAFE_GIT_ENV_BASE,
};
const gitArgs = (cwd: string, args: readonly string[]) => [
	...SAFE_GIT_CONFIG_ARGS,
	"-C",
	cwd,
	...args,
];
const limit = 16 * 1024 * 1024;

interface GitConfigEntry {
	readonly key: string;
	readonly value: string | undefined;
}

const parseGitConfigNull = (buf: Buffer): readonly GitConfigEntry[] => {
	const records = buf.toString("utf8").split("\0");
	const entries: GitConfigEntry[] = [];
	for (const rec of records) {
		if (!rec) continue;
		const nl = rec.indexOf("\n");
		if (nl === -1) {
			entries.push({ key: rec, value: undefined });
		} else {
			entries.push({ key: rec.slice(0, nl), value: rec.slice(nl + 1) });
		}
	}
	return entries;
};

const runSafeGitConfigQuery = (args: readonly string[]): Buffer | null => {
	const res = spawnSync("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
		env: gitEnv,
		maxBuffer: limit,
		timeout: 5000,
	});
	if (res.error || res.status !== 0) return null;
	return res.stdout ?? Buffer.alloc(0);
};

const validateConfigFileSymlink = (filePath: string, containerDirReal: string): boolean => {
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(filePath);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	try {
		if (st.isSymbolicLink()) {
			const real = realpathSync(filePath);
			if (!isContainedPath(containerDirReal, real) || real === containerDirReal) {
				return false;
			}
		}
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
};

const resolveIncludeTarget = (
	baseDirReal: string,
	allowedContainerReal: string,
	rawValue: string | undefined,
): string | null => {
	if (
		rawValue === undefined ||
		rawValue.length === 0 ||
		rawValue.includes("\0") ||
		rawValue.startsWith("~")
	) {
		return null;
	}
	const lexical = resolve(baseDirReal, rawValue);
	if (!isContainedPath(allowedContainerReal, lexical) || lexical === allowedContainerReal) {
		return null;
	}
	const canonical = resolveCanonicalPath(lexical);
	if (
		canonical === null ||
		!isContainedPath(allowedContainerReal, canonical) ||
		canonical === allowedContainerReal
	) {
		return null;
	}
	return canonical;
};

const validateIncludedConfigFile = (
	fileReal: string,
	allowedContainerReal: string,
	visitedFiles: Set<string>,
): boolean => {
	if (visitedFiles.has(fileReal)) return true;
	if (visitedFiles.size >= 128) return false;
	visitedFiles.add(fileReal);
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(fileReal);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	let isExistingFile = false;
	try {
		if (st.isSymbolicLink()) {
			const resolved = realpathSync(fileReal);
			if (!isContainedPath(allowedContainerReal, resolved) || resolved === allowedContainerReal) {
				return false;
			}
		}
		isExistingFile = statSync(fileReal).isFile();
	} catch {
		return false;
	}
	if (!isExistingFile) return false;
	const raw = runSafeGitConfigQuery([
		"config",
		"--file",
		fileReal,
		"--no-includes",
		"--list",
		"--null",
	]);
	if (raw === null) return false;
	const entries = parseGitConfigNull(raw);
	const baseDir = dirname(fileReal);
	let hasIncludes = false;
	for (const entry of entries) {
		if (isDisallowedGitConfigKey(entry.key)) return false;
		if (isIncludePathKey(entry.key)) {
			hasIncludes = true;
			const nested = resolveIncludeTarget(baseDir, allowedContainerReal, entry.value);
			if (nested === null) return false;
			if (!validateIncludedConfigFile(nested, allowedContainerReal, visitedFiles)) {
				return false;
			}
		}
	}
	if (hasIncludes) {
		const includedRaw = runSafeGitConfigQuery([
			"config",
			"--file",
			fileReal,
			"--includes",
			"--list",
			"--null",
		]);
		if (includedRaw === null) return false;
		for (const entry of parseGitConfigNull(includedRaw)) {
			if (isDisallowedGitConfigKey(entry.key)) return false;
			if (
				isIncludePathKey(entry.key) &&
				resolveIncludeTarget(baseDir, allowedContainerReal, entry.value) === null
			) {
				return false;
			}
		}
	}
	return true;
};

type GitDirConfigResult =
	| { readonly status: "ok" }
	| { readonly status: "unsafe"; readonly message: string };

type RepoGitSafetyResult =
	| { readonly status: "ok"; readonly repoTop: string; readonly gitDir: string }
	| { readonly status: "not_git" }
	| { readonly status: "unsafe"; readonly message: string };

const readDirEntries = (dirReal: string) => {
	try {
		return readdirSync(dirReal, { withFileTypes: true });
	} catch {
		return null;
	}
};

const validateGitDirSymlinks = (
	canonicalGitDir: string,
	allowedContainers: readonly string[],
): boolean => {
	const visitedDirs = new Set<string>([canonicalGitDir]);

	const walk = (dirReal: string): boolean => {
		const entries = readDirEntries(dirReal);
		if (entries === null) {
			return false;
		}
		for (const entry of entries) {
			const fullPath = join(dirReal, entry.name);
			let isSymlink = entry.isSymbolicLink();
			let isDir = entry.isDirectory();
			if (!isSymlink && !isDir && !entry.isFile()) {
				try {
					const st = lstatSync(fullPath);
					isSymlink = st.isSymbolicLink();
					isDir = st.isDirectory();
				} catch {
					return false;
				}
			}
			if (isSymlink) {
				let targetReal: string;
				try {
					targetReal = realpathSync(fullPath);
					statSync(targetReal);
				} catch {
					return false;
				}
				if (
					!allowedContainers.some((container) => isContainedPath(container, targetReal)) ||
					allowedContainers.includes(targetReal)
				) {
					return false;
				}
				try {
					if (statSync(targetReal).isDirectory() && !visitedDirs.has(targetReal)) {
						visitedDirs.add(targetReal);
						if (!walk(targetReal)) {
							return false;
						}
					}
				} catch {
					return false;
				}
				continue;
			}
			if (isDir) {
				let subReal: string;
				try {
					subReal = realpathSync(fullPath);
				} catch {
					return false;
				}
				if (!allowedContainers.some((container) => isContainedPath(container, subReal))) {
					return false;
				}
				if (!visitedDirs.has(subReal)) {
					visitedDirs.add(subReal);
					if (!walk(subReal)) {
						return false;
					}
				}
			}
		}
		return true;
	};

	return walk(canonicalGitDir);
};

const validateGitDirAlternates = (
	canonicalGitDir: string,
	allowedContainers: readonly string[],
): boolean => {
	const httpAlternatesPath = join(canonicalGitDir, "objects", "info", "http-alternates");
	let httpExists = true;
	try {
		lstatSync(httpAlternatesPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			httpExists = false;
		} else {
			return false;
		}
	}
	if (httpExists) {
		return false;
	}

	const alternatesPath = join(canonicalGitDir, "objects", "info", "alternates");
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(alternatesPath);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_DOT_GIT_FILE_BYTES) {
		return false;
	}
	let raw: string;
	try {
		raw = readFileSync(alternatesPath, "utf8");
	} catch {
		return false;
	}
	if (raw.includes("\0") || raw.includes("\r")) {
		return false;
	}
	const objectsDir = join(canonicalGitDir, "objects");
	for (const line of raw.split("\n")) {
		if (line === "" || line.startsWith("#")) continue;
		if (line.trim().length === 0) {
			return false;
		}
		const candidate = isAbsolute(line) ? line : resolve(objectsDir, line);
		let targetReal: string;
		try {
			if (!statSync(candidate).isDirectory()) {
				return false;
			}
			targetReal = realpathSync(candidate);
		} catch {
			return false;
		}
		if (
			!allowedContainers.some((container) => isContainedPath(container, targetReal)) ||
			allowedContainers.includes(targetReal)
		) {
			return false;
		}
	}
	return true;
};

const validateGitDirConfig = (
	gitDirReal: string,
	authorizedRoots?: readonly string[],
	visitedGitDirs: Set<string> = new Set<string>(),
): GitDirConfigResult => {
	let canonicalGitDir: string;
	try {
		if (!statSync(gitDirReal).isDirectory()) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		canonicalGitDir = realpathSync(gitDirReal);
	} catch {
		return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
	}
	if (visitedGitDirs.has(canonicalGitDir)) {
		return { status: "ok" };
	}
	visitedGitDirs.add(canonicalGitDir);
	if (
		authorizedRoots &&
		!authorizedRoots.some((rootReal) => isContainedPath(rootReal, canonicalGitDir))
	) {
		return { status: "unsafe", message: UNAUTHORIZED_REPO_MESSAGE };
	}

	let commonDirReal: string | undefined;
	const commonDirFile = join(canonicalGitDir, "commondir");
	let hasCommonDir = false;
	try {
		const commonSt = lstatSync(commonDirFile);
		if (commonSt.isSymbolicLink()) {
			const linkReal = realpathSync(commonDirFile);
			const allowedContainers = authorizedRoots ?? [canonicalGitDir];
			if (!allowedContainers.some((rootReal) => isContainedPath(rootReal, linkReal))) {
				return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
			}
		}
		const targetSt = statSync(commonDirFile);
		if (!targetSt.isFile() || targetSt.size > MAX_DOT_GIT_FILE_BYTES) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		hasCommonDir = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
	}

	if (hasCommonDir) {
		const commonRel = readFileSync(commonDirFile, "utf8").trim();
		if (!commonRel || commonRel.includes("\0")) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		const commonCandidate = resolve(canonicalGitDir, commonRel);
		let resolvedCommonDir: string;
		try {
			if (!statSync(commonCandidate).isDirectory()) {
				return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
			}
			resolvedCommonDir = realpathSync(commonCandidate);
		} catch {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		if (
			authorizedRoots &&
			!authorizedRoots.some((rootReal) => isContainedPath(rootReal, resolvedCommonDir))
		) {
			return { status: "unsafe", message: UNAUTHORIZED_REPO_MESSAGE };
		}
		commonDirReal = resolvedCommonDir;
		const commonCheck = validateGitDirConfig(resolvedCommonDir, authorizedRoots, visitedGitDirs);
		if (commonCheck.status === "unsafe") {
			return commonCheck;
		}
	}

	if (
		!validateConfigFileSymlink(join(canonicalGitDir, "config"), canonicalGitDir) ||
		!validateConfigFileSymlink(join(canonicalGitDir, "config.worktree"), canonicalGitDir)
	) {
		return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
	}

	const allowedGitDirContainers = commonDirReal
		? [canonicalGitDir, commonDirReal]
		: [canonicalGitDir];
	if (
		!validateGitDirSymlinks(canonicalGitDir, allowedGitDirContainers) ||
		!validateGitDirAlternates(canonicalGitDir, allowedGitDirContainers)
	) {
		return { status: "unsafe", message: UNSAFE_GIT_ALTERNATES_MESSAGE };
	}

	const worktreeConfigPath = join(canonicalGitDir, "config.worktree");
	if (existsFileSync(worktreeConfigPath)) {
		const visitedWtIncludes = new Set<string>();
		if (!validateIncludedConfigFile(worktreeConfigPath, canonicalGitDir, visitedWtIncludes)) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
	}

	const pass1Buf = runSafeGitConfigQuery([
		"--git-dir",
		canonicalGitDir,
		"config",
		"--local",
		"--no-includes",
		"--list",
		"--null",
	]);
	if (pass1Buf === null) {
		return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
	}

	const includeBaseDirs = commonDirReal ? [canonicalGitDir, commonDirReal] : [canonicalGitDir];
	const pass1Entries = parseGitConfigNull(pass1Buf);
	let hasIncludes = false;
	const visitedIncludes = new Set<string>();

	for (const entry of pass1Entries) {
		if (isDisallowedGitConfigKey(entry.key)) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		if (isIncludePathKey(entry.key)) {
			hasIncludes = true;
			let resolvedInc: string | null = null;
			let resolvedBase: string | null = null;
			for (const baseDir of includeBaseDirs) {
				const candidate = resolveIncludeTarget(baseDir, baseDir, entry.value);
				if (candidate !== null) {
					resolvedInc = candidate;
					resolvedBase = baseDir;
					break;
				}
			}
			if (resolvedInc === null || resolvedBase === null) {
				return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
			}
			if (!validateIncludedConfigFile(resolvedInc, resolvedBase, visitedIncludes)) {
				return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
			}
		}
	}

	if (hasIncludes) {
		const pass2Buf = runSafeGitConfigQuery([
			"--git-dir",
			canonicalGitDir,
			"config",
			"--local",
			"--includes",
			"--list",
			"--null",
		]);
		if (pass2Buf === null) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		const pass2Entries = parseGitConfigNull(pass2Buf);
		for (const entry of pass2Entries) {
			if (isDisallowedGitConfigKey(entry.key)) {
				return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
			}
			if (isIncludePathKey(entry.key)) {
				const valid = includeBaseDirs.some(
					(baseDir) => resolveIncludeTarget(baseDir, baseDir, entry.value) !== null,
				);
				if (!valid) {
					return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
				}
			}
		}
	}

	return { status: "ok" };
};

const existsFileSync = (filePath: string): boolean => {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
};

export const validateRepoGitSafety = (
	targetReal: string,
	authorizedRoots?: readonly string[],
): RepoGitSafetyResult => {
	if (!targetReal || targetReal.includes("\0")) {
		return { status: "unsafe", message: UNAUTHORIZED_REPO_MESSAGE };
	}
	if (
		authorizedRoots &&
		!authorizedRoots.some((rootReal) => isContainedPath(rootReal, targetReal))
	) {
		return { status: "unsafe", message: UNAUTHORIZED_REPO_MESSAGE };
	}

	let cur = targetReal;
	let foundDotGit: string | null = null;
	let candidateTop: string | null = null;
	let leftAuthorized = false;

	for (;;) {
		if (authorizedRoots && !authorizedRoots.some((rootReal) => isContainedPath(rootReal, cur))) {
			leftAuthorized = true;
		}
		const dotGit = join(cur, ".git");
		let hasDotGit = false;
		try {
			lstatSync(dotGit);
			hasDotGit = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
			}
		}
		if (hasDotGit) {
			if (leftAuthorized) {
				return { status: "unsafe", message: UNAUTHORIZED_REPO_MESSAGE };
			}
			foundDotGit = dotGit;
			candidateTop = cur;
			break;
		}
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}

	if (!foundDotGit || !candidateTop) {
		return { status: "not_git" };
	}

	let candidateTopReal: string;
	try {
		candidateTopReal = realpathSync(candidateTop);
	} catch {
		return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
	}

	let dotGitStat: ReturnType<typeof lstatSync>;
	try {
		dotGitStat = lstatSync(foundDotGit);
	} catch {
		return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
	}

	let gitDirReal: string;
	if (dotGitStat.isSymbolicLink()) {
		try {
			gitDirReal = realpathSync(foundDotGit);
			if (!statSync(gitDirReal).isDirectory()) {
				return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
			}
		} catch {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		const allowedTargets = authorizedRoots ?? [candidateTopReal];
		if (!allowedTargets.some((rootReal) => isContainedPath(rootReal, gitDirReal))) {
			return {
				status: "unsafe",
				message: authorizedRoots ? UNAUTHORIZED_REPO_MESSAGE : UNSAFE_GIT_CONFIG_MESSAGE,
			};
		}
	} else if (dotGitStat.isDirectory()) {
		try {
			gitDirReal = realpathSync(foundDotGit);
		} catch {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		if (
			authorizedRoots &&
			!authorizedRoots.some((rootReal) => isContainedPath(rootReal, gitDirReal))
		) {
			return { status: "unsafe", message: UNAUTHORIZED_REPO_MESSAGE };
		}
	} else if (dotGitStat.isFile()) {
		if (dotGitStat.size > MAX_DOT_GIT_FILE_BYTES) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		const raw = readFileSync(foundDotGit, "utf8");
		if (raw.includes("\0")) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		const trimmed = raw.trim();
		const match = /^gitdir:\s*(.+)$/u.exec(trimmed);
		if (!match?.[1] || trimmed.includes("\n") || trimmed.includes("\r")) {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		const gitDirCandidate = resolve(candidateTopReal, match[1].trim());
		try {
			if (!statSync(gitDirCandidate).isDirectory()) {
				return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
			}
			gitDirReal = realpathSync(gitDirCandidate);
		} catch {
			return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
		}
		if (
			authorizedRoots &&
			!authorizedRoots.some((rootReal) => isContainedPath(rootReal, gitDirReal))
		) {
			return { status: "unsafe", message: UNAUTHORIZED_REPO_MESSAGE };
		}
	} else {
		return { status: "unsafe", message: UNSAFE_GIT_CONFIG_MESSAGE };
	}

	const configCheck = validateGitDirConfig(gitDirReal, authorizedRoots);
	if (configCheck.status === "unsafe") {
		return configCheck;
	}

	return { status: "ok", repoTop: candidateTopReal, gitDir: gitDirReal };
};
function git(cwd: string, args: readonly string[], input?: string, optional = false): Buffer {
	const res = spawnSync("git", gitArgs(cwd, args), {
		env: gitEnv,
		maxBuffer: limit,
		timeout: 5000,
		input,
	});
	if (optional && res.status === 1) return Buffer.alloc(0);
	if (res.error || res.status !== 0) throw new Error("Git could not verify the workspace.");
	return res.stdout;
}
async function gitRead(cwd: string, args: readonly string[], input = "") {
	const child = Bun.spawn(["git", ...gitArgs(cwd, args)], {
		env: gitEnv,
		stdin: new Blob([input]),
		stdout: "pipe",
		stderr: "ignore",
		timeout: 30000,
	});
	const chunks: Buffer[] = [];
	let size = 0;
	try {
		const reader = child.stdout.getReader();
		for (;;) {
			const { value: chunk, done } = await reader.read();
			if (done) break;
			size += chunk.byteLength;
			if (size > limit + 65536) throw new Error("Git inspection exceeded its size limit.");
			chunks.push(Buffer.from(chunk));
		}
		if ((await child.exited) !== 0) throw new Error("Git could not verify the workspace.");
		return Buffer.concat(chunks);
	} finally {
		child.kill();
	}
}
function scan(text: string) {
	if (containsCommitCredential(text))
		throw new Error("The staged tree contains credential material.");
}
const cleanBlobs = new Set<string>();
export async function scanCommitTree(cwd: string, tree: string, message: string) {
	scan(message);
	const listing = (await gitRead(cwd, ["ls-tree", "-rzl", "--full-tree", tree]))
		.toString()
		.split("\0")
		.filter(Boolean);
	const pending = new Map<string, { size: number; env: boolean }>();
	for (const line of listing) {
		const m = /^\d+ blob ([a-f0-9]{40,64}) +([0-9]+)\t([\s\S]+)$/u.exec(line);
		if (!m) throw new Error("The staged tree contains an unverifiable object.");
		const [, oid, bytes, path] = m;
		if (oid === undefined || bytes === undefined || path === undefined)
			throw new Error("The staged tree contains an unverifiable object.");
		const size = Number(bytes);
		if (size > limit) throw new Error("Commit inspection refuses blobs larger than 16 MiB.");
		scan(path);
		const env = /(?:^|\/)\.env(?:$|\.)/u.test(path);
		if (!cleanBlobs.has(`${oid}:${env}`))
			pending.set(oid, { size, env: env || !!pending.get(oid)?.env });
	}
	let batch: string[] = [],
		total = 0;
	async function flush() {
		if (!batch.length) return;
		const data = await gitRead(cwd, ["cat-file", "--batch"], `${batch.join("\n")}\n`);
		let at = 0;
		for (const oid of batch) {
			const item = pending.get(oid);
			if (!item) throw new Error("Git returned an invalid object.");
			const end = data.indexOf(10, at);
			if (
				end < at ||
				data.toString("ascii", at, end) !== `${oid} blob ${item.size}` ||
				data[end + 1 + item.size] !== 10
			)
				throw new Error("Git returned an invalid object.");
			const blob = data.subarray(end + 1, end + 1 + item.size);
			for (const encoding of ["latin1", "utf16le"] as const) {
				const text = blob.toString(encoding);
				scan(text);
				if (item.env && /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*[^\s#]/mu.test(text))
					throw new Error("The staged tree contains credential material.");
			}
			at = end + item.size + 2;
			if (cleanBlobs.size >= 8192) cleanBlobs.clear();
			cleanBlobs.add(`${oid}:${item.env}`);
		}
		if (at !== data.length) throw new Error("Git returned an invalid batch.");
		batch = [];
		total = 0;
	}
	for (const [oid, item] of pending) {
		if (total + item.size > limit || batch.length >= 256) await flush();
		batch.push(oid);
		total += item.size;
	}
	await flush();
	return tree;
}
function ownRoot(cwd: string) {
	const cwdReal = realpathSync(cwd);
	const safety = validateRepoGitSafety(cwdReal, [cwdReal]);
	if (safety.status === "unsafe") {
		throw new Error(safety.message);
	}
	if (
		safety.status !== "ok" ||
		safety.repoTop !== cwdReal ||
		cwdReal !== realpathSync(git(cwdReal, ["rev-parse", "--show-toplevel"]).toString().trim())
	) {
		throw new Error("Workspace must own the repository root.");
	}
}
function stagedHead(cwd: string) {
	return {
		branch: git(cwd, ["symbolic-ref", "HEAD"]).toString().trim(),
		tree: git(cwd, ["write-tree"]).toString().trim(),
		parent:
			git(cwd, ["rev-parse", "--verify", "-q", "HEAD"], undefined, true).toString().trim() || null,
	};
}
export async function prepareWorkspaceCommit(cwd: string, message: string) {
	ownRoot(cwd);
	await gitRead(cwd, ["add", "--all", "--", "."]);
	const { branch, tree, parent } = stagedHead(cwd);
	await scanCommitTree(cwd, tree, message);
	return { op: "git_commit", branch, tree, parent, message } as const;
}
export function executeWorkspaceGit(
	cwd: string,
	action: ExecutiveAction,
	authorize: () => void,
	scannedTree?: string,
) {
	ownRoot(cwd);
	if (action.op === "workspace_status")
		return {
			changes: git(cwd, ["status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all"])
				.toString()
				.split("\0")
				.filter(Boolean)
				.map((line) => ({ state: line.slice(0, 2), pathDigest: sha256Hex(line.slice(3)) })),
		};
	if (action.op !== "git_commit") throw new Error("Operation is unavailable on this executor.");
	const { branch, tree, parent } = stagedHead(cwd);
	if (
		branch !== action.branch ||
		tree !== action.tree ||
		parent !== action.parent ||
		!branch.startsWith("refs/heads/")
	)
		throw new Error("The approved staged tree changed.");
	if (scannedTree !== tree) throw new Error("The approved staged tree was not verified.");
	const confirmTree = () => {
		const now = stagedHead(cwd);
		if (now.branch !== branch || now.tree !== tree)
			throw new Error("The approved staged tree changed.");
		authorize();
	};
	confirmTree();
	const revision = git(
		cwd,
		["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-F", "-"],
		`${action.message}\n`,
	)
		.toString()
		.trim();
	confirmTree();
	git(cwd, ["update-ref", branch, revision, parent ?? "0".repeat(tree.length)]);
	return { revision, tree, branch };
}

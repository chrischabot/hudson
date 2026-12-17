import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { ensurePrivateDirectorySync, writeAllSync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import {
	isContainedPath,
	resolveCanonicalPath,
	SAFE_GIT_CONFIG_ARGS,
	SAFE_GIT_ENV_BASE,
	validateRepoGitSafety,
} from "../executive-git.ts";
import { collectThreadWorkspacePorts } from "../ssp/workspace.ts";
import { decodeRpParams, type RpDaemonDispatcherDeps, type RpHandlers } from "./context.ts";

const MAX_GIT_BUFFER = 32 * 1024 * 1024;
const MAX_CHECKPOINT_FILE_BYTES = 16 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export const baseGitEnv = (
	nowMs: number,
	extra?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv => {
	const epochSec = Math.floor(nowMs / 1000);
	return {
		PATH: process.env.PATH,
		...SAFE_GIT_ENV_BASE,
		GIT_AUTHOR_NAME: "Hudson Checkpoint",
		GIT_AUTHOR_EMAIL: "checkpoint@hudson.local",
		GIT_COMMITTER_NAME: "Hudson Checkpoint",
		GIT_COMMITTER_EMAIL: "checkpoint@hudson.local",
		GIT_AUTHOR_DATE: `${epochSec} +0000`,
		GIT_COMMITTER_DATE: `${epochSec} +0000`,
		...extra,
	};
};

interface GitRunResult {
	readonly status: number;
	readonly stdout: Buffer;
	readonly stderr: string;
}

export const runGit = (
	args: readonly string[],
	options: {
		readonly cwd?: string;
		readonly env: NodeJS.ProcessEnv;
		readonly input?: string | Uint8Array;
	},
): GitRunResult => {
	const res = spawnSync("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
		cwd: options.cwd,
		env: options.env,
		maxBuffer: MAX_GIT_BUFFER,
		timeout: GIT_TIMEOUT_MS,
		input: options.input,
	});
	return {
		status: res.status ?? 1,
		stdout: res.stdout ?? Buffer.alloc(0),
		stderr: (res.stderr ?? Buffer.alloc(0)).toString("utf8"),
	};
};

const shadowGitDirFor = (deps: RpDaemonDispatcherDeps, threadId: string): string => {
	const root = deps.layout ? deps.layout.home : dirname(deps.blobs.rootDir);
	const dir = join(root, "workspaces", threadId, "shadow.git");
	ensurePrivateDirectorySync(dir, { recursive: true });
	if (!existsSync(join(dir, "HEAD"))) {
		const init = runGit(["init", "--bare", dir], { env: baseGitEnv(0) });
		if (init.status !== 0) {
			throw new HostCallError({
				code: "unavailable",
				message: `Failed to initialize shadow checkpoint repository: ${init.stderr.trim()}`,
			});
		}
	}
	return dir;
};

const validateRelativeSubpaths = (paths: readonly string[] | undefined): readonly string[] => {
	if (!paths) return [];
	const normalized: string[] = [];
	for (const raw of paths) {
		if (
			raw.length === 0 ||
			raw.includes("\0") ||
			isAbsolute(raw) ||
			/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(raw)
		) {
			throw new HostCallError({
				code: "forbidden",
				message: `Workspace path escapes checkout: ${raw}`,
			});
		}
		normalized.push(raw.split("\\").join("/").replace(/^\.\//u, ""));
	}
	return normalized;
};

const verifyRestoreParentChain = (
	realCheckout: string,
	relPath: string,
	createMissingDirs: boolean,
): boolean => {
	const destPath = resolve(realCheckout, relPath);
	const relFromRoot = relative(realCheckout, destPath);
	const parts = relFromRoot.split(sep).filter((p) => p.length > 0 && p !== ".");
	const parentParts = parts.slice(0, -1);
	let cur = realCheckout;
	for (const part of parentParts) {
		cur = resolve(cur, part);
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (st === undefined) {
			if (!createMissingDirs) return false;
			mkdirSync(cur);
			continue;
		}
		if (st.isSymbolicLink()) {
			throw new HostCallError({
				code: "forbidden",
				message: `Restore path traverses symlink: ${relPath}`,
			});
		}
		if (!st.isDirectory()) {
			throw new HostCallError({
				code: "forbidden",
				message: `Restore parent path is not a directory: ${relPath}`,
			});
		}
	}
	return true;
};

const MAX_SYMLINK_HOPS = 40;
const MAX_SYMLINK_VALIDATION_STEPS = 2048;

interface PendingSymlinkEntry {
	readonly relPath: string;
	readonly destPath: string;
	readonly linkTarget: string;
}

interface PendingSymlinkIndex {
	readonly exact: ReadonlyMap<string, PendingSymlinkEntry>;
	readonly folded: ReadonlyMap<string, readonly PendingSymlinkEntry[]>;
	readonly byInode: ReadonlyMap<string, PendingSymlinkEntry>;
}

const EMPTY_PENDING_SYMLINK_INDEX: PendingSymlinkIndex = {
	exact: new Map(),
	folded: new Map(),
	byInode: new Map(),
};

const foldRelPath = (relPath: string): string => relPath.normalize("NFD").toLowerCase();

const buildPendingSymlinkIndex = (
	realCheckout: string,
	pendingSymlinksList: readonly PendingSymlinkEntry[],
): PendingSymlinkIndex => {
	const exact = new Map<string, PendingSymlinkEntry>();
	const folded = new Map<string, PendingSymlinkEntry[]>();
	const byInode = new Map<string, PendingSymlinkEntry>();
	for (const pending of pendingSymlinksList) {
		exact.set(pending.relPath, pending);
		const foldedKey = foldRelPath(pending.relPath);
		const bucket = folded.get(foldedKey);
		if (bucket) {
			bucket.push(pending);
		} else {
			folded.set(foldedKey, [pending]);
		}
		if (verifyRestoreParentChain(realCheckout, pending.relPath, false)) {
			const st = lstatSync(pending.destPath, { throwIfNoEntry: false });
			if (st !== undefined) {
				byInode.set(`${st.dev}:${st.ino}`, pending);
			}
		}
	}
	return { exact, folded, byInode };
};

const validateRestoreSymlinkTarget = (
	realCheckout: string,
	relPath: string,
	startDir: string,
	linkTarget: string,
	pendingSymlinks: PendingSymlinkIndex,
): void => {
	const reject = (): never => {
		throw new HostCallError({
			code: "forbidden",
			message: `Restore symlink target escapes workspace: ${relPath}`,
		});
	};
	let budget = MAX_SYMLINK_VALIDATION_STEPS;

	const walkTarget = (
		fromDir: string,
		target: string,
		hopsRemaining: number,
		onEnd: (state: {
			readonly cur: string;
			readonly missing: boolean;
			readonly blocked: boolean;
			readonly hopsRemaining: number;
		}) => void,
	): void => {
		if (target.length === 0 || target.includes("\0") || isAbsolute(target)) {
			reject();
		}
		const parts = target.split("/");

		const step = (
			idx: number,
			cur: string,
			missing: boolean,
			blocked: boolean,
			hops: number,
		): void => {
			if (budget <= 0) reject();
			budget -= 1;

			if (idx >= parts.length) {
				if (!isContainedPath(realCheckout, cur)) {
					reject();
				}
				onEnd({ cur, missing, blocked, hopsRemaining: hops });
				return;
			}

			const part = parts[idx];
			if (part === undefined || part === "" || part === ".") {
				step(idx + 1, cur, missing, blocked, hops);
				return;
			}
			if (part === "..") {
				if (missing || blocked) reject();
				const parent = dirname(cur);
				if (parent === cur || !isContainedPath(realCheckout, parent)) {
					reject();
				}
				step(idx + 1, parent, missing, blocked, hops);
				return;
			}

			const next = join(cur, part);
			if (!isContainedPath(realCheckout, next)) {
				reject();
			}
			if (blocked) {
				step(idx + 1, next, missing, blocked, hops);
				return;
			}

			const relNext = relative(realCheckout, next).split(sep).join("/");
			const exactMatch = relNext.length > 0 ? pendingSymlinks.exact.get(relNext) : undefined;
			const foldedMatches =
				relNext.length > 0 ? (pendingSymlinks.folded.get(foldRelPath(relNext)) ?? []) : [];

			if (exactMatch !== undefined) {
				const candidates = foldedMatches.length > 1 ? foldedMatches : [exactMatch];
				for (const candidate of candidates) {
					if (hops <= 0) reject();
					walkTarget(dirname(next), candidate.linkTarget, hops - 1, (resolved) => {
						step(idx + 1, resolved.cur, resolved.missing, resolved.blocked, resolved.hopsRemaining);
					});
				}
				return;
			}

			const st = missing ? undefined : lstatSync(next, { throwIfNoEntry: false });
			const inodeMatch =
				st !== undefined ? pendingSymlinks.byInode.get(`${st.dev}:${st.ino}`) : undefined;

			if (inodeMatch !== undefined) {
				const candidates: PendingSymlinkEntry[] = [inodeMatch];
				for (const candidate of foldedMatches) {
					if (candidate !== inodeMatch) {
						candidates.push(candidate);
					}
				}
				for (const candidate of candidates) {
					if (hops <= 0) reject();
					walkTarget(dirname(next), candidate.linkTarget, hops - 1, (resolved) => {
						step(idx + 1, resolved.cur, resolved.missing, resolved.blocked, resolved.hopsRemaining);
					});
				}
				return;
			}

			if (foldedMatches.length > 0) {
				for (const candidate of foldedMatches) {
					if (hops <= 0) reject();
					walkTarget(dirname(next), candidate.linkTarget, hops - 1, (resolved) => {
						step(idx + 1, resolved.cur, resolved.missing, resolved.blocked, resolved.hopsRemaining);
					});
				}
				if (st === undefined) {
					return;
				}
			}

			if (missing || st === undefined) {
				step(idx + 1, next, true, blocked, hops);
				return;
			}
			if (st.isSymbolicLink()) {
				if (hops <= 0) reject();
				const nestedTarget = readlinkSync(next);
				walkTarget(dirname(next), nestedTarget, hops - 1, (resolved) => {
					step(idx + 1, resolved.cur, resolved.missing, resolved.blocked, resolved.hopsRemaining);
				});
				return;
			}
			step(idx + 1, next, false, !st.isDirectory(), hops);
		};

		step(0, fromDir, false, false, hopsRemaining);
	};

	walkTarget(startDir, linkTarget, MAX_SYMLINK_HOPS, (finalState) => {
		if (!isContainedPath(realCheckout, finalState.cur)) {
			reject();
		}
	});
};

interface CollectedWorkspaceFiles {
	readonly files: readonly string[];
	readonly skipped: readonly {
		readonly path: string;
		readonly bytes: number;
		readonly reason: string;
	}[];
}

const collectWorkspaceFiles = (checkoutReal: string): CollectedWorkspaceFiles => {
	const files: string[] = [];
	const skipped: { readonly path: string; readonly bytes: number; readonly reason: string }[] = [];

	const walk = (dir: string): void => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		for (const entry of entries) {
			if (entry.name === ".git") continue;
			const full = join(dir, entry.name);
			const rel = relative(checkoutReal, full).split(sep).join("/");
			if (entry.isSymbolicLink()) {
				skipped.push({ path: rel, bytes: 0, reason: "symlink" });
				continue;
			}
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.isFile()) continue;
			const st = lstatSync(full);
			if (st.size > MAX_CHECKPOINT_FILE_BYTES) {
				skipped.push({ path: rel, bytes: st.size, reason: "exceeds_limit" });
				continue;
			}
			files.push(rel);
		}
	};

	walk(checkoutReal);
	return { files, skipped };
};

interface ShadowSnapshotResult {
	readonly commit: string;
	readonly tree: string;
	readonly skipped: readonly {
		readonly path: string;
		readonly bytes: number;
		readonly reason: string;
	}[];
}

const snapshotCheckoutTree = (
	shadowGitDir: string,
	checkoutReal: string,
	nowMs: number,
	parentCommit: string | undefined,
	message: string,
): ShadowSnapshotResult => {
	const { files, skipped } = collectWorkspaceFiles(checkoutReal);
	const tempIndex = join(shadowGitDir, `index.${sha256Hex(`${nowMs}:${message}`).slice(0, 12)}`);
	const env = baseGitEnv(nowMs, {
		GIT_DIR: shadowGitDir,
		GIT_WORK_TREE: checkoutReal,
		GIT_INDEX_FILE: tempIndex,
	});
	try {
		if (existsSync(tempIndex)) unlinkSync(tempIndex);
		let tree = EMPTY_TREE_SHA;
		if (files.length > 0) {
			const batchSize = 200;
			for (let i = 0; i < files.length; i += batchSize) {
				const slice = files.slice(i, i + batchSize);
				const addRes = runGit(["add", "--force", "--", ...slice], { cwd: checkoutReal, env });
				if (addRes.status !== 0) {
					throw new HostCallError({
						code: "unavailable",
						message: `Failed to stage checkpoint files: ${addRes.stderr.trim()}`,
					});
				}
			}
			const writeRes = runGit(["write-tree"], { cwd: checkoutReal, env });
			if (writeRes.status !== 0) {
				throw new HostCallError({
					code: "unavailable",
					message: `Failed to write checkpoint tree: ${writeRes.stderr.trim()}`,
				});
			}
			tree = writeRes.stdout.toString("utf8").trim();
		}
		const commitArgs = [
			"commit-tree",
			tree,
			...(parentCommit ? ["-p", parentCommit] : []),
			"-m",
			message,
		];
		const commitRes = runGit(commitArgs, { cwd: checkoutReal, env });
		if (commitRes.status !== 0) {
			throw new HostCallError({
				code: "unavailable",
				message: `Failed to commit shadow checkpoint: ${commitRes.stderr.trim()}`,
			});
		}
		const commit = commitRes.stdout.toString("utf8").trim();
		const updateRefRes = runGit(["update-ref", "refs/hudson/checkpoints/latest", commit], { env });
		if (updateRefRes.status !== 0) {
			throw new HostCallError({
				code: "unavailable",
				message: `Failed to update checkpoint ref: ${updateRefRes.stderr.trim()}`,
			});
		}
		return { commit, tree, skipped };
	} finally {
		if (existsSync(tempIndex)) {
			try {
				unlinkSync(tempIndex);
			} catch {}
		}
	}
};

interface CommitTreeEntry {
	readonly mode: "100644" | "100755" | "120000";
	readonly oid: string;
}

const sameTreeEntry = (a: CommitTreeEntry | undefined, b: CommitTreeEntry | undefined): boolean =>
	a === undefined && b === undefined
		? true
		: a !== undefined && b !== undefined && a.mode === b.mode && a.oid === b.oid;

const listCommitTreePaths = (
	gitDir: string,
	commitOrTree: string,
	nowMs: number,
): ReadonlyMap<string, CommitTreeEntry> => {
	const env = baseGitEnv(nowMs, { GIT_DIR: gitDir });
	const res = runGit(["ls-tree", "-rz", "--full-tree", commitOrTree], { env });
	if (res.status !== 0) {
		throw new HostCallError({
			code: "not_found",
			message: `Checkpoint object ${commitOrTree} not found`,
		});
	}
	const out = new Map<string, CommitTreeEntry>();
	for (const entry of res.stdout.toString("utf8").split("\0")) {
		if (!entry) continue;
		const match = /^(100644|100755|120000)\s+blob\s+([a-f0-9]{40,64})\t([\s\S]+)$/u.exec(entry);
		if (match?.[1] && match[2] && match[3]) {
			out.set(match[3], {
				mode: match[1] as CommitTreeEntry["mode"],
				oid: match[2],
			});
		}
	}
	return out;
};

const hasGitObject = (gitDir: string, oid: string, nowMs: number): boolean => {
	const env = baseGitEnv(nowMs, { GIT_DIR: gitDir });
	return runGit(["cat-file", "-e", `${oid}^{commit}`], { env }).status === 0;
};

const parseRemoteRepository = (
	checkoutReal: string,
	remoteUrl: string | null,
	defaultBranch: string | null,
) => {
	if (remoteUrl) {
		const httpsMatch = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/u.exec(remoteUrl);
		if (httpsMatch?.[1] && httpsMatch[2] && httpsMatch[3]) {
			const host = httpsMatch[1];
			const owner = httpsMatch[2];
			const name = httpsMatch[3];
			return {
				repositoryId: `${host}/${owner}/${name}`,
				provider: host.includes("github") ? "github" : host.includes("gitlab") ? "gitlab" : "git",
				host,
				owner,
				name,
				...(defaultBranch ? { defaultBranch } : {}),
			};
		}
		const sshMatch = /^[^@]+@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/u.exec(remoteUrl);
		if (sshMatch?.[1] && sshMatch[2] && sshMatch[3]) {
			const host = sshMatch[1];
			const owner = sshMatch[2];
			const name = sshMatch[3];
			return {
				repositoryId: `${host}/${owner}/${name}`,
				provider: host.includes("github") ? "github" : host.includes("gitlab") ? "gitlab" : "git",
				host,
				owner,
				name,
				...(defaultBranch ? { defaultBranch } : {}),
			};
		}
	}
	const name = basename(checkoutReal) || "workspace";
	return {
		repositoryId: `local/${sha256Hex(checkoutReal).slice(0, 16)}`,
		provider: "local",
		host: "local",
		name,
		...(defaultBranch ? { defaultBranch } : {}),
	};
};

const parseNameStatusZ = (
	buf: Buffer,
): readonly {
	readonly path: string;
	readonly previousPath?: string;
	readonly status: string;
}[] => {
	const tokens = buf.toString("utf8").split("\0");
	const files: {
		readonly path: string;
		readonly previousPath?: string;
		readonly status: string;
	}[] = [];
	let i = 0;
	while (i < tokens.length) {
		const code = tokens[i];
		if (!code) {
			i += 1;
			continue;
		}
		const kind = code[0];
		if ((kind === "R" || kind === "C") && i + 2 < tokens.length) {
			const prev = tokens[i + 1] ?? "";
			const next = tokens[i + 2] ?? "";
			if (next.length > 0) {
				files.push({
					path: next,
					...(prev.length > 0 ? { previousPath: prev } : {}),
					status: kind === "R" ? "renamed" : "copied",
				});
			}
			i += 3;
			continue;
		}
		const path = tokens[i + 1] ?? "";
		if (path.length > 0) {
			const status =
				kind === "A"
					? "added"
					: kind === "D"
						? "deleted"
						: kind === "M"
							? "modified"
							: kind === "T"
								? "type_changed"
								: code;
			files.push({ path, status });
		}
		i += 2;
	}
	return files;
};

export const resolveThreadCheckout = (deps: RpDaemonDispatcherDeps, threadId: string) =>
	Effect.gen(function* () {
		const row = yield* deps.store
			.read((tx) =>
				tx.get<{ readonly directory_path: string; readonly placement_state: string }>(
					"SELECT directory_path, placement_state FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
					threadId,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
		if (row === undefined || row.placement_state !== "here") {
			return yield* new HostCallError({
				code: "unknown_thread",
				message: `Thread ${threadId} is unavailable on this host`,
			});
		}
		const checkout = yield* Effect.try({
			try: () => {
				if (!existsSync(row.directory_path)) {
					throw new HostCallError({
						code: "not_found",
						message: `Workspace directory does not exist for thread ${threadId}`,
					});
				}
				return realpathSync(row.directory_path);
			},
			catch: (error) =>
				error instanceof HostCallError
					? error
					: new HostCallError({
							code: "not_found",
							message: error instanceof Error ? error.message : String(error),
						}),
		});
		return checkout;
	});

export const resolveAuthorizedThreadRoots = (
	deps: RpDaemonDispatcherDeps,
	threadId: string,
	threadCheckout: string,
) =>
	Effect.gen(function* () {
		const bindingPrefix = `workspace_binding:${threadId}:`;
		const bindingUpper = `workspace_binding:${threadId};`;
		const bindingRows = yield* deps.store
			.read((tx) =>
				tx.all<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
					bindingPrefix,
					bindingUpper,
				),
			)
			.pipe(Effect.mapError(mapStoreErr));
		const authorizedRootSet = new Set<string>([threadCheckout]);
		for (const row of bindingRows) {
			try {
				const parsed = asRecord(JSON.parse(row.value_json));
				for (const candidate of [parsed.checkout, parsed.predecessorRoot]) {
					if (
						typeof candidate === "string" &&
						candidate.length > 0 &&
						!candidate.includes("\0") &&
						existsSync(candidate)
					) {
						authorizedRootSet.add(realpathSync(candidate));
					}
				}
			} catch {}
		}
		return [...authorizedRootSet];
	});

const emptyGitInfo = () => ({
	isGit: false as const,
	remoteName: null,
	remoteUrl: null,
	branch: null,
	head: null,
	baseRef: null,
	baseSha: null,
	ahead: 0,
	behind: 0,
	files: [] as readonly {
		readonly path: string;
		readonly status: string;
		readonly previousPath?: string;
		readonly added: number | null;
		readonly removed: number | null;
	}[],
});

const inspectGitCheckout = (
	checkoutReal: string,
	nowMs: number,
	authorizedRoots?: readonly string[],
) =>
	Effect.try({
		try: () => {
			const safety = validateRepoGitSafety(checkoutReal, authorizedRoots);
			if (safety.status === "unsafe") {
				throw new HostCallError({
					code: "forbidden",
					message: safety.message,
				});
			}
			if (safety.status === "not_git") {
				return emptyGitInfo();
			}
			const env = baseGitEnv(nowMs);
			const topRes = runGit(["-C", checkoutReal, "rev-parse", "--show-toplevel"], { env });
			if (topRes.status !== 0) {
				return emptyGitInfo();
			}
			const topOut = topRes.stdout.toString("utf8").trim();
			if (!topOut || !existsSync(topOut)) {
				throw new HostCallError({
					code: "forbidden",
					message: "Workspace git repository root is not authorized for this thread.",
				});
			}
			const repoTop = realpathSync(topOut);
			if (
				repoTop !== safety.repoTop ||
				(authorizedRoots && !authorizedRoots.some((rootReal) => isContainedPath(rootReal, repoTop)))
			) {
				throw new HostCallError({
					code: "forbidden",
					message: "Workspace git repository root is not authorized for this thread.",
				});
			}
			const headRes = runGit(["-C", checkoutReal, "rev-parse", "--verify", "-q", "HEAD"], { env });
			const head = headRes.status === 0 ? headRes.stdout.toString("utf8").trim() || null : null;
			const branchRes = runGit(["-C", checkoutReal, "symbolic-ref", "--short", "-q", "HEAD"], {
				env,
			});
			const branch =
				branchRes.status === 0 ? branchRes.stdout.toString("utf8").trim() || null : null;
			const remoteList = runGit(["-C", checkoutReal, "remote"], { env });
			const remotes =
				remoteList.status === 0
					? remoteList.stdout.toString("utf8").trim().split("\n").filter(Boolean)
					: [];
			const remoteName = remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
			let remoteUrl: string | null = null;
			if (remoteName) {
				const urlRes = runGit(["-C", checkoutReal, "remote", "get-url", remoteName], { env });
				if (urlRes.status === 0) remoteUrl = urlRes.stdout.toString("utf8").trim() || null;
			}
			const upstreamRes = runGit(
				["-C", checkoutReal, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
				{ env },
			);
			const baseRef =
				upstreamRes.status === 0 ? upstreamRes.stdout.toString("utf8").trim() || null : null;
			let baseSha: string | null = null;
			let ahead = 0;
			let behind = 0;
			if (baseRef) {
				const shaRes = runGit(["-C", checkoutReal, "rev-parse", "--verify", "-q", baseRef], {
					env,
				});
				if (shaRes.status === 0) baseSha = shaRes.stdout.toString("utf8").trim() || null;
				const countsRes = runGit(
					["-C", checkoutReal, "rev-list", "--left-right", "--count", `${baseRef}...HEAD`],
					{ env },
				);
				if (countsRes.status === 0) {
					const parts = countsRes.stdout.toString("utf8").trim().split(/\s+/u);
					behind = Number.parseInt(parts[0] ?? "0", 10) || 0;
					ahead = Number.parseInt(parts[1] ?? "0", 10) || 0;
				}
			}
			const statusRes = runGit(
				["-C", checkoutReal, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
				{ env },
			);
			const files: {
				readonly path: string;
				readonly status: string;
				readonly previousPath?: string;
				readonly added: number | null;
				readonly removed: number | null;
			}[] = [];
			if (statusRes.status === 0) {
				const entries = statusRes.stdout.toString("utf8").split("\0");
				for (let i = 0; i < entries.length; i++) {
					const entry = entries[i];
					if (!entry || entry.length < 4) continue;
					const xy = entry.slice(0, 2);
					const path = entry.slice(3);
					let previousPath: string | undefined;
					if (xy.includes("R") || xy.includes("C")) {
						previousPath = entries[i + 1];
						i += 1;
					}
					const status =
						xy === "??"
							? "untracked"
							: xy.includes("A")
								? "added"
								: xy.includes("D")
									? "deleted"
									: xy.includes("R")
										? "renamed"
										: "modified";
					files.push({
						path,
						status,
						...(previousPath ? { previousPath } : {}),
						added: null,
						removed: null,
					});
				}
			}
			return {
				isGit: true as const,
				remoteName,
				remoteUrl,
				branch,
				head,
				baseRef,
				baseSha,
				ahead,
				behind,
				files,
			};
		},
		catch: (error) =>
			error instanceof HostCallError
				? error
				: new HostCallError({
						code: "unavailable",
						message: error instanceof Error ? error.message : String(error),
					}),
	});

export const makeWorkspaceRpHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => ({
	"workspace.status": ({ params, nowMs, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("workspace.status", params)) as {
				readonly bindingId: string;
				readonly conversationId: number;
			};
			const checkout = yield* resolveThreadCheckout(deps, threadId);
			const authorizedRoots = yield* resolveAuthorizedThreadRoots(deps, threadId, checkout);
			const bindingMeta = asRecord(
				yield* deps.store
					.getKv(`workspace_binding:${threadId}:${decoded.bindingId}`)
					.pipe(Effect.mapError(mapStoreErr)),
			);
			const rawCommands = yield* deps.store
				.getKv(`thread_commands:${threadId}`)
				.pipe(Effect.mapError(mapStoreErr));
			const targetCheckout =
				typeof bindingMeta.checkout === "string" && existsSync(bindingMeta.checkout)
					? realpathSync(bindingMeta.checkout)
					: checkout;
			const gitInfo = yield* inspectGitCheckout(targetCheckout, nowMs, authorizedRoots);
			const isolation =
				bindingMeta.isolation === "worktree" ||
				bindingMeta.isolation === "clone" ||
				bindingMeta.isolation === "sandbox"
					? bindingMeta.isolation
					: "shared";
			return {
				bindingId: decoded.bindingId,
				checkout: targetCheckout,
				source:
					typeof bindingMeta.predecessorRoot === "string"
						? bindingMeta.predecessorRoot
						: targetCheckout,
				isolation,
				repository: parseRemoteRepository(targetCheckout, gitInfo.remoteUrl, gitInfo.branch),
				policy: {
					isolation,
				},
				remoteName: gitInfo.remoteName,
				branch: gitInfo.branch,
				head: gitInfo.head,
				baseRef: gitInfo.baseRef,
				baseSha: gitInfo.baseSha,
				ahead: gitInfo.ahead,
				behind: gitInfo.behind,
				files: gitInfo.files,
				setup: "ready",
				ports: collectThreadWorkspacePorts(rawCommands, nowMs),
			};
		}),
	"workspace.checkpoint": ({ params, nowMs, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("workspace.checkpoint", params)) as {
				readonly requestId: string;
				readonly bindingId: string;
				readonly conversationId: number;
				readonly kind: string;
			};
			const reqKey = `workspace_checkpoint_req:${threadId}:${decoded.requestId}`;
			const existing = yield* deps.store.getKv(reqKey).pipe(Effect.mapError(mapStoreErr));
			if (existing !== undefined) {
				return asRecord(existing);
			}
			const checkout = yield* resolveThreadCheckout(deps, threadId);
			const authorizedRoots = yield* resolveAuthorizedThreadRoots(deps, threadId, checkout);
			const shadowDir = yield* Effect.try({
				try: () => shadowGitDirFor(deps, threadId),
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "unavailable",
								message: error instanceof Error ? error.message : String(error),
							}),
			});
			const historyRaw = asRecord(
				yield* deps.store
					.getKv(`workspace_checkpoints:${threadId}`)
					.pipe(Effect.mapError(mapStoreErr)),
			);
			const prevSeq = typeof historyRaw.seq === "number" ? historyRaw.seq : 0;
			const prevCommit =
				typeof historyRaw.lastCommit === "string" ? historyRaw.lastCommit : undefined;
			const gitInfo = yield* inspectGitCheckout(checkout, nowMs, authorizedRoots);
			const snapshot = yield* Effect.try({
				try: () =>
					snapshotCheckoutTree(
						shadowDir,
						checkout,
						nowMs,
						prevCommit,
						`checkpoint:${decoded.kind}:${decoded.bindingId}:${prevSeq + 1}`,
					),
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "unavailable",
								message: error instanceof Error ? error.message : String(error),
							}),
			});
			const seq = prevSeq + 1;
			const result = {
				commit: snapshot.commit,
				tree: snapshot.tree,
				seq,
				takenAt: nowMs,
				base: gitInfo.head ?? prevCommit ?? "",
				skipped: snapshot.skipped,
			};
			const existingEntries = Array.isArray(historyRaw.entries) ? historyRaw.entries : [];
			yield* deps.store
				.write((tx, txNowMs) => {
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						reqKey,
						canonicalJson(result),
						txNowMs,
					);
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						`workspace_checkpoints:${threadId}`,
						canonicalJson({
							seq,
							lastCommit: snapshot.commit,
							entries: [
								...existingEntries.slice(-99),
								{
									...result,
									bindingId: decoded.bindingId,
									conversationId: decoded.conversationId,
									kind: decoded.kind,
									requestId: decoded.requestId,
								},
							],
						}),
						txNowMs,
					);
				})
				.pipe(Effect.mapError(mapStoreErr));
			return result;
		}),
	"workspace.diff": ({ params, nowMs, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("workspace.diff", params)) as {
				readonly bindingId: string;
				readonly from: string;
				readonly to: string;
				readonly paths?: readonly string[];
				readonly includePatch?: boolean;
			};
			const safePaths = yield* Effect.try({
				try: () => validateRelativeSubpaths(decoded.paths),
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "forbidden",
								message: error instanceof Error ? error.message : String(error),
							}),
			});
			const checkout = yield* resolveThreadCheckout(deps, threadId);
			const authorizedRoots = yield* resolveAuthorizedThreadRoots(deps, threadId, checkout);
			const shadowDir = yield* Effect.try({
				try: () => shadowGitDirFor(deps, threadId),
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "unavailable",
								message: error instanceof Error ? error.message : String(error),
							}),
			});
			const computed = yield* Effect.try({
				try: () => {
					const useShadow = hasGitObject(shadowDir, decoded.from, nowMs);
					if (!useShadow) {
						const safety = validateRepoGitSafety(checkout, authorizedRoots);
						if (safety.status === "unsafe") {
							throw new HostCallError({
								code: "forbidden",
								message: safety.message,
							});
						}
						if (safety.status === "not_git") {
							throw new HostCallError({
								code: "not_found",
								message: "Failed to diff workspace range: not a git repository",
							});
						}
						const topRes = runGit(["-C", checkout, "rev-parse", "--show-toplevel"], {
							env: baseGitEnv(nowMs),
						});
						if (topRes.status !== 0) {
							throw new HostCallError({
								code: "not_found",
								message: "Failed to diff workspace range: not a git repository",
							});
						}
						const topOut = topRes.stdout.toString("utf8").trim();
						if (!topOut || !existsSync(topOut)) {
							throw new HostCallError({
								code: "forbidden",
								message: "Workspace git repository root is not authorized for this thread.",
							});
						}
						const repoTop = realpathSync(topOut);
						if (
							repoTop !== safety.repoTop ||
							!authorizedRoots.some((rootReal) => isContainedPath(rootReal, repoTop))
						) {
							throw new HostCallError({
								code: "forbidden",
								message: "Workspace git repository root is not authorized for this thread.",
							});
						}
					}
					const env = useShadow ? baseGitEnv(nowMs, { GIT_DIR: shadowDir }) : baseGitEnv(nowMs);
					const prefix = useShadow ? [] : ["-C", checkout];
					let targetRef = decoded.to;
					if (decoded.to === "worktree" && useShadow) {
						const liveSnap = snapshotCheckoutTree(
							shadowDir,
							checkout,
							nowMs,
							decoded.from,
							"diff-worktree-ephemeral",
						);
						targetRef = liveSnap.tree;
					}
					const pathArgs = safePaths.length > 0 ? ["--", ...safePaths] : [];
					const diffTarget =
						decoded.to === "worktree" && !useShadow ? [decoded.from] : [decoded.from, targetRef];
					const nameStatusRes = runGit(
						[
							...prefix,
							"diff",
							"--no-ext-diff",
							"--no-textconv",
							"--name-status",
							"-z",
							...diffTarget,
							...pathArgs,
						],
						{ env },
					);
					if (nameStatusRes.status !== 0) {
						throw new HostCallError({
							code: "not_found",
							message: `Failed to diff workspace range: ${nameStatusRes.stderr.trim()}`,
						});
					}
					const files = parseNameStatusZ(nameStatusRes.stdout);
					let patchBytes = new Uint8Array(new ArrayBuffer(0));
					if (decoded.includePatch !== false) {
						const patchRes = runGit(
							[
								...prefix,
								"diff",
								"--no-ext-diff",
								"--no-textconv",
								"--binary",
								...diffTarget,
								...pathArgs,
							],
							{
								env,
							},
						);
						if (patchRes.status !== 0) {
							throw new HostCallError({
								code: "unavailable",
								message: `Failed to compute workspace patch: ${patchRes.stderr.trim()}`,
							});
						}
						patchBytes = new Uint8Array(new ArrayBuffer(patchRes.stdout.byteLength));
						patchBytes.set(patchRes.stdout);
					}
					return { files, patchBytes };
				},
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "unavailable",
								message: error instanceof Error ? error.message : String(error),
							}),
			});
			const published = yield* deps.blobs
				.publish(computed.patchBytes, "text/x-diff", { expiresAtMs: null })
				.pipe(Effect.mapError(mapStoreErr));
			return {
				files: computed.files,
				patch: {
					hash: published.sha256,
					size: published.bytes,
					mime: "text/x-diff",
				},
				...(decoded.to !== "worktree"
					? {
							review: {
								bindingId: decoded.bindingId,
								baseSha: decoded.from,
								headSha: decoded.to,
							},
						}
					: {}),
			};
		}),
	"workspace.restore": ({ params, nowMs, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("workspace.restore", params)) as {
				readonly requestId: string;
				readonly bindingId: string;
				readonly conversationId: number;
				readonly target: string;
				readonly targetEntryId?: number;
				readonly paths?: readonly string[];
				readonly overrideUserEdits?: readonly string[];
			};
			const reqKey = `workspace_restore_req:${threadId}:${decoded.requestId}`;
			const existing = yield* deps.store.getKv(reqKey).pipe(Effect.mapError(mapStoreErr));
			if (existing !== undefined) {
				return asRecord(existing);
			}
			const safePaths = yield* Effect.try({
				try: () => validateRelativeSubpaths(decoded.paths),
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "forbidden",
								message: error instanceof Error ? error.message : String(error),
							}),
			});
			const overrideSet = new Set(
				yield* Effect.try({
					try: () => validateRelativeSubpaths(decoded.overrideUserEdits),
					catch: (error) =>
						error instanceof HostCallError
							? error
							: new HostCallError({
									code: "forbidden",
									message: error instanceof Error ? error.message : String(error),
								}),
				}),
			);
			const checkout = yield* resolveThreadCheckout(deps, threadId);
			const shadowDir = yield* Effect.try({
				try: () => shadowGitDirFor(deps, threadId),
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "unavailable",
								message: error instanceof Error ? error.message : String(error),
							}),
			});
			const historyRaw = asRecord(
				yield* deps.store
					.getKv(`workspace_checkpoints:${threadId}`)
					.pipe(Effect.mapError(mapStoreErr)),
			);
			const lastCheckpointCommit =
				typeof historyRaw.lastCommit === "string" ? historyRaw.lastCommit : undefined;

			const outcome = yield* Effect.try({
				try: () => {
					const realCheckout = realpathSync(checkout);
					if (!hasGitObject(shadowDir, decoded.target, nowMs)) {
						throw new HostCallError({
							code: "not_found",
							message: `Checkpoint ${decoded.target} not found for thread ${threadId}`,
						});
					}
					const preRestoreSnap = snapshotCheckoutTree(
						shadowDir,
						realCheckout,
						nowMs,
						lastCheckpointCommit,
						`pre_restore:${decoded.bindingId}`,
					);
					const targetFiles = listCommitTreePaths(shadowDir, decoded.target, nowMs);
					const currentFiles = listCommitTreePaths(shadowDir, preRestoreSnap.commit, nowMs);
					const baselineFiles =
						lastCheckpointCommit && hasGitObject(shadowDir, lastCheckpointCommit, nowMs)
							? listCommitTreePaths(shadowDir, lastCheckpointCommit, nowMs)
							: undefined;

					const currentSymlinks = new Set<string>(
						preRestoreSnap.skipped.filter((s) => s.reason === "symlink").map((s) => s.path),
					);
					const historyEntries = Array.isArray(historyRaw.entries) ? historyRaw.entries : [];
					const targetEntryMeta = historyEntries.find(
						(entry) =>
							typeof entry === "object" &&
							entry !== null &&
							(entry as Record<string, unknown>).commit === decoded.target,
					) as
						| {
								readonly skipped?: readonly {
									readonly path?: unknown;
									readonly reason?: unknown;
								}[];
						  }
						| undefined;
					const targetSkippedSymlinks = new Set<string>(
						Array.isArray(targetEntryMeta?.skipped)
							? targetEntryMeta.skipped
									.filter((s) => s.reason === "symlink" && typeof s.path === "string")
									.map((s) => s.path as string)
							: [],
					);

					const pathFilter = safePaths.length > 0 ? new Set(safePaths) : undefined;
					const allPaths = new Set<string>([
						...targetFiles.keys(),
						...currentFiles.keys(),
						...currentSymlinks,
					]);
					const restored: string[] = [];
					const removed: string[] = [];
					const skippedUserEdits: string[] = [];
					const gitEnv = baseGitEnv(nowMs, { GIT_DIR: shadowDir });
					const pendingSymlinksList: PendingSymlinkEntry[] = [];

					for (const relPath of [...allPaths].sort()) {
						if (pathFilter && !pathFilter.has(relPath)) continue;
						const targetEntry = targetFiles.get(relPath);
						const currentEntry = currentFiles.get(relPath);
						if (targetEntry === undefined && currentEntry === undefined) {
							if (!currentSymlinks.has(relPath) || targetSkippedSymlinks.has(relPath)) {
								continue;
							}
						} else if (sameTreeEntry(targetEntry, currentEntry)) {
							continue;
						}
						if (
							baselineFiles !== undefined &&
							!overrideSet.has(relPath) &&
							!sameTreeEntry(currentEntry, baselineFiles.get(relPath))
						) {
							skippedUserEdits.push(relPath);
							continue;
						}
						const destPath = resolve(realCheckout, relPath);
						if (!isContainedPath(realCheckout, destPath) || destPath === realCheckout) {
							throw new HostCallError({
								code: "forbidden",
								message: `Restore path escapes workspace: ${relPath}`,
							});
						}
						if (targetEntry !== undefined) {
							const catRes = runGit(["cat-file", "blob", targetEntry.oid], { env: gitEnv });
							if (catRes.status !== 0) {
								throw new HostCallError({
									code: "unavailable",
									message: `Failed to read checkpoint blob for ${relPath}`,
								});
							}
							if (targetEntry.mode === "120000") {
								const linkTarget = catRes.stdout.toString("utf8");
								pendingSymlinksList.push({ relPath, destPath, linkTarget });
								continue;
							}
							verifyRestoreParentChain(realCheckout, relPath, true);
							const existingStat = lstatSync(destPath, { throwIfNoEntry: false });
							const mode = targetEntry.mode === "100755" ? 0o755 : 0o644;
							const tmpPath = join(
								dirname(destPath),
								`.hudson-restore-${process.pid}-${randomBytes(6).toString("hex")}`,
							);
							let fd: number | undefined;
							try {
								fd = openSync(
									tmpPath,
									constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
									mode,
								);
								writeAllSync(fd, catRes.stdout, tmpPath);
								fchmodSync(fd, mode);
								closeSync(fd);
								fd = undefined;
								if (existingStat?.isDirectory()) {
									rmSync(destPath, { recursive: true, force: true });
								} else if (existingStat?.isSymbolicLink()) {
									unlinkSync(destPath);
								}
								renameSync(tmpPath, destPath);
							} catch (error) {
								if (fd !== undefined) {
									try {
										closeSync(fd);
									} catch {}
								}
								try {
									unlinkSync(tmpPath);
								} catch {}
								throw error;
							}
							restored.push(relPath);
						} else {
							const parentReady = verifyRestoreParentChain(realCheckout, relPath, false);
							if (!parentReady) continue;
							const existingStat = lstatSync(destPath, { throwIfNoEntry: false });
							if (existingStat !== undefined) {
								if (existingStat.isDirectory()) {
									rmSync(destPath, { recursive: true, force: true });
								} else {
									unlinkSync(destPath);
								}
								removed.push(relPath);
							}
						}
					}

					if (pendingSymlinksList.length > 0) {
						const pendingSymlinkIndex = buildPendingSymlinkIndex(realCheckout, pendingSymlinksList);
						for (const pending of pendingSymlinksList) {
							const startDir = resolveCanonicalPath(dirname(pending.destPath));
							if (startDir === null || !isContainedPath(realCheckout, startDir)) {
								throw new HostCallError({
									code: "forbidden",
									message: `Restore symlink target escapes workspace: ${pending.relPath}`,
								});
							}
							validateRestoreSymlinkTarget(
								realCheckout,
								pending.relPath,
								startDir,
								pending.linkTarget,
								pendingSymlinkIndex,
							);
						}
						const createdSymlinkPaths: string[] = [];
						const rollbackCreatedSymlinks = () => {
							for (let i = createdSymlinkPaths.length - 1; i >= 0; i -= 1) {
								const createdPath = createdSymlinkPaths[i];
								if (!createdPath) continue;
								try {
									const st = lstatSync(createdPath, { throwIfNoEntry: false });
									if (st?.isSymbolicLink()) {
										unlinkSync(createdPath);
									}
								} catch {}
							}
						};
						try {
							for (const pending of pendingSymlinksList) {
								verifyRestoreParentChain(realCheckout, pending.relPath, true);
								const existingStat = lstatSync(pending.destPath, { throwIfNoEntry: false });
								if (existingStat !== undefined) {
									if (existingStat.isDirectory()) {
										rmSync(pending.destPath, { recursive: true, force: true });
									} else {
										unlinkSync(pending.destPath);
									}
								}
								symlinkSync(pending.linkTarget, pending.destPath);
								createdSymlinkPaths.push(pending.destPath);
							}
							for (const pending of pendingSymlinksList) {
								const startDir = resolveCanonicalPath(dirname(pending.destPath));
								if (startDir === null || !isContainedPath(realCheckout, startDir)) {
									throw new HostCallError({
										code: "forbidden",
										message: `Restore symlink target escapes workspace: ${pending.relPath}`,
									});
								}
								validateRestoreSymlinkTarget(
									realCheckout,
									pending.relPath,
									startDir,
									pending.linkTarget,
									EMPTY_PENDING_SYMLINK_INDEX,
								);
							}
						} catch (error) {
							rollbackCreatedSymlinks();
							throw error;
						}
						for (const pending of pendingSymlinksList) {
							restored.push(pending.relPath);
						}
						restored.sort();
					}

					return {
						restored,
						removed,
						skippedUserEdits,
						preRestore: preRestoreSnap.commit,
					};
				},
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "unavailable",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

			const nextSeq = (typeof historyRaw.seq === "number" ? historyRaw.seq : 0) + 1;
			yield* deps.store
				.write((tx, txNowMs) => {
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						reqKey,
						canonicalJson(outcome),
						txNowMs,
					);
					tx.run(
						`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
						 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
						`workspace_checkpoints:${threadId}`,
						canonicalJson({
							...historyRaw,
							seq: nextSeq,
							lastCommit: decoded.target,
						}),
						txNowMs,
					);
				})
				.pipe(Effect.mapError(mapStoreErr));
			return outcome;
		}),
});

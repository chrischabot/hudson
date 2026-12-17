import { chmod, lstat, mkdir, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { hexEncode, randomBytes, sha256 } from "@hudson/protocol/crypto";
import { boundOutput } from "@hudson/shared/output";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ScmError } from "./types.ts";

const DEFAULT_GIT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_GIT_MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_CHECK_TIMEOUT_SECONDS = 900;
const CHECK_REPORT_MAX_LINES = 40;
const CHECK_REPORT_MAX_BYTES = 32_000;

type ScmProvider = "github" | "gitlab" | "generic-git";
export type ReviewPolicy = "off" | "advise" | "require";
type WorkspaceCheckPhase = "after-edit" | "after-turn" | "before-publish";

interface NormalizedWorkspacePath {
	readonly checkoutRoot: string;
	readonly absolutePath: string;
	readonly relativePath: string;
}

interface GitCommandOptions {
	readonly cwd: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly maxStdoutBytes?: number;
	readonly maxStderrBytes?: number;
	readonly signal?: AbortSignal;
}

export interface GitCommandOutput {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly stdoutBytes: Uint8Array;
}

interface WorkspaceFileStatus {
	readonly path: string;
	readonly previousPath?: string;
	readonly status: string;
	readonly stagedCode: string;
	readonly unstagedCode: string;
	readonly untracked: boolean;
	readonly added: number | null;
	readonly removed: number | null;
}

interface WorkspaceStatusReport {
	readonly checkoutRoot: string;
	readonly branch: string | null;
	readonly head: string | null;
	readonly treeSha: string | null;
	readonly upstream: string | null;
	readonly base: { readonly name: string; readonly commit: string } | null;
	readonly ahead: number;
	readonly behind: number;
	readonly dirty: boolean;
	readonly files: readonly WorkspaceFileStatus[];
}

interface WorktreeInfo {
	readonly path: string;
	readonly head: string | null;
	readonly branch: string | null;
	readonly bare: boolean;
	readonly detached: boolean;
	readonly locked: boolean;
	readonly prunable: boolean;
}

type WorkspaceDiffScope =
	| "working"
	| "staged"
	| "branch"
	| { readonly commit: string }
	| { readonly from: string; readonly to: string };

interface WorkspaceDiffOptions {
	readonly baseCommit?: string;
	readonly paths?: readonly string[];
	readonly statOnly?: boolean;
	readonly signal?: AbortSignal;
}

interface ShadowCommitRequest {
	readonly checkout: string;
	readonly shadowGitDir: string;
	readonly refName?: string;
	readonly parentCommit?: string;
	readonly message?: string;
	readonly excludes?: readonly string[];
	readonly signal?: AbortSignal;
}

interface ShadowCommitResult {
	readonly commitSha: string;
	readonly treeSha: string;
	readonly capturedAtMs: number;
	readonly changedPaths: readonly string[];
}

interface ShadowRestoreRequest {
	readonly checkout: string;
	readonly shadowGitDir: string;
	readonly targetCommit: string;
	readonly baselineCommit?: string;
	readonly expectedFileHashes?: Readonly<Record<string, string | null>>;
	readonly protectOwnerEdits?: boolean;
	readonly paths?: readonly string[];
	readonly signal?: AbortSignal;
}

interface ShadowRestoreResult {
	readonly targetCommit: string;
	readonly restoredPaths: readonly string[];
	readonly removedPaths: readonly string[];
	readonly skippedOwnerEdits: readonly string[];
}

interface ReviewFindingLocation {
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
}

interface ReviewFinding {
	readonly title: string;
	readonly body: string;
	readonly severity?: "high" | "medium" | "low";
	readonly location: ReviewFindingLocation;
}

interface ReviewFindings {
	readonly overall: "ready" | "not_ready";
	readonly explanation: string;
	readonly findings: readonly ReviewFinding[];
}

interface RetainedFindingReason {
	readonly finding: number;
	readonly reason: string;
}

interface OwnerReviewDismissal {
	readonly treeSha: string;
	readonly reason: string;
}

interface PublishReviewInput {
	readonly treeSha: string;
	readonly message: string;
	readonly retained?: readonly RetainedFindingReason[];
}

export interface WorkspaceCheckConfig {
	readonly name: string;
	readonly run: string;
	readonly when: WorkspaceCheckPhase;
	readonly files?: readonly string[];
	readonly timeoutSeconds?: number;
}

interface SelectedWorkspaceCheck {
	readonly index: number;
	readonly check: WorkspaceCheckConfig;
	readonly matchedPaths: readonly string[];
	readonly timeoutSeconds: number;
}

interface WorkspaceCheckRunOutcome {
	readonly state: "completed" | "failed" | "interrupted";
	readonly exitCode: number | null;
	readonly output: string;
}

interface WorkspaceCheckReport {
	readonly name: string;
	readonly failed: boolean;
	readonly status: string;
	readonly tail: string;
	readonly text: string;
}

export type WorkspaceCheckRunner = (
	selected: SelectedWorkspaceCheck,
	signal?: AbortSignal,
) => Effect.Effect<WorkspaceCheckRunOutcome, ScmError>;

interface PublishGateRequest {
	readonly checkout: string;
	readonly expectedTreeSha: string;
	readonly observedTreeSha?: string;
	readonly changedPaths?: readonly string[];
	readonly checks?: readonly WorkspaceCheckConfig[];
	readonly runCheck?: WorkspaceCheckRunner;
	readonly reviewPolicy: ReviewPolicy;
	readonly review?: PublishReviewInput;
	readonly ownerDismissal?: OwnerReviewDismissal;
	readonly signal?: AbortSignal;
}

interface PublishGateResult {
	readonly allowed: true;
	readonly treeSha: string;
	readonly checkReports: readonly WorkspaceCheckReport[];
	readonly reviewSummary?: string;
	readonly findings?: ReviewFindings;
	readonly dismissalNote?: string;
}

interface RepositoryRef {
	readonly repositoryId: string;
	readonly provider: ScmProvider;
	readonly host: string;
	readonly owner?: string;
	readonly name?: string;
	readonly defaultBranch?: string;
	readonly remoteUrl?: string;
}

interface RepositoryLocation {
	readonly checkout: string;
	readonly localIdentity: string;
	readonly remote?: string;
	readonly defaultBranch?: string;
	readonly providers?: ReadonlyMap<string, "github" | "gitlab">;
}

interface GitWorkspaceService {
	readonly assertInCheckout: (
		checkout: string,
		targetPath: string,
	) => Effect.Effect<NormalizedWorkspacePath, ScmError>;
	readonly runGit: (
		args: readonly string[],
		options: GitCommandOptions,
	) => Effect.Effect<GitCommandOutput, ScmError>;
	readonly inspectStatus: (
		checkout: string,
		options?: { readonly baseRef?: string; readonly signal?: AbortSignal },
	) => Effect.Effect<WorkspaceStatusReport, ScmError>;
	readonly inspectDiff: (
		checkout: string,
		scope: WorkspaceDiffScope,
		options?: WorkspaceDiffOptions,
	) => Effect.Effect<string, ScmError>;
	readonly inspectWorktrees: (
		checkout: string,
		options?: { readonly signal?: AbortSignal },
	) => Effect.Effect<readonly WorktreeInfo[], ScmError>;
	readonly readTreeSha: (
		checkout: string,
		ref?: string,
		options?: { readonly signal?: AbortSignal },
	) => Effect.Effect<string, ScmError>;
	readonly captureShadowCommit: (
		request: ShadowCommitRequest,
	) => Effect.Effect<ShadowCommitResult, ScmError>;
	readonly restoreShadowCommit: (
		request: ShadowRestoreRequest,
	) => Effect.Effect<ShadowRestoreResult, ScmError>;
	readonly checkBeforePublish: (
		request: PublishGateRequest,
	) => Effect.Effect<PublishGateResult, ScmError>;
}

export class GitWorkspace extends Context.Service<GitWorkspace, GitWorkspaceService>()(
	"@hudson/agent/GitWorkspace",
) {}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

function isErrnoCode(error: unknown, ...codes: readonly string[]): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		typeof error.code === "string" &&
		codes.includes(error.code)
	);
}

function toPosixRelative(rawRelative: string): string {
	return rawRelative.split(sep).join("/");
}

function hasGitInternalSegment(relativePosixPath: string): boolean {
	if (relativePosixPath.length === 0) return false;
	return relativePosixPath.split("/").some((segment) => segment.toLowerCase() === ".git");
}

async function resolveCanonicalWithMissingTail(targetPath: string): Promise<string> {
	const resolved = resolve(targetPath);
	const trailing: string[] = [];
	let cursor = resolved;
	for (;;) {
		try {
			const canonical = await realpath(cursor);
			return trailing.length === 0 ? canonical : join(canonical, ...trailing.reverse());
		} catch (error) {
			if (!isErrnoCode(error, "ENOENT", "ENOTDIR")) throw error;
			const parent = dirname(cursor);
			if (parent === cursor) {
				return trailing.length === 0 ? cursor : join(cursor, ...trailing.reverse());
			}
			trailing.push(cursor.slice(parent.length).replace(/^[/\\]+/u, ""));
			cursor = parent;
		}
	}
}

export function assertInCheckout(
	checkout: string,
	targetPath: string,
): Effect.Effect<NormalizedWorkspacePath, ScmError> {
	return Effect.tryPromise({
		try: async () => {
			if (checkout.length === 0 || checkout.includes("\0")) {
				throw new ScmError({
					code: "outside_checkout",
					message: "Checkout path is invalid.",
				});
			}
			if (targetPath.length === 0 || targetPath.includes("\0")) {
				throw new ScmError({
					code: "outside_checkout",
					message: "Target path must be non-empty and must not contain NUL bytes.",
				});
			}
			const checkoutRoot = await realpath(checkout);
			const candidate = isAbsolute(targetPath) ? targetPath : resolve(checkoutRoot, targetPath);
			const canonicalTarget = await resolveCanonicalWithMissingTail(candidate);
			const rel = relative(checkoutRoot, canonicalTarget);
			if (
				isAbsolute(rel) ||
				rel === ".." ||
				rel.startsWith(`..${sep}`) ||
				rel.startsWith("../") ||
				rel.startsWith("..\\")
			) {
				throw new ScmError({
					code: "outside_checkout",
					message: `Path escapes checkout root: ${targetPath}`,
				});
			}
			const relativePath = toPosixRelative(rel);
			if (hasGitInternalSegment(relativePath)) {
				throw new ScmError({
					code: "git_internals_forbidden",
					message: `Access to Git internal directory is forbidden: ${targetPath}`,
				});
			}
			return {
				checkoutRoot,
				absolutePath: canonicalTarget,
				relativePath,
			};
		},
		catch: (error): ScmError =>
			error instanceof ScmError
				? error
				: new ScmError({
						code: "outside_checkout",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

async function readBoundedStream(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	onLimitExceeded: () => void,
): Promise<{ readonly bytes: Uint8Array; readonly exceeded: boolean }> {
	if (!stream) return { bytes: new Uint8Array(0), exceeded: false };
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let exceeded = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				exceeded = true;
				onLimitExceeded();
				break;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (chunks.length === 0) return { bytes: new Uint8Array(0), exceeded };
	if (chunks.length === 1 && chunks[0]) return { bytes: chunks[0], exceeded };
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes: merged, exceeded };
}

export function runGitCommand(
	args: readonly string[],
	options: GitCommandOptions,
): Effect.Effect<GitCommandOutput, ScmError> {
	return Effect.tryPromise({
		try: async (effectSignal) => {
			const combinedSignal = options.signal
				? AbortSignal.any([effectSignal, options.signal])
				: effectSignal;
			if (combinedSignal.aborted) {
				throw new ScmError({
					code: "command_failed",
					message: "Git command aborted before start.",
				});
			}
			const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_GIT_MAX_STDOUT_BYTES;
			const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_GIT_MAX_STDERR_BYTES;
			const argv = [
				"git",
				"--no-pager",
				"--literal-pathspecs",
				"-c",
				"core.quotePath=false",
				...args,
			];
			const env: Record<string, string> = {
				PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
				LC_ALL: "C",
				GIT_TERMINAL_PROMPT: "0",
				GIT_NO_LAZY_FETCH: "1",
				GIT_OPTIONAL_LOCKS: "0",
				...options.env,
			};

			const detached = process.platform !== "win32";
			const proc = Bun.spawn(argv, {
				cwd: options.cwd,
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				detached,
			});

			let abortedBySignal = false;
			let exceededStdout = false;
			let exceededStderr = false;

			const killProcess = (): void => {
				if (detached && Number.isSafeInteger(proc.pid) && proc.pid > 0) {
					try {
						process.kill(-proc.pid, "SIGKILL");
					} catch {
						// invariant(02-agent-runner-inference-and-harnesses §Commands): ignore ESRCH when terminating an already exited git process group.
					}
				}
				try {
					proc.kill("SIGKILL");
				} catch {
					// invariant(02-agent-runner-inference-and-harnesses §Commands): ignore ESRCH when terminating an already exited git subprocess.
				}
			};

			const onAbort = (): void => {
				abortedBySignal = true;
				killProcess();
			};
			combinedSignal.addEventListener("abort", onAbort, { once: true });
			if (combinedSignal.aborted) {
				onAbort();
			}

			try {
				const [stdoutCapture, stderrCapture, exitCode] = await Promise.all([
					readBoundedStream(proc.stdout, maxStdoutBytes, () => {
						exceededStdout = true;
						killProcess();
					}),
					readBoundedStream(proc.stderr, maxStderrBytes, () => {
						exceededStderr = true;
						killProcess();
					}),
					proc.exited,
				]);

				if (abortedBySignal || combinedSignal.aborted) {
					throw new ScmError({ code: "command_failed", message: "Git command was aborted." });
				}
				if (exceededStdout || stdoutCapture.exceeded) {
					throw new ScmError({
						code: "command_failed",
						message: `Git stdout exceeded maximum capture size (${maxStdoutBytes} bytes).`,
					});
				}
				if (exceededStderr || stderrCapture.exceeded) {
					throw new ScmError({
						code: "command_failed",
						message: `Git stderr exceeded maximum capture size (${maxStderrBytes} bytes).`,
					});
				}
				return {
					exitCode,
					stdout: utf8Decoder.decode(stdoutCapture.bytes),
					stderr: utf8Decoder.decode(stderrCapture.bytes),
					stdoutBytes: stdoutCapture.bytes,
				};
			} finally {
				combinedSignal.removeEventListener("abort", onAbort);
			}
		},
		catch: (error): ScmError =>
			error instanceof ScmError
				? error
				: new ScmError({
						code: "command_failed",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

function assertGitSuccess(
	result: GitCommandOutput,
	context: string,
	allowDiffExitOne = false,
): Effect.Effect<GitCommandOutput, ScmError> {
	if (result.exitCode === 0) return Effect.succeed(result);
	if (allowDiffExitOne && result.exitCode === 1 && !/^(?:fatal|error):/mu.test(result.stderr)) {
		return Effect.succeed(result);
	}
	const stderr = result.stderr.trim();
	if (/not a git repository/iu.test(stderr)) {
		return Effect.fail(new ScmError({ code: "not_a_repo", message: stderr || context }));
	}
	return Effect.fail(
		new ScmError({
			code: "command_failed",
			message: stderr || `${context} failed with exit code ${result.exitCode}`,
		}),
	);
}

function mapPorcelainStatusLabel(staged: string, unstaged: string, untracked: boolean): string {
	if (untracked) return "untracked";
	if (staged === "U" || unstaged === "U" || (staged === "A" && unstaged === "A")) {
		return "conflicted";
	}
	if (staged === "R" || unstaged === "R") return "renamed";
	if (staged === "C" || unstaged === "C") return "copied";
	if (staged === "A") return "added";
	if (staged === "D" || unstaged === "D") return "deleted";
	if (staged === "M" || unstaged === "M") return "modified";
	return `${staged}${unstaged}`;
}

function parseNumstatZ(
	stdout: string,
): Map<string, { readonly added: number | null; readonly removed: number | null }> {
	const map = new Map<string, { readonly added: number | null; readonly removed: number | null }>();
	const tokens = stdout.split("\0");
	let i = 0;
	while (i < tokens.length) {
		const record = tokens[i++];
		if (!record) continue;
		const match = /^(\d+|-)\t(\d+|-)\t(.*)$/u.exec(record);
		if (!match) continue;
		const added = match[1] === "-" ? null : Number(match[1]);
		const removed = match[2] === "-" ? null : Number(match[2]);
		let path = match[3] ?? "";
		if (path.length === 0) {
			i++;
			path = tokens[i++] ?? "";
		}
		if (path.length > 0) {
			map.set(path, { added, removed });
		}
	}
	return map;
}

export function inspectWorkspaceStatus(
	checkout: string,
	options?: { readonly baseRef?: string; readonly signal?: AbortSignal },
): Effect.Effect<WorkspaceStatusReport, ScmError> {
	return Effect.gen(function* () {
		const root = yield* Effect.tryPromise({
			try: () => realpath(checkout),
			catch: (error) =>
				new ScmError({
					code: "not_a_repo",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const gitOpts: GitCommandOptions = {
			cwd: root,
			...(options?.signal !== undefined ? { signal: options.signal } : {}),
		};

		const statusOut = yield* runGitCommand(
			["status", "--porcelain=v2", "--branch", "-z"],
			gitOpts,
		).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git status")));

		let branch: string | null = null;
		let head: string | null = null;
		let upstream: string | null = null;
		let ahead = 0;
		let behind = 0;
		const rawFiles: {
			readonly path: string;
			readonly previousPath?: string;
			readonly stagedCode: string;
			readonly unstagedCode: string;
			readonly untracked: boolean;
		}[] = [];

		const records = statusOut.stdout.split("\0");
		for (let i = 0; i < records.length; i++) {
			const entry = records[i];
			if (!entry) continue;
			if (entry.startsWith("# branch.oid ")) {
				const oid = entry.slice("# branch.oid ".length).trim();
				head = oid === "(initial)" ? null : oid;
			} else if (entry.startsWith("# branch.head ")) {
				const name = entry.slice("# branch.head ".length).trim();
				branch = name === "(detached)" ? null : name;
			} else if (entry.startsWith("# branch.upstream ")) {
				upstream = entry.slice("# branch.upstream ".length).trim();
			} else if (entry.startsWith("# branch.ab ")) {
				const match = /^\+(\d+)\s+-(\d+)$/u.exec(entry.slice("# branch.ab ".length).trim());
				if (match?.[1] && match[2]) {
					ahead = Number(match[1]);
					behind = Number(match[2]);
				}
			} else if (entry.startsWith("1 ")) {
				const xy = entry.slice(2, 4);
				const parts = entry.split(" ");
				const path = parts.slice(8).join(" ");
				rawFiles.push({
					path,
					stagedCode: xy[0] ?? ".",
					unstagedCode: xy[1] ?? ".",
					untracked: false,
				});
			} else if (entry.startsWith("2 ")) {
				const xy = entry.slice(2, 4);
				const parts = entry.split(" ");
				const path = parts.slice(9).join(" ");
				const previousPath = records[++i];
				rawFiles.push({
					path,
					...(previousPath ? { previousPath } : {}),
					stagedCode: xy[0] ?? ".",
					unstagedCode: xy[1] ?? ".",
					untracked: false,
				});
			} else if (entry.startsWith("u ")) {
				const xy = entry.slice(2, 4);
				const parts = entry.split(" ");
				const path = parts.slice(10).join(" ");
				rawFiles.push({
					path,
					stagedCode: xy[0] ?? "U",
					unstagedCode: xy[1] ?? "U",
					untracked: false,
				});
			} else if (entry.startsWith("? ")) {
				rawFiles.push({
					path: entry.slice(2),
					stagedCode: "?",
					unstagedCode: "?",
					untracked: true,
				});
			}
		}

		let treeSha: string | null = null;
		if (head !== null) {
			const treeOut = yield* runGitCommand(
				["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{tree}"],
				gitOpts,
			);
			if (treeOut.exitCode === 0) {
				treeSha = treeOut.stdout.trim() || null;
			}
		}

		let base: { readonly name: string; readonly commit: string } | null = null;
		const resolvedBaseRef = options?.baseRef ?? upstream;
		if (resolvedBaseRef) {
			const baseOut = yield* runGitCommand(
				["rev-parse", "--verify", "--quiet", "--end-of-options", `${resolvedBaseRef}^{commit}`],
				gitOpts,
			);
			if (baseOut.exitCode === 0 && baseOut.stdout.trim().length > 0) {
				base = { name: resolvedBaseRef, commit: baseOut.stdout.trim() };
				if (options?.baseRef && head !== null) {
					const abOut = yield* runGitCommand(
						["rev-list", "--left-right", "--count", `${base.commit}...${head}`],
						gitOpts,
					);
					if (abOut.exitCode === 0) {
						const parts = abOut.stdout.trim().split(/\s+/u);
						behind = Number(parts[0] ?? 0);
						ahead = Number(parts[1] ?? 0);
					}
				}
			}
		}

		let statsMap = new Map<
			string,
			{ readonly added: number | null; readonly removed: number | null }
		>();
		if (head !== null && rawFiles.some((f) => !f.untracked)) {
			const numstatOut = yield* runGitCommand(["diff", "--numstat", "-z", head], gitOpts);
			if (numstatOut.exitCode === 0) {
				statsMap = parseNumstatZ(numstatOut.stdout);
			}
		}

		const files: WorkspaceFileStatus[] = rawFiles.map((file) => {
			const stats = statsMap.get(file.path);
			return {
				path: file.path,
				...(file.previousPath !== undefined ? { previousPath: file.previousPath } : {}),
				status: mapPorcelainStatusLabel(file.stagedCode, file.unstagedCode, file.untracked),
				stagedCode: file.stagedCode,
				unstagedCode: file.unstagedCode,
				untracked: file.untracked,
				added: stats?.added ?? null,
				removed: stats?.removed ?? null,
			};
		});

		return {
			checkoutRoot: root,
			branch,
			head,
			treeSha,
			upstream,
			base,
			ahead,
			behind,
			dirty: files.length > 0,
			files,
		};
	});
}

function inspectWorkspaceWorktrees(
	checkout: string,
	options?: { readonly signal?: AbortSignal },
): Effect.Effect<readonly WorktreeInfo[], ScmError> {
	return Effect.gen(function* () {
		const root = yield* Effect.tryPromise({
			try: () => realpath(checkout),
			catch: (error) =>
				new ScmError({
					code: "not_a_repo",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const output = yield* runGitCommand(["worktree", "list", "--porcelain"], {
			cwd: root,
			...(options?.signal !== undefined ? { signal: options.signal } : {}),
		}).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git worktree list")));

		const worktrees: WorktreeInfo[] = [];
		const blocks = output.stdout
			.trim()
			.split(/\n\n+/u)
			.filter((block) => block.length > 0);
		for (const block of blocks) {
			let wtPath = "";
			let head: string | null = null;
			let branch: string | null = null;
			let bare = false;
			let detached = false;
			let locked = false;
			let prunable = false;
			for (const line of block.split("\n")) {
				if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length);
				else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
				else if (line.startsWith("branch ")) {
					const rawBranch = line.slice("branch ".length);
					branch = rawBranch.startsWith("refs/heads/")
						? rawBranch.slice("refs/heads/".length)
						: rawBranch;
				} else if (line === "bare") bare = true;
				else if (line === "detached") detached = true;
				else if (line === "locked" || line.startsWith("locked ")) locked = true;
				else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
			}
			if (wtPath.length > 0) {
				worktrees.push({ path: wtPath, head, branch, bare, detached, locked, prunable });
			}
		}
		return worktrees;
	});
}

export function inspectWorkspaceDiff(
	checkout: string,
	scope: WorkspaceDiffScope,
	options?: WorkspaceDiffOptions,
): Effect.Effect<string, ScmError> {
	return Effect.gen(function* () {
		const root = yield* Effect.tryPromise({
			try: () => realpath(checkout),
			catch: (error) =>
				new ScmError({
					code: "not_a_repo",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const safePaths: string[] = [];
		for (const rawPath of options?.paths ?? []) {
			const checked = yield* assertInCheckout(root, rawPath);
			safePaths.push(checked.relativePath);
		}
		const formatArgs = [
			options?.statOnly ? "--stat" : "--patch",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
		];
		const pathArgs = safePaths.length > 0 ? ["--", ...safePaths] : [];
		const gitOpts: GitCommandOptions = {
			cwd: root,
			...(options?.signal !== undefined ? { signal: options.signal } : {}),
		};

		if (typeof scope === "object" && "commit" in scope) {
			const verified = yield* runGitCommand(
				["rev-parse", "--verify", "--quiet", "--end-of-options", `${scope.commit}^{commit}`],
				gitOpts,
			).pipe(Effect.flatMap((res) => assertGitSuccess(res, `resolve commit ${scope.commit}`)));
			const show = yield* runGitCommand(
				[
					"show",
					"--format=",
					"--first-parent",
					"--root",
					...formatArgs,
					verified.stdout.trim(),
					...pathArgs,
				],
				gitOpts,
			).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git show")));
			return show.stdout;
		}

		if (typeof scope === "object" && "from" in scope) {
			const diff = yield* runGitCommand(
				["diff", ...formatArgs, scope.from, scope.to, ...pathArgs],
				gitOpts,
			).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git diff range")));
			return diff.stdout;
		}

		if (scope === "staged") {
			const diff = yield* runGitCommand(
				["diff", "--cached", ...formatArgs, ...pathArgs],
				gitOpts,
			).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git diff --cached")));
			return diff.stdout;
		}

		if (scope === "branch") {
			const status = yield* inspectWorkspaceStatus(root, {
				...(options?.baseCommit !== undefined ? { baseRef: options.baseCommit } : {}),
				...(options?.signal !== undefined ? { signal: options.signal } : {}),
			});
			const baseCommit = options?.baseCommit ?? status.base?.commit;
			if (!baseCommit || !status.head) {
				return yield* Effect.fail(
					new ScmError({
						code: "command_failed",
						message: "Workspace has no branch base and head to compare.",
					}),
				);
			}
			const diff = yield* runGitCommand(
				["diff", ...formatArgs, `${baseCommit}...${status.head}`, ...pathArgs],
				gitOpts,
			).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git diff branch")));
			return diff.stdout;
		}

		const headCheck = yield* runGitCommand(
			["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD"],
			gitOpts,
		);
		let baseRef = headCheck.exitCode === 0 ? headCheck.stdout.trim() : "";
		if (baseRef.length === 0) {
			const emptyTree = yield* runGitCommand(
				["hash-object", "-t", "tree", "/dev/null"],
				gitOpts,
			).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git hash-object empty tree")));
			baseRef = emptyTree.stdout.trim();
		}

		const tracked = yield* runGitCommand(
			["diff", ...formatArgs, baseRef, ...pathArgs],
			gitOpts,
		).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git diff working")));
		const untracked = yield* runGitCommand(
			["ls-files", "--others", "--exclude-standard", "-z", ...pathArgs],
			gitOpts,
		).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git ls-files untracked")));

		const patches = [tracked.stdout];
		for (const file of untracked.stdout.split("\0").filter((item) => item.length > 0)) {
			const patch = yield* runGitCommand(
				["diff", "--no-index", ...formatArgs, "--", "/dev/null", file],
				gitOpts,
			).pipe(Effect.flatMap((res) => assertGitSuccess(res, `git diff untracked ${file}`, true)));
			patches.push(patch.stdout);
		}
		return patches.join("");
	});
}

export function readTreeSha(
	checkout: string,
	ref = "HEAD",
	options?: { readonly signal?: AbortSignal },
): Effect.Effect<string, ScmError> {
	return Effect.gen(function* () {
		const root = yield* Effect.tryPromise({
			try: () => realpath(checkout),
			catch: (error) =>
				new ScmError({
					code: "not_a_repo",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const out = yield* runGitCommand(
			["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{tree}`],
			{ cwd: root, ...(options?.signal !== undefined ? { signal: options.signal } : {}) },
		).pipe(Effect.flatMap((res) => assertGitSuccess(res, `read tree SHA for ${ref}`)));
		return out.stdout.trim();
	});
}

function ensureShadowRepo(
	shadowGitDir: string,
	signal?: AbortSignal,
): Effect.Effect<string, ScmError> {
	return Effect.gen(function* () {
		const canonicalShadow = yield* Effect.try({
			try: () => ensurePrivateDirectorySync(shadowGitDir, { recursive: true }).canonicalPath,
			catch: (error) =>
				new ScmError({
					code: "command_failed",
					message: `Failed to create shadow git directory: ${error instanceof Error ? error.message : String(error)}`,
				}),
		});
		const headExists = yield* Effect.tryPromise({
			try: async () => {
				try {
					await lstat(join(canonicalShadow, "HEAD"));
					return true;
				} catch (error) {
					if (isErrnoCode(error, "ENOENT")) return false;
					throw error;
				}
			},
			catch: (error) =>
				new ScmError({
					code: "command_failed",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		if (!headExists) {
			yield* runGitCommand(["init", "--bare", "--quiet", canonicalShadow], {
				cwd: canonicalShadow,
				...(signal !== undefined ? { signal } : {}),
			}).pipe(Effect.flatMap((res) => assertGitSuccess(res, "git init --bare shadow")));
		}
		return canonicalShadow;
	});
}

interface ShadowTreeEntry {
	readonly mode: string;
	readonly oid: string;
	readonly path: string;
}

function listShadowTreeEntries(
	shadowGitDir: string,
	commitOrTree: string,
	signal?: AbortSignal,
): Effect.Effect<ReadonlyMap<string, ShadowTreeEntry>, ScmError> {
	return Effect.gen(function* () {
		const out = yield* runGitCommand(
			["--git-dir", shadowGitDir, "ls-tree", "-r", "-z", commitOrTree],
			{ cwd: shadowGitDir, ...(signal !== undefined ? { signal } : {}) },
		).pipe(Effect.flatMap((res) => assertGitSuccess(res, `ls-tree ${commitOrTree}`)));
		const map = new Map<string, ShadowTreeEntry>();
		for (const record of out.stdout.split("\0")) {
			if (record.length === 0) continue;
			const tab = record.indexOf("\t");
			if (tab < 0) continue;
			const meta = record.slice(0, tab).split(" ");
			const mode = meta[0] ?? "100644";
			const type = meta[1] ?? "blob";
			const oid = meta[2] ?? "";
			const filePath = record.slice(tab + 1);
			if (type !== "blob" || filePath.length === 0 || hasGitInternalSegment(filePath)) continue;
			map.set(filePath, { mode, oid, path: filePath });
		}
		return map;
	});
}

async function listWorkingTreeFiles(root: string): Promise<Map<string, string>> {
	const files = new Map<string, string>();
	const walk = async (dir: string, prefix: string): Promise<void> => {
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name.toLowerCase() === ".git") continue;
			const full = join(dir, entry.name);
			const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				await walk(full, rel);
			} else if (entry.isFile()) {
				const raw = new Uint8Array(await Bun.file(full).arrayBuffer());
				files.set(rel, hexEncode(sha256(raw)));
			}
		}
	};
	await walk(root, "");
	return files;
}

function readShadowBlobSha256(
	shadowGitDir: string,
	oid: string,
	signal?: AbortSignal,
): Effect.Effect<string, ScmError> {
	return runGitCommand(["--git-dir", shadowGitDir, "cat-file", "blob", oid], {
		cwd: shadowGitDir,
		...(signal !== undefined ? { signal } : {}),
	}).pipe(
		Effect.flatMap((res) => assertGitSuccess(res, `cat-file blob ${oid}`)),
		Effect.map((res) => hexEncode(sha256(res.stdoutBytes))),
	);
}

export function captureShadowCommit(
	request: ShadowCommitRequest,
): Effect.Effect<ShadowCommitResult, ScmError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const checkoutRoot = yield* Effect.tryPromise({
			try: () => realpath(request.checkout),
			catch: (error) =>
				new ScmError({
					code: "not_a_repo",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const shadowGitDir = yield* ensureShadowRepo(request.shadowGitDir, request.signal);
		if (shadowGitDir === checkoutRoot || shadowGitDir.startsWith(`${checkoutRoot}${sep}`)) {
			return yield* Effect.fail(
				new ScmError({
					code: "outside_checkout",
					message: "Shadow Git directory must reside outside the user checkout.",
				}),
			);
		}

		const tempIndex = join(shadowGitDir, `index.${hexEncode(randomBytes(8))}.tmp`);
		const cleanupIndex = Effect.tryPromise({
			try: async () => {
				try {
					await unlink(tempIndex);
				} catch (error) {
					if (!isErrnoCode(error, "ENOENT")) throw error;
				}
			},
			catch: () => undefined,
		}).pipe(Effect.ignore);

		return yield* Effect.gen(function* () {
			const shadowEnv: Record<string, string> = {
				GIT_DIR: shadowGitDir,
				GIT_WORK_TREE: checkoutRoot,
				GIT_INDEX_FILE: tempIndex,
				GIT_AUTHOR_NAME: "Hudson Shadow Checkpoint",
				GIT_AUTHOR_EMAIL: "shadow@hudson.local",
				GIT_COMMITTER_NAME: "Hudson Shadow Checkpoint",
				GIT_COMMITTER_EMAIL: "shadow@hudson.local",
				GIT_AUTHOR_DATE: `${Math.floor(nowMs / 1000)} +0000`,
				GIT_COMMITTER_DATE: `${Math.floor(nowMs / 1000)} +0000`,
			};
			const gitOpts: GitCommandOptions = {
				cwd: checkoutRoot,
				env: shadowEnv,
				...(request.signal !== undefined ? { signal: request.signal } : {}),
			};

			yield* runGitCommand(["add", "--all", "--", "."], gitOpts).pipe(
				Effect.flatMap((res) => assertGitSuccess(res, "shadow git add")),
			);

			if (request.excludes && request.excludes.length > 0) {
				const indexedOut = yield* runGitCommand(["ls-files", "-z"], gitOpts).pipe(
					Effect.flatMap((res) => assertGitSuccess(res, "shadow git ls-files")),
				);
				const excludeGlobs = request.excludes.map((pattern) => new Bun.Glob(pattern));
				const toRemove = indexedOut.stdout
					.split("\0")
					.filter((file) => file.length > 0 && excludeGlobs.some((glob) => glob.match(file)));
				if (toRemove.length > 0) {
					yield* runGitCommand(
						["rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...toRemove],
						gitOpts,
					).pipe(Effect.flatMap((res) => assertGitSuccess(res, "shadow git exclude")));
				}
			}

			const treeOut = yield* runGitCommand(["write-tree"], gitOpts).pipe(
				Effect.flatMap((res) => assertGitSuccess(res, "shadow git write-tree")),
			);
			const treeSha = treeOut.stdout.trim();

			const commitArgs = [
				"commit-tree",
				treeSha,
				...(request.parentCommit ? ["-p", request.parentCommit] : []),
				"-m",
				request.message ?? "hudson shadow checkpoint",
			];
			const commitOut = yield* runGitCommand(commitArgs, gitOpts).pipe(
				Effect.flatMap((res) => assertGitSuccess(res, "shadow git commit-tree")),
			);
			const commitSha = commitOut.stdout.trim();

			if (request.refName) {
				yield* runGitCommand(["update-ref", request.refName, commitSha], gitOpts).pipe(
					Effect.flatMap((res) => assertGitSuccess(res, "shadow git update-ref")),
				);
			}

			let changedPaths: readonly string[] = [];
			if (request.parentCommit) {
				const diffNames = yield* runGitCommand(
					[
						"diff-tree",
						"--no-commit-id",
						"--name-only",
						"-r",
						"-z",
						request.parentCommit,
						commitSha,
					],
					gitOpts,
				).pipe(Effect.flatMap((res) => assertGitSuccess(res, "shadow git diff-tree")));
				changedPaths = diffNames.stdout
					.split("\0")
					.filter((item) => item.length > 0)
					.sort();
			} else {
				const entries = yield* listShadowTreeEntries(shadowGitDir, commitSha, request.signal);
				changedPaths = [...entries.keys()].sort();
			}

			return {
				commitSha,
				treeSha,
				capturedAtMs: nowMs,
				changedPaths,
			};
		}).pipe(Effect.ensuring(cleanupIndex));
	});
}

async function pruneEmptyParents(filePath: string, checkoutRoot: string): Promise<void> {
	let cursor = dirname(filePath);
	while (cursor !== checkoutRoot && cursor.startsWith(`${checkoutRoot}${sep}`)) {
		try {
			const remaining = await readdir(cursor);
			if (remaining.length > 0) break;
			await rm(cursor, { recursive: false });
		} catch {
			break;
		}
		cursor = dirname(cursor);
	}
}

export function restoreShadowCommit(
	request: ShadowRestoreRequest,
): Effect.Effect<ShadowRestoreResult, ScmError> {
	return Effect.gen(function* () {
		const checkoutRoot = yield* Effect.tryPromise({
			try: () => realpath(request.checkout),
			catch: (error) =>
				new ScmError({
					code: "not_a_repo",
					message: error instanceof Error ? error.message : String(error),
				}),
		});
		const shadowGitDir = yield* Effect.tryPromise({
			try: () => realpath(request.shadowGitDir),
			catch: (error) =>
				new ScmError({
					code: "not_a_repo",
					message: error instanceof Error ? error.message : String(error),
				}),
		});

		const targetEntries = yield* listShadowTreeEntries(
			shadowGitDir,
			request.targetCommit,
			request.signal,
		);
		const baselineEntries = request.baselineCommit
			? yield* listShadowTreeEntries(shadowGitDir, request.baselineCommit, request.signal)
			: undefined;
		const currentFiles = yield* Effect.tryPromise({
			try: () => listWorkingTreeFiles(checkoutRoot),
			catch: (error) =>
				new ScmError({
					code: "command_failed",
					message: error instanceof Error ? error.message : String(error),
				}),
		});

		const protectOwnerEdits = request.protectOwnerEdits !== false;
		const allPaths = new Set<string>(
			request.paths ?? [...targetEntries.keys(), ...currentFiles.keys()],
		);
		if (baselineEntries && !request.paths) {
			for (const path of baselineEntries.keys()) allPaths.add(path);
		}
		if (request.expectedFileHashes && !request.paths) {
			for (const path of Object.keys(request.expectedFileHashes)) allPaths.add(path);
		}

		const restoredPaths: string[] = [];
		const removedPaths: string[] = [];
		const skippedOwnerEdits: string[] = [];

		for (const filePath of [...allPaths].sort()) {
			const checked = yield* assertInCheckout(checkoutRoot, filePath);
			const currentHash = currentFiles.get(filePath) ?? null;
			const targetEntry = targetEntries.get(filePath);
			const targetHash = targetEntry
				? yield* readShadowBlobSha256(shadowGitDir, targetEntry.oid, request.signal)
				: null;

			if (currentHash === targetHash) continue;

			if (protectOwnerEdits) {
				let ownerEdited = false;
				if (request.expectedFileHashes && Object.hasOwn(request.expectedFileHashes, filePath)) {
					const expectedHash = request.expectedFileHashes[filePath] ?? null;
					if (currentHash !== expectedHash) {
						ownerEdited = true;
					}
				} else if (baselineEntries !== undefined) {
					const baselineEntry = baselineEntries.get(filePath);
					const baselineHash = baselineEntry
						? yield* readShadowBlobSha256(shadowGitDir, baselineEntry.oid, request.signal)
						: null;
					if (currentHash !== baselineHash) {
						ownerEdited = true;
					}
				}
				if (ownerEdited) {
					skippedOwnerEdits.push(filePath);
					continue;
				}
			}

			if (targetEntry) {
				const blob = yield* runGitCommand(
					["--git-dir", shadowGitDir, "cat-file", "blob", targetEntry.oid],
					{
						cwd: shadowGitDir,
						...(request.signal !== undefined ? { signal: request.signal } : {}),
					},
				).pipe(Effect.flatMap((res) => assertGitSuccess(res, `restore blob ${filePath}`)));
				yield* Effect.tryPromise({
					try: async () => {
						await mkdir(dirname(checked.absolutePath), { recursive: true });
						await writeFile(checked.absolutePath, blob.stdoutBytes);
						const mode = targetEntry.mode === "100755" ? 0o755 : 0o644;
						await chmod(checked.absolutePath, mode);
					},
					catch: (error) =>
						new ScmError({
							code: "command_failed",
							message: `Failed to restore ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				restoredPaths.push(filePath);
			} else if (currentHash !== null) {
				yield* Effect.tryPromise({
					try: async () => {
						await unlink(checked.absolutePath);
						await pruneEmptyParents(checked.absolutePath, checkoutRoot);
					},
					catch: (error) =>
						new ScmError({
							code: "command_failed",
							message: `Failed to remove ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
						}),
				});
				removedPaths.push(filePath);
			}
		}

		return {
			targetCommit: request.targetCommit,
			restoredPaths,
			removedPaths,
			skippedOwnerEdits,
		};
	});
}

function formatCheckReportTail(output: string): string {
	return boundOutput(output.trimEnd(), {
		maxLines: CHECK_REPORT_MAX_LINES,
		maxBytes: CHECK_REPORT_MAX_BYTES,
		retain: "tail",
	}).text;
}

export function selectWorkspaceChecks(
	checks: readonly WorkspaceCheckConfig[],
	phase: WorkspaceCheckPhase,
	changedPaths: readonly string[],
): readonly SelectedWorkspaceCheck[] {
	const normalizedPaths = changedPaths.map((path) => {
		const posix = path.replaceAll("\\", "/");
		return posix.startsWith("./") ? posix.slice(2) : posix;
	});
	const selected: SelectedWorkspaceCheck[] = [];
	for (let index = 0; index < checks.length; index++) {
		const check = checks[index];
		if (!check || check.when !== phase) continue;
		const patterns = check.files?.map((pattern) => new Bun.Glob(pattern));
		const matchedPaths = normalizedPaths.filter(
			(path) => !patterns || patterns.some((glob) => glob.match(path)),
		);
		if ((patterns !== undefined || phase === "after-edit") && matchedPaths.length === 0) {
			continue;
		}
		selected.push({
			index,
			check,
			matchedPaths,
			timeoutSeconds: check.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS,
		});
	}
	return selected;
}

function runSelectedChecks(
	checks: readonly WorkspaceCheckConfig[],
	phase: WorkspaceCheckPhase,
	changedPaths: readonly string[],
	runner: WorkspaceCheckRunner,
	signal?: AbortSignal,
): Effect.Effect<readonly WorkspaceCheckReport[], ScmError> {
	return Effect.gen(function* () {
		const selected = selectWorkspaceChecks(checks, phase, changedPaths);
		const reports: WorkspaceCheckReport[] = [];
		for (const item of selected) {
			const outcome = yield* runner(item, signal);
			const tail = formatCheckReportTail(outcome.output);
			const status =
				outcome.state === "completed"
					? "passed"
					: outcome.exitCode === null
						? "interrupted"
						: `exited with code ${outcome.exitCode}`;
			const failed = outcome.state !== "completed";
			reports.push({
				name: item.check.name,
				failed,
				status,
				tail,
				text: `${item.check.name}: ${status}${tail.length > 0 ? `\n${tail}` : ""}`,
			});
		}
		return reports;
	});
}

export function parseReviewFindings(message: string): ReviewFindings | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(message);
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const obj = parsed as Record<string, unknown>;
	if (obj.overall !== "ready" && obj.overall !== "not_ready") return undefined;
	if (typeof obj.explanation !== "string" || obj.explanation.trim().length === 0) return undefined;
	if (!Array.isArray(obj.findings)) return undefined;
	const findings: ReviewFinding[] = [];
	for (const rawFinding of obj.findings) {
		if (rawFinding === null || typeof rawFinding !== "object" || Array.isArray(rawFinding)) {
			return undefined;
		}
		const item = rawFinding as Record<string, unknown>;
		if (typeof item.title !== "string" || item.title.trim().length === 0) return undefined;
		if (typeof item.body !== "string" || item.body.trim().length === 0) return undefined;
		if (
			item.severity !== undefined &&
			item.severity !== "high" &&
			item.severity !== "medium" &&
			item.severity !== "low"
		) {
			return undefined;
		}
		if (
			item.location === null ||
			typeof item.location !== "object" ||
			Array.isArray(item.location)
		) {
			return undefined;
		}
		const loc = item.location as Record<string, unknown>;
		if (
			typeof loc.path !== "string" ||
			loc.path.trim().length === 0 ||
			typeof loc.startLine !== "number" ||
			!Number.isSafeInteger(loc.startLine) ||
			loc.startLine < 1 ||
			typeof loc.endLine !== "number" ||
			!Number.isSafeInteger(loc.endLine) ||
			loc.endLine < loc.startLine
		) {
			return undefined;
		}
		findings.push({
			title: item.title,
			body: item.body,
			...(item.severity !== undefined ? { severity: item.severity } : {}),
			location: {
				path: loc.path,
				startLine: loc.startLine,
				endLine: loc.endLine,
			},
		});
	}
	return {
		overall: obj.overall,
		explanation: obj.explanation,
		findings,
	};
}

export function checkBeforePublish(
	request: PublishGateRequest,
): Effect.Effect<PublishGateResult, ScmError> {
	return Effect.gen(function* () {
		const observedTreeSha =
			request.observedTreeSha ??
			(yield* readTreeSha(request.checkout, "HEAD", {
				...(request.signal !== undefined ? { signal: request.signal } : {}),
			}));

		if (observedTreeSha !== request.expectedTreeSha) {
			return yield* Effect.fail(
				new ScmError({
					code: "tree_mismatch",
					message: `Workspace tree SHA ${observedTreeSha} does not match expected publish tree ${request.expectedTreeSha}.`,
				}),
			);
		}

		let checkReports: readonly WorkspaceCheckReport[] = [];
		if (request.checks && request.checks.length > 0 && request.runCheck) {
			checkReports = yield* runSelectedChecks(
				request.checks,
				"before-publish",
				request.changedPaths ?? [],
				request.runCheck,
				request.signal,
			);
			const failedChecks = checkReports.filter((report) => report.failed);
			if (failedChecks.length > 0) {
				return yield* Effect.fail(
					new ScmError({
						code: "command_failed",
						message: `Before-publish checks failed:\n${failedChecks.map((r) => r.text).join("\n")}`,
					}),
				);
			}
		}

		if (request.reviewPolicy === "off") {
			return {
				allowed: true,
				treeSha: observedTreeSha,
				checkReports,
			};
		}

		if (!request.review) {
			if (request.reviewPolicy === "advise") {
				return {
					allowed: true,
					treeSha: observedTreeSha,
					checkReports,
					reviewSummary: "Advisory review was not attached.",
				};
			}
			return yield* Effect.fail(
				new ScmError({
					code: "review_required",
					message: "A review matching the publish tree is required before publishing.",
				}),
			);
		}

		if (request.review.treeSha !== request.expectedTreeSha) {
			return yield* Effect.fail(
				new ScmError({
					code: "tree_mismatch",
					message: `The review belongs to Git tree ${request.review.treeSha}, expected ${request.expectedTreeSha}.`,
				}),
			);
		}

		const findings = parseReviewFindings(request.review.message);
		if (!findings) {
			if (request.reviewPolicy === "advise") {
				return {
					allowed: true,
					treeSha: observedTreeSha,
					checkReports,
					reviewSummary: "The reviewer returned invalid ReviewFindings JSON.",
				};
			}
			return yield* Effect.fail(
				new ScmError({
					code: "review_required",
					message: "The reviewer returned invalid ReviewFindings JSON.",
				}),
			);
		}

		if (findings.overall === "ready" || request.reviewPolicy === "advise") {
			return {
				allowed: true,
				treeSha: observedTreeSha,
				checkReports,
				findings,
				reviewSummary: `Reviewer reported ${findings.overall}: ${findings.explanation}`,
			};
		}

		if (
			request.ownerDismissal !== undefined &&
			request.ownerDismissal.treeSha === request.expectedTreeSha &&
			request.ownerDismissal.reason.trim().length > 0
		) {
			return {
				allowed: true,
				treeSha: observedTreeSha,
				checkReports,
				findings,
				reviewSummary: "Owner dismissed review findings for this tree.",
				dismissalNote: request.ownerDismissal.reason.trim(),
			};
		}

		const reasons = new Map<number, string>();
		for (const item of request.review.retained ?? []) {
			if (
				!Number.isSafeInteger(item.finding) ||
				!findings.findings[item.finding] ||
				item.reason.trim().length === 0 ||
				reasons.has(item.finding)
			) {
				return yield* Effect.fail(
					new ScmError({
						code: "review_required",
						message: "Invalid author response to review findings.",
					}),
				);
			}
			reasons.set(item.finding, item.reason.trim());
		}

		if (reasons.size === 0 || reasons.size !== findings.findings.length) {
			return yield* Effect.fail(
				new ScmError({
					code: "review_required",
					message: `Reviewer reported not_ready: ${findings.explanation}`,
				}),
			);
		}

		const dismissalNote =
			"## Review findings retained by the author\n\n" +
			findings.findings
				.map((finding, i) => `- ${finding.title}: ${reasons.get(i) ?? ""}`)
				.join("\n");

		return {
			allowed: true,
			treeSha: observedTreeSha,
			checkReports,
			findings,
			reviewSummary: "The author retained the reviewed findings with reasons.",
			dismissalNote,
		};
	});
}

function hasAsciiControlCharacter(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function parseGitRemoteUrl(remote: string, checkout: string): URL {
	const invalid = (): ScmError =>
		new ScmError({ code: "command_failed", message: "Unsupported Git remote location." });
	if (
		remote.length === 0 ||
		remote.startsWith("-") ||
		hasAsciiControlCharacter(remote) ||
		/^[\w+-]+::/u.test(remote)
	) {
		throw invalid();
	}
	let normalized = remote;
	if (!normalized.includes("://")) {
		if (/^(?:https?|ssh|git|file):/iu.test(normalized)) throw invalid();
		const scp = /^(?:[^@/\s:]+@)?(\[[^\]]+\]|[^:/\s@]+):(.+)$/u.exec(normalized);
		if (scp?.[1] && scp[2]) {
			normalized = `ssh://${scp[1]}/${scp[2].replace(/^\/+/u, "")}`;
		} else {
			return pathToFileURL(resolve(checkout, normalized));
		}
	}
	let url: URL;
	try {
		url = new URL(normalized);
	} catch {
		throw invalid();
	}
	if (!["http:", "https:", "ssh:", "git:", "file:"].includes(url.protocol)) {
		throw invalid();
	}
	url.username = "";
	url.password = "";
	url.search = "";
	url.hash = "";
	if (
		(url.protocol === "ssh:" && url.port === "22") ||
		(url.protocol === "git:" && url.port === "9418")
	) {
		url.port = "";
	}
	return url;
}

export function resolveRepositoryRef(
	location: RepositoryLocation,
): Effect.Effect<RepositoryRef, ScmError> {
	return Effect.try({
		try: () => {
			if (!isAbsolute(location.checkout) || location.localIdentity.length === 0) {
				throw new ScmError({
					code: "not_a_repo",
					message: "A repository requires an absolute checkout and a stable local identity.",
				});
			}
			const hashString = (value: string): string => hexEncode(sha256(utf8Encoder.encode(value)));
			const branchField =
				location.defaultBranch !== undefined ? { defaultBranch: location.defaultBranch } : {};
			if (location.remote === undefined) {
				return {
					repositoryId: `git:${hashString(`local:${location.localIdentity}`)}`,
					provider: "generic-git" as const,
					host: "",
					...branchField,
				};
			}
			const url = parseGitRemoteUrl(location.remote, location.checkout);
			const hostname = url.hostname.toLowerCase();
			const host = url.host.toLowerCase();
			const provider: ScmProvider =
				url.protocol === "file:"
					? "generic-git"
					: (location.providers?.get(host) ??
						(hostname === "github.com"
							? "github"
							: hostname === "gitlab.com"
								? "gitlab"
								: "generic-git"));
			const path = url.pathname.replace(/^\/+|\/+$/gu, "").replace(/\.git$/iu, "");
			const pieces = path.split("/");
			if (path.length === 0 || pieces.some((piece) => piece.length === 0)) {
				throw new ScmError({
					code: "command_failed",
					message: "Git remote has no usable repository path.",
				});
			}
			if (
				provider !== "generic-git" &&
				(pieces.length < 2 || (provider === "github" && pieces.length !== 2))
			) {
				throw new ScmError({
					code: "command_failed",
					message: "Provider remote requires a repository owner and name.",
				});
			}
			const name = pieces.pop();
			const owner = pieces.join("/");
			const identity = `${host}/${path}`;
			const repositoryId =
				provider === "github"
					? `gh:${identity.toLowerCase()}`
					: provider === "gitlab"
						? `gl:${identity}`
						: `git:${hashString(url.protocol === "file:" ? url.href : identity)}`;
			return {
				repositoryId,
				provider,
				host,
				...(owner.length > 0 ? { owner } : {}),
				...(name !== undefined && name.length > 0 ? { name } : {}),
				...branchField,
				remoteUrl: url.href,
			};
		},
		catch: (error) =>
			error instanceof ScmError
				? error
				: new ScmError({
						code: "command_failed",
						message: error instanceof Error ? error.message : String(error),
					}),
	});
}

function createGitWorkspaceHelper(): GitWorkspaceService {
	return {
		assertInCheckout: (checkout, targetPath) => assertInCheckout(checkout, targetPath),
		runGit: (args, options) => runGitCommand(args, options),
		inspectStatus: (checkout, options) => inspectWorkspaceStatus(checkout, options),
		inspectDiff: (checkout, scope, options) => inspectWorkspaceDiff(checkout, scope, options),
		inspectWorktrees: (checkout, options) => inspectWorkspaceWorktrees(checkout, options),
		readTreeSha: (checkout, ref, options) => readTreeSha(checkout, ref, options),
		captureShadowCommit: (request) => captureShadowCommit(request),
		restoreShadowCommit: (request) => restoreShadowCommit(request),
		checkBeforePublish: (request) => checkBeforePublish(request),
	};
}

export const GitWorkspaceLive: Layer.Layer<GitWorkspace> = Layer.succeed(
	GitWorkspace,
	createGitWorkspaceHelper(),
);

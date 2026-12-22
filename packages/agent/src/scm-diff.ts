import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { hasForbiddenGitSegment } from "./scm-safety.ts";
import { ScmError } from "./types.ts";

export const DIFF_MAX_FILES = 300;
export const DIFF_MAX_FILE_BYTES = 256 * 1024;
export const DIFF_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const DIFF_PATCH_SLACK_BYTES = 256 * 1024;

interface DiffGitResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

interface DiffGitOptions {
	readonly cwd: string;
	readonly maxStdoutBytes?: number;
	readonly allowStdoutTruncation?: boolean;
	readonly signal?: AbortSignal;
}

type DiffScope =
	| "working"
	| "staged"
	| "branch"
	| { readonly commit: string }
	| { readonly from: string; readonly to: string };

interface DiffOptions {
	readonly baseCommit?: string;
	readonly paths?: readonly string[];
	readonly statOnly?: boolean;
	readonly maxFiles?: number;
	readonly maxFileBytes?: number;
	readonly maxTotalBytes?: number;
	readonly signal?: AbortSignal;
}

interface DiffDeps {
	readonly runGit: (
		args: readonly string[],
		options: DiffGitOptions,
	) => Effect.Effect<DiffGitResult, ScmError>;
	readonly assertSuccess: (
		result: DiffGitResult,
		context: string,
		allowDiffExitOne?: boolean,
	) => Effect.Effect<DiffGitResult, ScmError>;
	readonly assertInCheckout: (
		checkout: string,
		targetPath: string,
	) => Effect.Effect<{ readonly relativePath: string }, ScmError>;
	readonly inspectBranchBase: (
		root: string,
		options?: { readonly baseRef?: string; readonly signal?: AbortSignal },
	) => Effect.Effect<
		{ readonly base: { readonly commit: string } | null; readonly head: string | null },
		ScmError
	>;
}

function boundDiffPatch(patchText: string, maxTotalBytes: number): string {
	if (Buffer.byteLength(patchText, "utf8") <= maxTotalBytes) return patchText;
	const sliced = Buffer.from(patchText, "utf8").subarray(0, maxTotalBytes).toString("utf8");
	const lastFile = sliced.lastIndexOf("\ndiff --git ");
	const lastHunk = sliced.lastIndexOf("\n@@ ");
	const cut =
		lastFile > 0 ? lastFile + 1 : lastHunk > 0 ? lastHunk + 1 : sliced.lastIndexOf("\n") + 1;
	const kept = cut > 0 ? sliced.slice(0, cut) : sliced;
	return `${kept.trimEnd()}\n... [diff truncated at ${maxTotalBytes} byte budget]\n`;
}

function readTreeBlobSizes(
	deps: DiffDeps,
	root: string,
	treeRef: string,
	signal?: AbortSignal,
): Effect.Effect<ReadonlyMap<string, number>, ScmError> {
	return deps
		.runGit(["ls-tree", "-r", "-l", "-z", treeRef], {
			cwd: root,
			...(signal !== undefined ? { signal } : {}),
		})
		.pipe(
			Effect.map((out) => {
				const sizes = new Map<string, number>();
				if (out.exitCode !== 0) return sizes;
				for (const rec of out.stdout.split("\0")) {
					const tab = rec.indexOf("\t");
					if (tab < 0) continue;
					const parts = rec.slice(0, tab).trim().split(/\s+/u);
					const size = Number(parts[3]);
					if (parts[1] === "blob" && Number.isFinite(size)) sizes.set(rec.slice(tab + 1), size);
				}
				return sizes;
			}),
		);
}

export function inspectBoundedWorkspaceDiff(
	deps: DiffDeps,
	checkout: string,
	scope: DiffScope,
	options?: DiffOptions,
): Effect.Effect<string, ScmError> {
	return Effect.gen(function* () {
		const root = yield* Effect.tryPromise({
			try: () => realpath(checkout),
			catch: (e) =>
				new ScmError({ code: "not_a_repo", message: e instanceof Error ? e.message : String(e) }),
		});
		const safePaths: string[] = [];
		for (const rawPath of options?.paths ?? []) {
			safePaths.push((yield* deps.assertInCheckout(root, rawPath)).relativePath);
		}
		const statOnly = options?.statOnly === true;
		const maxFiles = options?.maxFiles ?? DIFF_MAX_FILES;
		const maxFileBytes = options?.maxFileBytes ?? DIFF_MAX_FILE_BYTES;
		const maxTotalBytes = options?.maxTotalBytes ?? DIFF_MAX_TOTAL_BYTES;
		const formatArgs = [
			statOnly ? "--stat" : "--patch",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
		];
		const pathArgs = safePaths.length > 0 ? ["--", ...safePaths] : [];
		const gitOpts: DiffGitOptions = {
			cwd: root,
			maxStdoutBytes: maxTotalBytes + DIFF_PATCH_SLACK_BYTES,
			allowStdoutTruncation: true,
			...(options?.signal !== undefined ? { signal: options.signal } : {}),
		};

		const filterLarge = (
			changed: readonly string[],
			sizeMaps: readonly ReadonlyMap<string, number>[],
			checkWorking: boolean,
		) =>
			Effect.tryPromise({
				try: async () => {
					const eligible: string[] = [];
					const notices: string[] = [];
					for (const file of changed.slice(0, maxFiles)) {
						let oversized: number | undefined;
						for (const m of sizeMaps) {
							const s = m.get(file);
							if (s !== undefined && s > maxFileBytes) oversized = Math.max(oversized ?? 0, s);
						}
						if (checkWorking && oversized === undefined && !hasForbiddenGitSegment(file)) {
							try {
								const st = await lstat(join(root, file));
								if (st.isFile() && st.size > maxFileBytes) oversized = st.size;
							} catch {}
						}
						if (oversized !== undefined) {
							notices.push(
								`diff --git a/${file} b/${file}\n--- TooLarge: ${file} (${oversized} bytes > ${maxFileBytes}) ---\n`,
							);
						} else {
							eligible.push(file);
						}
					}
					return { eligible, notices, omittedFiles: Math.max(0, changed.length - maxFiles) };
				},
				catch: (e) =>
					new ScmError({
						code: "command_failed",
						message: e instanceof Error ? e.message : String(e),
					}),
			});

		const runBoundedPatch = (
			nameCmd: readonly string[],
			patchBaseArgs: readonly string[],
			treeRefs: readonly string[],
			checkWorking: boolean,
			label: string,
		) =>
			Effect.gen(function* () {
				if (statOnly) {
					const res = yield* deps
						.runGit([...patchBaseArgs, ...pathArgs], gitOpts)
						.pipe(Effect.flatMap((r) => deps.assertSuccess(r, label)));
					return boundDiffPatch(res.stdout, maxTotalBytes);
				}
				const namesRes = yield* deps
					.runGit([...nameCmd, ...pathArgs], gitOpts)
					.pipe(Effect.flatMap((r) => deps.assertSuccess(r, `${label} names`)));
				const changed = namesRes.stdout.split("\0").filter(Boolean);
				const sizeMaps: ReadonlyMap<string, number>[] = [];
				for (const ref of treeRefs)
					sizeMaps.push(yield* readTreeBlobSizes(deps, root, ref, options?.signal));
				const { eligible, notices, omittedFiles } = yield* filterLarge(
					changed,
					sizeMaps,
					checkWorking,
				);
				const parts = [...notices];
				if (eligible.length > 0) {
					const res = yield* deps
						.runGit([...patchBaseArgs, "--", ...eligible], gitOpts)
						.pipe(Effect.flatMap((r) => deps.assertSuccess(r, label)));
					parts.unshift(res.stdout);
				}
				if (omittedFiles > 0)
					parts.push(`... [${omittedFiles} more files omitted beyond ${maxFiles} file cap]\n`);
				return boundDiffPatch(parts.join(""), maxTotalBytes);
			});

		if (typeof scope === "object" && "commit" in scope) {
			const verified = yield* deps
				.runGit(
					["rev-parse", "--verify", "--quiet", "--end-of-options", `${scope.commit}^{commit}`],
					gitOpts,
				)
				.pipe(Effect.flatMap((res) => deps.assertSuccess(res, `resolve commit ${scope.commit}`)));
			const sha = verified.stdout.trim();
			return yield* runBoundedPatch(
				["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", sha],
				["show", "--format=", "--first-parent", "--root", ...formatArgs, sha],
				[sha],
				false,
				"git show",
			);
		}
		if (typeof scope === "object" && "from" in scope) {
			return yield* runBoundedPatch(
				["diff", "--name-only", "-z", scope.from, scope.to],
				["diff", ...formatArgs, scope.from, scope.to],
				[scope.from, scope.to],
				false,
				"git diff range",
			);
		}
		if (scope === "staged") {
			return yield* runBoundedPatch(
				["diff", "--cached", "--name-only", "-z"],
				["diff", "--cached", ...formatArgs],
				["HEAD"],
				true,
				"git diff --cached",
			);
		}
		if (scope === "branch") {
			const status = yield* deps.inspectBranchBase(root, {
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
			return yield* runBoundedPatch(
				["diff", "--name-only", "-z", `${baseCommit}...${status.head}`],
				["diff", ...formatArgs, `${baseCommit}...${status.head}`],
				[baseCommit, status.head],
				false,
				"git diff branch",
			);
		}
		const headCheck = yield* deps.runGit(
			["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD"],
			gitOpts,
		);
		let baseRef = headCheck.exitCode === 0 ? headCheck.stdout.trim() : "";
		if (baseRef.length === 0) {
			const emptyTree = yield* deps
				.runGit(["hash-object", "-t", "tree", "/dev/null"], gitOpts)
				.pipe(Effect.flatMap((res) => deps.assertSuccess(res, "git hash-object empty tree")));
			baseRef = emptyTree.stdout.trim();
		}
		const trackedOut = yield* runBoundedPatch(
			["diff", "--name-only", "-z", baseRef],
			["diff", ...formatArgs, baseRef],
			[baseRef],
			true,
			"git diff working",
		);
		const untrackedRes = yield* deps
			.runGit(["ls-files", "--others", "--exclude-standard", "-z", ...pathArgs], gitOpts)
			.pipe(Effect.flatMap((res) => deps.assertSuccess(res, "git ls-files untracked")));
		const untrackedFiles = untrackedRes.stdout.split("\0").filter((item) => item.length > 0);
		const patches = [trackedOut];
		let totalBytes = Buffer.byteLength(trackedOut, "utf8");
		for (const file of untrackedFiles.slice(0, maxFiles)) {
			if (totalBytes >= maxTotalBytes) break;
			if (!statOnly) {
				const st = yield* Effect.tryPromise({
					try: () => lstat(join(root, file)),
					catch: () => new ScmError({ code: "command_failed", message: `stat failed: ${file}` }),
				}).pipe(Effect.option);
				if (st._tag === "Some" && st.value.isFile() && st.value.size > maxFileBytes) {
					const note = `diff --git a/${file} b/${file}\n--- TooLarge: ${file} (${st.value.size} bytes > ${maxFileBytes}) ---\n`;
					patches.push(note);
					totalBytes += Buffer.byteLength(note, "utf8");
					continue;
				}
			}
			const patch = yield* deps
				.runGit(["diff", "--no-index", ...formatArgs, "--", "/dev/null", file], gitOpts)
				.pipe(Effect.flatMap((res) => deps.assertSuccess(res, `git diff untracked ${file}`, true)));
			patches.push(patch.stdout);
			totalBytes += Buffer.byteLength(patch.stdout, "utf8");
		}
		return boundDiffPatch(patches.join(""), maxTotalBytes);
	});
}

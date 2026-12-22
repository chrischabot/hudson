import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
	THREAD_DIFF_OPEN_LINES_BUDGET,
	type ThreadDiffFileSummary,
	type ThreadDiffParams,
	type ThreadDiffResult,
	threadDiffContracts,
} from "@hudson/protocol/ssp/thread-diff";
import { inspectAndNeutralizeGitEnvSync, withNoExtDiffArgs } from "@hudson/shared/git-safety";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { validateRepoGitSafety } from "../executive-git.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";

const DIFF_MAX_FILES = 300;
const DIFF_MAX_FILE_BYTES = 256 * 1024;
const DIFF_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 30_000;

interface GitExecOutput {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
}

function runSandboxedGit(
	cwd: string,
	args: readonly string[],
	maxBytes = DIFF_MAX_TOTAL_BYTES,
): Effect.Effect<GitExecOutput, HostCallError> {
	return Effect.callback<GitExecOutput, HostCallError>((resume) => {
		const prepared = inspectAndNeutralizeGitEnvSync(cwd, {
			extraEnv: { PATH: process.env.PATH },
		});
		const fullArgs = [...prepared.argsPrefix, "-C", cwd, ...withNoExtDiffArgs(args)];
		// @guard:raw-spawn
		const child = spawn("git", fullArgs, {
			env: prepared.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let truncated = false;
		let settled = false;

		child.stdout.on("data", (chunk: Buffer) => {
			if (stdoutBytes >= maxBytes) {
				truncated = true;
				return;
			}
			const remaining = maxBytes - stdoutBytes;
			if (chunk.byteLength > remaining) {
				stdoutChunks.push(chunk.subarray(0, remaining));
				stdoutBytes += remaining;
				truncated = true;
			} else {
				stdoutChunks.push(chunk);
				stdoutBytes += chunk.byteLength;
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderrChunks.reduce((a, c) => a + c.byteLength, 0) < 16_384) {
				stderrChunks.push(chunk);
			}
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			resume(Effect.fail(new HostCallError({ code: "unavailable", message: err.message })));
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			resume(
				Effect.succeed({
					exitCode: code ?? 1,
					stdout: Buffer.concat(stdoutChunks).toString("utf8"),
					stderr: Buffer.concat(stderrChunks).toString("utf8"),
					truncated,
				}),
			);
		});
		return Effect.sync(() => {
			if (!settled) {
				settled = true;
				try {
					child.kill("SIGKILL");
				} catch {}
			}
		});
	}).pipe(
		Effect.timeoutOrElse({
			duration: Duration.millis(DIFF_TIMEOUT_MS),
			orElse: () =>
				Effect.fail(
					new HostCallError({
						code: "unavailable",
						message: "Git diff timed out after 30s budget.",
					}),
				),
		}),
	);
}

function parseThreadDiffSummary(patchText: string): readonly ThreadDiffFileSummary[] {
	const files: ThreadDiffFileSummary[] = [];
	const chunks = patchText.split(/^diff --git /mu);
	let cumulativeLines = 0;

	for (const chunk of chunks) {
		if (!chunk.trim()) continue;
		const lines = chunk.split(/\r?\n/u);
		const header = lines[0] ?? "";
		const pathMatch = /^a\/(.+?)\s+b\/(.+)$/u.exec(header);
		const filePath = (pathMatch?.[2] ?? pathMatch?.[1] ?? header).trim();
		if (!filePath) continue;

		let status: ThreadDiffFileSummary["status"] = "modified";
		let additions = 0;
		let deletions = 0;
		let bodyLines = 0;
		for (const line of lines.slice(1)) {
			if (line.startsWith("--- TooLarge:")) status = "too_large";
			else if (line.startsWith("new file mode")) status = "added";
			else if (line.startsWith("deleted file mode")) status = "deleted";
			else if (line.startsWith("rename from")) status = "renamed";
			else if (line.startsWith("+") && !line.startsWith("+++")) {
				additions += 1;
				bodyLines += 1;
			} else if (line.startsWith("-") && !line.startsWith("---")) {
				deletions += 1;
				bodyLines += 1;
			} else if (line.startsWith(" ")) {
				bodyLines += 1;
			}
		}
		const collapsedByDefault = cumulativeLines >= THREAD_DIFF_OPEN_LINES_BUDGET;
		cumulativeLines += bodyLines;
		files.push({
			path: filePath,
			status,
			additions,
			deletions,
			lines: bodyLines,
			collapsedByDefault,
		});
	}
	return files;
}

function validateSafePaths(paths: readonly string[] | undefined): readonly string[] {
	if (!paths) return [];
	const clean: string[] = [];
	for (const p of paths) {
		if (!p || p.includes("\0") || p.startsWith("/") || p.includes("..")) {
			throw new HostCallError({
				code: "forbidden",
				message: `Invalid diff path filter: ${p}`,
			});
		}
		clean.push(p);
	}
	return clean;
}

export const makeThreadDiffHandlers = (deps: SspDeps): SspHandlers => ({
	"thread.diff": contracted(
		(call) =>
			Effect.gen(function* () {
				const params = call.params as ThreadDiffParams;
				const row = yield* deps.store
					.read((tx) =>
						tx.get<{
							readonly directory_path: string;
							readonly lifecycle: string;
							readonly placement_state: string;
						}>(
							"SELECT directory_path, lifecycle, placement_state FROM threads WHERE thread_id = ?",
							params.threadId,
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!row || row.lifecycle === "deleted") {
					return yield* new HostCallError({
						code: "unknown_thread",
						message: `Thread ${params.threadId} not found`,
					});
				}
				if (row.placement_state !== "here") {
					return yield* new HostCallError({
						code: "fenced",
						message: `Thread ${params.threadId} is not placed on this host`,
					});
				}
				const dirStat = lstatSync(row.directory_path, { throwIfNoEntry: false });
				if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
					return yield* new HostCallError({
						code: "not_found",
						message: "Thread workspace directory does not exist.",
					});
				}
				const cwd = realpathSync(row.directory_path);
				const safety = validateRepoGitSafety(cwd);
				if (safety.status === "unsafe") {
					return yield* new HostCallError({ code: "forbidden", message: safety.message });
				}

				const safePaths = validateSafePaths(params.paths);
				const headRes = yield* runSandboxedGit(cwd, ["rev-parse", "--verify", "-q", "HEAD"]);
				const headRef = headRes.exitCode === 0 ? headRes.stdout.trim() : null;
				let baseRef: string | null = params.baseCommit ?? headRef;
				if (params.baseCommit && headRef) {
					const mb = yield* runSandboxedGit(cwd, ["merge-base", params.baseCommit, headRef]);
					if (mb.exitCode === 0 && mb.stdout.trim().length > 0) baseRef = mb.stdout.trim();
				}
				if (!baseRef) {
					const emptyTree = yield* runSandboxedGit(cwd, ["hash-object", "-t", "tree", "/dev/null"]);
					baseRef = emptyTree.stdout.trim() || null;
				}

				const formatArgs = [
					params.statOnly ? "--stat" : "--patch",
					"--no-color",
					"--no-ext-diff",
					"--no-textconv",
					"--ignore-submodules=dirty",
					"--submodule=short",
				];
				const pathTail = safePaths.length > 0 ? ["--", ...safePaths] : [];

				const namesRes = yield* runSandboxedGit(cwd, [
					"diff",
					"--name-only",
					"-z",
					...(baseRef ? [baseRef] : []),
					...pathTail,
				]);
				const changedFiles = namesRes.stdout.split("\0").filter(Boolean);
				const cappedFiles = changedFiles.slice(0, DIFF_MAX_FILES);
				const eligible: string[] = [];
				const notices: string[] = [];

				for (const relPath of cappedFiles) {
					const st = lstatSync(join(cwd, relPath), { throwIfNoEntry: false });
					if (st?.isFile() && st.size > DIFF_MAX_FILE_BYTES) {
						notices.push(
							`diff --git a/${relPath} b/${relPath}\n--- TooLarge: ${relPath} (${st.size} bytes > ${DIFF_MAX_FILE_BYTES}) ---\n`,
						);
					} else {
						eligible.push(relPath);
					}
				}

				let patchText = notices.join("");
				let truncated = changedFiles.length > DIFF_MAX_FILES;
				if (eligible.length > 0 || changedFiles.length === 0) {
					const diffRes = yield* runSandboxedGit(
						cwd,
						[
							"diff",
							...formatArgs,
							...(baseRef ? [baseRef] : []),
							...(eligible.length > 0 ? ["--", ...eligible] : pathTail),
						],
						DIFF_MAX_TOTAL_BYTES,
					);
					patchText = diffRes.stdout + (patchText ? `\n${patchText}` : "");
					truncated = truncated || diffRes.truncated;
				}

				const untrackedRes = yield* runSandboxedGit(cwd, [
					"ls-files",
					"--others",
					"--exclude-standard",
					"-z",
					...pathTail,
				]);
				const untracked = untrackedRes.stdout.split("\0").filter(Boolean);
				for (const file of untracked.slice(0, Math.max(0, DIFF_MAX_FILES - cappedFiles.length))) {
					if (Buffer.byteLength(patchText, "utf8") >= DIFF_MAX_TOTAL_BYTES) {
						truncated = true;
						break;
					}
					const st = lstatSync(join(cwd, file), { throwIfNoEntry: false });
					if (st?.isFile() && st.size > DIFF_MAX_FILE_BYTES) {
						patchText += `diff --git a/${file} b/${file}\n--- TooLarge: ${file} (${st.size} bytes > ${DIFF_MAX_FILE_BYTES}) ---\n`;
						continue;
					}
					const noIndex = yield* runSandboxedGit(cwd, [
						"diff",
						"--no-index",
						...formatArgs,
						"--",
						"/dev/null",
						file,
					]);
					patchText += noIndex.stdout;
					if (noIndex.truncated) truncated = true;
				}

				const files = parseThreadDiffSummary(patchText);
				const result: ThreadDiffResult = {
					threadId: params.threadId,
					baseRef,
					headRef,
					truncated,
					files,
					patch: patchText,
				};
				return result;
			}),
		deps.store,
		threadDiffContracts["thread.diff"],
	),
});

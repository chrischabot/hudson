import { existsSync, lstatSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { createTwoStepWorktreeSync } from "@hudson/shared/git-safety";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { isContainedPath, resolveCanonicalPath, validateRepoGitSafety } from "../executive-git.ts";
import { decodeRpParams, type RpDaemonDispatcherDeps, type RpHandlers } from "./context.ts";
import {
	baseGitEnv,
	resolveAuthorizedThreadRoots,
	resolveThreadCheckout,
	runGit,
} from "./workspace.ts";

const forbidden = () =>
	new HostCallError({
		code: "forbidden",
		message: "Predecessor root is not authorized for this thread.",
	});

const ownPrivateWorkspace = (threadCheckout: string, predecessor: string) => {
	const workspace = join(threadCheckout, "workspace");
	return (
		existsSync(workspace) &&
		!lstatSync(workspace).isSymbolicLink() &&
		realpathSync(workspace) === predecessor
	);
};

const snapshotTree = (repoTop: string, indexFile: string, nowMs: number) => {
	rmSync(indexFile, { force: true });
	const env = baseGitEnv(nowMs, { GIT_INDEX_FILE: indexFile });
	try {
		const steps = [["read-tree", "HEAD"], ["add", "--all", "--", "."], ["write-tree"]] as const;
		let tree = "";
		for (const args of steps) {
			const res = runGit(["-C", repoTop, ...args], { env });
			if (res.status !== 0) return undefined;
			tree = res.stdout.toString("utf8").trim();
		}
		return tree;
	} finally {
		rmSync(indexFile, { force: true });
	}
};

export const makeWorkspaceHandoffHandlers = (deps: RpDaemonDispatcherDeps): RpHandlers => ({
	"workspace.handoff": ({ params, nowMs, threadId }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeRpParams("workspace.handoff", params)) as {
				readonly bindingId: string;
				readonly conversationId: number;
				readonly predecessorRoot: string;
				readonly requestId: string;
			};
			const reqKey = `workspace_handoff_req:${threadId}:${decoded.requestId}`;
			const bindingKey = `workspace_binding:${threadId}:${decoded.bindingId}`;
			const existing = yield* deps.store.getKv(reqKey).pipe(Effect.mapError(mapStoreErr));
			if (existing !== undefined) return asRecord(existing);
			if (!decoded.predecessorRoot || decoded.predecessorRoot.includes("\0"))
				return yield* forbidden();
			const threadCheckout = yield* resolveThreadCheckout(deps, threadId);
			const authorizedRoots = yield* resolveAuthorizedThreadRoots(deps, threadId, threadCheckout);
			const binding = asRecord(
				yield* deps.store.getKv(bindingKey).pipe(Effect.mapError(mapStoreErr)),
			);
			const result = yield* Effect.try({
				try: () => {
					if (!existsSync(decoded.predecessorRoot)) {
						const canonicalMissing = resolveCanonicalPath(decoded.predecessorRoot);
						if (
							canonicalMissing === null ||
							!authorizedRoots.some((rootReal) => isContainedPath(rootReal, canonicalMissing))
						)
							throw forbidden();
						return { reason: "unavailable" as const };
					}
					const predReal = realpathSync(decoded.predecessorRoot);
					if (!authorizedRoots.some((rootReal) => isContainedPath(rootReal, predReal)))
						throw forbidden();
					if (!statSync(predReal).isDirectory()) return { reason: "unavailable" as const };
					const safety = validateRepoGitSafety(predReal, authorizedRoots);
					if (safety.status === "unsafe")
						throw new HostCallError({ code: "forbidden", message: safety.message });
					if (safety.status === "not_git") return { reason: "unavailable" as const };
					if (binding.isolation === "worktree" || ownPrivateWorkspace(threadCheckout, predReal))
						return { reason: "not_shared" as const };
					const env = baseGitEnv(nowMs);
					const topRes = runGit(["-C", predReal, "rev-parse", "--show-toplevel"], { env });
					if (topRes.status !== 0) return { reason: "unavailable" as const };
					const repoTop = realpathSync(topRes.stdout.toString("utf8").trim());
					if (
						!authorizedRoots.some((rootReal) => isContainedPath(rootReal, repoTop)) ||
						repoTop !== safety.repoTop
					)
						throw forbidden();
					const headRes = runGit(["-C", repoTop, "rev-parse", "--verify", "-q", "HEAD"], { env });
					if (headRes.status !== 0) return { reason: "unborn" as const };
					const head = headRes.stdout.toString("utf8").trim();
					const unmergedRes = runGit(["-C", repoTop, "ls-files", "--unmerged"], { env });
					if (unmergedRes.status === 0 && unmergedRes.stdout.toString("utf8").trim().length > 0)
						return { reason: "unmerged_index" as const };
					const subRes = runGit(["-C", repoTop, "submodule", "status"], { env });
					if (
						subRes.status === 0 &&
						subRes.stdout
							.toString("utf8")
							.split("\n")
							.some((line) => line.startsWith("+") || line.startsWith("-"))
					)
						return { reason: "dirty_submodules" as const };
					const stageRes = runGit(["-C", repoTop, "write-tree"], { env });
					if (stageRes.status !== 0) return { reason: "incomplete_snapshot" as const };
					const stage = stageRes.stdout.toString("utf8").trim();
					const worktreeDest = join(
						deps.layout ? deps.layout.home : dirname(deps.blobs.rootDir),
						"workspaces",
						threadId,
						`handoff-${sha256Hex(decoded.bindingId).slice(0, 12)}`,
					);
					ensurePrivateDirectorySync(dirname(worktreeDest), { recursive: true });
					const tree = snapshotTree(repoTop, `${worktreeDest}.index`, nowMs);
					if (tree === undefined) return { reason: "incomplete_snapshot" as const };
					let createdWorktree = false;
					if (!existsSync(worktreeDest)) {
						try {
							createTwoStepWorktreeSync({ repoTop, worktreeDest, targetRef: head, env });
							createdWorktree = true;
						} catch {
							return { reason: "unavailable" as const };
						}
					}
					for (const args of [
						["read-tree", "--reset", "-u", tree],
						["read-tree", stage],
					])
						if (runGit(["-C", worktreeDest, ...args], { env }).status !== 0) {
							if (createdWorktree) {
								runGit(["-C", repoTop, "worktree", "remove", "--force", worktreeDest], { env });
								rmSync(worktreeDest, { recursive: true, force: true });
							}
							return { reason: "incomplete_snapshot" as const };
						}
					return {
						handoff: "completed" as const,
						bindingId: decoded.bindingId,
						predecessorRoot: predReal,
						checkout: realpathSync(worktreeDest),
						head,
						cwdRelative: relative(repoTop, predReal).split(sep).join("/"),
					};
				},
				catch: (error) =>
					error instanceof HostCallError
						? error
						: new HostCallError({
								code: "unavailable",
								message: `Workspace handoff failed for thread ${threadId}`,
							}),
			});
			yield* deps.store
				.write((tx, txNowMs) => {
					const upsert = (key: string, value: unknown) =>
						tx.run(
							`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
							 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
							key,
							canonicalJson(value),
							txNowMs,
						);
					upsert(reqKey, result);
					if ("handoff" in result)
						upsert(bindingKey, {
							bindingId: decoded.bindingId,
							isolation: "worktree",
							predecessorRoot: result.predecessorRoot,
							checkout: result.checkout,
							head: result.head,
							threadCheckout,
							updatedAtMs: txNowMs,
						});
				})
				.pipe(Effect.mapError(mapStoreErr));
			return result;
		}),
});

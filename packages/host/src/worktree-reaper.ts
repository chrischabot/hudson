import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { inspectAndNeutralizeGitEnvSync } from "@hudson/shared/git-safety";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { HostStoreWorkerService } from "./store.ts";
import { WorktreeError } from "./worktree-service.ts";

interface ReapWorktreeCandidate {
	readonly repoRoot: string;
	readonly path: string;
	readonly branch: string | null;
	readonly prBranch: string | null;
	readonly prHeadSha: string | null;
	readonly mergedAtMs: number | null;
	readonly lastTurnMs: number | null;
	readonly isThreadBusy: boolean;
	readonly hasPendingQuestions: boolean;
	readonly sandboxed: boolean;
}

interface ReaperReport {
	readonly inspected: number;
	readonly removed: readonly string[];
	readonly skipped: readonly { readonly path: string; readonly reason: string }[];
	readonly recovered: readonly { readonly path: string; readonly state: CrashRecoveryState }[];
}

type CrashRecoveryState = "whole" | "recreated" | "deferred" | "partial" | "gone";

interface ReapIntent {
	readonly repoRoot: string;
	readonly path: string;
	readonly branch: string | null;
	readonly headSha: string | null;
	readonly deleting: boolean;
	readonly startedAtMs: number;
}

interface WorktreeReaperConfig {
	readonly enabled: boolean;
	readonly afterHours: number;
	readonly keepPolicy: "uncommitted_changes" | "any_local_files";
	readonly intentDir?: string;
	readonly store?: HostStoreWorkerService;
	readonly listCandidates?: () => Effect.Effect<readonly ReapWorktreeCandidate[], WorktreeError>;
}

export class WorktreeReaper extends Context.Service<
	WorktreeReaper,
	{
		readonly sweepNow: Effect.Effect<ReaperReport, WorktreeError>;
		readonly isRemoving: (path: string) => Effect.Effect<boolean>;
		readonly configure: (next: Partial<WorktreeReaperConfig>) => Effect.Effect<void>;
		readonly startSweepLoop: (options?: {
			readonly intervalMs?: number;
			readonly isShutdown?: () => boolean;
		}) => Effect.Effect<Fiber.Fiber<void, never>, never, Scope.Scope>;
	}
>()("@hudson/host/WorktreeReaper") {}

const DEFAULT_REAPER_CONFIG: WorktreeReaperConfig = {
	enabled: false,
	afterHours: 24,
	keepPolicy: "uncommitted_changes",
};
const DEFAULT_SWEEP_INTERVAL_MS = 3_600_000;

function runNeutralGit(cwd: string, args: readonly string[], timeoutMs = 15_000) {
	const safe = inspectAndNeutralizeGitEnvSync(cwd);
	return spawnSync("git", [...safe.argsPrefix, "-C", cwd, ...args], {
		env: safe.env,
		maxBuffer: 8 * 1024 * 1024,
		timeout: timeoutMs,
	});
}

function hasHiddenEditsSync(worktreePath: string): boolean {
	const res = runNeutralGit(worktreePath, ["ls-files", "-v", "-z"]);
	if (res.status !== 0) return true;
	const records = (res.stdout?.toString("utf8") ?? "").split("\0").filter(Boolean);
	for (const rec of records) {
		if (rec.length < 3 || rec[1] !== " ") continue;
		const tag = rec[0] ?? "";
		const filePath = rec.slice(2);
		if (tag >= "a" && tag <= "z") return true;
		if (tag === "S" && existsSync(join(worktreePath, filePath))) return true;
	}
	return false;
}

export function isInPullRequestSync(
	repoRoot: string,
	worktreeHead: string,
	prHeadSha: string,
): boolean {
	if (!worktreeHead || !prHeadSha) return false;
	if (worktreeHead === prHeadSha) return true;
	const res = runNeutralGit(repoRoot, ["merge-base", "--is-ancestor", worktreeHead, prHeadSha]);
	return res.status === 0;
}

function listWorktreesSync(repoRoot: string) {
	const res = runNeutralGit(repoRoot, ["worktree", "list", "--porcelain"]);
	if (res.status !== 0) return [];
	const out: {
		readonly path: string;
		readonly head: string | null;
		readonly branch: string | null;
		readonly locked: boolean;
	}[] = [];
	for (const block of (res.stdout?.toString("utf8") ?? "").trim().split(/\n\n+/u)) {
		if (!block) continue;
		let wtPath = "";
		let head: string | null = null;
		let branch: string | null = null;
		let locked = false;
		for (const line of block.split("\n")) {
			if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length);
			else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
			else if (line.startsWith("branch ")) {
				const raw = line.slice("branch ".length);
				branch = raw.startsWith("refs/heads/") ? raw.slice("refs/heads/".length) : raw;
			} else if (line === "locked" || line.startsWith("locked ")) locked = true;
		}
		if (wtPath) out.push({ path: wtPath, head, branch, locked });
	}
	return out;
}

function isDirtyOrGitlinkSync(
	worktreePath: string,
	keepPolicy: WorktreeReaperConfig["keepPolicy"],
	sandboxed: boolean,
): boolean {
	const status = runNeutralGit(worktreePath, ["status", "--porcelain", "-z"]);
	if (status.status !== 0) return true;
	const entries = (status.stdout?.toString("utf8") ?? "").split("\0").filter(Boolean);
	if (entries.length > 0) {
		if (keepPolicy === "any_local_files") return true;
		if (entries.some((e) => !e.startsWith("?? "))) return true;
	}
	if (sandboxed) {
		const ls = runNeutralGit(worktreePath, ["ls-files", "--stage", "-z"]);
		if (ls.status !== 0) return true;
		for (const rec of (ls.stdout?.toString("utf8") ?? "").split("\0")) {
			if (rec.startsWith("160000 ")) return true;
		}
	}
	return false;
}

function writeIntentAtomic(filePath: string, intent: ReapIntent): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(intent), { mode: 0o600 });
	renameSync(tmp, filePath);
}

function discoverCandidatesFromStore(
	store: HostStoreWorkerService,
): Effect.Effect<readonly ReapWorktreeCandidate[], WorktreeError> {
	return store
		.read((tx) => {
			const prs = tx.all<{ readonly value_json: string }>(
				"SELECT value_json FROM kv WHERE key LIKE 'pr_snapshot:%'",
			);
			const mergedByBranch = new Map<
				string,
				{ readonly headSha: string | null; readonly mergedAtMs: number | null }
			>();
			for (const row of prs) {
				try {
					const parsed = JSON.parse(row.value_json) as {
						readonly state?: unknown;
						readonly branch?: unknown;
						readonly headRefOid?: unknown;
						readonly mergedAtMs?: unknown;
						readonly updatedAtMs?: unknown;
					};
					if (parsed.state === "merged" && typeof parsed.branch === "string" && parsed.branch) {
						mergedByBranch.set(parsed.branch, {
							headSha: typeof parsed.headRefOid === "string" ? parsed.headRefOid : null,
							mergedAtMs:
								typeof parsed.mergedAtMs === "number"
									? parsed.mergedAtMs
									: typeof parsed.updatedAtMs === "number"
										? parsed.updatedAtMs
										: null,
						});
					}
				} catch {}
			}
			if (mergedByBranch.size === 0) return [];
			const threads = tx.all<{
				readonly thread_id: string;
				readonly directory_path: string;
				readonly updated_ms: number;
				readonly busy_runners: number;
				readonly pending_deliveries: number;
			}>(
				`SELECT
					t.thread_id,
					t.directory_path,
					t.updated_ms,
					(SELECT COUNT(*) FROM runners r WHERE r.thread_id = t.thread_id AND r.state IN ('spawning', 'connected', 'detached')) AS busy_runners,
					(SELECT COUNT(*) FROM deliveries d WHERE d.thread_id = t.thread_id AND d.state IN ('pending', 'handed')) AS pending_deliveries
				FROM threads t
				WHERE t.placement_state = 'here' AND t.lifecycle != 'deleted' AND t.directory_path != ''`,
			);
			const out: ReapWorktreeCandidate[] = [];
			for (const t of threads) {
				const wtPath = join(t.directory_path, "workspace");
				const checkPath = existsSync(join(wtPath, ".git")) ? wtPath : t.directory_path;
				if (!lstatSync(join(checkPath, ".git"), { throwIfNoEntry: false })?.isFile()) continue;
				const top = runNeutralGit(checkPath, ["rev-parse", "--show-toplevel"]);
				const branchRes = runNeutralGit(checkPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
				const commonRes = runNeutralGit(checkPath, ["rev-parse", "--git-common-dir"]);
				const branch = branchRes.status === 0 ? branchRes.stdout.toString("utf8").trim() : null;
				if (!branch || top.status !== 0 || commonRes.status !== 0) continue;
				const pr = mergedByBranch.get(branch);
				if (!pr) continue;
				const interRow = tx.get<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key = ?",
					`interactions:${t.thread_id}`,
				);
				let hasPendingQuestions = false;
				if (interRow) {
					try {
						const parsed = JSON.parse(interRow.value_json) as Record<
							string,
							{ readonly status?: unknown }
						>;
						hasPendingQuestions = Object.values(parsed).some(
							(v) => v && (v.status === undefined || v.status === "open"),
						);
					} catch {}
				}
				const commonDir = resolve(checkPath, commonRes.stdout.toString("utf8").trim());
				const repoRoot = dirname(commonDir);
				out.push({
					repoRoot,
					path: top.stdout.toString("utf8").trim(),
					branch,
					prBranch: branch,
					prHeadSha: pr.headSha,
					mergedAtMs: pr.mergedAtMs,
					lastTurnMs: t.updated_ms,
					isThreadBusy: t.busy_runners > 0 || t.pending_deliveries > 0,
					hasPendingQuestions,
					sandboxed: true,
				});
			}
			return out;
		})
		.pipe(
			Effect.mapError(
				(e) =>
					new WorktreeError({ code: "io", message: e instanceof Error ? e.message : String(e) }),
			),
		);
}

export function makeWorktreeReaper(options?: {
	readonly config?: Partial<WorktreeReaperConfig>;
	readonly listCandidates?: () => Effect.Effect<readonly ReapWorktreeCandidate[], WorktreeError>;
}) {
	let cfg: WorktreeReaperConfig = {
		...DEFAULT_REAPER_CONFIG,
		...options?.config,
		...(options?.listCandidates ? { listCandidates: options.listCandidates } : {}),
	};
	const removingPaths = new Set<string>();
	const pathLocks = new Map<string, Semaphore.Semaphore>();

	const lockFor = (wtPath: string) => {
		const key = resolve(wtPath);
		let sem = pathLocks.get(key);
		if (!sem) {
			sem = Semaphore.makeUnsafe(1);
			pathLocks.set(key, sem);
		}
		return sem;
	};

	const intentPathFor = (wtPath: string) =>
		cfg.intentDir
			? join(cfg.intentDir, `reap-${sha256Hex(resolve(wtPath)).slice(0, 16)}.json`)
			: undefined;

	const recoverInterrupted = () =>
		Effect.try({
			try: () => {
				const recovered: { readonly path: string; readonly state: CrashRecoveryState }[] = [];
				if (!cfg.intentDir || !existsSync(cfg.intentDir)) return recovered;
				for (const name of new Bun.Glob("reap-*.json").scanSync(cfg.intentDir)) {
					const full = join(cfg.intentDir, name);
					try {
						const intent = JSON.parse(readFileSync(full, "utf8")) as Partial<ReapIntent>;
						if (typeof intent.path !== "string" || typeof intent.repoRoot !== "string") {
							rmSync(full, { force: true });
							continue;
						}
						const wtExists = existsSync(intent.path);
						if (!intent.deleting) {
							recovered.push({ path: intent.path, state: wtExists ? "whole" : "gone" });
							rmSync(full, { force: true });
							continue;
						}
						if (!wtExists) {
							runNeutralGit(intent.repoRoot, ["worktree", "prune"]);
							recovered.push({ path: intent.path, state: "gone" });
							rmSync(full, { force: true });
							continue;
						}
						if (existsSync(join(intent.path, ".git"))) {
							if (
								isDirtyOrGitlinkSync(intent.path, cfg.keepPolicy, true) ||
								hasHiddenEditsSync(intent.path)
							) {
								recovered.push({ path: intent.path, state: "deferred" });
							} else {
								const rmRes = runNeutralGit(intent.repoRoot, [
									"worktree",
									"remove",
									"--",
									intent.path,
								]);
								recovered.push({
									path: intent.path,
									state: rmRes.status === 0 ? "gone" : "whole",
								});
							}
						} else {
							rmSync(intent.path, { recursive: true, force: true });
							runNeutralGit(intent.repoRoot, ["worktree", "prune"]);
							recovered.push({ path: intent.path, state: "partial" });
						}
					} catch {}
					rmSync(full, { force: true });
				}
				return recovered;
			},
			catch: (e) =>
				new WorktreeError({ code: "io", message: e instanceof Error ? e.message : String(e) }),
		});

	const sweepCandidate = (c: ReapWorktreeCandidate, nowMs: number) =>
		lockFor(c.path).withPermits(1)(
			Effect.sync(() => {
				const wtCanonical = existsSync(c.path) ? realpathSync(c.path) : resolve(c.path);
				const repoCanonical = existsSync(c.repoRoot)
					? realpathSync(c.repoRoot)
					: resolve(c.repoRoot);
				if (wtCanonical === repoCanonical)
					return { removed: false as const, reason: "main_worktree" };
				const dotGitStat = lstatSync(join(wtCanonical, ".git"), { throwIfNoEntry: false });
				if (!dotGitStat?.isFile())
					return { removed: false as const, reason: "not_linked_worktree" };
				if (c.isThreadBusy || c.hasPendingQuestions)
					return { removed: false as const, reason: "thread_busy" };
				if (!c.prBranch || !c.branch || c.branch !== c.prBranch)
					return { removed: false as const, reason: "branch_mismatch" };
				if (c.mergedAtMs === null) return { removed: false as const, reason: "not_merged" };
				const settleRef = Math.max(c.mergedAtMs, c.lastTurnMs ?? 0);
				if (nowMs < settleRef + cfg.afterHours * 3_600_000)
					return { removed: false as const, reason: "within_grace_window" };

				const listed = listWorktreesSync(repoCanonical);
				const wtInfo = listed.find((w) => {
					try {
						return realpathSync(w.path) === wtCanonical;
					} catch {
						return resolve(w.path) === wtCanonical;
					}
				});
				if (!wtInfo) return { removed: false as const, reason: "unregistered_worktree" };
				if (wtInfo.locked) return { removed: false as const, reason: "locked" };
				if (
					!c.prHeadSha ||
					!wtInfo.head ||
					!isInPullRequestSync(repoCanonical, wtInfo.head, c.prHeadSha)
				) {
					return { removed: false as const, reason: "head_not_in_pr" };
				}
				if (isDirtyOrGitlinkSync(wtCanonical, cfg.keepPolicy, c.sandboxed)) {
					return { removed: false as const, reason: "dirty_or_gitlink" };
				}
				if (hasHiddenEditsSync(wtCanonical))
					return { removed: false as const, reason: "hidden_edits" };

				const key = resolve(wtCanonical);
				removingPaths.add(key);
				const intentPath = intentPathFor(wtCanonical);
				try {
					if (intentPath) {
						writeIntentAtomic(intentPath, {
							repoRoot: repoCanonical,
							path: wtCanonical,
							branch: c.branch,
							headSha: wtInfo.head,
							deleting: false,
							startedAtMs: nowMs,
						});
					}
					if (
						isDirtyOrGitlinkSync(wtCanonical, cfg.keepPolicy, c.sandboxed) ||
						hasHiddenEditsSync(wtCanonical)
					) {
						return { removed: false as const, reason: "changed_under_fence" };
					}
					if (intentPath) {
						writeIntentAtomic(intentPath, {
							repoRoot: repoCanonical,
							path: wtCanonical,
							branch: c.branch,
							headSha: wtInfo.head,
							deleting: true,
							startedAtMs: nowMs,
						});
					}
					const rmRes = runNeutralGit(repoCanonical, ["worktree", "remove", "--", wtCanonical]);
					if (rmRes.status !== 0)
						return { removed: false as const, reason: "git_worktree_remove_failed" };
					if (intentPath) rmSync(intentPath, { force: true });
					return { removed: true as const, path: wtCanonical };
				} finally {
					removingPaths.delete(key);
					if (intentPath && existsSync(intentPath)) {
						try {
							rmSync(intentPath, { force: true });
						} catch {}
					}
				}
			}),
		);

	const sweepNow: Effect.Effect<ReaperReport, WorktreeError> = Effect.gen(function* () {
		const recovered = yield* recoverInterrupted();
		if (!cfg.enabled) {
			return { inspected: 0, removed: [], skipped: [], recovered };
		}
		const nowMs = yield* Clock.currentTimeMillis;
		const candidates = cfg.listCandidates
			? yield* cfg.listCandidates()
			: cfg.store
				? yield* discoverCandidatesFromStore(cfg.store)
				: [];
		const removed: string[] = [];
		const skipped: { readonly path: string; readonly reason: string }[] = [];
		for (const candidate of candidates) {
			const res = yield* sweepCandidate(candidate, nowMs);
			if (res.removed) removed.push(res.path);
			else skipped.push({ path: candidate.path, reason: res.reason });
		}
		return { inspected: candidates.length, removed, skipped, recovered };
	});

	const configure = (next: Partial<WorktreeReaperConfig>) =>
		Effect.sync(() => {
			cfg = { ...cfg, ...next };
		});

	const startSweepLoop = (loopOpts?: {
		readonly intervalMs?: number;
		readonly isShutdown?: () => boolean;
	}) =>
		Effect.forkScoped(
			Effect.gen(function* () {
				const intervalMs = Math.max(100, loopOpts?.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
				for (;;) {
					if (loopOpts?.isShutdown?.()) return;
					yield* sweepNow.pipe(Effect.ignore);
					if (loopOpts?.isShutdown?.()) return;
					yield* Effect.sleep(Duration.millis(intervalMs));
				}
			}),
		);

	const isRemoving = (path: string) => Effect.sync(() => removingPaths.has(resolve(path)));

	return { sweepNow, isRemoving, configure, startSweepLoop };
}

export const WorktreeReaperLive: Layer.Layer<WorktreeReaper> = Layer.sync(WorktreeReaper, () =>
	makeWorktreeReaper(),
);

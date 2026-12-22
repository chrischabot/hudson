import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import {
	createTwoStepWorktreeSync,
	inspectAndNeutralizeGitEnvSync,
} from "@hudson/shared/git-safety";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

export class WorktreeError extends Data.TaggedError("WorktreeError")<{
	readonly code: "invalid" | "git_failed" | "unsafe_config" | "io";
	readonly message: string;
}> {}

interface WorktreeCreateSpec {
	readonly repoRoot: string;
	readonly destination: string;
	readonly branch: string;
	readonly baseRef: string;
	readonly sandboxed: boolean;
	readonly intentDir?: string;
}

interface WorktreeIntentRecord {
	readonly repoRoot: string;
	readonly destination: string;
	readonly branch: string;
	readonly baseRef: string;
	readonly createdAtMs: number;
}

interface WorktreeServiceHandle {
	readonly create: (
		spec: WorktreeCreateSpec,
	) => Effect.Effect<{ readonly path: string; readonly headOid: string }, WorktreeError>;
	readonly recoverPending: (intentDir?: string) => Effect.Effect<number, WorktreeError>;
	readonly withIntentDir: (intentDir: string) => WorktreeServiceHandle;
}

export class WorktreeService extends Context.Service<WorktreeService, WorktreeServiceHandle>()(
	"@hudson/host/WorktreeService",
) {}

const DESTINATIONS = new Map<string, Semaphore.Semaphore>();

function destinationLock(destination: string): Semaphore.Semaphore {
	const key = resolve(destination);
	let sem = DESTINATIONS.get(key);
	if (!sem) {
		sem = Semaphore.makeUnsafe(1);
		DESTINATIONS.set(key, sem);
	}
	return sem;
}

function writeAtomicJsonSync(filePath: string, value: unknown): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
	renameSync(tmp, filePath);
}

function makeWorktreeService(options?: { readonly intentDir?: string }): WorktreeServiceHandle {
	const intentPathFor = (destination: string, overrideDir?: string): string | undefined => {
		const dir = overrideDir ?? options?.intentDir;
		if (!dir) return undefined;
		return join(dir, `worktree-${sha256Hex(resolve(destination)).slice(0, 16)}.json`);
	};

	const create: WorktreeServiceHandle["create"] = (spec) =>
		destinationLock(spec.destination).withPermits(1)(
			Effect.gen(function* () {
				if (
					!spec.repoRoot ||
					!spec.destination ||
					!spec.baseRef ||
					spec.baseRef.startsWith("-") ||
					/[\0\r\n]/u.test(spec.baseRef)
				) {
					return yield* new WorktreeError({
						code: "invalid",
						message: "Invalid worktree specification.",
					});
				}
				const nowMs = yield* Clock.currentTimeMillis;
				const intentPath = intentPathFor(spec.destination, spec.intentDir);
				if (intentPath) {
					const intent: WorktreeIntentRecord = {
						repoRoot: resolve(spec.repoRoot),
						destination: resolve(spec.destination),
						branch: spec.branch,
						baseRef: spec.baseRef,
						createdAtMs: nowMs,
					};
					yield* Effect.try({
						try: () => writeAtomicJsonSync(intentPath, intent),
						catch: (e) =>
							new WorktreeError({
								code: "io",
								message: e instanceof Error ? e.message : String(e),
							}),
					});
				}

				const result = yield* Effect.try({
					try: () => {
						if (spec.sandboxed) {
							const res = createTwoStepWorktreeSync({
								repoTop: spec.repoRoot,
								worktreeDest: spec.destination,
								targetRef: spec.baseRef,
								...(spec.branch ? { branchName: spec.branch } : {}),
							});
							return { path: res.checkout, headOid: res.head };
						}
						const repoReal = realpathSync(spec.repoRoot);
						const safe = inspectAndNeutralizeGitEnvSync(repoReal);
						const run = (cwd: string, args: readonly string[]) => {
							const r = spawnSync("git", [...safe.argsPrefix, "-C", cwd, ...args], {
								env: safe.env,
								maxBuffer: 8 * 1024 * 1024,
								timeout: 30_000,
							});
							if (r.error || r.status !== 0) {
								throw new Error(r.stderr?.toString("utf8").trim() || `git ${args[0]} failed`);
							}
							return r.stdout?.toString("utf8").trim() ?? "";
						};
						const headOid = run(repoReal, [
							"rev-parse",
							"--verify",
							"--quiet",
							"--end-of-options",
							`${spec.baseRef}^{commit}`,
						]);
						run(
							repoReal,
							spec.branch
								? ["worktree", "add", "-b", spec.branch, spec.destination, headOid]
								: ["worktree", "add", "--detach", spec.destination, headOid],
						);
						const wtReal = realpathSync(spec.destination);
						const indexRel = run(wtReal, ["rev-parse", "--git-path", "index"]);
						if (!existsSync(isAbsolute(indexRel) ? indexRel : resolve(wtReal, indexRel))) {
							throw new Error("Worktree index missing after creation");
						}
						return { path: wtReal, headOid };
					},
					catch: (error) => {
						const msg = error instanceof Error ? error.message : String(error);
						const code =
							msg.includes("Unsafe") || msg.includes("Disallowed") ? "unsafe_config" : "git_failed";
						return new WorktreeError({ code, message: msg });
					},
				});

				if (intentPath) {
					try {
						rmSync(intentPath, { force: true });
					} catch {}
				}
				return result;
			}),
		);

	const recoverPending: WorktreeServiceHandle["recoverPending"] = (overrideDir) =>
		Effect.try({
			try: () => {
				const dir = overrideDir ?? options?.intentDir;
				if (!dir || !existsSync(dir)) return 0;
				let cleaned = 0;
				for (const name of new Bun.Glob("worktree-*.json").scanSync(dir)) {
					const full = join(dir, name);
					try {
						const raw = JSON.parse(readFileSync(full, "utf8")) as Partial<WorktreeIntentRecord>;
						if (typeof raw.repoRoot === "string" && typeof raw.destination === "string") {
							const safe = inspectAndNeutralizeGitEnvSync(raw.repoRoot);
							spawnSync(
								"git",
								[
									...safe.argsPrefix,
									"-C",
									raw.repoRoot,
									"worktree",
									"remove",
									"--force",
									raw.destination,
								],
								{ env: safe.env, timeout: 15_000 },
							);
							if (!existsSync(join(raw.destination, ".git"))) {
								rmSync(raw.destination, { recursive: true, force: true });
							}
							cleaned += 1;
						}
					} catch {}
					rmSync(full, { force: true });
				}
				return cleaned;
			},
			catch: (e) =>
				new WorktreeError({ code: "io", message: e instanceof Error ? e.message : String(e) }),
		});

	return {
		create,
		recoverPending,
		withIntentDir: (intentDir) => makeWorktreeService({ intentDir }),
	};
}

export const WorktreeServiceLive: Layer.Layer<WorktreeService> = Layer.sync(WorktreeService, () =>
	makeWorktreeService(),
);

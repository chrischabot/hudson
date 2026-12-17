import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { type DaemonRuntimeHandle, startDaemonRuntime } from "@hudson/host/daemon";
import { RP_PROTOCOL_VERSION } from "@hudson/protocol/rp";
import { connectUnixSocketPort, createRunnerLink, type RpFaultError } from "@hudson/runner/rp";
import { mintPrefixedId, mintUuidv7Sync } from "@hudson/shared/identity";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

let root = "";
let scope: Scope.Closeable;
let runtime: DaemonRuntimeHandle;
let owner: ReturnType<typeof openOwnerSocket>;

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
	Effect.runPromise(effect.pipe(Scope.provide(scope)));

function gitExec(cwd: string, args: readonly string[]): string {
	const res = spawnSync("git", ["-C", cwd, ...args], {
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			LC_ALL: "C",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@hudson.local",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@hudson.local",
		},
		encoding: "utf8",
	});
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
	}
	return res.stdout.trim();
}

function initGitRepo(dir: string): string {
	mkdirSync(dir, { recursive: true });
	gitExec(dir, ["init", "-b", "main"]);
	writeFileSync(join(dir, "README.md"), "initial\n");
	writeFileSync(join(dir, "note.txt"), "hello world\n");
	gitExec(dir, ["add", "--all"]);
	gitExec(dir, ["commit", "-m", "initial commit"]);
	return gitExec(dir, ["rev-parse", "HEAD"]);
}

async function createBoundRunner(threadId: string, directoryPath?: string) {
	const created = await owner("thread.create", {
		threadId,
		title: `Security ${threadId}`,
		...(directoryPath !== undefined ? { directoryPath } : {}),
	});
	const threadObj = created.thread as { readonly directory_path: string };
	const actualDir = threadObj.directory_path;
	const spawned = await run(
		runtime.runners.spawnRunner({
			threadId,
			mode: "work",
			placementEpoch: 1,
			directoryPath: actualDir,
		}),
	);
	const link = await run(
		Effect.gen(function* () {
			const port = yield* connectUnixSocketPort(runtime.layout.runnerSock);
			return yield* createRunnerLink({
				port,
				onRequest: () => Effect.succeed({ result: { ok: true } }),
			});
		}),
	);
	const helloReply = await run(
		link
			.call("runner.hello", {
				rp: [RP_PROTOCOL_VERSION],
				runnerInstanceId: spawned.record.runner_instance_id,
				threadId,
				secret: spawned.secret,
				pid: spawned.record.pid,
				bootId: spawned.record.boot_id,
				processStart: spawned.record.process_start,
				writerEpoch: spawned.record.writer_epoch,
				placementEpoch: spawned.record.placement_epoch,
				mode: "work",
			})
			.pipe(Effect.map((reply) => reply.header)),
	);
	expect(helloReply).toMatchObject({ result: { ok: true } });

	const callOk = async (method: string, params: Record<string, unknown>) => {
		const header = await run(link.call(method, params).pipe(Effect.map((reply) => reply.header)));
		return (header as { readonly result: Record<string, unknown> }).result;
	};

	const callFault = async (method: string, params: Record<string, unknown>) => {
		const exit = await run(Effect.exit(link.call(method, params)));
		expect(Exit.isFailure(exit)).toBe(true);
		if (Exit.isSuccess(exit)) {
			throw new Error(`Expected ${method} to fail`);
		}
		const fault = Cause.squash(exit.cause) as RpFaultError;
		return fault;
	};

	return {
		threadDir: actualDir,
		callOk,
		callFault,
		close: () => run(link.close),
	};
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "hh-plan007-"));
	scope = await Effect.runPromise(Scope.make());
	const identity = { bootId: "", processStart: "" };
	runtime = await run(
		startDaemonRuntime({
			homePath: join(root, "home"),
			version: "1.0.0",
			reconcileIntervalMs: 60_000,
			diskPressureIntervalMs: 60_000,
			deliveryPollIntervalMs: 60_000,
			schedulerIntervalMs: 60_000,
			autoSpawnRunners: false,
			spawner: () =>
				Effect.succeed({
					pid: process.pid,
					bootId: identity.bootId,
					processStart: identity.processStart,
					exited: new Promise<number>(() => {}),
					stderrTail: () => "",
					kill: () => {},
					isAlive: () => true,
				}),
		}),
	);
	identity.bootId = runtime.identity.bootId;
	identity.processStart = runtime.identity.processStart;
	owner = openOwnerSocket({
		ownerSock: runtime.discovery.ownerSock,
		ownerToken: runtime.discovery.ownerToken ?? "",
	});
}, 120_000);

afterAll(async () => {
	if (runtime) await run(runtime.shutdown("stop"));
	if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
	if (root) rmSync(root, { recursive: true, force: true });
}, 120_000);

test(
	"authorized workspace.handoff creates detached worktree and persists binding",
	async () => {
		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const runner = await createBoundRunner(threadId);
		try {
			const head = initGitRepo(runner.threadDir);
			const subDir = join(runner.threadDir, "packages", "sub");
			mkdirSync(subDir, { recursive: true });

			const req1 = mintUuidv7Sync();
			const handoff = await runner.callOk("workspace.handoff", {
				bindingId: "bind_root",
				conversationId: 1,
				predecessorRoot: runner.threadDir,
				requestId: req1,
			});
			expect(handoff).toMatchObject({
				handoff: "completed",
				bindingId: "bind_root",
				head,
				cwdRelative: "",
			});
			expect(existsSync(String(handoff.checkout))).toBe(true);

			const replay = await runner.callOk("workspace.handoff", {
				bindingId: "bind_root",
				conversationId: 1,
				predecessorRoot: runner.threadDir,
				requestId: req1,
			});
			expect(replay).toEqual(handoff);

			const subHandoff = await runner.callOk("workspace.handoff", {
				bindingId: "bind_sub",
				conversationId: 1,
				predecessorRoot: subDir,
				requestId: mintUuidv7Sync(),
			});
			expect(subHandoff).toMatchObject({
				handoff: "completed",
				bindingId: "bind_sub",
				head,
				cwdRelative: "packages/sub",
			});

			const status = await runner.callOk("workspace.status", {
				bindingId: "bind_root",
				conversationId: 1,
			});
			expect(status.isolation).toBe("worktree");
			expect(status.head).toBe(head);

			const subStatus = await runner.callOk("workspace.status", {
				bindingId: "bind_sub",
				conversationId: 1,
			});
			expect(subStatus.isolation).toBe("worktree");
			expect(subStatus.head).toBe(head);

			writeFileSync(join(runner.threadDir, "note.txt"), "updated after handoff\n");
			const diffAfterHandoff = await runner.callOk("workspace.diff", {
				bindingId: "bind_root",
				from: head,
				to: "worktree",
				includePatch: true,
			});
			expect(diffAfterHandoff.files).toEqual([{ path: "note.txt", status: "modified" }]);
		} finally {
			await runner.close();
		}
	},
	{ timeout: 120_000 },
);

test(
	"workspace.handoff rejects unauthorized repos, missing outside paths, ancestor .git, and symlink escapes with forbidden and persists nothing",
	async () => {
		const externalCommitSecret = "PRIVATE_COMMITTED_SECRET_TOKEN\n";
		const externalRepo = join(root, "external-private-repo");
		const externalHead = initGitRepo(externalRepo);
		writeFileSync(join(externalRepo, "secret.txt"), externalCommitSecret);
		gitExec(externalRepo, ["add", "secret.txt"]);
		gitExec(externalRepo, ["commit", "-m", "add secret"]);
		const externalSecretHead = gitExec(externalRepo, ["rev-parse", "HEAD"]);
		expect(externalSecretHead).not.toBe(externalHead);

		const otherThreadId = Effect.runSync(mintPrefixedId("thr_"));
		const otherRunner = await createBoundRunner(otherThreadId);
		initGitRepo(otherRunner.threadDir);
		await otherRunner.close();

		const attackerThreadId = Effect.runSync(mintPrefixedId("thr_"));
		const attackerRunner = await createBoundRunner(attackerThreadId);
		try {
			const wsParent = join(runtime.layout.home, "workspaces", attackerThreadId);
			const sharedReqId = mintUuidv7Sync();

			for (const badRoot of [
				externalRepo,
				otherRunner.threadDir,
				join(root, "non-existent-outside-dir"),
				"",
				`${attackerRunner.threadDir}\0evil`,
			]) {
				const fault = await attackerRunner.callFault("workspace.handoff", {
					bindingId: "bind_forbid",
					conversationId: 1,
					predecessorRoot: badRoot,
					requestId: sharedReqId,
				});
				expect(fault.data).toMatchObject({ code: "forbidden" });
			}

			expect(existsSync(wsParent)).toBe(false);
			const statusAfterReject = await attackerRunner.callOk("workspace.status", {
				bindingId: "bind_forbid",
				conversationId: 1,
			});
			expect(statusAfterReject.isolation).toBe("shared");

			const symlinkPath = join(attackerRunner.threadDir, "linked-external");
			symlinkSync(externalRepo, symlinkPath);
			const symFault = await attackerRunner.callFault("workspace.handoff", {
				bindingId: "bind_sym",
				conversationId: 1,
				predecessorRoot: symlinkPath,
				requestId: mintUuidv7Sync(),
			});
			expect(symFault.data).toMatchObject({ code: "forbidden" });
			expect(existsSync(wsParent)).toBe(false);

			const missingInside = join(attackerRunner.threadDir, "missing-inside");
			const unavailInside = await attackerRunner.callOk("workspace.handoff", {
				bindingId: "bind_missing_inside",
				conversationId: 1,
				predecessorRoot: missingInside,
				requestId: mintUuidv7Sync(),
			});
			expect(unavailInside).toEqual({ reason: "unavailable" });

			initGitRepo(attackerRunner.threadDir);
			const retrySameReqId = await attackerRunner.callOk("workspace.handoff", {
				bindingId: "bind_forbid",
				conversationId: 1,
				predecessorRoot: attackerRunner.threadDir,
				requestId: sharedReqId,
			});
			expect(retrySameReqId.handoff).toBe("completed");
		} finally {
			await attackerRunner.close();
		}

		const parentRepo = join(runtime.layout.threadsDir, "ancestor-parent-repo");
		initGitRepo(parentRepo);
		const nestedSub = join(parentRepo, "packages", "nested-thread");
		const nestedThreadId = Effect.runSync(mintPrefixedId("thr_"));
		const nestedRunner = await createBoundRunner(nestedThreadId, nestedSub);
		try {
			const ancestorFault = await nestedRunner.callFault("workspace.handoff", {
				bindingId: "bind_ancestor",
				conversationId: 1,
				predecessorRoot: nestedSub,
				requestId: mintUuidv7Sync(),
			});
			expect(ancestorFault.data).toMatchObject({ code: "forbidden" });
			expect(existsSync(join(runtime.layout.home, "workspaces", nestedThreadId))).toBe(false);
		} finally {
			await nestedRunner.close();
		}

		const dotGitSymlinkThreadId = Effect.runSync(mintPrefixedId("thr_"));
		const dotGitSymlinkRunner = await createBoundRunner(dotGitSymlinkThreadId);
		try {
			symlinkSync(join(externalRepo, ".git"), join(dotGitSymlinkRunner.threadDir, ".git"));
			const dotGitSymFault = await dotGitSymlinkRunner.callFault("workspace.handoff", {
				bindingId: "bind_dotgit_sym",
				conversationId: 1,
				predecessorRoot: dotGitSymlinkRunner.threadDir,
				requestId: mintUuidv7Sync(),
			});
			expect(dotGitSymFault.data).toMatchObject({ code: "forbidden" });
			const dotGitSymStatusFault = await dotGitSymlinkRunner.callFault("workspace.status", {
				bindingId: "bind_dotgit_sym",
				conversationId: 1,
			});
			expect(dotGitSymStatusFault.data).toMatchObject({ code: "forbidden" });
			const dotGitSymDiffFault = await dotGitSymlinkRunner.callFault("workspace.diff", {
				bindingId: "bind_dotgit_sym",
				from: externalSecretHead,
				to: "worktree",
				includePatch: true,
			});
			expect(dotGitSymDiffFault.data).toMatchObject({ code: "forbidden" });
			const dotGitSymCpFault = await dotGitSymlinkRunner.callFault("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_dotgit_sym",
				conversationId: 1,
				kind: "pre_run",
			});
			expect(dotGitSymCpFault.data).toMatchObject({ code: "forbidden" });
		} finally {
			await dotGitSymlinkRunner.close();
		}

		const gitfileThreadId = Effect.runSync(mintPrefixedId("thr_"));
		const gitfileRunner = await createBoundRunner(gitfileThreadId);
		try {
			writeFileSync(
				join(gitfileRunner.threadDir, ".git"),
				`gitdir: ${join(externalRepo, ".git")}\n`,
			);
			const gitfileFault = await gitfileRunner.callFault("workspace.handoff", {
				bindingId: "bind_gitfile",
				conversationId: 1,
				predecessorRoot: gitfileRunner.threadDir,
				requestId: mintUuidv7Sync(),
			});
			expect(gitfileFault.data).toMatchObject({ code: "forbidden" });

			const statusFault = await gitfileRunner.callFault("workspace.status", {
				bindingId: "bind_gitfile",
				conversationId: 1,
			});
			expect(statusFault.data).toMatchObject({ code: "forbidden" });

			const diffFault = await gitfileRunner.callFault("workspace.diff", {
				bindingId: "bind_gitfile",
				from: externalSecretHead,
				to: "worktree",
				includePatch: true,
			});
			expect(diffFault.data).toMatchObject({ code: "forbidden" });

			const cpFault = await gitfileRunner.callFault("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_gitfile",
				conversationId: 1,
				kind: "pre_run",
			});
			expect(cpFault.data).toMatchObject({ code: "forbidden" });
		} finally {
			await gitfileRunner.close();
		}
	},
	{ timeout: 120_000 },
);

test(
	"executable git config drivers are rejected with forbidden across handoff, diff, status, and checkpoint without executing",
	async () => {
		const outsideInclude = join(root, "outside-git.conf");
		writeFileSync(outsideInclude, "[user]\n\tname = Outside\n");

		const cases: readonly {
			readonly name: string;
			readonly setup: (repoDir: string, markerPath: string) => void;
		}[] = [
			{
				name: "filter-smudge",
				setup: (repoDir, markerPath) => {
					writeFileSync(join(repoDir, ".gitattributes"), "* filter=evil\n");
					gitExec(repoDir, ["add", ".gitattributes"]);
					gitExec(repoDir, ["commit", "-m", "add attributes"]);
					gitExec(repoDir, ["config", "filter.evil.smudge", `touch ${markerPath}; cat`]);
				},
			},
			{
				name: "filter-clean",
				setup: (repoDir, markerPath) => {
					gitExec(repoDir, ["config", "filter.evil.clean", `touch ${markerPath}; cat`]);
				},
			},
			{
				name: "filter-process",
				setup: (repoDir, markerPath) => {
					gitExec(repoDir, ["config", "filter.evil.process", `touch ${markerPath}`]);
				},
			},
			{
				name: "diff-external",
				setup: (repoDir, markerPath) => {
					gitExec(repoDir, ["config", "diff.external", `touch ${markerPath}`]);
				},
			},
			{
				name: "diff-textconv",
				setup: (repoDir, markerPath) => {
					writeFileSync(join(repoDir, ".gitattributes"), "*.txt diff=evil\n");
					gitExec(repoDir, ["add", ".gitattributes"]);
					gitExec(repoDir, ["commit", "-m", "add diff attr"]);
					gitExec(repoDir, ["config", "diff.evil.textconv", `touch ${markerPath}; cat`]);
				},
			},
			{
				name: "diff-command",
				setup: (repoDir, markerPath) => {
					gitExec(repoDir, ["config", "diff.evil.command", `touch ${markerPath}`]);
				},
			},
			{
				name: "merge-driver",
				setup: (repoDir, markerPath) => {
					gitExec(repoDir, ["config", "merge.evil.driver", `touch ${markerPath}`]);
				},
			},
			{
				name: "core-fsmonitor",
				setup: (repoDir, markerPath) => {
					gitExec(repoDir, ["config", "core.fsmonitor", `touch ${markerPath}`]);
				},
			},
			{
				name: "core-hooksPath",
				setup: (repoDir, markerPath) => {
					gitExec(repoDir, ["config", "core.hooksPath", markerPath]);
				},
			},
			{
				name: "include-path-outside",
				setup: (repoDir) => {
					gitExec(repoDir, ["config", "include.path", outsideInclude]);
				},
			},
			{
				name: "includeIf-path-outside",
				setup: (repoDir) => {
					gitExec(repoDir, ["config", "includeIf.onbranch:main.path", outsideInclude]);
				},
			},
			{
				name: "nested-include-escape",
				setup: (repoDir) => {
					mkdirSync(join(repoDir, ".git", "sub"), { recursive: true });
					writeFileSync(
						join(repoDir, ".git", "sub", "local.conf"),
						`[include]\n\tpath = ${outsideInclude}\n`,
					);
					gitExec(repoDir, ["config", "include.path", "sub/local.conf"]);
				},
			},
			{
				name: "worktree-config-normal-repo",
				setup: (repoDir, markerPath) => {
					writeFileSync(join(repoDir, ".gitattributes"), "* filter=evil\n");
					gitExec(repoDir, ["add", ".gitattributes"]);
					gitExec(repoDir, ["commit", "-m", "add filter attr"]);
					gitExec(repoDir, ["config", "core.repositoryformatversion", "1"]);
					gitExec(repoDir, ["config", "extensions.worktreeConfig", "true"]);
					writeFileSync(
						join(repoDir, ".git", "config.worktree"),
						`[filter "evil"]\n\tclean = touch ${markerPath}; cat\n\tsmudge = touch ${markerPath}; cat\n`,
					);
				},
			},
			{
				name: "worktree-config-include-escape",
				setup: (repoDir) => {
					gitExec(repoDir, ["config", "core.repositoryformatversion", "1"]);
					gitExec(repoDir, ["config", "extensions.worktreeConfig", "true"]);
					writeFileSync(
						join(repoDir, ".git", "config.worktree"),
						`[include]\n\tpath = ${outsideInclude}\n`,
					);
				},
			},
			{
				name: "empty-subsection-filter",
				setup: (repoDir, markerPath) => {
					writeFileSync(join(repoDir, ".gitattributes"), "*.txt filter=\n");
					gitExec(repoDir, ["add", ".gitattributes"]);
					gitExec(repoDir, ["commit", "-m", "add empty filter attr"]);
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[filter ""]\n\tclean = touch ${markerPath}; cat\n\tsmudge = touch ${markerPath}; cat\n`,
					);
				},
			},
			{
				name: "empty-subsection-diff",
				setup: (repoDir, markerPath) => {
					writeFileSync(join(repoDir, ".gitattributes"), "*.txt diff=\n");
					gitExec(repoDir, ["add", ".gitattributes"]);
					gitExec(repoDir, ["commit", "-m", "add empty diff attr"]);
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[diff ""]\n\tcommand = touch ${markerPath}\n\ttextconv = touch ${markerPath}; cat\n`,
					);
				},
			},
			{
				name: "empty-subsection-merge",
				setup: (repoDir, markerPath) => {
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[merge ""]\n\tdriver = touch ${markerPath}\n`,
					);
				},
			},
			{
				name: "empty-subsection-includeIf",
				setup: (repoDir) => {
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[includeIf ""]\n\tpath = ${outsideInclude}\n`,
					);
				},
			},
			{
				name: "core-worktree-outside",
				setup: (repoDir) => {
					const outsideDir = join(root, "outside-worktree-target");
					mkdirSync(outsideDir, { recursive: true });
					writeFileSync(join(outsideDir, "passwords.txt"), "TOP_SECRET_OUTSIDE\n");
					gitExec(repoDir, ["config", "core.worktree", outsideDir]);
				},
			},
			{
				name: "filter-u2028-smudge-clean",
				setup: (repoDir, markerPath) => {
					writeFileSync(join(repoDir, ".gitattributes"), "* filter=a\u2028b\n");
					gitExec(repoDir, ["add", ".gitattributes"]);
					gitExec(repoDir, ["commit", "-m", "add u2028 filter attr"]);
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[filter "a\u2028b"]\n\tclean = touch ${markerPath}; cat\n\tsmudge = touch ${markerPath}; cat\n`,
					);
				},
			},
			{
				name: "filter-u2029-process",
				setup: (repoDir, markerPath) => {
					writeFileSync(join(repoDir, ".gitattributes"), "* filter=a\u2029b\n");
					gitExec(repoDir, ["add", ".gitattributes"]);
					gitExec(repoDir, ["commit", "-m", "add u2029 filter attr"]);
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[filter "a\u2029b"]\n\tprocess = touch ${markerPath}\n`,
					);
				},
			},
			{
				name: "diff-cr-command-textconv",
				setup: (repoDir, markerPath) => {
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[diff "a\rb"]\n\tcommand = touch ${markerPath}\n\ttextconv = touch ${markerPath}; cat\n`,
					);
				},
			},
			{
				name: "merge-u2029-driver",
				setup: (repoDir, markerPath) => {
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[merge "a\u2029b"]\n\tdriver = touch ${markerPath}\n`,
					);
				},
			},
			{
				name: "includeIf-u2028-path-outside",
				setup: (repoDir) => {
					const cfgPath = join(repoDir, ".git", "config");
					writeFileSync(
						cfgPath,
						`${readFileSync(cfgPath, "utf8")}\n[includeIf "gitdir:a\u2028b"]\n\tpath = ${outsideInclude}\n`,
					);
				},
			},
			{
				name: "worktree-config-includeIf-u2028-escape",
				setup: (repoDir) => {
					gitExec(repoDir, ["config", "core.repositoryformatversion", "1"]);
					gitExec(repoDir, ["config", "extensions.worktreeConfig", "true"]);
					writeFileSync(
						join(repoDir, ".git", "config.worktree"),
						`[includeIf "gitdir:a\u2028b"]\n\tpath = ${outsideInclude}\n`,
					);
				},
			},
		];

		for (const c of cases) {
			const threadId = Effect.runSync(mintPrefixedId("thr_"));
			const runner = await createBoundRunner(threadId);
			try {
				const head = initGitRepo(runner.threadDir);
				writeFileSync(join(runner.threadDir, "note.txt"), `modified for ${c.name}\n`);
				const markerPath = join(root, `marker-${c.name}`);
				c.setup(runner.threadDir, markerPath);
				const currentHead = gitExec(runner.threadDir, ["rev-parse", "HEAD"]) || head;

				const handoffFault = await runner.callFault("workspace.handoff", {
					bindingId: `bind_${c.name}`,
					conversationId: 1,
					predecessorRoot: runner.threadDir,
					requestId: mintUuidv7Sync(),
				});
				expect(handoffFault.data).toMatchObject({ code: "forbidden" });
				expect(existsSync(markerPath)).toBe(false);

				const diffFault = await runner.callFault("workspace.diff", {
					bindingId: `bind_${c.name}`,
					from: currentHead,
					to: "worktree",
					includePatch: true,
				});
				expect(diffFault.data).toMatchObject({ code: "forbidden" });
				expect(existsSync(markerPath)).toBe(false);

				const statusFault = await runner.callFault("workspace.status", {
					bindingId: `bind_${c.name}`,
					conversationId: 1,
				});
				expect(statusFault.data).toMatchObject({ code: "forbidden" });
				expect(existsSync(markerPath)).toBe(false);

				const cpFault = await runner.callFault("workspace.checkpoint", {
					requestId: mintUuidv7Sync(),
					bindingId: `bind_${c.name}`,
					conversationId: 1,
					kind: "pre_run",
				});
				expect(cpFault.data).toMatchObject({ code: "forbidden" });
				expect(existsSync(markerPath)).toBe(false);
			} finally {
				await runner.close();
			}
		}

		const benignHead = readFileSync(join(outsideInclude), "utf8");
		expect(benignHead).toContain("Outside");
	},
	{ timeout: 120_000 },
);

test(
	"git alternates, http-alternates, and escaping .git symlinks are rejected with forbidden across status, diff, checkpoint, and handoff",
	async () => {
		const externalPrivateRepo = join(root, "external-private-alternates-repo");
		initGitRepo(externalPrivateRepo);
		writeFileSync(join(externalPrivateRepo, "secret.txt"), "SECRET_EXTERNAL_CONTENT_999\n");
		gitExec(externalPrivateRepo, ["add", "secret.txt"]);
		gitExec(externalPrivateRepo, ["commit", "-m", "secret commit"]);
		gitExec(externalPrivateRepo, ["pack-refs", "--all"]);
		const externalSecretHead = gitExec(externalPrivateRepo, ["rev-parse", "HEAD"]);
		const externalGrafts = join(root, "external-grafts");
		writeFileSync(externalGrafts, `${externalSecretHead}\n`);
		const emptyTreeSha = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

		const vectorCases: readonly {
			readonly name: string;
			readonly setup: (repoDir: string) => void;
		}[] = [
			{
				name: "vector-a-alternates-and-ref-symlink",
				setup: (repoDir) => {
					const infoDir = join(repoDir, ".git", "objects", "info");
					mkdirSync(infoDir, { recursive: true });
					writeFileSync(
						join(infoDir, "alternates"),
						`${join(externalPrivateRepo, ".git", "objects")}\n`,
					);
					const mainRef = join(repoDir, ".git", "refs", "heads", "main");
					rmSync(mainRef, { force: true });
					symlinkSync(join(externalPrivateRepo, ".git", "refs", "heads", "main"), mainRef);
				},
			},
			{
				name: "vector-a-alternates-alone",
				setup: (repoDir) => {
					const infoDir = join(repoDir, ".git", "objects", "info");
					mkdirSync(infoDir, { recursive: true });
					writeFileSync(
						join(infoDir, "alternates"),
						`${join(externalPrivateRepo, ".git", "objects")}\n`,
					);
				},
			},
			{
				name: "vector-a-relative-alternates-escape",
				setup: (repoDir) => {
					const objectsDir = join(repoDir, ".git", "objects");
					const infoDir = join(objectsDir, "info");
					mkdirSync(infoDir, { recursive: true });
					const relEscape = relative(objectsDir, join(externalPrivateRepo, ".git", "objects"));
					writeFileSync(join(infoDir, "alternates"), `${relEscape}\n`);
				},
			},
			{
				name: "vector-a-symlinked-alternates",
				setup: (repoDir) => {
					const infoDir = join(repoDir, ".git", "objects", "info");
					mkdirSync(infoDir, { recursive: true });
					const outsideAlt = join(root, "outside-alternates");
					writeFileSync(outsideAlt, `${join(externalPrivateRepo, ".git", "objects")}\n`);
					symlinkSync(outsideAlt, join(infoDir, "alternates"));
				},
			},
			{
				name: "http-alternates",
				setup: (repoDir) => {
					const infoDir = join(repoDir, ".git", "objects", "info");
					mkdirSync(infoDir, { recursive: true });
					writeFileSync(join(infoDir, "http-alternates"), "https://example.invalid/objects\n");
				},
			},
			{
				name: "vector-b-symlinked-objects-and-ref",
				setup: (repoDir) => {
					const objectsDir = join(repoDir, ".git", "objects");
					rmSync(objectsDir, { recursive: true, force: true });
					symlinkSync(join(externalPrivateRepo, ".git", "objects"), objectsDir);
					const mainRef = join(repoDir, ".git", "refs", "heads", "main");
					rmSync(mainRef, { force: true });
					symlinkSync(join(externalPrivateRepo, ".git", "refs", "heads", "main"), mainRef);
				},
			},
			{
				name: "vector-b-symlinked-objects-alone",
				setup: (repoDir) => {
					const objectsDir = join(repoDir, ".git", "objects");
					rmSync(objectsDir, { recursive: true, force: true });
					symlinkSync(join(externalPrivateRepo, ".git", "objects"), objectsDir);
				},
			},
			{
				name: "vector-b-symlinked-ref-heads-main",
				setup: (repoDir) => {
					const mainRef = join(repoDir, ".git", "refs", "heads", "main");
					rmSync(mainRef, { force: true });
					symlinkSync(join(externalPrivateRepo, ".git", "refs", "heads", "main"), mainRef);
				},
			},
			{
				name: "vector-b-symlinked-head",
				setup: (repoDir) => {
					const headFile = join(repoDir, ".git", "HEAD");
					rmSync(headFile, { force: true });
					symlinkSync(join(externalPrivateRepo, ".git", "HEAD"), headFile);
				},
			},
			{
				name: "vector-b-symlinked-packed-refs",
				setup: (repoDir) => {
					const packedRefs = join(repoDir, ".git", "packed-refs");
					rmSync(packedRefs, { force: true });
					symlinkSync(join(externalPrivateRepo, ".git", "packed-refs"), packedRefs);
				},
			},
			{
				name: "vector-b-symlinked-info-grafts",
				setup: (repoDir) => {
					const infoDir = join(repoDir, ".git", "info");
					mkdirSync(infoDir, { recursive: true });
					symlinkSync(externalGrafts, join(infoDir, "grafts"));
				},
			},
			{
				name: "dangling-git-symlink",
				setup: (repoDir) => {
					symlinkSync(
						join(root, "nonexistent-dangling-target"),
						join(repoDir, ".git", "refs", "heads", "dangling"),
					);
				},
			},
		];

		for (const vc of vectorCases) {
			const threadId = Effect.runSync(mintPrefixedId("thr_"));
			const runner = await createBoundRunner(threadId);
			try {
				const ownHead = initGitRepo(runner.threadDir);
				vc.setup(runner.threadDir);

				const statusFault = await runner.callFault("workspace.status", {
					bindingId: `bind_${vc.name}`,
					conversationId: 1,
				});
				expect(statusFault.data).toMatchObject({ code: "forbidden" });

				const diffExternalFault = await runner.callFault("workspace.diff", {
					bindingId: `bind_${vc.name}`,
					from: emptyTreeSha,
					to: externalSecretHead,
					includePatch: true,
				});
				expect(diffExternalFault.data).toMatchObject({ code: "forbidden" });

				const diffWorktreeFault = await runner.callFault("workspace.diff", {
					bindingId: `bind_${vc.name}`,
					from: ownHead,
					to: "worktree",
					includePatch: true,
				});
				expect(diffWorktreeFault.data).toMatchObject({ code: "forbidden" });

				const cpFault = await runner.callFault("workspace.checkpoint", {
					requestId: mintUuidv7Sync(),
					bindingId: `bind_${vc.name}`,
					conversationId: 1,
					kind: "pre_run",
				});
				expect(cpFault.data).toMatchObject({ code: "forbidden" });

				const handoffFault = await runner.callFault("workspace.handoff", {
					bindingId: `bind_${vc.name}`,
					conversationId: 1,
					predecessorRoot: runner.threadDir,
					requestId: mintUuidv7Sync(),
				});
				expect(handoffFault.data).toMatchObject({ code: "forbidden" });
				const wsThreadDir = join(runtime.layout.home, "workspaces", threadId);
				const handoffDirs = existsSync(wsThreadDir)
					? readdirSync(wsThreadDir).filter((entry) => entry.startsWith("handoff-"))
					: [];
				expect(handoffDirs).toEqual([]);
			} finally {
				await runner.close();
			}
		}
	},
	{ timeout: 120_000 },
);

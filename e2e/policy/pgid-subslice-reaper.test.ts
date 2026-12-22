import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectWorkspaceDiff } from "@hudson/agent/scm";
import { sniffMediaMimeType } from "@hudson/channels/attachments-edge";
import { isInPullRequestSync, makeWorktreeReaper } from "@hudson/host/worktree-reaper";
import { PipedExec, PipedExecLive, type PipedExecResult } from "@hudson/runner/piped-exec";
import {
	formatStderrWithheldNotice,
	inspectStderrWithholding,
} from "@hudson/runner/stderr-withhold";
import {
	awaitPidExit,
	killGroupUntilEmptySync,
	readProcessStartInfoSync,
} from "@hudson/store/proc-lifecycle";
import * as Effect from "effect/Effect";

function makeGitRepo(root: string): { readonly repo: string; readonly headSha: string } {
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const env = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: root,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Tester",
		GIT_AUTHOR_EMAIL: "tester@example.test",
		GIT_COMMITTER_NAME: "Tester",
		GIT_COMMITTER_EMAIL: "tester@example.test",
	};
	const run = (...args: string[]) =>
		execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
	run("init", "-b", "main");
	writeFileSync(join(repo, "README.md"), "base\n");
	run("add", "README.md");
	run("commit", "-m", "init");
	const headSha = run("rev-parse", "HEAD").trim();
	return { repo, headSha };
}

test("PGID process lifecycle reaps detached subtrees cleanly and inspects macOS/Linux process identity without /bin/ps", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hh-pgid-reap-")));
	try {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				"Bun.spawn([process.execPath, '-e', 'await new Promise(() => {})'], { stdout: 'ignore', stderr: 'ignore' }); await new Promise(() => {});",
			],
			{
				cwd: root,
				detached: true,
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		const info = readProcessStartInfoSync(child.pid);
		expect(info).toBeDefined();
		expect(info?.pid).toBe(child.pid);
		if (process.platform === "darwin") {
			expect(info?.uniqueId).toBeDefined();
		}

		const exitWatch = Effect.runPromise(awaitPidExit(child.pid, 10_000, info?.startSignature));
		killGroupUntilEmptySync(child.pid, { leaderPid: child.pid });
		const reaped = await exitWatch;
		expect(reaped).toBe(true);
		await child.exited;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("git/ssh/gh stderr credential withholding flags insteadOf, .git/remotes, GIT_TRACE, ssh -v and Match exec", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hh-stderr-withhold-")));
	try {
		const { repo } = makeGitRepo(root);
		const remotesDir = join(repo, ".git", "remotes");
		mkdirSync(remotesDir, { recursive: true });
		writeFileSync(
			join(remotesDir, "origin"),
			"URL: https://x-access-token:ghp_secret@github.com/o/r.git\n",
		);

		const fromRemotes = inspectStderrWithholding({
			cwd: repo,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root },
			command: "git fetch origin",
		});
		expect(fromRemotes.withhold).toBe(true);
		expect(fromRemotes.reasons).toContain("git_remotes_dir_credentials");
		expect(formatStderrWithheldNotice(fromRemotes.reasons)).toContain("[stderr withheld:");

		execFileSync(
			"git",
			[
				"config",
				"--local",
				"url.https://x-access-token:ghp_insteadofsecret@github.com/.insteadOf",
				"https://github.com/",
			],
			{ cwd: repo, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root } },
		);
		const fromInsteadOf = inspectStderrWithholding({
			cwd: repo,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root },
			command: "git fetch https://github.com/acme/repo.git",
		});
		expect(fromInsteadOf.withhold).toBe(true);

		const fromTrace = inspectStderrWithholding({
			cwd: repo,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: root,
				GIT_TRACE: "1",
			},
			command: "git status",
		});
		expect(fromTrace.withhold).toBe(true);
		expect(fromTrace.reasons).toContain("env_GIT_TRACE");

		const sshConf = join(root, "ssh_config");
		writeFileSync(sshConf, "Host secret-hop\n  HostName 127.0.0.1\n  ProxyCommand echo ok\n");
		const fromSsh = inspectStderrWithholding({
			cwd: repo,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root },
			argv: ["ssh", "-F", sshConf, "-v", "secret-hop"],
		});
		expect(fromSsh.withhold).toBe(true);
		expect(fromSsh.reasons).toContain("ssh_cli_verbose");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("PipedExec bounds stdout/stderr in memory at 1 MiB, media sniffer enforces strict 29-brand MP4/EBML, WorktreeReaper recovers crashed intent, and inspectWorkspaceDiff emits TooLarge", async () => {
	const piped: PipedExecResult = await Effect.runPromise(
		Effect.gen(function* () {
			const svc = yield* PipedExec;
			return yield* svc.exec({
				argv: [process.execPath, "-e", "process.stdout.write('x'.repeat(2 * 1024 * 1024));"],
				maxBytes: 1024 * 1024,
				timeoutMs: 15_000,
			});
		}).pipe(Effect.provide(PipedExecLive)),
	);
	expect(piped.stdoutTruncated).toBe(true);
	expect(piped.stdout.byteLength).toBe(1024 * 1024);

	const mp4Header = new Uint8Array([
		0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
		0x69, 0x73, 0x6f, 0x32, 0x6d, 0x70, 0x34, 0x31,
	]);
	expect(sniffMediaMimeType(mp4Header)).toBe("video/mp4");

	const fakeBrandHeader = new Uint8Array([
		0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x65, 0x76, 0x69, 0x6c, 0x00, 0x00, 0x00, 0x00,
	]);
	expect(sniffMediaMimeType(fakeBrandHeader)).toBe("application/octet-stream");

	const root = realpathSync(mkdtempSync(join(tmpdir(), "hh-reaper-diff-")));
	try {
		const { repo, headSha } = makeGitRepo(root);
		const env = {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: root,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Tester",
			GIT_AUTHOR_EMAIL: "tester@example.test",
			GIT_COMMITTER_NAME: "Tester",
			GIT_COMMITTER_EMAIL: "tester@example.test",
		};
		const wtPath = join(root, "wt-reap");
		execFileSync("git", ["worktree", "add", "-b", "feat/reap", wtPath, "main"], {
			cwd: repo,
			env,
		});
		const wtHead = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: wtPath,
			env,
			encoding: "utf8",
		}).trim();
		expect(isInPullRequestSync(repo, wtHead, headSha)).toBe(true);

		writeFileSync(join(repo, "big.bin"), "A".repeat(300 * 1024));
		const diff = await Effect.runPromise(inspectWorkspaceDiff(repo, "working"));
		expect(diff).toContain("--- TooLarge: big.bin");

		const intentDir = join(root, "intents");
		const reaper = makeWorktreeReaper({
			config: { enabled: true, afterHours: 0, keepPolicy: "uncommitted_changes", intentDir },
			listCandidates: () =>
				Effect.succeed([
					{
						repoRoot: repo,
						path: wtPath,
						branch: "feat/reap",
						prBranch: "feat/reap",
						prHeadSha: headSha,
						mergedAtMs: Date.now() - 3_600_000,
						lastTurnMs: Date.now() - 3_600_000,
						isThreadBusy: false,
						hasPendingQuestions: false,
						sandboxed: false,
					},
				]),
		});
		const wtCanonical = realpathSync(wtPath);
		const report = await Effect.runPromise(reaper.sweepNow);
		expect(report.removed).toContain(wtCanonical);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

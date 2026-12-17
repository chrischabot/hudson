import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function gitExec(cwd: string, args: readonly string[], input?: string): string {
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
		...(input !== undefined ? { input } : {}),
	});
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
	}
	return res.stdout.trim();
}

async function createBoundRunner(threadId: string) {
	const created = await owner("thread.create", {
		threadId,
		title: `Restore Security ${threadId}`,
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
		return Cause.squash(exit.cause) as RpFaultError;
	};

	return {
		threadId,
		threadDir: actualDir,
		callOk,
		callFault,
		close: () => run(link.close),
	};
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "hh-plan013-restore-"));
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
	"workspace.restore preserves 0o755 executable bits across mode-only and delete restores",
	async () => {
		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const runner = await createBoundRunner(threadId);
		try {
			const scriptPath = join(runner.threadDir, "scripts", "run.sh");
			mkdirSync(join(runner.threadDir, "scripts"), { recursive: true });
			writeFileSync(scriptPath, "#!/bin/sh\necho ok\n");
			chmodSync(scriptPath, 0o755);

			const cp1 = await runner.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_exec",
				conversationId: 1,
				kind: "pre_run",
			});

			chmodSync(scriptPath, 0o644);
			await runner.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_exec",
				conversationId: 1,
				kind: "post_run",
			});

			const modeRestore = await runner.callOk("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_exec",
				conversationId: 1,
				target: String(cp1.commit),
			});
			expect(modeRestore.restored).toEqual(["scripts/run.sh"]);
			expect(statSync(scriptPath).mode & 0o777).toBe(0o755);

			unlinkSync(scriptPath);
			const deleteRestore = await runner.callOk("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_exec",
				conversationId: 1,
				target: String(cp1.commit),
				overrideUserEdits: ["scripts/run.sh"],
			});
			expect(deleteRestore.restored).toEqual(["scripts/run.sh"]);
			expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
		} finally {
			await runner.close();
		}
	},
	{ timeout: 120_000 },
);

test(
	"workspace.restore restores safe 120000 relative symlinks and rejects escaping 120000 symlinks",
	async () => {
		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const runner = await createBoundRunner(threadId);
		try {
			mkdirSync(join(runner.threadDir, "docs"), { recursive: true });
			writeFileSync(join(runner.threadDir, "docs", "target.txt"), "target data\n");
			await runner.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sym",
				conversationId: 1,
				kind: "pre_run",
			});

			const shadowGit = join(runtime.layout.home, "workspaces", threadId, "shadow.git");
			const targetBlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], "target data\n");
			const docsTree = gitExec(shadowGit, ["mktree"], `100644 blob ${targetBlob}\ttarget.txt\n`);
			const relLinkBlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], "docs/target.txt");
			const safeTree = gitExec(
				shadowGit,
				["mktree"],
				`040000 tree ${docsTree}\tdocs\n120000 blob ${relLinkBlob}\tlink-in.txt\n`,
			);
			const safeCommit = gitExec(shadowGit, ["commit-tree", safeTree, "-m", "safe symlink commit"]);

			const restoreSafe = await runner.callOk("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sym",
				conversationId: 1,
				target: safeCommit,
			});
			expect(restoreSafe.restored).toEqual(["link-in.txt"]);
			const linkPath = join(runner.threadDir, "link-in.txt");
			expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
			expect(readlinkSync(linkPath)).toBe("docs/target.txt");

			const outsideTarget = join(root, "outside-secret.txt");
			writeFileSync(outsideTarget, "SECRET\n");
			const absLinkBlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], outsideTarget);
			const absTree = gitExec(shadowGit, ["mktree"], `120000 blob ${absLinkBlob}\tlink-abs.txt\n`);
			const absCommit = gitExec(shadowGit, ["commit-tree", absTree, "-m", "abs symlink commit"]);

			const absFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sym",
				conversationId: 1,
				target: absCommit,
			});
			expect(absFault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runner.threadDir, "link-abs.txt"), { throwIfNoEntry: false }),
			).toBeUndefined();

			const relEscapeBlob = gitExec(
				shadowGit,
				["hash-object", "-w", "--stdin"],
				"../../outside-secret.txt",
			);
			const relEscapeTree = gitExec(
				shadowGit,
				["mktree"],
				`120000 blob ${relEscapeBlob}\tlink-rel-escape.txt\n`,
			);
			const relEscapeCommit = gitExec(shadowGit, [
				"commit-tree",
				relEscapeTree,
				"-m",
				"rel escape symlink commit",
			]);

			const relFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sym",
				conversationId: 1,
				target: relEscapeCommit,
			});
			expect(relFault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runner.threadDir, "link-rel-escape.txt"), { throwIfNoEntry: false }),
			).toBeUndefined();
		} finally {
			await runner.close();
		}
	},
	{ timeout: 120_000 },
);

test(
	"workspace.restore unlinks destination symlinks safely and rejects parent directory symlinks",
	async () => {
		const outsideDir = join(root, "outside-restore-target");
		mkdirSync(outsideDir, { recursive: true });
		const outsideVictim = join(outsideDir, "victim-outside.txt");
		writeFileSync(outsideVictim, "ORIGINAL_OUTSIDE_FILE\n");
		const outsideNested = join(outsideDir, "nested.txt");
		writeFileSync(outsideNested, "OUTSIDE_NESTED_PROTECTED\n");

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const runner = await createBoundRunner(threadId);
		try {
			const victimPath = join(runner.threadDir, "victim.txt");
			writeFileSync(victimPath, "checkpointed victim\n");
			mkdirSync(join(runner.threadDir, "sub"), { recursive: true });
			const nestedPath = join(runner.threadDir, "sub", "nested.txt");
			writeFileSync(nestedPath, "checkpointed nested\n");

			const cp1 = await runner.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sec",
				conversationId: 1,
				kind: "pre_run",
			});

			unlinkSync(victimPath);
			symlinkSync(outsideVictim, victimPath);

			const replaceRes = await runner.callOk("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sec",
				conversationId: 1,
				target: String(cp1.commit),
				overrideUserEdits: ["victim.txt"],
			});
			expect(replaceRes.restored).toEqual(["victim.txt"]);
			expect(lstatSync(victimPath).isSymbolicLink()).toBe(false);
			expect(readFileSync(victimPath, "utf8")).toBe("checkpointed victim\n");
			expect(readFileSync(outsideVictim, "utf8")).toBe("ORIGINAL_OUTSIDE_FILE\n");

			rmSync(join(runner.threadDir, "sub"), { recursive: true, force: true });
			symlinkSync(outsideDir, join(runner.threadDir, "sub"));

			const parentFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sec",
				conversationId: 1,
				target: String(cp1.commit),
				paths: ["sub/nested.txt"],
				overrideUserEdits: ["sub/nested.txt"],
			});
			expect(parentFault.data).toMatchObject({ code: "forbidden" });
			expect(readFileSync(outsideNested, "utf8")).toBe("OUTSIDE_NESTED_PROTECTED\n");

			const shadowGit = join(runtime.layout.home, "workspaces", threadId, "shadow.git");
			const nestedBlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], "malicious\n");
			const subTree = gitExec(shadowGit, ["mktree"], `100644 blob ${nestedBlob}\tnested.txt\n`);
			const subLinkBlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], "docs");
			const mixedTree = gitExec(
				shadowGit,
				["mktree"],
				`120000 blob ${subLinkBlob}\ttrap\n040000 tree ${subTree}\ttrap-dir\n`,
			);
			const mixedCommit = gitExec(shadowGit, ["commit-tree", mixedTree, "-m", "mixed commit"]);
			symlinkSync(outsideDir, join(runner.threadDir, "trap-dir"));

			const trapFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sec",
				conversationId: 1,
				target: mixedCommit,
				paths: ["trap-dir/nested.txt"],
			});
			expect(trapFault.data).toMatchObject({ code: "forbidden" });
			expect(readFileSync(outsideNested, "utf8")).toBe("OUTSIDE_NESTED_PROTECTED\n");

			const fullRestore = await runner.callOk("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_sec",
				conversationId: 1,
				target: String(cp1.commit),
				overrideUserEdits: ["sub/nested.txt"],
			});
			expect(fullRestore.removed).toContain("sub");
			expect(fullRestore.restored).toEqual(["sub/nested.txt"]);
			expect(lstatSync(join(runner.threadDir, "sub")).isSymbolicLink()).toBe(false);
			expect(readFileSync(nestedPath, "utf8")).toBe("checkpointed nested\n");
			expect(readFileSync(outsideNested, "utf8")).toBe("OUTSIDE_NESTED_PROTECTED\n");
		} finally {
			await runner.close();
		}
	},
	{ timeout: 120_000 },
);

test(
	"workspace.restore removes newly introduced dangling symlinks while preserving pre-existing symlinks",
	async () => {
		const outsideDir = join(root, "outside-dangling-check");
		mkdirSync(outsideDir, { recursive: true });
		const outsideExisting = join(outsideDir, "pre.txt");
		writeFileSync(outsideExisting, "pre\n");
		const outsideKeep = join(outsideDir, "keep.txt");
		writeFileSync(outsideKeep, "keep\n");

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const runner = await createBoundRunner(threadId);
		try {
			const preLink = join(runner.threadDir, "preexisting-link.txt");
			symlinkSync(outsideExisting, preLink);
			writeFileSync(join(runner.threadDir, "app.txt"), "v1\n");

			const cp1 = await runner.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_dangle",
				conversationId: 1,
				kind: "pre_run",
			});

			const newDangling = join(runner.threadDir, "new-dangling.txt");
			symlinkSync(join(outsideDir, "does-not-exist.txt"), newDangling);
			const newDirLink = join(runner.threadDir, "new-dir-link");
			symlinkSync(outsideDir, newDirLink);
			writeFileSync(join(runner.threadDir, "app.txt"), "v2\n");

			await runner.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_dangle",
				conversationId: 1,
				kind: "post_run",
			});

			const restoreRes = await runner.callOk("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_dangle",
				conversationId: 1,
				target: String(cp1.commit),
			});
			expect(restoreRes.restored).toEqual(["app.txt"]);
			expect(restoreRes.removed).toEqual(["new-dangling.txt", "new-dir-link"]);
			expect(lstatSync(newDangling, { throwIfNoEntry: false })).toBeUndefined();
			expect(lstatSync(newDirLink, { throwIfNoEntry: false })).toBeUndefined();
			expect(lstatSync(preLink).isSymbolicLink()).toBe(true);
			expect(existsSync(outsideKeep)).toBe(true);
		} finally {
			await runner.close();
		}
	},
	{ timeout: 120_000 },
);

test(
	"workspace.restore rejects 120000 symlink lexical collapse escapes across pre-existing and same-commit symlinks",
	async () => {
		const outsideSecretDir = join(root, "outside-secret-dir");
		mkdirSync(outsideSecretDir, { recursive: true });
		writeFileSync(join(outsideSecretDir, "secret.txt"), "TOP_SECRET_DO_NOT_LEAK\n");

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const runner = await createBoundRunner(threadId);
		try {
			mkdirSync(join(runner.threadDir, "a", "x"), { recursive: true });
			mkdirSync(join(runner.threadDir, "docs"), { recursive: true });
			writeFileSync(join(runner.threadDir, "docs", "target.txt"), "target data\n");
			symlinkSync("../..", join(runner.threadDir, "a", "x", "pre_link"));

			await runner.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_collapse",
				conversationId: 1,
				kind: "pre_run",
			});

			const shadowGit = join(runtime.layout.home, "workspaces", threadId, "shadow.git");
			const preEscapeBlob = gitExec(
				shadowGit,
				["hash-object", "-w", "--stdin"],
				"a/x/pre_link/../../../outside-secret-dir/secret.txt",
			);
			const preEscapeTree = gitExec(
				shadowGit,
				["mktree"],
				`120000 blob ${preEscapeBlob}\ta_escape\n`,
			);
			const preEscapeCommit = gitExec(shadowGit, [
				"commit-tree",
				preEscapeTree,
				"-m",
				"pre-existing symlink collapse escape",
			]);

			const preFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_collapse",
				conversationId: 1,
				target: preEscapeCommit,
				paths: ["a_escape"],
			});
			expect(preFault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runner.threadDir, "a_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();

			const upTwoBlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], "../..");
			const zzzEscapeBlob = gitExec(
				shadowGit,
				["hash-object", "-w", "--stdin"],
				"a/x/aaa_link/../../../outside-secret-dir/secret.txt",
			);
			const aaaXTree = gitExec(shadowGit, ["mktree"], `120000 blob ${upTwoBlob}\taaa_link\n`);
			const aaaATree = gitExec(shadowGit, ["mktree"], `040000 tree ${aaaXTree}\tx\n`);
			const twoSymlinkTree = gitExec(
				shadowGit,
				["mktree"],
				`040000 tree ${aaaATree}\ta\n120000 blob ${zzzEscapeBlob}\tzzz_escape\n`,
			);
			const twoSymlinkCommit = gitExec(shadowGit, [
				"commit-tree",
				twoSymlinkTree,
				"-m",
				"same-commit two-symlink collapse escape",
			]);

			const twoFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_collapse",
				conversationId: 1,
				target: twoSymlinkCommit,
				paths: ["a/x/aaa_link", "zzz_escape"],
			});
			expect(twoFault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runner.threadDir, "zzz_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();
			expect(
				lstatSync(join(runner.threadDir, "a", "x", "aaa_link"), { throwIfNoEntry: false }),
			).toBeUndefined();

			const revEscapeBlob = gitExec(
				shadowGit,
				["hash-object", "-w", "--stdin"],
				"a/x/zzz_link/../../../outside-secret-dir/secret.txt",
			);
			const zzzXTree = gitExec(shadowGit, ["mktree"], `120000 blob ${upTwoBlob}\tzzz_link\n`);
			const zzzATree = gitExec(shadowGit, ["mktree"], `040000 tree ${zzzXTree}\tx\n`);
			const revSymlinkTree = gitExec(
				shadowGit,
				["mktree"],
				`120000 blob ${revEscapeBlob}\t0_escape\n040000 tree ${zzzATree}\ta\n`,
			);
			const revSymlinkCommit = gitExec(shadowGit, [
				"commit-tree",
				revSymlinkTree,
				"-m",
				"reverse-sorted same-commit collapse escape",
			]);

			const revFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_collapse",
				conversationId: 1,
				target: revSymlinkCommit,
				paths: ["0_escape", "a/x/zzz_link"],
			});
			expect(revFault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runner.threadDir, "0_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();
			expect(
				lstatSync(join(runner.threadDir, "a", "x", "zzz_link"), { throwIfNoEntry: false }),
			).toBeUndefined();

			const missingDotDotBlob = gitExec(
				shadowGit,
				["hash-object", "-w", "--stdin"],
				"missing_dir/../../outside-secret-dir/secret.txt",
			);
			const missingDotDotTree = gitExec(
				shadowGit,
				["mktree"],
				`120000 blob ${missingDotDotBlob}\tmissing_escape\n`,
			);
			const missingDotDotCommit = gitExec(shadowGit, [
				"commit-tree",
				missingDotDotTree,
				"-m",
				"missing dir dotdot escape",
			]);
			const missingFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_collapse",
				conversationId: 1,
				target: missingDotDotCommit,
				paths: ["missing_escape"],
			});
			expect(missingFault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runner.threadDir, "missing_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();

			const loopABlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], "loop_b");
			const loopBBlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], "loop_a");
			const loopTree = gitExec(
				shadowGit,
				["mktree"],
				`120000 blob ${loopABlob}\tloop_a\n120000 blob ${loopBBlob}\tloop_b\n`,
			);
			const loopCommit = gitExec(shadowGit, ["commit-tree", loopTree, "-m", "symlink loop"]);
			const loopFault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_collapse",
				conversationId: 1,
				target: loopCommit,
				paths: ["loop_a", "loop_b"],
			});
			expect(loopFault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runner.threadDir, "loop_a"), { throwIfNoEntry: false }),
			).toBeUndefined();

			const validChainedBlob = gitExec(
				shadowGit,
				["hash-object", "-w", "--stdin"],
				"a/x/valid_link/docs/target.txt",
			);
			const validXTree = gitExec(shadowGit, ["mktree"], `120000 blob ${upTwoBlob}\tvalid_link\n`);
			const validATree = gitExec(shadowGit, ["mktree"], `040000 tree ${validXTree}\tx\n`);
			const validTree = gitExec(
				shadowGit,
				["mktree"],
				`040000 tree ${validATree}\ta\n120000 blob ${validChainedBlob}\tzzz_valid\n`,
			);
			const validCommit = gitExec(shadowGit, [
				"commit-tree",
				validTree,
				"-m",
				"valid multi-symlink restore",
			]);
			const validRes = await runner.callOk("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_collapse",
				conversationId: 1,
				target: validCommit,
				paths: ["a/x/valid_link", "zzz_valid"],
			});
			expect(validRes.restored).toEqual(["a/x/valid_link", "zzz_valid"]);
			expect(readFileSync(join(runner.threadDir, "zzz_valid"), "utf8")).toBe("target data\n");
		} finally {
			await runner.close();
		}
	},
	{ timeout: 120_000 },
);

test(
	"workspace.restore blocks ..-prefixed 120000 symlink directory-replacement escapes",
	async () => {
		const outsideSecretDir = join(root, "outside-dotdot-secret-dir");
		mkdirSync(outsideSecretDir, { recursive: true });
		writeFileSync(join(outsideSecretDir, "secret.txt"), "DOTDOT_SECRET_DO_NOT_LEAK\n");

		const threadId = Effect.runSync(mintPrefixedId("thr_"));
		const runner = await createBoundRunner(threadId);
		try {
			mkdirSync(join(runner.threadDir, "..link", "..link", "..link", "a", "b", "c"), {
				recursive: true,
			});
			mkdirSync(join(runner.threadDir, "a", "b", "c"), { recursive: true });
			writeFileSync(join(runner.threadDir, "a", "b", "c", "marker.txt"), "marker\n");

			await runner.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_dotdot_link",
				conversationId: 1,
				kind: "pre_run",
			});

			const shadowGit = join(runtime.layout.home, "workspaces", threadId, "shadow.git");
			const dotBlob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], ".");
			const escapeBlob = gitExec(
				shadowGit,
				["hash-object", "-w", "--stdin"],
				"..link/..link/..link/a/b/c/../../../../../../outside-dotdot-secret-dir/secret.txt",
			);
			const tree = gitExec(
				shadowGit,
				["mktree"],
				`120000 blob ${dotBlob}\t..link\n120000 blob ${escapeBlob}\tzzz_dotdot_escape\n`,
			);
			const commit = gitExec(shadowGit, [
				"commit-tree",
				tree,
				"-m",
				"dotdot link replacement escape",
			]);

			const fault = await runner.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_dotdot_link",
				conversationId: 1,
				target: commit,
				paths: ["..link", "zzz_dotdot_escape"],
			});
			expect(fault.data).toMatchObject({ code: "forbidden" });
			const dotdotLinkStat = lstatSync(join(runner.threadDir, "..link"), {
				throwIfNoEntry: false,
			});
			expect(dotdotLinkStat?.isSymbolicLink()).toBe(false);
			expect(dotdotLinkStat?.isDirectory()).toBe(true);
			expect(
				lstatSync(join(runner.threadDir, "zzz_dotdot_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();
		} finally {
			await runner.close();
		}
	},
	{ timeout: 120_000 },
);

test(
	"workspace.restore closes APFS case-insensitive and Unicode NFD/NFC pendingSymlinks aliasing bypasses (V1-V4)",
	async () => {
		const outsideSecretDir = join(root, "outside-apfs-secret-dir");
		mkdirSync(outsideSecretDir, { recursive: true });
		writeFileSync(join(outsideSecretDir, "secret.txt"), "APFS_SECRET_DO_NOT_LEAK\n");

		const buildCommit = (
			shadowGit: string,
			entries: readonly { readonly path: string; readonly target: string }[],
			message: string,
		): string => {
			const buildSubtree = (
				prefix: string,
				items: readonly { readonly parts: readonly string[]; readonly target: string }[],
			): string => {
				const lines: string[] = [];
				const subdirs = new Map<
					string,
					{ readonly parts: readonly string[]; readonly target: string }[]
				>();
				for (const item of items) {
					const [head, ...rest] = item.parts;
					if (!head) continue;
					if (rest.length === 0) {
						const blob = gitExec(shadowGit, ["hash-object", "-w", "--stdin"], item.target);
						lines.push(`120000 blob ${blob}\t${head}`);
					} else {
						const bucket = subdirs.get(head) ?? [];
						bucket.push({ parts: rest, target: item.target });
						subdirs.set(head, bucket);
					}
				}
				for (const [dirName, subItems] of [...subdirs.entries()].sort(([a], [b]) =>
					a.localeCompare(b),
				)) {
					const subTree = buildSubtree(`${prefix}${dirName}/`, subItems);
					lines.push(`040000 tree ${subTree}\t${dirName}`);
				}
				return gitExec(shadowGit, ["mktree"], `${lines.join("\n")}\n`);
			};
			const rootTree = buildSubtree(
				"",
				entries.map((entry) => ({ parts: entry.path.split("/"), target: entry.target })),
			);
			return gitExec(shadowGit, ["commit-tree", rootTree, "-m", message]);
		};

		const threadV1 = Effect.runSync(mintPrefixedId("thr_"));
		const runnerV1 = await createBoundRunner(threadV1);
		try {
			mkdirSync(join(runnerV1.threadDir, "a", "x", "Pre_Link"), { recursive: true });
			await runnerV1.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_v1",
				conversationId: 1,
				kind: "pre_run",
			});
			const shadowGit = join(runtime.layout.home, "workspaces", threadV1, "shadow.git");
			const commit = buildCommit(
				shadowGit,
				[
					{ path: "a/x/Pre_Link", target: "../.." },
					{
						path: "zzz_escape",
						target: "a/x/pre_link/../../../outside-apfs-secret-dir/secret.txt",
					},
				],
				"V1 leaf case mismatch over dir",
			);
			const fault = await runnerV1.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_v1",
				conversationId: 1,
				target: commit,
				paths: ["a/x/Pre_Link", "zzz_escape"],
			});
			expect(fault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runnerV1.threadDir, "zzz_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();
			expect(lstatSync(join(runnerV1.threadDir, "a", "x", "Pre_Link")).isSymbolicLink()).toBe(
				false,
			);
		} finally {
			await runnerV1.close();
		}

		const threadV2 = Effect.runSync(mintPrefixedId("thr_"));
		const runnerV2 = await createBoundRunner(threadV2);
		try {
			mkdirSync(join(runnerV2.threadDir, "A", "x", "pre_link"), { recursive: true });
			await runnerV2.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_v2",
				conversationId: 1,
				kind: "pre_run",
			});
			const shadowGit = join(runtime.layout.home, "workspaces", threadV2, "shadow.git");
			const commit = buildCommit(
				shadowGit,
				[
					{ path: "A/x/pre_link", target: "../.." },
					{
						path: "zzz_escape",
						target: "a/x/pre_link/../../../outside-apfs-secret-dir/secret.txt",
					},
				],
				"V2 ancestor case mismatch over dir",
			);
			const fault = await runnerV2.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_v2",
				conversationId: 1,
				target: commit,
				paths: ["A/x/pre_link", "zzz_escape"],
			});
			expect(fault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runnerV2.threadDir, "zzz_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();
			expect(lstatSync(join(runnerV2.threadDir, "A", "x", "pre_link")).isSymbolicLink()).toBe(
				false,
			);
		} finally {
			await runnerV2.close();
		}

		const threadV3 = Effect.runSync(mintPrefixedId("thr_"));
		const runnerV3 = await createBoundRunner(threadV3);
		try {
			mkdirSync(join(runnerV3.threadDir, "docs", "sub", "deep"), { recursive: true });
			mkdirSync(join(runnerV3.threadDir, "a", "x"), { recursive: true });
			symlinkSync("../../docs/sub/deep", join(runnerV3.threadDir, "a", "x", "Pre_Link"));
			await runnerV3.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_v3",
				conversationId: 1,
				kind: "pre_run",
			});
			const shadowGit = join(runtime.layout.home, "workspaces", threadV3, "shadow.git");
			const commit = buildCommit(
				shadowGit,
				[
					{ path: "a/x/Pre_Link", target: "../.." },
					{
						path: "zzz_escape",
						target: "a/x/pre_link/../../../outside-apfs-secret-dir/secret.txt",
					},
				],
				"V3 leaf case mismatch over pre-existing symlink",
			);
			const fault = await runnerV3.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_v3",
				conversationId: 1,
				target: commit,
				paths: ["a/x/Pre_Link", "zzz_escape"],
			});
			expect(fault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runnerV3.threadDir, "zzz_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();
			expect(readlinkSync(join(runnerV3.threadDir, "a", "x", "Pre_Link"))).toBe(
				"../../docs/sub/deep",
			);
		} finally {
			await runnerV3.close();
		}

		const threadV4 = Effect.runSync(mintPrefixedId("thr_"));
		const runnerV4 = await createBoundRunner(threadV4);
		try {
			mkdirSync(join(runnerV4.threadDir, "a", "x", "cafe\u0301"), { recursive: true });
			await runnerV4.callOk("workspace.checkpoint", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_v4",
				conversationId: 1,
				kind: "pre_run",
			});
			const shadowGit = join(runtime.layout.home, "workspaces", threadV4, "shadow.git");
			const commit = buildCommit(
				shadowGit,
				[
					{ path: "a/x/caf\u00e9", target: "../.." },
					{
						path: "zzz_escape",
						target: "a/x/cafe\u0301/../../../outside-apfs-secret-dir/secret.txt",
					},
				],
				"V4 Unicode NFD/NFC mismatch over dir",
			);
			const fault = await runnerV4.callFault("workspace.restore", {
				requestId: mintUuidv7Sync(),
				bindingId: "bind_v4",
				conversationId: 1,
				target: commit,
				paths: ["a/x/caf\u00e9", "zzz_escape"],
			});
			expect(fault.data).toMatchObject({ code: "forbidden" });
			expect(
				lstatSync(join(runnerV4.threadDir, "zzz_escape"), { throwIfNoEntry: false }),
			).toBeUndefined();
			expect(lstatSync(join(runnerV4.threadDir, "a", "x", "cafe\u0301")).isSymbolicLink()).toBe(
				false,
			);
		} finally {
			await runnerV4.close();
		}
	},
	{ timeout: 120_000 },
);

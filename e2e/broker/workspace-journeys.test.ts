import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };

const workspaceOf = async (host: Awaited<ReturnType<typeof startHost>>, threadId: string) => {
	const info = await host.call("thread.get", { threadId });
	return join((info.thread as { directory_path: string }).directory_path, "workspace");
};

const git = (cwd: string, ...args: string[]) => {
	const run = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Owner",
			GIT_AUTHOR_EMAIL: "owner@example.test",
			GIT_COMMITTER_NAME: "Owner",
			GIT_COMMITTER_EMAIL: "owner@example.test",
		},
	});
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
	return run.stdout.toString().trim();
};

test("an owner edits, checkpoints, diffs and restores a thread workspace without losing later edits", async () => {
	const { endpoint } = startResponses();
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000001";
		await host.call("thread.create", { threadId, title: "Workspace", inferenceProfileId: profile });
		const workspace = await workspaceOf(host, threadId);
		await mkdir(workspace, { recursive: true });
		await writeFile(join(workspace, "notes.txt"), "one\n");
		const first = await host.call("workspace.checkpoint", {
			bindingId: threadId,
			kind: "pre_action",
		});
		expect(first).toMatchObject({ seq: 1, skipped: [] });
		await writeFile(join(workspace, "notes.txt"), "two\n");
		await writeFile(join(workspace, "draft.txt"), "draft\n");
		const second = await host.call("workspace.checkpoint", {
			bindingId: threadId,
			kind: "post_run",
		});
		expect(second.seq).toBe(2);
		expect(second.commit).not.toBe(first.commit);
		await writeFile(join(workspace, "notes.txt"), "owner edit\n");
		await writeFile(join(workspace, "owner.txt"), "mine\n");

		const diff = await host.call("workspace.diff", {
			bindingId: threadId,
			from: first.commit as string,
			to: "worktree",
		});
		expect(diff.files).toEqual([
			{ path: "draft.txt", status: "A" },
			{ path: "notes.txt", status: "M" },
			{ path: "owner.txt", status: "A" },
		]);
		const hash = (diff.patch as { hash: string }).hash;
		const directory = join(workspace, "..");
		const [stored] = [...new Bun.Glob(`**/${hash}`).scanSync({ cwd: directory, dot: true })];
		expect(stored).toBeDefined();
		if (stored === undefined) throw new Error(`Expected stored patch for hash ${hash}`);
		expect(await readFile(join(directory, stored), "utf8")).toContain("+owner edit");
		const uncommitted = await host.call("workspace.diff", { threadId, scope: "uncommitted" });
		expect((uncommitted.files as { path: string }[]).map((file) => file.path)).toEqual([
			"notes.txt",
			"owner.txt",
		]);

		const guarded = await host.call("workspace.restore", {
			bindingId: threadId,
			target: first.commit as string,
		});
		expect(guarded).toMatchObject({
			restored: [],
			removed: ["draft.txt"],
			skippedUserEdits: ["notes.txt", "owner.txt"],
		});
		expect(existsSync(join(workspace, "draft.txt"))).toBe(false);
		expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe("owner edit\n");

		const forced = await host.call("workspace.restore", {
			bindingId: threadId,
			target: first.commit as string,
			overrideUserEdits: ["notes.txt", "owner.txt"],
		});
		expect(forced).toMatchObject({
			restored: ["notes.txt"],
			removed: ["owner.txt"],
			skippedUserEdits: [],
		});
		expect(forced.preRestore).not.toBe(guarded.preRestore);
		expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe("one\n");
		expect(existsSync(join(workspace, "owner.txt"))).toBe(false);

		const undo = await host.call("workspace.restore", {
			bindingId: threadId,
			target: forced.preRestore as string,
			overrideUserEdits: ["notes.txt", "owner.txt"],
		});
		expect(undo.restored).toEqual(["notes.txt", "owner.txt"]);
		expect(await readFile(join(workspace, "owner.txt"), "utf8")).toBe("mine\n");
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

test("publish runs before-publish checks and the review gate before committing", async () => {
	const review = JSON.stringify({
		overall: "ready",
		explanation: "Small and correct.",
		findings: [],
	});
	const { requests, endpoint } = startResponses((request) => {
		const input = (request.input ?? []) as Item[];
		const said = JSON.stringify(input.findLast((item) => item.role === "user")?.content ?? "");
		const id = said.includes("reviewed")
			? "publish-3"
			: said.includes("again")
				? "publish-2"
				: "publish-1";
		if (input.some((item) => item.type === "function_call_output" && item.call_id === id))
			return "Publish attempt finished.";
		return [
			{
				name: "publish",
				id,
				args: {
					step: "commit",
					message: "Add the greeting",
					...(id === "publish-3" ? { review_response: review } : {}),
				},
			},
		];
	});
	const outputOf = (id: string) =>
		requests
			.flatMap((raw) => JSON.parse(raw).input as Item[])
			.find((item) => item.type === "function_call_output" && item.call_id === id)?.output;
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000001";
		await host.call("thread.create", { threadId, title: "Publish", inferenceProfileId: profile });
		const workspace = await workspaceOf(host, threadId);
		await mkdir(join(workspace, ".hudson"), { recursive: true });
		git(workspace, "init", "-q", "-b", "main");
		await writeFile(
			join(workspace, ".hudson", "workspace.toml"),
			'[publish]\nreview = "require"\n\n[[checks]]\nname = "ready marker"\nrun = "test -f ready.txt"\nwhen = "before-publish"\n',
		);
		git(workspace, "add", "-A");
		git(workspace, "commit", "-q", "-m", "Base");
		await writeFile(join(workspace, "greeting.txt"), "hello\n");
		git(workspace, "config", "user.name", "Owner");
		git(workspace, "config", "user.email", "owner@example.test");

		const turn = async (text: string, id: string) => {
			await host.call("thread.submit", { threadId, text });
			return String(await until(async () => outputOf(id), 40000));
		};
		expect(await turn("Publish the greeting.", "publish-1")).toContain(
			"Before-publish checks failed",
		);
		await writeFile(join(workspace, "ready.txt"), "ok\n");
		expect(await turn("Publish it again.", "publish-2")).toContain("/review");
		expect(git(workspace, "log", "--format=%s")).toBe("Base");
		const published = await turn("It has been reviewed, publish it.", "publish-3");
		expect(published).toContain('"commit"');
		expect(git(workspace, "log", "--format=%s")).toBe("Add the greeting\nBase");
		expect(git(workspace, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual([
			"greeting.txt",
			"ready.txt",
		]);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);

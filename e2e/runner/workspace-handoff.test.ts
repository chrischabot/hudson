import { expect, test } from "bun:test";
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { readFile, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

import { toolJourney } from "./tool-journey.ts";
import { callTool } from "./tool-session.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };

const outputs = (request: Record<string, unknown>) => {
	const found = new Map<string, string>();
	for (const item of (request.input ?? []) as Item[])
		if (item.call_id && item.output !== undefined && String(item.type).endsWith("_output"))
			found.set(
				item.call_id,
				typeof item.output === "string" ? item.output : JSON.stringify(item.output),
			);
	return found;
};
const lastUser = (request: Record<string, unknown>) =>
	JSON.stringify(
		((request.input ?? []) as Item[]).findLast((item) => item.role === "user")?.content ?? "",
	);
const git = (cwd: string, ...args: string[]) =>
	Bun.spawnSync(["git", "-C", cwd, ...args], { stderr: "pipe" })
		.stdout.toString()
		.trim();

test("a helper sharing its parent's checkout moves itself and the uncommitted edits into a private worktree, and its later writes stay there", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const said = lastUser(request);
		const done = outputs(request);
		if (said.includes("Assignment for helper fixer")) {
			if (!done.has("handoff-1"))
				return [
					{
						id: "handoff-1",
						name: "call_tool",
						args: { name: "workspace_handoff", arguments: {} },
					},
				];
			if (!done.has("handoff-2"))
				return [
					{
						id: "handoff-2",
						name: "call_tool",
						args: { name: "workspace_handoff", arguments: {} },
					},
				];
			return `Fixer moved. ${done.get("handoff-1")} Then: ${done.get("handoff-2")}`;
		}
		if (said.includes("[fixer] write the fix"))
			return done.has("patch-1")
				? "Fixer wrote the fix."
				: [
						{
							id: "patch-1",
							name: "apply_patch",
							args: { input: "*** Begin Patch\n*** Add File: fix.md\n+the fix\n*** End Patch" },
						},
					];
		if (said.includes("Helper fixer")) return "Noted the fixer report.";
		if (!done.has("spawn-1"))
			return [
				{
					id: "spawn-1",
					name: "spawn_agent",
					args: {
						task_name: "fixer",
						agent_type: "worker",
						message: "Take your own worktree before changing anything.",
						write_paths: ["fix.md"],
					},
				},
			];
		if (!done.has("await-1"))
			return [{ id: "await-1", name: "await", args: { targets: ["agent:fixer"], timeout_s: 90 } }];
		if (!done.has("send-1"))
			return [
				{
					id: "send-1",
					name: "send_input",
					args: { target: "fixer", message: "[fixer] write the fix." },
				},
			];
		if (!done.has("await-2"))
			return [{ id: "await-2", name: "await", args: { targets: ["agent:fixer"], timeout_s: 90 } }];
		if (!done.has("close-1"))
			return [{ id: "close-1", name: "close_agent", args: { target: "fixer" } }];
		return `Delegation complete. ${done.get("await-1")}`;
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadId = "thr_01J9MANT000000000000000074";
	await host.call("thread.create", { threadId, title: "Lead", inferenceProfileId: PROFILE });
	await host.call("access.set", { threadId, setting: { level: "full" } });
	const info = await host.call("thread.get", { threadId });
	const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
	await Bun.$`git init -q --initial-branch=main ${workspace}`;
	git(workspace, "config", "user.name", "Owner");
	git(workspace, "config", "user.email", "owner@example.test");
	await writeFile(join(workspace, "notes.md"), "first notes\n");
	git(workspace, "add", "notes.md");
	git(workspace, "commit", "-q", "-m", "Notes");
	const head = git(workspace, "rev-parse", "HEAD");
	await writeFile(join(workspace, "notes.md"), "first notes, edited by the owner\n");
	await writeFile(join(workspace, "draft.md"), "an untracked draft\n");

	await host.call("thread.submit", { threadId, text: "Delegate the fix to a helper." });
	const transcript = await until(async () => {
		const text = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		return text.includes("Delegation complete.") ? text : undefined;
	}, 180_000);

	expect(transcript).toContain(
		"Fixer moved. Moved this thread and its edits to a private worktree at ",
	);
	expect(transcript).toContain(
		"This thread already has its own checkout, so there is nothing to move.",
	);
	const checkout = /private worktree at ([^ ]+)\. The next turn/u.exec(transcript)?.[1] ?? "";
	expect(checkout).toContain(`/workspaces/`);
	const helperThread = /\/workspaces\/(thr_[0-9A-Z]+)\//u.exec(checkout)?.[1] ?? "";
	expect(helperThread).not.toBe(threadId);

	expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
	expect(await readFile(join(checkout, "notes.md"), "utf8")).toBe(
		"first notes, edited by the owner\n",
	);
	expect(await readFile(join(checkout, "draft.md"), "utf8")).toBe("an untracked draft\n");
	expect(
		git(checkout, "status", "--porcelain")
			.split("\n")
			.map((line) => line.trim())
			.sort(),
	).toEqual(["?? draft.md", "?? fix.md", "M notes.md"]);
	expect(await readFile(join(checkout, "fix.md"), "utf8")).toBe("the fix\n");
	expect(existsSync(join(workspace, "fix.md"))).toBe(false);
	expect(await readFile(join(workspace, "notes.md"), "utf8")).toBe(
		"first notes, edited by the owner\n",
	);

	const helper = (await host.call("thread.get", { threadId: helperThread })) as {
		thread: { directory_path: string };
	};
	const helperWorkspace = join(helper.thread.directory_path, "workspace");
	expect(realpathSync(readlinkSync(helperWorkspace))).toBe(realpathSync(checkout));
}, 240_000);

toolJourney(
	"a shared workspace carries owner changes into handoff without modifying the original files",
	async (session) => {
		let original = "";
		let checkout = "";
		const { outputs } = await session([callTool("workspace_handoff")], {
			async prepare(workspace, host, threadId) {
				original = join(dirname(workspace), "shared-source");
				await rename(workspace, original);
				await symlink(original, workspace, "dir");
				await Bun.$`git init -q --initial-branch=main`.cwd(original).quiet();
				await writeFile(join(original, "book.md"), "Catalogue\n");
				await Bun.$`git add book.md && git -c user.name=Owner -c user.email=owner@example.test commit -qm Catalogue`
					.cwd(original)
					.quiet();
				await writeFile(join(original, "book.md"), "Edited by owner 🧭\n");
				await writeFile(join(original, "inbox.md"), "Pending 東京\n");
				await host.call("access.set", { threadId, setting: { level: "full" } });
			},
			async inspect(workspace) {
				checkout = realpathSync(workspace);
				expect(checkout).not.toBe(realpathSync(original));
				expect(git(checkout, "rev-parse", "HEAD")).toBe(git(original, "rev-parse", "HEAD"));
				for (const dir of [original, checkout]) {
					expect(await readFile(join(dir, "book.md"), "utf8")).toBe("Edited by owner 🧭\n");
					expect(await readFile(join(dir, "inbox.md"), "utf8")).toBe("Pending 東京\n");
				}
			},
		});
		expect(outputs[0]).toContain("Moved this thread and its edits to a private worktree");
		expect(outputs[0]).toContain(checkout);
	},
	60000,
);

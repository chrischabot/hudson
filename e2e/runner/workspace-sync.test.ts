import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { role?: string; call_id?: string; output?: unknown; content?: unknown };

const outputOf = (input: readonly Item[], callId: string) =>
	input.some((item) => item.call_id === callId && item.output !== undefined);

const tool = (id: string, args: Record<string, unknown>) => [
	{ id, name: "call_tool", args: { name: "workspace_sync", arguments: args } },
];

const git = (cwd: string, ...args: string[]) =>
	Bun.spawnSync(["git", "-C", cwd, ...args], { stderr: "pipe" })
		.stdout.toString()
		.trim();

const identity = (cwd: string) => {
	git(cwd, "config", "user.name", "Owner");
	git(cwd, "config", "user.email", "owner@example.test");
};

for (const kind of ["direct", "errand"] as const) {
	test(`the ${kind} workspace_sync preserves owner edits on rebase and names conflicting files on merge`, async () => {
		await using clean = new AsyncDisposableStack();
		const { endpoint } = startResponses((request) => {
			const input = (request.input ?? []) as Item[];
			const said = JSON.stringify(input.findLast((item) => item.role === "user")?.content ?? "");
			if (said.includes("Rebase onto main"))
				return outputOf(input, "rebase") ? "Rebased." : tool("rebase", {});
			if (!outputOf(input, "merge")) return tool("merge", { strategy: "merge" });
			if (!outputOf(input, "retry")) return tool("retry", {});
			return "Merge attempted.";
		});
		clean.defer(() => endpoint.stop(true));
		const host = await startHost(endpoint.url.origin);
		clean.defer(host.stop);

		const root = await mkdtemp(join(tmpdir(), "hh-sync-"));
		clean.defer(() => rm(root, { recursive: true, force: true }));
		const origin = join(root, "origin.git");
		const upstream = join(root, "upstream");
		git(root, "init", "-q", "--bare", "--initial-branch=main", origin);
		git(root, "clone", "-q", origin, upstream);
		identity(upstream);
		await writeFile(join(upstream, "README.md"), "Widgets\n");
		await writeFile(join(upstream, "notes.txt"), "owner notes\n");
		await writeFile(join(upstream, "config.txt"), "port = 4100\n");
		git(upstream, "add", "-A");
		git(upstream, "commit", "-q", "-m", "Base");
		git(upstream, "push", "-q", "origin", "main");

		const threadId = "thr_01J9MANT000000000000000072";
		await host.call("thread.create", {
			threadId,
			kind,
			title: "Sync",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });
		const info = await host.call("thread.get", { threadId });
		const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
		git(root, "clone", "-q", origin, workspace);
		identity(workspace);
		await writeFile(join(workspace, "feature.txt"), "feature\n");
		git(workspace, "add", "feature.txt");
		git(workspace, "commit", "-q", "-m", "Add feature");

		await writeFile(join(upstream, "README.md"), "Widgets, now with a moved base\n");
		git(upstream, "commit", "-q", "-am", "Move the base");
		git(upstream, "push", "-q", "origin", "main");
		const movedBase = git(upstream, "rev-parse", "HEAD");
		await writeFile(join(workspace, "notes.txt"), "owner notes, edited by the owner\n");

		const transcript = (text: string) =>
			until(async () => {
				const page = JSON.stringify(
					await host.call("thread.entries", {
						thread: threadId,
						conversation: "active",
						bodies: "full",
					}),
				);
				return page.includes(text) ? page : undefined;
			}, 60_000);

		await host.call("thread.submit", { threadId, text: "Rebase onto main." });
		const rebased = await transcript("Rebased.");
		const head = git(workspace, "rev-parse", "HEAD");
		expect(rebased).toContain(
			`Synchronized with origin/main by rebase; the checkout is now at ${head}`,
		);
		expect(git(workspace, "rev-parse", "HEAD~1")).toBe(movedBase);
		expect(git(workspace, "log", "-1", "--format=%s")).toBe("Add feature");
		expect(await readFile(join(workspace, "README.md"), "utf8")).toContain("moved base");
		expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe(
			"owner notes, edited by the owner\n",
		);
		expect(git(workspace, "status", "--porcelain")).toBe("M notes.txt");

		await writeFile(join(workspace, "config.txt"), "port = 4200\n");
		git(workspace, "commit", "-q", "-am", "Use port 4200");
		await writeFile(join(upstream, "config.txt"), "port = 4300\n");
		git(upstream, "commit", "-q", "-am", "Use port 4300");
		git(upstream, "push", "-q", "origin", "main");

		await host.call("thread.submit", { threadId, text: "Merge main in." });
		const merged = await transcript("Merge attempted.");
		expect(merged).toContain("Workspace sync stopped with conflicts while merging main");
		expect(merged).toContain("config.txt");
		expect(merged).toContain("The checkout already has unresolved conflicts");
		expect(git(workspace, "diff", "--name-only", "--diff-filter=U")).toBe("config.txt");
	}, 150_000);
}

import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Host = Awaited<ReturnType<typeof startHost>>;
type Item = { role?: string; call_id?: string; output?: unknown; content?: unknown };

const directoryOf = async (host: Host, threadId: string) =>
	((await host.call("thread.get", { threadId })).thread as { directory_path: string })
		.directory_path;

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

const repository = async (workspace: string, files: Record<string, string>) => {
	await mkdir(workspace, { recursive: true });
	git(workspace, "init", "-q", "-b", "main");
	git(workspace, "config", "user.name", "Owner");
	git(workspace, "config", "user.email", "owner@example.test");
	for (const [path, body] of Object.entries(files)) {
		await mkdir(join(workspace, path, ".."), { recursive: true });
		await writeFile(join(workspace, path), body);
	}
	git(workspace, "add", "-A");
	git(workspace, "commit", "-q", "-m", "Base");
};

const inputOf = (request: Record<string, unknown>) => (request.input ?? []) as Item[];
const lastUser = (request: Record<string, unknown>) =>
	JSON.stringify(inputOf(request).findLast((item) => item.role === "user")?.content ?? "");
const outputOf = (request: Record<string, unknown>, id: string) =>
	inputOf(request).find((item) => item.call_id === id && item.output !== undefined)?.output;
const isReviewer = (request: Record<string, unknown>) =>
	String(request.instructions ?? "").includes("ReviewFindings JSON");

test("the owner's /review reviews the workspace tree and a later publish under required review consumes it", async () => {
	const ready = { overall: "ready", explanation: "The greeting is correct.", findings: [] };
	let reviewerReply = JSON.stringify(ready);
	const { requests, endpoint } = startResponses((request) => {
		if (isReviewer(request)) return reviewerReply;
		const said = lastUser(request);
		if (said.includes("/review")) return "Review noted.";
		const id = said.includes("second") ? "publish-2" : said.includes("Publish") ? "publish-1" : "";
		if (!id) return "Okay.";
		if (outputOf(request, id) !== undefined) return `Publish ${id} finished.`;
		return [{ name: "publish", id, args: { step: "commit", message: `Change ${id}` } }];
	});
	const parsed = () => requests.map((raw) => JSON.parse(raw) as Record<string, unknown>);
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000501";
		await host.call("thread.create", { threadId, title: "Review", inferenceProfileId: profile });
		const workspace = join(await directoryOf(host, threadId), "workspace");
		await repository(workspace, {
			".hudson/workspace.toml": '[publish]\nreview = "require"\n',
			"README.md": "base\n",
		});
		await writeFile(join(workspace, "greeting.txt"), "hello\n");

		const turnSaw = (text: string) =>
			until(async () => {
				const hit = parsed().find(
					(request) => !isReviewer(request) && JSON.stringify(request.input).includes(text),
				);
				return hit ? JSON.stringify(hit.input) : undefined;
			}, 40000);
		const publishOutput = (id: string) =>
			until(async () => {
				const hit = parsed()
					.map((request) => outputOf(request, id))
					.find((output) => output !== undefined);
				return hit === undefined ? undefined : String(hit);
			}, 40000);

		await host.call("thread.submit", { threadId, text: "  /review  " });
		const seen = await turnSaw("The requested reviewer finished reviewing Git tree");
		const reviewer = parsed().find(isReviewer);
		expect(reviewer?.tools ?? []).toEqual([]);
		const reviewed = JSON.stringify(reviewer?.input).match(
			/Review Git tree ([0-9a-f]{40,64})/u,
		)?.[1];
		expect(reviewed).toMatch(/^[0-9a-f]{40,64}$/u);
		expect(JSON.stringify(reviewer?.input)).toContain("+hello");
		expect(seen).toContain(`Git tree ${reviewed}.`);
		expect(seen).toContain(JSON.stringify(JSON.stringify(ready)).slice(1, -1));

		await host.call("thread.submit", { threadId, text: "Publish the greeting." });
		const published = await publishOutput("publish-1");
		expect(published).toContain("Reviewer reported ready: The greeting is correct.");
		expect(git(workspace, "log", "--format=%s")).toBe("Change publish-1\nBase");
		expect(git(workspace, "rev-parse", "HEAD^{tree}")).toBe(String(reviewed));

		await writeFile(join(workspace, "farewell.txt"), "bye\n");
		reviewerReply = "This is not ReviewFindings JSON.";
		const reviewers = parsed().filter(isReviewer).length;
		await host.call("thread.submit", { threadId, text: "/review" });
		await turnSaw("The reviewer returned invalid ReviewFindings JSON.");
		expect(parsed().filter(isReviewer).length).toBe(reviewers + 1);
		await host.call("thread.submit", { threadId, text: "Publish the second change." });
		const refused = await publishOutput("publish-2");
		expect(refused).toContain("A review matching the publish tree is required");
		expect(refused).toContain("/review");
		expect(git(workspace, "log", "--format=%s")).toBe("Change publish-1\nBase");

		const unbound = "thr_01J9MANT000000000000000502";
		await host.call("thread.create", {
			threadId: unbound,
			title: "Plain",
			inferenceProfileId: profile,
		});
		await mkdir(join(await directoryOf(host, unbound), "workspace"), { recursive: true });
		const before = parsed().filter(isReviewer).length;
		await host.call("thread.submit", { threadId: unbound, text: "/review" });
		await turnSaw("The /review command needs a bound Git workspace.");
		expect(parsed().filter(isReviewer).length).toBe(before);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 180000);

const checkRunReview = async (kind: "direct" | "errand") => {
	const gate = Promise.withResolvers<void>();
	let held = false;
	const reached = Promise.withResolvers<void>();
	let notes = "";
	const { requests, endpoint } = startResponses(async (request) => {
		const said = lastUser(request);
		if (said.includes("Edit")) {
			if (outputOf(request, "edit-1") === undefined)
				return [
					{
						name: "exec_command",
						id: "edit-1",
						args: { cmd: `printf 'two\\n' > ${notes}`, yield_time_ms: 30000 },
					},
				];
			if (!held) {
				held = true;
				reached.resolve();
				await gate.promise;
			}
			return "Edited.";
		}
		if (said.includes("Inspect")) {
			if (outputOf(request, "status-1") === undefined)
				return [{ name: "workspace_status", id: "status-1", args: {} }];
			if (outputOf(request, "diff-1") === undefined)
				return [{ name: "workspace_diff", id: "diff-1", args: { scope: "last_run" } }];
			return "Inspected.";
		}
		return "Okay.";
	});
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000503";
		await host.call("thread.create", {
			threadId,
			kind,
			title: "Runs",
			inferenceProfileId: profile,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });
		const directory = await directoryOf(host, threadId);
		const workspace = join(directory, "workspace");
		await repository(workspace, { "notes.txt": "one\n", "other.txt": "same\n" });
		notes = join(workspace, "notes.txt");
		const kinds = () =>
			git(
				directory,
				"--git-dir",
				join(directory, "shadow.git"),
				"log",
				"--format=%B",
				"refs/hudson/checkpoints/head",
			)
				.split("\n")
				.filter((line) => line.startsWith("Kind: "));

		await host.call("thread.submit", { threadId, text: "Edit the notes." });
		await reached.promise;
		const runner = (await host.call("thread.get", { threadId })).activeRunner as { pid: number };
		process.kill(runner.pid, "SIGKILL");
		await until(async () =>
			(await host.call("thread.get", { threadId })).activeRunner ? undefined : true,
		);
		gate.resolve();
		await until(async () => (kinds().includes("Kind: post_run") ? true : undefined), 40000);
		expect(kinds()).toEqual(["Kind: post_run", "Kind: pre_run"]);
		expect(
			requests.filter((raw) => outputOf(JSON.parse(raw), "edit-1") !== undefined).length,
		).toBeGreaterThanOrEqual(2);

		await writeFile(join(workspace, "other.txt"), "owner edit\n");
		await host.call("thread.submit", { threadId, text: "Inspect the last run." });
		const shown = await until(async () => {
			const hit = requests
				.map((raw) => outputOf(JSON.parse(raw), "diff-1"))
				.find((output) => output !== undefined);
			return hit === undefined ? undefined : String(hit);
		}, 40000);
		const status = requests
			.map((raw) => outputOf(JSON.parse(raw), "status-1"))
			.find((item) => item !== undefined);
		expect(JSON.parse(String(status))).toMatchObject({
			branch: "main",
			head: git(workspace, "rev-parse", "HEAD"),
			dirty: true,
			files: [
				{ path: "notes.txt", status: "modified", added: 1, removed: 1 },
				{ path: "other.txt", status: "modified", added: 1, removed: 1 },
			],
		});
		expect(shown).toContain("-one");
		expect(shown).toContain("+two");
		expect(shown).toContain("notes.txt");
		expect(shown).not.toContain("other.txt");

		const thread = await host.call("workspace.diff", { threadId, scope: "thread" });
		expect((thread.files as { path: string }[]).map((file) => file.path)).toEqual([
			"notes.txt",
			"other.txt",
		]);
		await until(async () => (kinds().length === 4 ? true : undefined), 40000);
		expect(kinds()).toEqual(["Kind: post_run", "Kind: pre_run", "Kind: post_run", "Kind: pre_run"]);
	} finally {
		gate.resolve();
		await host.stop();
		endpoint.stop(true);
	}
};
test.each(["direct", "errand"] as const)(
	"[%s] a run that edits the workspace leaves one pre-run and one post-run checkpoint across a runner SIGKILL, and last_run shows its change",
	checkRunReview,
	180000,
);

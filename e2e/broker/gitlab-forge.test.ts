import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN = "glpat-5Rk8Wq2Zp7Hn4Lx9AbCd";
const OAUTH_LEAK = "gloas-AbCdEfGhIjKlMnOpQrStUv";
const CADENCE_MS = 120_000;
const RESIDENT_LIMIT = 20;
type Item = { type?: string; role?: string; call_id?: string; output?: unknown };
type Seen = {
	method: string;
	path: string;
	auth: string;
	ghVersion: string | null;
	body: unknown;
};

const git = (cwd: string, ...args: string[]) => {
	const run = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Owner",
			GIT_AUTHOR_EMAIL: "owner@example.test",
			GIT_COMMITTER_NAME: "Owner",
			GIT_COMMITTER_EMAIL: "owner@example.test",
		},
	});
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
	return run.stdout.toString().trim();
};

const outputs = (request: Record<string, unknown>) =>
	new Map(
		((request.input ?? []) as Item[])
			.filter((item) => item.type === "function_call_output" && item.call_id)
			.map((item) => [
				String(item.call_id),
				typeof item.output === "string" ? item.output : JSON.stringify(item.output),
			]),
	);

const gitBackend = async (root: string, request: Request, url: URL) => {
	const cgi = Bun.spawn(["git", "http-backend"], {
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			GIT_PROJECT_ROOT: root,
			GIT_HTTP_EXPORT_ALL: "1",
			REQUEST_METHOD: request.method,
			PATH_INFO: url.pathname,
			QUERY_STRING: url.search.slice(1),
			CONTENT_TYPE: request.headers.get("content-type") ?? "",
			HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
			HTTP_GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
			REMOTE_USER: "owner",
		},
		stdin: request.body ? new Uint8Array(await request.arrayBuffer()) : "ignore",
		stdout: "pipe",
		stderr: "ignore",
	});
	const raw = new Uint8Array(await new Response(cgi.stdout).arrayBuffer());
	await cgi.exited;
	const text = new TextDecoder("latin1").decode(raw);
	const split = text.indexOf("\r\n\r\n");
	const headerEnd = split >= 0 ? split + 4 : text.indexOf("\n\n") + 2;
	const headers = new Headers();
	let status = 200;
	for (const line of text.slice(0, headerEnd).split(/\r?\n/u)) {
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const name = line.slice(0, colon).trim();
		const value = line.slice(colon + 1).trim();
		if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
		else headers.append(name, value);
	}
	return new Response(raw.slice(headerEnd), { status, headers });
};

const startGitLabForge = (root: string) => {
	const seen: Seen[] = [];
	const mrs = new Map<number, Record<string, unknown>>();
	const projectPath = "acme/platform/widgets";
	const encodedProject = encodeURIComponent(projectPath);
	const repo = `/api/v4/projects/${encodedProject}`;
	let origin = "";
	let mergeAttempts = 0;
	const headOf = (branch: string) =>
		git(root, `--git-dir=${projectPath}.git`, "rev-parse", `refs/heads/${branch}`);
	const json = (value: unknown, status = 200, extraHeaders?: Record<string, string>) =>
		Response.json(value, extraHeaders ? { status, headers: extraHeaders } : { status });
	const discussions: Record<string, unknown>[] = [
		{
			id: "D_sys",
			individual_note: true,
			notes: [{ id: 301, body: "added 1 commit", system: true, author: { username: "owner" } }],
		},
		{
			id: "D_open",
			individual_note: false,
			notes: [
				{
					id: 305,
					body: "Say hello properly.",
					system: false,
					resolvable: true,
					resolved: false,
					author: { username: "reviewer" },
					position: { new_path: "greeting.txt", new_line: 1 },
				},
			],
		},
		{
			id: "D_done",
			individual_note: false,
			notes: [
				{
					id: 306,
					body: "Old remark.",
					system: false,
					resolvable: true,
					resolved: true,
					author: { username: "reviewer" },
					position: { new_path: "README.md", new_line: 2 },
				},
			],
		},
		{
			id: "D_note",
			individual_note: true,
			notes: [
				{
					id: 307,
					body: "Looks promising overall.",
					system: false,
					resolvable: false,
					author: { username: "reviewer" },
				},
			],
		},
	];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const url = new URL(request.url);
			if (url.pathname.startsWith(`/${projectPath}.git`)) return gitBackend(root, request, url);
			const text = request.method === "GET" ? "" : await request.text();
			const body = text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>);
			seen.push({
				method: request.method,
				path: `${url.pathname}${url.search}`,
				auth: request.headers.get("authorization") ?? "",
				ghVersion: request.headers.get("x-github-api-version"),
				body,
			});
			if (request.headers.get("authorization") !== `Bearer ${TOKEN}`)
				return json({ message: "Unauthorized" }, 401);
			if (request.method === "GET" && url.pathname === "/api/v4/users") {
				const username = url.searchParams.get("username")?.toLowerCase();
				return json(username === "reviewer" ? [{ id: 42, username: "reviewer" }] : []);
			}
			if (request.method === "GET" && url.pathname === `${repo}/members/all`) {
				const query = url.searchParams.get("query")?.toLowerCase();
				return json(query === "reviewer" ? [{ id: 42, username: "reviewer" }] : []);
			}
			if (request.method === "GET" && url.pathname === repo)
				return json({ default_branch: "main" });
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests`)
				return json(
					[...mrs.values()].filter(
						(row) =>
							row.source_branch === url.searchParams.get("source_branch") &&
							row.target_branch === url.searchParams.get("target_branch") &&
							row.state === "opened",
					),
				);
			if (request.method === "POST" && url.pathname === `${repo}/merge_requests`) {
				const branch = String(body?.source_branch);
				const title = String(body?.title ?? "");
				const sha = headOf(branch);
				const created = {
					id: 9007,
					iid: 7,
					web_url: `${origin}/${projectPath}/-/merge_requests/7`,
					state: "opened",
					title,
					description: typeof body?.description === "string" ? body.description : null,
					draft: /^Draft:/iu.test(title),
					source_branch: branch,
					target_branch: String(body?.target_branch),
					sha,
					diff_refs: { head_sha: sha },
					has_conflicts: false,
					detailed_merge_status: "mergeable",
					head_pipeline: { id: 91, sha },
					reviewers: [{ username: "reviewer", state: "requested_changes" }],
				};
				mrs.set(7, created);
				return json(created, 201);
			}
			const mr = mrs.get(7);
			if (!mr) return json({ message: "Not Found" }, 404);
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7`) return json(mr);
			if (request.method === "PUT" && url.pathname === `${repo}/merge_requests/7`) {
				if (typeof body?.title === "string") {
					mr.title = body.title;
					mr.draft = /^Draft:/iu.test(body.title);
				}
				if (typeof body?.description === "string") mr.description = body.description;
				return json(mr);
			}
			if (request.method === "GET" && url.pathname === `${repo}/pipelines/91/jobs`) {
				const page = url.searchParams.get("page") ?? "1";
				if (page === "1")
					return json(
						[
							{
								id: 501,
								name: "unit tests",
								status: "failed",
								allow_failure: false,
								web_url: `${origin}/${projectPath}/-/jobs/501`,
							},
							{
								id: 502,
								name: "optional lint",
								status: "failed",
								allow_failure: true,
								web_url: `${origin}/${projectPath}/-/jobs/502`,
							},
						],
						200,
						{ "x-next-page": "2" },
					);
				return json(
					[
						{
							id: 503,
							name: "deploy preview",
							status: "canceled",
							allow_failure: false,
							web_url: `${origin}/${projectPath}/-/jobs/503`,
						},
					],
					200,
					{ "x-next-page": "" },
				);
			}
			if (request.method === "GET" && url.pathname === `${repo}/jobs/501/trace`)
				return new Response(
					`FAIL greeting.test\nexpected hello\nAuthorization: Bearer ${TOKEN}\ntoken=${OAUTH_LEAK}\n`,
					{ status: 200, headers: { "content-type": "text/plain" } },
				);
			if (request.method === "GET" && url.pathname === `${repo}/jobs/503/trace`)
				return json({ message: "Job log missing" }, 404);
			if (
				request.method === "GET" &&
				url.pathname === `${repo}/repository/commits/${mr.sha}/statuses`
			)
				return json([
					{ name: "unit tests", status: "failed" },
					{ name: "security scan", status: "success" },
				]);
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7/approvals`)
				return json({ approved_by: [{ user: { username: "approver" } }] });
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7/discussions`)
				return json(discussions);
			if (
				request.method === "GET" &&
				url.pathname.startsWith(`${repo}/merge_requests/7/discussions/`)
			) {
				const id = decodeURIComponent(
					url.pathname.slice(`${repo}/merge_requests/7/discussions/`.length),
				);
				const found = discussions.find((entry) => entry.id === id);
				return found ? json(found) : json({ message: "404 Discussion Not Found" }, 404);
			}
			if (request.method === "POST" && url.pathname === `${repo}/merge_requests/7/notes`)
				return json({ id: 401, body: body?.body }, 201);
			if (
				request.method === "POST" &&
				url.pathname === `${repo}/merge_requests/7/discussions/D_open/notes`
			)
				return json({ id: 402, body: body?.body }, 201);
			if (
				request.method === "PUT" &&
				url.pathname === `${repo}/merge_requests/7/discussions/D_open`
			)
				return json({ id: "D_open" });
			if (request.method === "PUT" && url.pathname === `${repo}/merge_requests/7/merge`) {
				mergeAttempts += 1;
				if (mergeAttempts === 1) return json({ state: "opened", auto_merge_enabled: true });
				return new Response("upstream connection reset", { status: 502 });
			}
			return json({ message: "Not Found" }, 404);
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
	return { origin, host: `127.0.0.1:${server.port}`, seen, server };
};

const startGitLabWatchForge = () => {
	const projectPath = "acme/widgets";
	const repo = `/api/v4/projects/${encodeURIComponent(projectPath)}`;
	const state = {
		reads: 0,
		head: "b".repeat(40),
		traceCalls: 0,
		jobs: [
			{ id: 801, name: "unit tests", status: "success", allow_failure: false },
			{ id: 802, name: "lint", status: "success", allow_failure: false },
		] as Record<string, unknown>[],
		discussions: [
			{
				id: "D_old",
				individual_note: false,
				notes: [
					{
						id: 701,
						body: "Already discussed.",
						system: false,
						resolvable: true,
						resolved: false,
						author: { username: "reviewer" },
						position: { new_path: "greeting.txt", new_line: 1 },
					},
				],
			},
		] as Record<string, unknown>[],
	};
	let origin = "";
	const json = (value: unknown, status = 200) => Response.json(value, { status });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const url = new URL(request.url);
			if (url.pathname.startsWith("/redirect"))
				return Response.redirect("https://evil.example.test/steal", 302);
			if (request.headers.get("authorization") !== `Bearer ${TOKEN}`)
				return json({ message: "Bad credentials" }, 401);
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7`) {
				state.reads += 1;
				return json({
					iid: 7,
					web_url: `${origin}/${projectPath}/-/merge_requests/7`,
					state: "opened",
					title: "Add a greeting",
					description: null,
					draft: false,
					source_branch: "greeting",
					target_branch: "main",
					sha: state.head,
					diff_refs: { head_sha: state.head },
					has_conflicts: false,
					detailed_merge_status: "mergeable",
					head_pipeline: { id: 88, sha: state.head },
				});
			}
			if (request.method === "GET" && url.pathname === `${repo}/pipelines/88/jobs`)
				return json(state.jobs);
			if (request.method === "GET" && url.pathname === `${repo}/jobs/801/trace`) {
				state.traceCalls += 1;
				return new Response(`FAIL greeting.test expected hello ${TOKEN}`, {
					status: 200,
					headers: { "content-type": "text/plain" },
				});
			}
			if (
				request.method === "GET" &&
				url.pathname === `${repo}/repository/commits/${state.head}/statuses`
			)
				return json([]);
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7/approvals`)
				return json({ approved_by: [] });
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7/discussions`)
				return json(state.discussions);
			return json({ message: ["Not Found"] }, 404);
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
	return { origin, host: `127.0.0.1:${server.port}`, state, server };
};

const checkSubgroupMerge = async (kind: "direct" | "errand") => {
	const root = await mkdtemp(join(tmpdir(), "hh-gl-forge-"));
	git(root, "init", "--quiet", "--bare", "--initial-branch=main", "acme/platform/widgets.git");
	const forge = startGitLabForge(root);
	const steps: [string, string, Record<string, unknown>][] = [
		["publish-1", "publish", { message: "Add the greeting" }],
		["search-1", "tool_search", { query: "change request" }],
		["read-1", "call_tool", { name: "change_request_read", arguments: {} }],
		[
			"read-bad-url",
			"call_tool",
			{
				name: "change_request_read",
				arguments: { url: `${forge.origin}/acme/platform/widgets/pull/7` },
			},
		],
		[
			"comment-bad-thread",
			"call_tool",
			{ name: "change_request_comment", arguments: { body: "Nope", thread: "D_other" } },
		],
		[
			"comment-top",
			"call_tool",
			{ name: "change_request_comment", arguments: { body: "Fixed the greeting." } },
		],
		[
			"comment-resolve",
			"call_tool",
			{
				name: "change_request_comment",
				arguments: { body: "Addressed.", thread: "D_open", resolve: true },
			},
		],
		[
			"comment-reply-to",
			"call_tool",
			{
				name: "change_request_comment",
				arguments: { body: "Replying via note id.", reply_to: "305" },
			},
		],
		[
			"update-bad-reviewer",
			"call_tool",
			{ name: "change_request_update", arguments: { reviewers: ["nobody"] } },
		],
		[
			"update-1",
			"call_tool",
			{
				name: "change_request_update",
				arguments: {
					title: "Draft: Add a proper greeting",
					body: "Updated body",
					ready: true,
					labels: ["bug", "urgent"],
					reviewers: ["Reviewer"],
				},
			},
		],
		[
			"merge-rebase",
			"call_tool",
			{ name: "change_request_merge", arguments: { method: "rebase", auto: false } },
		],
		[
			"merge-auto",
			"call_tool",
			{ name: "change_request_merge", arguments: { method: "squash", auto: true } },
		],
		[
			"merge-502",
			"call_tool",
			{ name: "change_request_merge", arguments: { method: "merge", auto: false } },
		],
	];
	const { requests, endpoint } = startResponses((request) => {
		if (JSON.stringify(request).includes("Give this conversation a title"))
			return JSON.stringify({ title: "GitLab Greeting" });
		const done = outputs(request);
		const next = steps.find(([id]) => !done.has(id));
		return next ? [{ id: next[0], name: next[1], args: next[2] }] : "All done.";
	});
	const outputOf = (id: string) =>
		requests
			.map((raw) => outputs(JSON.parse(raw)).get(id))
			.findLast((output) => output !== undefined);
	const host = await startHost(endpoint.url.origin);
	let threadDir = "";
	try {
		await host.call("capability.secret.set", {
			name: "acme_gitlab",
			value: TOKEN,
			origin: forge.host,
			username: "hawk-bot",
		});
		const threadId = "thr_01J9MANT000000000000000432";
		await host.call("thread.create", {
			threadId,
			kind,
			title: "GitLab Greeting",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });
		const info = await host.call("thread.get", { threadId });
		threadDir = (info.thread as { directory_path: string }).directory_path;
		const workspace = join(threadDir, "workspace");
		await mkdir(workspace, { recursive: true });
		git(workspace, "init", "--quiet", "--initial-branch=main");
		git(workspace, "remote", "add", "origin", `${forge.origin}/acme/platform/widgets.git`);
		await mkdir(join(workspace, ".hudson"), { recursive: true });
		await writeFile(join(workspace, ".hudson", "workspace.toml"), '[forge]\nprovider = "gitlab"\n');
		await writeFile(join(workspace, "README.md"), "Widgets\n");
		git(workspace, "add", "-A");
		git(workspace, "commit", "-q", "-m", "Base");
		const bare = join(root, "acme", "platform", "widgets.git");
		git(workspace, "push", "--quiet", bare, "main", "main:greeting");
		git(workspace, "checkout", "-q", "-b", "greeting");
		git(workspace, "update-ref", "refs/remotes/origin/main", "HEAD");
		git(workspace, "update-ref", "refs/remotes/origin/greeting", "HEAD");
		git(workspace, "branch", "--quiet", "--set-upstream-to=origin/greeting");
		git(workspace, "config", "user.name", "Owner");
		git(workspace, "config", "user.email", "owner@example.test");
		await writeFile(join(workspace, "greeting.txt"), "hello\n");

		await host.call("thread.submit", { threadId, text: "Publish the greeting and land it." });
		await until(async () => outputOf("merge-502"), 90000);

		const published = String(outputOf("publish-1"));
		expect(published).toContain('"pushed":true');
		expect(published).toContain(`${forge.origin}/acme/platform/widgets/-/merge_requests/7`);
		expect(
			git(workspace, "config", "--local", "--get", "branch.greeting.hudsonChangeRequest"),
		).toBe(`${forge.origin}/acme/platform/widgets/-/merge_requests/7`);
		const created = forge.seen.find(
			(row) =>
				row.method === "POST" &&
				row.path === "/api/v4/projects/acme%2Fplatform%2Fwidgets/merge_requests",
		);
		expect(created?.body).toMatchObject({
			source_branch: "greeting",
			target_branch: "main",
			title: "Draft: Add the greeting",
			description: "",
		});

		const searched = String(outputOf("search-1"));
		for (const name of ["change_request_read", "change_request_comment", "change_request_merge"])
			expect(searched).toContain(name);
		const first = JSON.parse(requests[0] ?? "{}") as { tools?: { type?: string; name?: string }[] };
		const resident = (first.tools ?? []).filter((tool) => tool.type === "function");
		expect(
			resident.map((tool) => tool.name).filter((name) => name?.startsWith("change_request")),
		).toEqual([]);
		expect(resident.length).toBeLessThan(RESIDENT_LIMIT);

		const read = String(outputOf("read-1"));
		expect(read).toContain("Change request #7 (open, draft)");
		expect(read).toContain("D_open");
		expect(read).toContain("Say hello properly.");
		expect(read).not.toContain("D_done");
		expect(read).not.toContain("Old remark.");
		expect(read).toContain("expected hello");
		expect(read).toContain("APPROVED");
		expect(read).toContain("CHANGES_REQUESTED");
		expect(read).toContain("Looks promising overall.");
		expect(read).toContain("security scan");
		expect(read).toContain('"status":"neutral"');
		expect(read).toContain('"status":"cancelled"');
		expect(read).not.toContain(TOKEN);
		expect(read).not.toContain(OAUTH_LEAK);

		expect(String(outputOf("read-bad-url"))).toContain(
			"is not a change request in acme/platform/widgets",
		);

		expect(String(outputOf("comment-bad-thread"))).toContain(
			"does not belong to change request #7",
		);
		expect(String(outputOf("comment-top"))).toContain('"commented":true');
		expect(
			forge.seen.find(
				(row) =>
					row.method === "POST" &&
					row.path === "/api/v4/projects/acme%2Fplatform%2Fwidgets/merge_requests/7/notes",
			)?.body,
		).toEqual({ body: "Fixed the greeting.\n\nvia Hudson" });

		expect(String(outputOf("comment-resolve"))).toContain('"resolved":true');
		expect(
			forge.seen.find(
				(row) =>
					row.method === "PUT" &&
					row.path ===
						"/api/v4/projects/acme%2Fplatform%2Fwidgets/merge_requests/7/discussions/D_open",
			)?.body,
		).toEqual({ resolved: true });

		expect(String(outputOf("comment-reply-to"))).toContain('"commented":true');
		const replies = forge.seen.filter(
			(row) =>
				row.method === "POST" &&
				row.path ===
					"/api/v4/projects/acme%2Fplatform%2Fwidgets/merge_requests/7/discussions/D_open/notes",
		);
		expect(replies).toHaveLength(2);
		expect(replies[1]?.body).toEqual({ body: "Replying via note id.\n\nvia Hudson" });

		expect(String(outputOf("update-bad-reviewer"))).toContain('The forge has no user "nobody"');
		expect(String(outputOf("update-1"))).toContain("Add a proper greeting");
		expect(
			forge.seen.find(
				(row) =>
					row.method === "PUT" &&
					row.path === "/api/v4/projects/acme%2Fplatform%2Fwidgets/merge_requests/7",
			)?.body,
		).toEqual({
			title: "Add a proper greeting",
			description: "Updated body",
			labels: "bug,urgent",
			reviewer_ids: [42],
		});

		expect(String(outputOf("merge-rebase"))).toContain(
			"does not support per-merge rebase selection",
		);
		const sha = git(root, "--git-dir=acme/platform/widgets.git", "rev-parse", "greeting");
		expect(String(outputOf("merge-auto"))).toContain('"autoMerge":true');
		expect(String(outputOf("merge-502"))).toContain("may or may not have taken effect");
		const merges = forge.seen.filter(
			(row) =>
				row.method === "PUT" &&
				row.path === "/api/v4/projects/acme%2Fplatform%2Fwidgets/merge_requests/7/merge",
		);
		expect(merges).toHaveLength(2);
		expect(merges[0]?.body).toEqual({
			sha,
			squash: true,
			auto_merge: true,
			merge_when_pipeline_succeeds: true,
		});
		expect(merges[1]?.body).toEqual({ sha, squash: false });

		const api = forge.seen.filter((row) => row.path.startsWith("/api/v4/"));
		expect(api.length).toBeGreaterThan(10);
		expect(api.every((row) => row.auth === `Bearer ${TOKEN}`)).toBe(true);
		expect(api.every((row) => row.ghVersion === null)).toBe(true);

		const entries = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		expect(entries).not.toContain(TOKEN);
		expect(entries).not.toContain(OAUTH_LEAK);

		const journal = new Database(join(threadDir, "thread.sqlite"), { readonly: true });
		const effects = journal
			.query<{ replay_class: string; state: string; settlement_json: string }, []>(
				"SELECT replay_class, state, settlement_json FROM policy_effect_journal",
			)
			.all();
		journal.close();
		const unrepeatable = effects.filter((row) => row.replay_class === "unrepeatable");
		expect(unrepeatable.some((row) => row.state === "unknown")).toBe(true);
		expect(unrepeatable.find((row) => row.state === "unknown")?.settlement_json).toContain(
			"change_request_merge on #7 may or may not have taken effect",
		);
	} finally {
		await host.stop();
		endpoint.stop(true);
		forge.server.stop(true);
		await rm(root, { recursive: true, force: true });
	}
};
test.each(["direct", "errand"] as const)(
	"[%s] a thread opens, reads, comments on, updates and merges a GitLab merge request in a nested subgroup",
	checkSubgroupMerge,
	180000,
);

test("a thread watching a GitLab merge request sleeps through quiet sweeps, wakes once on failure and comment, and enforces API URL safety", async () => {
	const root = await mkdtemp(join(tmpdir(), "hh-gl-watch-"));
	const forge = startGitLabWatchForge();
	const mrUrl = `${forge.origin}/acme/widgets/-/merge_requests/7#note_1`;
	const steps: [string, string, Record<string, unknown>][] = [
		["search-1", "tool_search", { query: "watch change request" }],
		["watch-1", "call_tool", { name: "watch_change_request", arguments: { url: mrUrl } }],
	];
	let mode: "watch" | "bad-api" | "redirect" = "watch";
	const { requests, endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Watch" });
		const done = outputs(request);
		if (mode === "bad-api") {
			const id = "read-bad-api";
			return done.has(id)
				? "Done."
				: [
						{
							id,
							name: "call_tool",
							args: { name: "change_request_read", arguments: { url: mrUrl } },
						},
					];
		}
		if (mode === "redirect") {
			const id = "read-redirect";
			return done.has(id)
				? "Done."
				: [
						{
							id,
							name: "call_tool",
							args: { name: "change_request_read", arguments: { url: mrUrl } },
						},
					];
		}
		if (raw.includes("needs attention")) return "I will fix the failing GitLab job.";
		const next = steps.find(([id]) => !done.has(id));
		return next ? [{ id: next[0], name: next[1], args: next[2] }] : "Watching the merge request.";
	});
	const wakes = () =>
		requests.filter(
			(raw) => raw.includes("needs attention") && !raw.includes("Give this conversation a title"),
		);
	const outputOf = (id: string) =>
		requests
			.map((raw) => outputs(JSON.parse(raw)).get(id))
			.findLast((output) => output !== undefined);
	const host = await startHost(endpoint.url.origin);
	const advance = async (ms: number) => {
		await host.advance(ms);
		await host.advanceRunners(ms);
	};
	try {
		await host.call("capability.secret.set", {
			name: "acme_gitlab",
			value: TOKEN,
			origin: forge.host,
			username: "hawk-bot",
		});
		const threadId = "thr_01J9MANT000000000000000532";
		await host.call("thread.create", { threadId, title: "Watch", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		const info = await host.call("thread.get", { threadId });
		const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
		await mkdir(join(workspace, ".hudson"), { recursive: true });
		git(workspace, "init", "--quiet", "--initial-branch=greeting");
		git(workspace, "remote", "add", "origin", `${forge.origin}/acme/widgets.git`);
		await writeFile(join(workspace, ".hudson", "workspace.toml"), '[forge]\nprovider = "gitlab"\n');

		await host.call("thread.submit", { threadId, text: "Watch the GitLab merge request." });
		await until(async () => outputOf("watch-1"), 90000);
		const watched = String(outputOf("watch-1"));
		expect(watched).toContain("Watching Change request #7");
		expect(watched).toContain("wakes once");

		const before = forge.state.reads;
		await advance(CADENCE_MS + 1_000);
		await until(async () => (forge.state.reads > before ? true : undefined), 30000);
		await Bun.sleep(250);
		expect(wakes()).toHaveLength(0);

		forge.state.jobs[0] = { id: 801, name: "unit tests", status: "failed", allow_failure: false };
		forge.state.discussions.push({
			id: "D_new",
			individual_note: false,
			notes: [
				{
					id: 702,
					body: "Please handle the null branch.",
					system: false,
					resolvable: true,
					resolved: false,
					author: { username: "reviewer" },
					position: { new_path: "greeting.txt", new_line: 2 },
				},
			],
		});
		await advance(CADENCE_MS + 1_000);
		await until(async () => (wakes().length > 0 ? true : undefined), 30000);
		const wake = wakes()[0] ?? "";
		expect(wake).toContain("unit tests");
		expect(wake).toContain("Please handle the null branch.");
		expect(wake).not.toContain("Already discussed.");
		expect(wake).not.toContain(TOKEN);
		expect(forge.state.traceCalls).toBe(1);

		const settled = forge.state.reads;
		await advance(CADENCE_MS + 1_000);
		await Bun.sleep(250);
		expect(forge.state.reads).toBe(settled);
		expect(wakes()).toHaveLength(1);

		const db = new Database(join(host.home, "host.sqlite"), { readonly: true });
		const rows = db
			.query<{ repository_id: string; number: number; active: number }, []>(
				"SELECT repository_id, number, active FROM change_watches",
			)
			.all();
		db.close();
		expect(rows).toEqual([{ repository_id: `${forge.host}/acme/widgets`, number: 7, active: 0 }]);

		mode = "bad-api";
		const badThreadId = "thr_01J9MANT000000000000000533";
		await host.call("thread.create", {
			threadId: badThreadId,
			title: "Bad API",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId: badThreadId, setting: { level: "full" } });
		const badInfo = await host.call("thread.get", { threadId: badThreadId });
		const badWorkspace = join(
			(badInfo.thread as { directory_path: string }).directory_path,
			"workspace",
		);
		await mkdir(join(badWorkspace, ".hudson"), { recursive: true });
		git(badWorkspace, "init", "--quiet", "--initial-branch=greeting");
		git(badWorkspace, "remote", "add", "origin", `${forge.origin}/acme/widgets.git`);
		await writeFile(
			join(badWorkspace, ".hudson", "workspace.toml"),
			'[forge]\nprovider = "gitlab"\napi = "http://gitlab.example.com/api/v4"\n',
		);
		await host.call("thread.submit", { threadId: badThreadId, text: "Check non-loopback http." });
		await until(async () => outputOf("read-bad-api"), 60000);
		expect(String(outputOf("read-bad-api"))).toContain("https URL without credentials");

		mode = "redirect";
		const redirectThreadId = "thr_01J9MANT000000000000000534";
		await host.call("thread.create", {
			threadId: redirectThreadId,
			title: "Redirect",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId: redirectThreadId, setting: { level: "full" } });
		const redirectInfo = await host.call("thread.get", { threadId: redirectThreadId });
		const redirectWorkspace = join(
			(redirectInfo.thread as { directory_path: string }).directory_path,
			"workspace",
		);
		await mkdir(join(redirectWorkspace, ".hudson"), { recursive: true });
		git(redirectWorkspace, "init", "--quiet", "--initial-branch=greeting");
		git(redirectWorkspace, "remote", "add", "origin", `${forge.origin}/acme/widgets.git`);
		await writeFile(
			join(redirectWorkspace, ".hudson", "workspace.toml"),
			`[forge]\nprovider = "gitlab"\napi = "${forge.origin}/redirect"\n`,
		);
		await host.call("thread.submit", {
			threadId: redirectThreadId,
			text: "Check redirect rejection.",
		});
		await until(async () => outputOf("read-redirect"), 60000);
		expect(String(outputOf("read-redirect"))).toContain("The forge could not be reached");
	} finally {
		await host.stop();
		endpoint.stop(true);
		forge.server.stop(true);
		await rm(root, { recursive: true, force: true });
	}
}, 180000);

test("GAP-DIR-02: GitLab forge detects WIP: drafts, toggles ready: false/true, refuses head_changed / 409 merge SHA mismatch, and maps 403/429", async () => {
	const root = await mkdtemp(join(tmpdir(), "hh-gl-edge-"));
	const projectPath = "acme/widgets";
	const encodedProject = encodeURIComponent(projectPath);
	const repo = `/api/v4/projects/${encodedProject}`;
	const shaA = "1111111111111111111111111111111111111111";
	const shaB = "2222222222222222222222222222222222222222";
	let mode: "normal" | "head_changed" | "merge_409" | "deny_403" | "limit_429" = "normal";
	let readGetCount = 0;
	const mrState: {
		id: number;
		iid: number;
		web_url: string;
		state: string;
		title: string;
		description: string | null;
		draft: boolean;
		work_in_progress: boolean;
		source_branch: string;
		target_branch: string;
		sha: string;
		diff_refs: { head_sha: string };
		has_conflicts: boolean;
		detailed_merge_status: string;
	} = {
		id: 9101,
		iid: 7,
		web_url: "",
		state: "opened",
		title: "WIP: Improve cache",
		description: "Cache patch",
		draft: false,
		work_in_progress: false,
		source_branch: "cache-fix",
		target_branch: "main",
		sha: shaA,
		diff_refs: { head_sha: shaA },
		has_conflicts: false,
		detailed_merge_status: "mergeable",
	};
	const seenUpdates: Record<string, unknown>[] = [];
	const seenMerges: Record<string, unknown>[] = [];
	const gitlab = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const url = new URL(request.url);
			if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
				return Response.json({ message: "Unauthorized" }, { status: 401 });
			}
			if (mode === "deny_403") {
				return Response.json({ message: "Insufficient scope" }, { status: 403 });
			}
			if (mode === "limit_429") {
				return Response.json(
					{ message: "Retry later" },
					{ status: 429, headers: { "retry-after": "1" } },
				);
			}
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7`) {
				readGetCount += 1;
				if (mode === "head_changed" && readGetCount >= 2) {
					return Response.json({
						...mrState,
						sha: shaB,
						diff_refs: { head_sha: shaB },
					});
				}
				return Response.json(mrState);
			}
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7/pipelines`) {
				return Response.json([]);
			}
			if (
				request.method === "GET" &&
				url.pathname === `${repo}/repository/commits/${encodeURIComponent(shaA)}/statuses`
			) {
				return Response.json([]);
			}
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7/approvals`) {
				return Response.json({ approved_by: [] });
			}
			if (request.method === "GET" && url.pathname === `${repo}/merge_requests/7/discussions`) {
				return Response.json([]);
			}
			if (request.method === "PUT" && url.pathname === `${repo}/merge_requests/7`) {
				const body = (await request.json()) as Record<string, unknown>;
				seenUpdates.push(body);
				if (typeof body.title === "string") {
					mrState.title = body.title;
					mrState.draft = /^(?:Draft:|WIP:)/iu.test(body.title);
				}
				return Response.json(mrState);
			}
			if (request.method === "PUT" && url.pathname === `${repo}/merge_requests/7/merge`) {
				const body = (await request.json()) as Record<string, unknown>;
				seenMerges.push(body);
				if (mode === "merge_409") {
					return Response.json(
						{ message: "SHA does not match HEAD of source branch" },
						{ status: 409 },
					);
				}
				return Response.json({ state: "merged" });
			}
			return Response.json({ message: "Not Found" }, { status: 404 });
		},
	});
	const mrUrl = `${gitlab.url.origin}/${projectPath}/-/merge_requests/7`;
	mrState.web_url = mrUrl;

	let phase: "wip_flow" | "head_changed" | "merge_409" | "deny_403" | "limit_429" = "wip_flow";
	const wipSteps: [string, string, Record<string, unknown>][] = [
		["search-wip", "tool_search", { query: "change request" }],
		["read-wip", "call_tool", { name: "change_request_read", arguments: { url: mrUrl } }],
		[
			"ready-true",
			"call_tool",
			{ name: "change_request_update", arguments: { url: mrUrl, ready: true } },
		],
		[
			"ready-false",
			"call_tool",
			{ name: "change_request_update", arguments: { url: mrUrl, ready: false } },
		],
	];
	const { requests, endpoint } = startResponses((request) => {
		if (JSON.stringify(request).includes("Give this conversation a title")) {
			return JSON.stringify({ title: "GitLab Edge" });
		}
		const done = outputs(request);
		if (phase === "wip_flow") {
			const next = wipSteps.find(([id]) => !done.has(id));
			return next ? [{ id: next[0], name: next[1], args: next[2] }] : "WIP done.";
		}
		if (phase === "head_changed") {
			return done.has("read-head-changed")
				? "Head changed checked."
				: [
						{
							id: "read-head-changed",
							name: "call_tool",
							args: { name: "change_request_read", arguments: { url: mrUrl } },
						},
					];
		}
		if (phase === "merge_409") {
			return done.has("merge-409")
				? "Merge 409 checked."
				: [
						{
							id: "merge-409",
							name: "call_tool",
							args: { name: "change_request_merge", arguments: { url: mrUrl, method: "squash" } },
						},
					];
		}
		if (phase === "deny_403") {
			return done.has("read-403")
				? "403 checked."
				: [
						{
							id: "read-403",
							name: "call_tool",
							args: { name: "change_request_read", arguments: { url: mrUrl } },
						},
					];
		}
		return done.has("read-429")
			? "429 checked."
			: [
					{
						id: "read-429",
						name: "call_tool",
						args: { name: "change_request_read", arguments: { url: mrUrl } },
					},
				];
	});
	const outputOf = (id: string) =>
		requests
			.map((raw) => outputs(JSON.parse(raw)).get(id))
			.findLast((output) => output !== undefined);
	const host = await startHost(endpoint.url.origin);
	const setupWorkspace = async (threadId: string) => {
		await host.call("thread.create", {
			threadId,
			title: `GL Edge ${threadId}`,
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });
		const info = await host.call("thread.get", { threadId });
		const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
		await mkdir(join(workspace, ".hudson"), { recursive: true });
		git(workspace, "init", "--quiet", "--initial-branch=cache-fix");
		git(workspace, "remote", "add", "origin", `${gitlab.url.origin}/${projectPath}.git`);
		await writeFile(join(workspace, ".hudson", "workspace.toml"), '[forge]\nprovider = "gitlab"\n');
	};
	try {
		await host.call("capability.secret.set", {
			name: "acme_gitlab_edge",
			value: TOKEN,
			origin: gitlab.url.host,
			username: "hawk-bot",
		});

		await setupWorkspace("thr_01J9MANT000000000000000601");
		await host.call("thread.submit", {
			threadId: "thr_01J9MANT000000000000000601",
			text: "Check WIP draft and toggle ready.",
		});
		await until(async () => outputOf("ready-false"), 90000);

		expect(String(outputOf("read-wip"))).toContain("Change request #7 (open, draft)");
		expect(String(outputOf("ready-true"))).toContain('"draft":false');
		expect(String(outputOf("ready-true"))).toContain('"title":"Improve cache"');
		expect(String(outputOf("ready-false"))).toContain('"draft":true');
		expect(String(outputOf("ready-false"))).toContain('"title":"Draft: Improve cache"');
		expect(seenUpdates).toEqual([{ title: "Improve cache" }, { title: "Draft: Improve cache" }]);

		phase = "head_changed";
		mode = "head_changed";
		readGetCount = 0;
		await setupWorkspace("thr_01J9MANT000000000000000602");
		await host.call("thread.submit", {
			threadId: "thr_01J9MANT000000000000000602",
			text: "Check head_changed.",
		});
		await until(async () => outputOf("read-head-changed"), 60000);
		expect(String(outputOf("read-head-changed"))).toContain(
			"moved to a new head while it was being read",
		);

		phase = "merge_409";
		mode = "merge_409";
		await setupWorkspace("thr_01J9MANT000000000000000603");
		await host.call("thread.submit", {
			threadId: "thr_01J9MANT000000000000000603",
			text: "Check merge 409 SHA mismatch.",
		});
		await until(async () => outputOf("merge-409"), 60000);
		expect(String(outputOf("merge-409"))).toContain("The forge rejected the request (409)");
		expect(seenMerges).toEqual([
			{ sha: shaA, squash: true, auto_merge: true, merge_when_pipeline_succeeds: true },
		]);

		phase = "deny_403";
		mode = "deny_403";
		await setupWorkspace("thr_01J9MANT000000000000000604");
		await host.call("thread.submit", {
			threadId: "thr_01J9MANT000000000000000604",
			text: "Check 403.",
		});
		await until(async () => outputOf("read-403"), 60000);
		expect(String(outputOf("read-403"))).toContain("The forge denied this request (403)");

		phase = "limit_429";
		mode = "limit_429";
		await setupWorkspace("thr_01J9MANT000000000000000605");
		await host.call("thread.submit", {
			threadId: "thr_01J9MANT000000000000000605",
			text: "Check 429.",
		});
		await until(async () => outputOf("read-429"), 60000);
		expect(String(outputOf("read-429"))).toContain("The forge rate limit was reached (429)");
	} finally {
		await host.stop();
		endpoint.stop(true);
		gitlab.stop(true);
		await rm(root, { recursive: true, force: true });
	}
}, 180000);

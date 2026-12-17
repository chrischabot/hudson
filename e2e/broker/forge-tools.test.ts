import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN = "forge-token-5Rk8Wq2Zp7Hn4Lx9";
const RESIDENT_LIMIT = 20;
type Item = { type?: string; role?: string; call_id?: string; output?: unknown };
type Seen = { method: string; path: string; auth: string; body: unknown };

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

const startForge = (root: string) => {
	const seen: Seen[] = [];
	const pulls = new Map<number, Record<string, unknown>>();
	const repo = "/api/v3/repos/acme/widgets";
	let origin = "";
	const headOf = (branch: string) =>
		git(root, "--git-dir=acme/widgets.git", "rev-parse", `refs/heads/${branch}`);
	const json = (value: unknown, status = 200) => Response.json(value, { status });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const url = new URL(request.url);
			if (url.pathname.startsWith("/acme/widgets.git")) return gitBackend(root, request, url);
			const text = request.method === "GET" ? "" : await request.text();
			const body = text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>);
			seen.push({
				method: request.method,
				path: `${url.pathname}${url.search}`,
				auth: request.headers.get("authorization") ?? "",
				body,
			});
			if (request.headers.get("authorization") !== `Bearer ${TOKEN}`)
				return json({ message: "Bad credentials" }, 401);
			const pull = pulls.get(7);
			if (request.method === "POST" && url.pathname === "/api/graphql") {
				const query = String(body?.query ?? "");
				if (query.includes("reviewThreads"))
					return json({
						data: {
							repository: {
								pullRequest: {
									headRefOid: (pull?.head as { sha?: string } | undefined)?.sha,
									reviewThreads: {
										nodes: [
											{
												id: "RT_open",
												isResolved: false,
												path: "greeting.txt",
												line: 1,
												comments: {
													nodes: [
														{
															id: "C1",
															body: "Say hello properly.",
															author: { login: "reviewer" },
														},
													],
													pageInfo: { hasNextPage: false },
												},
											},
											{
												id: "RT_done",
												isResolved: true,
												path: "README.md",
												line: 2,
												comments: {
													nodes: [{ id: "C2", body: "Old remark.", author: { login: "reviewer" } }],
													pageInfo: { hasNextPage: false },
												},
											},
										],
										pageInfo: { hasNextPage: false, endCursor: null },
									},
								},
							},
						},
					});
				return json({ errors: [{ message: "unexpected query" }] });
			}
			if (request.method === "GET" && url.pathname === repo)
				return json({ default_branch: "main" });
			if (request.method === "GET" && url.pathname === `${repo}/pulls`)
				return json(
					[...pulls.values()].filter(
						(row) =>
							`acme:${(row.head as { ref: string }).ref}` === url.searchParams.get("head") &&
							row.state === "open",
					),
				);
			if (request.method === "POST" && url.pathname === `${repo}/pulls`) {
				const branch = String(body?.head);
				const created = {
					number: 7,
					node_id: "PR_7",
					html_url: `${origin}/acme/widgets/pull/7`,
					state: "open",
					title: body?.title,
					body: body?.body ?? null,
					draft: body?.draft === true,
					head: { ref: branch, sha: headOf(branch) },
					base: { ref: String(body?.base) },
				};
				pulls.set(7, created);
				return json(created, 201);
			}
			if (!pull) return json({ message: "Not Found" }, 404);
			if (request.method === "GET" && url.pathname === `${repo}/pulls/7`) return json(pull);
			if (request.method === "PATCH" && url.pathname === `${repo}/pulls/7`) {
				Object.assign(pull, body);
				return json(pull);
			}
			if (request.method === "GET" && url.pathname.startsWith(`${repo}/commits/`))
				return json({
					check_runs: [
						{
							name: "unit tests",
							status: "completed",
							conclusion: "failure",
							details_url: null,
							output: { summary: "1 failed", text: "FAIL greeting.test\nexpected hello" },
						},
						{ name: "lint", status: "completed", conclusion: "success", details_url: null },
					],
				});
			if (request.method === "GET" && url.pathname === `${repo}/pulls/7/reviews`)
				return json([
					{ state: "CHANGES_REQUESTED", body: "Needs work.", user: { login: "reviewer" } },
				]);
			if (request.method === "POST" && url.pathname === `${repo}/issues/7/comments`)
				return json({ id: 101 }, 201);
			if (request.method === "PUT" && url.pathname === `${repo}/pulls/7/merge`)
				return new Response("upstream connection reset", { status: 502 });
			return json({ message: "Not Found" }, 404);
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
	return { origin, host: `127.0.0.1:${server.port}`, seen, server };
};

const checkForgeWorkflow = async (kind: "direct" | "errand") => {
	const root = await mkdtemp(join(tmpdir(), "hh-forge-"));
	git(root, "init", "--quiet", "--bare", "--initial-branch=main", "acme/widgets.git");
	const forge = startForge(root);
	const steps: [string, string, Record<string, unknown>][] = [
		["publish-1", "publish", { message: "Add the greeting" }],
		["search-1", "tool_search", { query: "change request" }],
		["read-1", "call_tool", { name: "change_request_read", arguments: {} }],
		[
			"comment-1",
			"call_tool",
			{ name: "change_request_comment", arguments: { body: "Fixed the greeting." } },
		],
		[
			"update-1",
			"call_tool",
			{ name: "change_request_update", arguments: { title: "Add a proper greeting" } },
		],
		[
			"merge-1",
			"call_tool",
			{ name: "change_request_merge", arguments: { method: "squash", auto: false } },
		],
	];
	const { requests, endpoint } = startResponses((request) => {
		if (JSON.stringify(request).includes("Give this conversation a title"))
			return JSON.stringify({ title: "Greeting" });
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
			name: "acme_forge",
			value: TOKEN,
			origin: forge.host,
			username: "hawk-bot",
		});
		const threadId = "thr_01J9MANT000000000000000431";
		await host.call("thread.create", {
			threadId,
			kind,
			title: "Greeting",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });
		const info = await host.call("thread.get", { threadId });
		threadDir = (info.thread as { directory_path: string }).directory_path;
		const workspace = join(threadDir, "workspace");
		await mkdir(workspace, { recursive: true });
		git(workspace, "init", "--quiet", "--initial-branch=main");
		git(workspace, "remote", "add", "origin", `${forge.origin}/acme/widgets.git`);
		await mkdir(join(workspace, ".hudson"), { recursive: true });
		await writeFile(join(workspace, ".hudson", "workspace.toml"), '[forge]\nprovider = "github"\n');
		await writeFile(join(workspace, "README.md"), "Widgets\n");
		git(workspace, "add", "-A");
		git(workspace, "commit", "-q", "-m", "Base");
		const bare = join(root, "acme", "widgets.git");
		git(workspace, "push", "--quiet", bare, "main", "main:greeting");
		git(workspace, "checkout", "-q", "-b", "greeting");
		git(workspace, "update-ref", "refs/remotes/origin/main", "HEAD");
		git(workspace, "update-ref", "refs/remotes/origin/greeting", "HEAD");
		git(workspace, "branch", "--quiet", "--set-upstream-to=origin/greeting");
		git(workspace, "config", "user.name", "Owner");
		git(workspace, "config", "user.email", "owner@example.test");
		await writeFile(join(workspace, "greeting.txt"), "hello\n");

		await host.call("thread.submit", { threadId, text: "Publish the greeting and land it." });
		await until(async () => outputOf("merge-1"), 90000);

		const published = String(outputOf("publish-1"));
		expect(published).toContain('"pushed":true');
		expect(published).toContain(`${forge.origin}/acme/widgets/pull/7`);
		expect(git(root, "--git-dir=acme/widgets.git", "log", "-1", "--format=%s", "greeting")).toBe(
			"Add the greeting",
		);
		const created = forge.seen.find(
			(row) => row.method === "POST" && row.path === "/api/v3/repos/acme/widgets/pulls",
		);
		expect(created?.body).toMatchObject({
			head: "greeting",
			base: "main",
			title: "Add the greeting",
			draft: true,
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
		expect(read).toContain("Say hello properly.");
		expect(read).toContain("RT_open");
		expect(read).not.toContain("RT_done");
		expect(read).toContain("CHANGES_REQUESTED");
		expect(read).toContain("expected hello");

		expect(String(outputOf("comment-1"))).toContain('"commented":true');
		const commented = forge.seen.find(
			(row) => row.method === "POST" && row.path === "/api/v3/repos/acme/widgets/issues/7/comments",
		);
		expect((commented?.body as { body?: string } | undefined)?.body).toBe(
			"Fixed the greeting.\n\nvia Hudson",
		);

		expect(String(outputOf("update-1"))).toContain("Add a proper greeting");
		expect(
			forge.seen.find(
				(row) => row.method === "PATCH" && row.path === "/api/v3/repos/acme/widgets/pulls/7",
			)?.body,
		).toEqual({ title: "Add a proper greeting" });

		const merge = String(outputOf("merge-1"));
		expect(merge).toContain("may or may not have taken effect");
		const merges = forge.seen.filter(
			(row) => row.method === "PUT" && row.path === "/api/v3/repos/acme/widgets/pulls/7/merge",
		);
		expect(merges).toHaveLength(1);
		expect(merges[0]?.body).toEqual({
			merge_method: "squash",
			sha: git(root, "--git-dir=acme/widgets.git", "rev-parse", "greeting"),
		});

		const api = forge.seen.filter((row) => row.path.startsWith("/api/"));
		expect(api.length).toBeGreaterThan(6);
		expect(api.every((row) => row.auth === `Bearer ${TOKEN}`)).toBe(true);
		const entries = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		expect(entries).not.toContain(TOKEN);

		const journal = new Database(join(threadDir, "thread.sqlite"), { readonly: true });
		const effects = journal
			.query<{ replay_class: string; state: string; settlement_json: string }, []>(
				"SELECT replay_class, state, settlement_json FROM policy_effect_journal",
			)
			.all();
		journal.close();
		const unrepeatable = effects.filter((row) => row.replay_class === "unrepeatable");
		expect(unrepeatable.map((row) => row.state).sort()).toEqual([
			"committed",
			"committed",
			"unknown",
		]);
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
	"[%s] a thread opens, reads, comments on, retitles and merges a GitHub pull request with the owner's stored forge login",
	checkForgeWorkflow,
	180000,
);

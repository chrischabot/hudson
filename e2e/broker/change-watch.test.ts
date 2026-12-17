import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN = "forge-token-Watch8Rk2Zp7Hn4Lx";
const CADENCE_MS = 120_000;
type Item = { type?: string; call_id?: string; output?: unknown };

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

const startForge = () => {
	const repo = "/api/v3/repos/acme/widgets";
	const state = {
		reads: 0,
		head: "a".repeat(40),
		mergeable: "clean",
		checks: [
			{ name: "unit tests", status: "completed", conclusion: "success" },
			{ name: "lint", status: "completed", conclusion: "success" },
		] as Record<string, unknown>[],
		threads: [
			{
				id: "RT_old",
				isResolved: false,
				path: "greeting.txt",
				line: 1,
				comments: {
					nodes: [{ id: "C_old", body: "Already discussed.", author: { login: "reviewer" } }],
					pageInfo: { hasNextPage: false },
				},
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
			if (request.headers.get("authorization") !== `Bearer ${TOKEN}`)
				return json({ message: "Bad credentials" }, 401);
			if (request.method === "POST" && url.pathname === "/api/graphql")
				return json({
					data: {
						repository: {
							pullRequest: {
								headRefOid: state.head,
								reviewThreads: {
									nodes: state.threads,
									pageInfo: { hasNextPage: false, endCursor: null },
								},
							},
						},
					},
				});
			if (request.method === "GET" && url.pathname === `${repo}/pulls/7`) {
				state.reads += 1;
				return json({
					number: 7,
					node_id: "PR_7",
					html_url: `${origin}/acme/widgets/pull/7`,
					state: "open",
					title: "Add a greeting",
					body: null,
					draft: false,
					mergeable_state: state.mergeable,
					head: { ref: "greeting", sha: state.head },
					base: { ref: "main" },
				});
			}
			if (request.method === "GET" && url.pathname.startsWith(`${repo}/commits/`))
				return json({ check_runs: state.checks });
			if (request.method === "GET" && url.pathname === `${repo}/pulls/7/reviews`) return json([]);
			return json({ message: "Not Found" }, 404);
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
	return { origin, host: `127.0.0.1:${server.port}`, state, server };
};

const checkChangeWatch = async (kind: "direct" | "errand") => {
	const root = await mkdtemp(join(tmpdir(), "hh-watch-"));
	const forge = startForge();
	const pull = `${forge.origin}/acme/widgets/pull/7`;
	const steps: [string, string, Record<string, unknown>][] = [
		["search-1", "tool_search", { query: "watch change request" }],
		["watch-1", "call_tool", { name: "watch_change_request", arguments: { url: pull } }],
	];
	const { requests, endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Watch" });
		if (raw.includes("needs attention")) return "I will fix the failing tests.";
		const done = outputs(request);
		const next = steps.find(([id]) => !done.has(id));
		return next ? [{ id: next[0], name: next[1], args: next[2] }] : "Watching the change request.";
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
			name: "acme_forge",
			value: TOKEN,
			origin: forge.host,
			username: "hawk-bot",
		});
		const threadId = "thr_01J9MANT000000000000000531";
		await host.call("thread.create", {
			threadId,
			kind,
			title: "Watch",
			inferenceProfileId: PROFILE,
		});
		await host.call("access.set", { threadId, setting: { level: "full" } });
		const info = await host.call("thread.get", { threadId });
		const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
		await mkdir(join(workspace, ".hudson"), { recursive: true });
		git(workspace, "init", "--quiet", "--initial-branch=greeting");
		git(workspace, "remote", "add", "origin", `${forge.origin}/acme/widgets.git`);
		await writeFile(join(workspace, ".hudson", "workspace.toml"), '[forge]\nprovider = "github"\n');

		await host.call("thread.submit", { threadId, text: "Watch the greeting change request." });
		await until(async () => outputOf("watch-1"), 90000);
		const watched = String(outputOf("watch-1"));
		expect(watched).toContain("Watching Change request #7");
		expect(watched).toContain("wakes once");

		const before = forge.state.reads;
		await advance(CADENCE_MS + 1_000);
		await until(async () => (forge.state.reads > before ? true : undefined), 30000);
		await Bun.sleep(250);
		expect(wakes()).toHaveLength(0);

		forge.state.checks[0] = {
			name: "unit tests",
			status: "completed",
			conclusion: "failure",
			output: { summary: "1 failed", text: "FAIL greeting.test expected hello" },
		};
		forge.state.threads.push({
			id: "RT_new",
			isResolved: false,
			path: "greeting.txt",
			line: 2,
			comments: {
				nodes: [{ id: "C_new", body: "Say hello properly.", author: { login: "reviewer" } }],
				pageInfo: { hasNextPage: false },
			},
		});
		await advance(CADENCE_MS + 1_000);
		await until(async () => (wakes().length > 0 ? true : undefined), 30000);
		const wake = wakes()[0] ?? "";
		expect(wake).toContain("unit tests");
		expect(wake).toContain("Say hello properly.");
		expect(wake).not.toContain("Already discussed.");
		expect(wake).not.toContain(TOKEN);

		const settled = forge.state.reads;
		await advance(CADENCE_MS + 1_000);
		await Bun.sleep(250);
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
	} finally {
		await host.stop();
		endpoint.stop(true);
		forge.server.stop(true);
		await rm(root, { recursive: true, force: true });
	}
};
test.each(["direct", "errand"] as const)(
	"[%s] a thread watching its change request sleeps through quiet sweeps and wakes exactly once when a check fails and a reviewer comments",
	checkChangeWatch,
	180000,
);

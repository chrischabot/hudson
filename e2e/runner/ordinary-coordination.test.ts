import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };

const outputs = (request: Record<string, unknown>) => {
	const found = new Map<string, string>();
	for (const item of (request.input ?? []) as Item[])
		if (
			(item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
			item.call_id
		)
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

type Entry = { kind: string; payload: { text?: string; kind?: string; outcome?: string } };

const entriesOf = async (host: Awaited<ReturnType<typeof startHost>>, threadId: string) =>
	(
		(await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: Entry[] }
	).entries;

const settledTranscript = async (
	host: Awaited<ReturnType<typeof startHost>>,
	threadId: string,
	answer: string,
) => {
	await until(async () => {
		const entries = await entriesOf(host, threadId);
		const answered = entries.findIndex((entry) => JSON.stringify(entry).includes(answer));
		return answered >= 0 &&
			entries.some((entry, index) => index > answered && entry.payload.kind === "run_end")
			? true
			: undefined;
	}, 150_000);
	await Bun.sleep(2_000);
	return entriesOf(host, threadId);
};

const checkCoordination = async (kind: "direct" | "errand") => {
	await using clean = new AsyncDisposableStack();
	let reportTurns = 0;
	const respond = (request: Record<string, unknown>) => {
		const said = lastUser(request);
		if (said.includes("Assignment for helper scout")) return "Scout report: three files found.";
		if (said.includes("[scout] count directories")) return "Scout follow-up: two directories.";
		if (said.includes("Helper scout")) {
			reportTurns += 1;
			return "Noted the helper report.";
		}
		const done = outputs(request);
		if (!done.has("plan-1"))
			return [
				{
					name: "update_plan",
					id: "plan-1",
					args: {
						explanation: "Survey with a helper.",
						plan: [
							{ step: "Run the slow probe", status: "in_progress" },
							{ step: "Ask the owner", status: "pending" },
							{ step: "Delegate the survey", status: "pending" },
						],
					},
				},
			];
		if (!done.has("exec-1"))
			return [
				{
					name: "exec_command",
					id: "exec-1",
					args: { cmd: "sleep 2; echo probe-finished", yield_time_ms: 300 },
				},
			];
		if (!done.has("await-exec")) {
			const session = /session ID (\d+)/u.exec(done.get("exec-1") ?? "")?.[1];
			return [
				{ name: "await", id: "await-exec", args: { targets: [`exec:${session}`], timeout_s: 60 } },
			];
		}
		if (!done.has("ask-1"))
			return [
				{
					name: "request_user_input",
					id: "ask-1",
					args: {
						wait: false,
						questions: [
							{
								id: "scope",
								header: "Scope",
								question: "Which directory should the survey cover?",
								options: [{ label: "src" }, { label: "docs" }],
							},
						],
					},
				},
			];
		if (!done.has("await-ask")) {
			const id = /\((int_[^)]+)\)/u.exec(done.get("ask-1") ?? "")?.[1];
			return [
				{ name: "await", id: "await-ask", args: { targets: [`question:${id}`], timeout_s: 60 } },
			];
		}
		if (!done.has("spawn-1"))
			return [
				{
					name: "spawn_agent",
					id: "spawn-1",
					args: { task_name: "scout", agent_type: "explorer", message: "Count the files in src." },
				},
			];
		if (!done.has("await-scout"))
			return [
				{ name: "await", id: "await-scout", args: { targets: ["agent:scout"], timeout_s: 90 } },
			];
		if (!done.has("send-1"))
			return [
				{
					name: "send_input",
					id: "send-1",
					args: { target: "scout", message: "[scout] count directories too." },
				},
			];
		if (!done.has("await-scout-2"))
			return [
				{ name: "await", id: "await-scout-2", args: { targets: ["agent:scout"], timeout_s: 90 } },
			];
		if (!done.has("close-1"))
			return [{ name: "close_agent", id: "close-1", args: { target: "scout" } }];
		return `Survey complete. ${done.get("await-scout-2")}`;
	};
	const { endpoint } = startResponses((request) => {
		const response = respond(request);
		if (kind !== "errand" || typeof response === "string") return response;
		return response.map(({ id, name, args }) =>
			name === "exec_command" || name === "await"
				? { id, name, args }
				: { id, name: "call_tool", args: { name, arguments: args } },
		);
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadId = "thr_01J9MANT000000000000000031";
	await host.call("thread.create", {
		threadId,
		kind,
		title: "Survey",
		inferenceProfileId: PROFILE,
	});
	await host.call("access.set", { threadId, setting: { level: "full" } });
	await host.call("thread.submit", { threadId, text: "Survey the repository with a helper." });

	const question = await until(async () => {
		const { interactions } = (await host.call("interaction.list", { threadId })) as {
			interactions: { id: string; status: string; revision?: number }[];
		};
		return interactions.find((item) => item.status === "open");
	}, 60_000);
	await host.call("interaction.answer", {
		threadId,
		interactionId: question.id,
		revision: question.revision ?? 1,
		resolution: {
			kind: "question",
			outcome: "answered",
			answers: { scope: { selected: ["src"] } },
		},
	});

	const transcript = await until(async () => {
		const page = await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		});
		const text = JSON.stringify(page);
		return text.includes("Survey complete.") ? text : undefined;
	}, 150_000);

	expect(transcript).toContain(
		"Plan updated: 0 of 3 steps completed; in progress: Run the slow probe.",
	);
	expect(transcript).toContain("exited with code 0");
	expect(transcript).toContain("probe-finished");
	expect(transcript).toContain(`question:${question.id} answered`);
	expect(transcript).toContain("Started helper scout (explorer)");
	expect(transcript).toContain("Scout report: three files found.");
	expect(transcript).toContain("Scout follow-up: two directories.");
	expect(transcript).toContain("Closed scout.");
	expect(transcript).not.toContain("Mission host");

	const settled = await settledTranscript(host, threadId, "Survey complete.");
	expect(
		settled.filter((entry) => entry.kind === "user").map((entry) => entry.payload.text),
	).toEqual(["Survey the repository with a helper."]);
	expect(reportTurns).toBe(0);
};
test.each(["direct", "errand"] as const)(
	"[%s] an ordinary thread plans, awaits a command and a question, and runs a helper it steers and closes",
	checkCoordination,
	200_000,
);

test("a parent that read its helper's report through await is not woken again by the same report", async () => {
	await using clean = new AsyncDisposableStack();
	let reportTurns = 0;
	const { endpoint } = startResponses((request) => {
		const said = lastUser(request);
		if (said.includes("Assignment for helper scout")) return "Scout counted 3 files.";
		if (said.includes("Helper scout")) {
			reportTurns += 1;
			return "Noted the scout's report.";
		}
		const done = outputs(request);
		if (!done.has("spawn"))
			return [
				{
					name: "spawn_agent",
					id: "spawn",
					args: { task_name: "scout", agent_type: "explorer", message: "Count the files." },
				},
			];
		if (!done.has("wait"))
			return [{ name: "await", id: "wait", args: { targets: ["agent:scout"], timeout_s: 60 } }];
		return `The scout is back. ${done.get("wait")}`;
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadId = "thr_01J9MANT000000000000000033";
	await host.call("thread.create", { threadId, title: "Scouting", inferenceProfileId: PROFILE });
	await host.call("thread.submit", { threadId, text: "Send a scout." });
	const entries = await settledTranscript(host, threadId, "The scout is back.");
	expect(JSON.stringify(entries)).toContain("Scout counted 3 files.");
	expect(
		entries.filter((entry) => entry.kind === "user").map((entry) => entry.payload.text),
	).toEqual(["Send a scout."]);
	expect(entries.filter((entry) => entry.payload.kind === "run_end")).toHaveLength(1);
	expect(reportTurns).toBe(0);
}, 200_000);

test("a parent that does not await its helper still hears the report as a message", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const said = lastUser(request);
		if (said.includes("Assignment for helper courier")) return "Courier report: parcel delivered.";
		if (said.includes("Helper courier")) return "Thanks, the courier says the parcel arrived.";
		if (!outputs(request).has("spawn-courier"))
			return [
				{
					name: "spawn_agent",
					id: "spawn-courier",
					args: { task_name: "courier", agent_type: "explorer", message: "Deliver the parcel." },
				},
			];
		return "The courier is on its way.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadId = "thr_01J9MANT000000000000000032";
	await host.call("thread.create", { threadId, title: "Parcel", inferenceProfileId: PROFILE });
	await host.call("thread.submit", { threadId, text: "Send the courier." });
	const entries = await settledTranscript(
		host,
		threadId,
		"Thanks, the courier says the parcel arrived.",
	);
	const transcript = JSON.stringify(entries);
	expect(transcript).toContain("The courier is on its way.");
	expect(transcript).toContain("Courier report: parcel delivered.");
}, 200_000);

for (const role of ["explorer", "worker", "reviewer", "verifier", "specialist", "default"]) {
	const standalone = role === "default";
	const scenario = standalone
		? "a standalone helper uses its default toolkit to report a workspace result"
		: `a parent receives the ${role} helper's real workspace result with its role-specific tool set`;
	test(scenario, async () => {
		const helper = "books";
		const worker = role === "worker";
		const review = role === "reviewer";
		const allowed = [
			"read",
			"grep",
			"exec_command",
			"await",
			...(review ? [] : ["write_stdin", "call_tool", "tool_search"]),
			...(worker ? ["apply_patch"] : []),
		];
		const deferred = review
			? []
			: [
					"code_intel",
					"list_files",
					"workspace_diff",
					"workspace_status",
					...(worker
						? ["action_run", "action_logs", "action_stop", "workspace_handoff", "workspace_sync"]
						: []),
				];
		let offered: string[] = [];
		let final = new Map<string, string>();
		let parent = new Map<string, string>();
		const { endpoint } = startResponses(
			(request) => {
				const said = lastUser(request);
				if (JSON.stringify(request).includes("Give this conversation a title"))
					return JSON.stringify({ title: "Books" });
				const done = outputs(request);
				if (standalone || said.includes("Assignment for helper books")) {
					const tools = request.tools as { name: string }[];
					if (!offered.length) offered = tools.map((tool) => tool.name);
					if (!done.has("read-title"))
						return [{ id: "read-title", name: "read", args: { path: "book.txt" } }];
					if (!done.has("find-title"))
						return [
							{ id: "find-title", name: "grep", args: { pattern: "One’s", path: "book.txt" } },
						];
					if (!done.has("check-title"))
						return [
							{
								id: "check-title",
								name: "exec_command",
								args: { cmd: "sleep 1; cat book.txt", yield_time_ms: 250 },
							},
						];
					const session = /session ID (\d+)/u.exec(done.get("check-title") ?? "")?.[1];
					if (session && !review && !done.has("poll"))
						return [
							{
								id: "poll",
								name: "write_stdin",
								args: { session_id: Number(session), yield_time_ms: 0 },
							},
						];
					if (session && !done.has("wait-title"))
						return [
							{
								id: "wait-title",
								name: "await",
								args: { targets: [`exec:${session}`], timeout_s: 30 },
							},
						];
					if (!review && !done.has("search"))
						return [{ id: "search", name: "tool_search", args: { query: "", limit: 20 } }];
					const tool = (name: string, args: Record<string, unknown> = {}) => [
						{ id: name, name: "call_tool", args: { name, arguments: args } },
					];
					if (!review) {
						if (!done.has("list_files")) return tool("list_files");
						if (!done.has("workspace_status")) return tool("workspace_status");
						if (!done.has("workspace_diff"))
							return tool("workspace_diff", { scope: "working", paths: ["book.txt"] });
						if (!done.has("code_intel"))
							return tool("code_intel", { operation: "symbols", path: "src/greeting.ts" });
					}
					if (worker) {
						if (!done.has("workspace_sync")) return tool("workspace_sync", { strategy: "merge" });
						if (!done.has("action_run")) return tool("action_run", { name: "catalogue" });
						const handle = /Handle: (cmd_[0-9A-Za-z]+)/u.exec(done.get("action_run") ?? "")?.[1];
						if (handle && !done.has("action_logs")) return tool("action_logs", { handle });
						if (handle && !done.has("action_stop")) return tool("action_stop", { handle });
					}
					if (worker && !done.has("write"))
						return [
							{
								id: "write",
								name: "apply_patch",
								args: {
									input: "*** Begin Patch\n*** Add File: review.txt\n+Checked 🧭\n*** End Patch",
								},
							},
						];
					final = done;
					return done.get("read-title")?.includes("A Room of One’s Own")
						? `Book checked by ${role}.`
						: "No book.";
				}
				if (said.includes("Helper books")) return "Noted.";
				if (!done.has("start"))
					return [
						{
							id: "start",
							name: "spawn_agent",
							args: {
								message: "Check the title.",
								agent_type: role,
								task_name: helper,
								...(worker ? { write_paths: ["review.txt"] } : {}),
							},
						},
					];
				if (!done.has("wait"))
					return [{ id: "wait", name: "await", args: { targets: ["agent:books"], timeout_s: 60 } }];
				if (!done.has("close"))
					return [{ id: "close", name: "close_agent", args: { target: helper } }];
				parent = done;
				return "Parent finished.";
			},
			["gpt-5.2-pro", "gpt-5.2-codex", "gpt-5-mini"],
		);
		const host = await startHost(endpoint.url.origin);
		try {
			const threadId = String(
				(
					await host.call("thread.create", {
						kind: standalone ? "helper" : "direct",
						title: "Books",
						inferenceProfileId: PROFILE,
					})
				).threadId,
			);
			const workspace = join(host.home, "threads", threadId, "workspace");
			await mkdir(join(workspace, ".hudson"), { recursive: true });
			await mkdir(join(workspace, "src"), { recursive: true });
			await writeFile(
				join(workspace, "src/greeting.ts"),
				'export function greet(name: string) {\n\treturn "hello " + name;\n}\n',
			);
			await writeFile(
				join(workspace, ".hudson/workspace.toml"),
				[
					"[[lsp]]",
					'name = "fake-ts"',
					`command = [${JSON.stringify(process.execPath)}, ${JSON.stringify(join(import.meta.dir, "fake-language-server.ts"))}]`,
					'extensions = ["ts"]',
					"[[actions]]",
					'name = "catalogue"',
					'run = "cat book.txt"',
					"",
				].join("\n"),
			);
			await writeFile(join(workspace, "book.txt"), "Uncatalogued\n");
			await Bun.$`git init -q --initial-branch=main && git add -- book.txt`.cwd(workspace).quiet();
			if (worker) {
				const source = join(host.home, "book-source");
				await Bun.$`git -c user.name=Owner -c user.email=owner@example.test commit -qm Initial`
					.cwd(workspace)
					.quiet();
				await Bun.$`git clone -q ${workspace} ${source} && git remote add origin ${source}`
					.cwd(workspace)
					.quiet();
				await writeFile(join(source, "catalogue.txt"), "Delivered by worker sync 🧭\n");
				await Bun.$`git add catalogue.txt && git -c user.name=Owner -c user.email=owner@example.test commit -qm Catalogue`
					.cwd(source)
					.quiet();
			}
			await writeFile(join(workspace, "book.txt"), "A Room of One’s Own\n");
			await host.call("thread.submit", {
				threadId,
				text: standalone ? "Check the book." : "Check the book with a helper.",
			});
			if (standalone) {
				const answer = await until(async () => {
					const entries = await entriesOf(host, threadId);
					return entries.some((e) => e.payload.kind === "run_end")
						? entries.findLast((e) => e.kind === "assistant")
						: undefined;
				}, 85000);
				expect(answer.payload.text).toBe("Book checked by default.");
			} else {
				await until(async () => (parent.size ? true : undefined), 85000);
				expect(parent.get("start")).toContain(`Started helper books (${role})`);
				expect(parent.get("wait")).toContain(`Book checked by ${role}.`);
				expect(parent.get("close")).toContain("Closed books.");
			}
			expect(offered.sort()).toEqual(allowed.sort());
			const page = JSON.parse(final.get("search") ?? '{"tools":[]}') as {
				tools: { name: string }[];
				next_offset?: number;
			};
			expect(page.tools.map((t) => t.name).sort()).toEqual(deferred.sort());
			expect(page.tools.some((tool) => tool.name === "action_logs")).toBe(
				page.tools.some((tool) => tool.name === "action_run"),
			);
			expect(page.next_offset).toBeUndefined();
			expect(final.get("read-title")).toContain("A Room of One’s Own");
			expect(final.get("find-title")).toContain("book.txt:1:A Room of One’s Own");
			expect(final.get("check-title")).toContain("session ID");
			expect(final.get("wait-title")).toContain("exited with code 0");
			expect([final.get("poll"), final.get("wait-title")].join("")).toContain(
				"A Room of One’s Own",
			);
			if (!review) {
				expect(final.get("poll")).toBeDefined();
				expect(final.get("list_files")).toContain("book.txt");
				expect(final.get("workspace_status")).toContain("book.txt");
				expect(final.get("workspace_diff")).toContain("+A Room of One’s Own");
				expect(final.get("code_intel")).toContain("function greet:1:17");
			}
			if (worker) {
				expect(final.get("workspace_sync")).toContain("Synchronized with origin/main by merge");
				expect(await readFile(join(workspace, "catalogue.txt"), "utf8")).toBe(
					"Delivered by worker sync 🧭\n",
				);
				expect(final.get("action_run")).toContain("Handle: cmd_");
				expect(final.get("action_logs")).toContain("A Room of One’s Own");
				expect(final.get("action_stop")).toContain("exited with code 0");
			}
			if (worker)
				expect(await readFile(join(workspace, "review.txt"), "utf8")).toBe("Checked 🧭\n");
			else expect(await Bun.file(join(workspace, "review.txt")).exists()).toBe(false);
			expect(await readFile(join(workspace, "book.txt"), "utf8")).toBe("A Room of One’s Own\n");
		} finally {
			await host.stop();
			endpoint.stop(true);
		}
	}, 120000);
}

import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { role?: string; call_id?: string; output?: unknown; content?: unknown };

const outputOf = (input: readonly Item[], callId: string) => {
	const output = input.findLast(
		(item) => item.call_id === callId && item.output !== undefined,
	)?.output;
	return output === undefined
		? undefined
		: typeof output === "string"
			? output
			: JSON.stringify(output);
};

const tool = (id: string, name: string, args: Record<string, unknown>) => [
	{ id, name: "call_tool", args: { name, arguments: args } },
];

const checkActionRecovery = async (kind: "direct" | "errand") => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const input = (request.input ?? []) as Item[];
		const said = JSON.stringify(input.findLast((item) => item.role === "user")?.content ?? "");
		const handle = /Handle: (cmd_[0-9A-Za-z]+)/u.exec(outputOf(input, "run") ?? "")?.[1] ?? "";
		if (said.includes("Start the server")) {
			if (!outputOf(input, "run")) return tool("run", "action_run", { name: "serve" });
			if (!outputOf(input, "unknown")) return tool("unknown", "action_run", { name: "deploy" });
			return "Server started.";
		}
		if (!outputOf(input, "logs")) return tool("logs", "action_logs", { handle });
		if (!outputOf(input, "stop")) return tool("stop", "action_stop", { handle });
		if (!outputOf(input, "again")) return tool("again", "action_stop", { handle });
		if (!outputOf(input, "stranger"))
			return tool("stranger", "action_logs", { handle: "cmd_01J9MANT0000000000000000ZZ" });
		return "Server checked.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);

	const threadId = "thr_01J9MANT000000000000000071";
	await host.call("thread.create", {
		threadId,
		kind,
		title: "Server",
		inferenceProfileId: PROFILE,
	});
	await host.call("access.set", { threadId, setting: { level: "full" } });
	const info = await host.call("thread.get", { threadId });
	const workspace = join((info.thread as { directory_path: string }).directory_path, "workspace");
	await mkdir(join(workspace, ".hudson"), { recursive: true });
	await writeFile(
		join(workspace, ".hudson", "workspace.toml"),
		[
			"[[actions]]",
			'name = "serve"',
			'kind = "service"',
			'run = "echo serving on 4100; while true; do sleep 0.2; done"',
			"",
			"[[actions]]",
			'name = "build"',
			'run = "echo built"',
			"",
		].join("\n"),
	);
	await Bun.$`git init -q ${workspace}`;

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
	const toolResults = async () =>
		(
			(await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: { kind: string; payload: unknown }[] }
		).entries
			.filter((entry) => entry.kind === "tool_result")
			.map((entry) => JSON.stringify(entry.payload));

	await host.call("thread.submit", { threadId, text: "Start the server." });
	await transcript("Server started.");
	const started = await toolResults();
	const run = started.find((row) => row.includes("Action serve is running"));
	expect(run).toBeDefined();
	const handle = /"handle":"(cmd_[^"]+)"/u.exec(run ?? "")?.[1];
	expect(handle).toBeDefined();
	expect(started.some((row) => row.includes("Configured actions: serve, build"))).toBe(true);

	const runner = (await host.call("thread.get", { threadId })).activeRunner as { pid: number };
	process.kill(runner.pid, "SIGKILL");
	await until(async () =>
		(await host.call("thread.get", { threadId })).activeRunner ? undefined : true,
	);

	await host.call("thread.submit", { threadId, text: "Check on the server, then stop it." });
	await transcript("Server checked.");
	const later = (await toolResults()).slice(started.length);
	const [logs, stop, again, stranger] = later;
	expect(logs).toContain("Action serve is running");
	expect(logs).toContain("serving on 4100");
	expect(stop).toContain(`"handle":"${handle}"`);
	expect(stop).toMatch(/Action serve (is interrupted|exited)/u);
	expect(stop).not.toContain("is running");
	expect(again).toMatch(/Action serve (is interrupted|exited)/u);
	expect(stranger).toContain("No workspace action in this conversation has the handle");
};
test.each(["direct", "errand"] as const)(
	"[%s] a thread starts a configured workspace service, follows it by handle after a runner restart, and stops it",
	checkActionRecovery,
	150_000,
);

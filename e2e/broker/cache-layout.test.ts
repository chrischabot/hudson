import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; content?: unknown; output?: string };
type Payload = {
	instructions?: string;
	tools?: { type?: string; name?: string }[];
	input?: Item[];
	prompt_cache_key?: string;
};

const turnOf = (request: Record<string, unknown>) => {
	const input = (request.input ?? []) as Item[];
	const lastUser = input.findLastIndex((item) => item.role === "user");
	const done = new Set(
		input
			.slice(lastUser + 1)
			.filter((item) => item.type === "function_call_output")
			.map((item) => item.call_id),
	);
	return { said: JSON.stringify(input[lastUser]?.content ?? ""), done };
};

const prefixBreak = (previous: Payload, next: Payload) => {
	if (previous.instructions !== next.instructions) return "instructions";
	if (JSON.stringify(previous.tools) !== JSON.stringify(next.tools)) return "tools";
	if (previous.prompt_cache_key !== next.prompt_cache_key) return "prompt_cache_key";
	const before = previous.input ?? [];
	const after = next.input ?? [];
	if (after.length < before.length) return "input shrank";
	const index = before.findIndex((item, at) => JSON.stringify(item) !== JSON.stringify(after[at]));
	return index < 0 ? undefined : `input item ${index}`;
};

test("every request in a conversation extends the previous request's exact prefix, across tool calls, discovery and a runner restart", async () => {
	const { requests, endpoint } = startResponses((request) => {
		if (JSON.stringify(request).includes("Give this conversation a title"))
			return JSON.stringify({ title: "Layout" });
		const { said, done } = turnOf(request);
		if (said.includes("first")) {
			if (!done.has("read-1")) return [{ name: "read", id: "read-1", args: { path: "notes.txt" } }];
			return "Read it.";
		}
		if (said.includes("second")) {
			if (!done.has("search-1"))
				return [{ name: "tool_search", id: "search-1", args: { query: "create a timer" } }];
			return "Searched.";
		}
		return "Third answer.";
	});
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000431";
		await host.call("thread.create", { threadId, title: "Layout", inferenceProfileId: profile });
		const workspace = join(host.home, "threads", threadId, "workspace");
		await mkdir(workspace, { recursive: true });
		await writeFile(join(workspace, "notes.txt"), "kettle\n");
		const answered = (text: string) =>
			until(async () => {
				const entries = await host
					.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" })
					.catch(() => undefined);
				return JSON.stringify(entries ?? "").includes(text) ? true : undefined;
			}, 40000);
		await host.call("thread.submit", { threadId, text: "Do the first step." });
		await answered("Read it.");
		await host.call("thread.submit", { threadId, text: "Do the second step." });
		await answered("Searched.");
		const runner = (
			(await host.call("thread.get", { threadId })).activeRunner as { pid?: number } | undefined
		)?.pid;
		if (!runner) throw new Error("Missing runner before cache recovery");
		process.kill(runner, "SIGKILL");
		await host.call("thread.submit", { threadId, text: "Do the third step." });
		await answered("Third answer.");

		const turns = requests
			.map((raw) => JSON.parse(raw) as Payload & Record<string, unknown>)
			.filter((payload) => !JSON.stringify(payload).includes("Give this conversation a title"));
		expect(turns.length).toBeGreaterThanOrEqual(5);
		expect(turns[0]?.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/u);
		const results =
			turns.at(-1)?.input?.filter((item) => item.type === "function_call_output") ?? [];
		expect(results.find((item) => item.call_id === "read-1")?.output).toContain("1\tkettle");
		const search = results.find((item) => item.call_id === "search-1")?.output;
		expect(JSON.parse(search ?? "{}").tools).toContainEqual(
			expect.objectContaining({ name: "timer_create" }),
		);
		const breaks = turns.slice(1).flatMap((next, at) => {
			const prev = turns[at];
			if (!prev) throw new Error(`Missing turn at index ${at}`);
			const reason = prefixBreak(prev, next);
			return reason ? [`request ${at + 1}: ${reason}`] : [];
		});
		expect(breaks).toEqual([]);
		for (const turn of turns)
			for (const tool of turn.tools ?? [])
				expect(JSON.stringify(tool)).toBe(JSON.stringify(canonical(tool)));
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);

const canonical = (value: unknown): unknown =>
	Array.isArray(value)
		? value.map(canonical)
		: value !== null && typeof value === "object"
			? Object.fromEntries(
					Object.keys(value as Record<string, unknown>)
						.sort()
						.map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
				)
			: value;

import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const RESIDENT_LIMIT = 20;
type Item = { type?: string; role?: string; call_id?: string; output?: unknown };
type TimerRows = { rows: { id: string; state: string; text?: string }[] };

const outputs = (request: Record<string, unknown>) => {
	const input = (request.input ?? []) as Item[];
	const lastUser = input.findLastIndex((item) => item.role === "user");
	return new Map(
		input
			.slice(lastUser + 1)
			.flatMap((item) =>
				item.type === "function_call_output" && item.call_id
					? [[item.call_id, JSON.stringify(item.output)]]
					: [],
			),
	);
};

test("timer tools stay out of the resident set, and a model finds and sets a timer through tool_search and call_tool", async () => {
	const { requests, endpoint } = startResponses((request) => {
		if (JSON.stringify(request).includes("Give this conversation a title"))
			return JSON.stringify({ title: "Kettle" });
		const done = outputs(request);
		if (!done.has("search-1"))
			return [{ name: "tool_search", id: "search-1", args: { query: "create a timer reminder" } }];
		if (!done.has("timer-1"))
			return [
				{
					name: "call_tool",
					id: "timer-1",
					args: {
						name: "timer_create",
						arguments: { schedule: { in: 3600 }, text: "Take the kettle off." },
					},
				},
			];
		return "Reminder set.";
	});
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000421";
		await host.call("thread.create", { threadId, title: "Kettle", inferenceProfileId: PROFILE });
		await host.call("thread.submit", { threadId, text: "Remind me in an hour about the kettle." });
		const listed = await until(async () => {
			const rows = (await host.call("thread.timers.list", { threadId })) as TimerRows;
			return rows.rows.length > 0 ? rows : undefined;
		}, 40000);
		expect(listed.rows).toHaveLength(1);
		expect(listed.rows[0]).toMatchObject({ state: "active" });

		const firstRequestRaw = requests[0];
		if (firstRequestRaw === undefined) throw new Error("Expected initial request");
		const first = JSON.parse(firstRequestRaw) as { tools?: { type?: string; name?: string }[] };
		const resident = (first.tools ?? []).filter((tool) => tool.type === "function");
		const names = resident.map((tool) => tool.name);
		expect(names).toContain("tool_search");
		expect(names).toContain("call_tool");
		expect(names.filter((name) => name?.startsWith("timer_"))).toEqual([]);
		expect(resident.length).toBeLessThan(RESIDENT_LIMIT);

		const searched = requests
			.map((raw) => outputs(JSON.parse(raw)).get("search-1"))
			.findLast((output) => output !== undefined);
		expect(searched).toContain("timer_create");
		const created = await until(
			async () =>
				requests
					.map((raw) => outputs(JSON.parse(raw)).get("timer-1"))
					.findLast((output) => output !== undefined),
			20000,
		);
		expect(created).toBeDefined();
		expect(created).not.toContain("tool_not_found");
		expect(created).not.toContain("No discovered tool");
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

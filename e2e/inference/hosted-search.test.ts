import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const searchResponse = () => {
	const item = (id: string, status: string) => ({
		type: "web_search_call",
		id,
		status,
		action: { type: "search", query: "private fixture string" },
	});
	const events = [
		{ type: "response.created", response: { id: "resp_search" } },
		{ type: "response.output_item.added", item: item("ws_first", "in_progress") },
		{ type: "response.output_item.done", item: item("ws_first", "completed") },
		{ type: "response.output_item.added", item: item("ws_unfinished", "in_progress") },
		{ type: "response.output_text.delta", delta: "Search finished." },
		{
			type: "response.completed",
			response: {
				id: "resp_search",
				output: [
					item("ws_first", "completed"),
					item("ws_other", "failed"),
					{ type: "message", content: [{ type: "output_text", text: "Search finished." }] },
				],
			},
		},
	];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
};

test("direct chats only offer hosted web search when enabled and qualified and audit each provider item once", async () => {
	await using cleanup = new AsyncDisposableStack();
	const { endpoint, requests } = startResponses(
		(request) => {
			const tools = request.tools;
			if (Array.isArray(tools) && tools.some((tool) => tool.type === "web_search"))
				return searchResponse();
			return "Local only.";
		},
		["gpt-5.2-codex", "gpt-5-mini"],
	);
	cleanup.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin, "hosted");
	cleanup.defer(() => host.stop());
	const set = (enabled: boolean) =>
		host.call("host.settings.set", { settings: { "capabilities.web.hosted_search": enabled } });
	const chat = async (label: string, modelId = "gpt-5.2-codex") => {
		const { threadId } = await host.call("thread.create", {
			kind: "direct",
			title: label,
			modelId,
			inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
		});
		await host.call("thread.submit", { threadId, text: label });
		const entries = await until(async () => {
			const { entries } = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			return Array.isArray(entries) && entries.some((entry) => entry.payload?.kind === "run_end")
				? entries
				: undefined;
		});
		const turn = requests
			.map((raw) => JSON.parse(raw))
			.find((r) => Array.isArray(r.tools) && JSON.stringify(r.input).includes(label));
		expect(turn).toBeDefined();
		const tools = turn.tools.filter((t: { type: string }) => t.type === "web_search");
		return { threadId, tools, transcript: JSON.stringify(entries) };
	};
	expect((await chat("Read offline")).tools).toEqual([]);
	await set(true);
	expect((await chat("Unqualified route", "gpt-5-mini")).tools).toEqual([]);
	const { threadId, tools, transcript } = await chat("Find public facts");
	expect(tools).toEqual([{ type: "web_search" }]);
	expect(transcript).toContain("Search finished.");
	expect(transcript).not.toContain("private fixture string");
	const { records } = await host.call("audit.query", {
		thread: threadId,
		kind: "action",
		limit: 20,
	});
	if (!Array.isArray(records)) throw new Error("Missing audit records");
	const searches = records.filter(
		(r) => r.action?.tool === "web_search" && r.action?.route === "hosted",
	);
	expect(searches.map((r) => r.outcome).sort()).toEqual(["done", "failed", "unknown"]);
	expect(JSON.stringify(searches)).not.toContain("private fixture string");
	await set(false);
	expect((await chat("Search disabled")).tools).toEqual([]);
	await host.call("host.settings.set", { settings: { "capabilities.web.hosted_search": null } });
	expect((await host.call("host.settings.get", {})).settings).not.toHaveProperty([
		"capabilities.web.hosted_search",
	]);
}, 60000);

for (const method of [
	"inference.acquire",
	"inference.stream.begin",
	"credential.token",
	"inference.capabilities",
	"inference.hostedSearch.settings",
]) {
	test(`a direct chat survives daemon loss during ${method} with one answer and hosted search intact`, async () => {
		await using cleanup = new AsyncDisposableStack();
		const { endpoint, requests } = startResponses(() => searchResponse(), ["gpt-5.2-pro"]);
		cleanup.defer(() => endpoint.stop(true));
		const host = await startHost(endpoint.url.origin, "hosted");
		cleanup.defer(host.stop);
		await host.call("host.settings.set", { settings: { "capabilities.web.hosted_search": true } });
		const { threadId } = await host.call("thread.create", {
			kind: "direct",
			title: "Search after restart",
			modelId: "gpt-5.2-pro",
			inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
		});
		const stage = `before:${method}-${threadId}`;
		await host.armCut(stage);
		await host.call("thread.submit", { threadId, text: "Find the public schedule." });
		expect((await host.cut(stage)).daemon).toBe(true);
		expect(requests).toHaveLength(0);
		await host.restart();
		const transcript = await until(async () => {
			const { entries } = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			return Array.isArray(entries) && entries.some((entry) => entry.payload?.kind === "run_end")
				? entries
				: undefined;
		});
		expect(
			transcript
				.filter((entry) => entry.payload?.kind === "run_end")
				.map((entry) => entry.payload.outcome),
		).toEqual(["done"]);
		expect(
			transcript.filter((entry) => entry.kind === "assistant").map((entry) => entry.payload.text),
		).toEqual(["Search finished."]);
		expect(requests).toHaveLength(1);
		const tools = JSON.parse(requests[0] ?? "{}").tools;
		expect(tools.filter((tool: { type: string }) => tool.type === "web_search")).toEqual([
			{ type: "web_search" },
		]);
		const { records } = await host.call("audit.query", {
			thread: threadId,
			kind: "action",
			limit: 20,
		});
		if (!Array.isArray(records)) throw new Error("Missing audit records");
		expect(
			records
				.filter((row) => row.action?.tool === "web_search")
				.map((row) => row.outcome)
				.sort(),
		).toEqual(["done", "failed", "unknown"]);
	}, 50000);
}

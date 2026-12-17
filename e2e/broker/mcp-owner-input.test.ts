import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };
type Interaction = {
	id: string;
	status: string;
	payload?: { kind?: string; title?: string; round?: number; server?: string };
};

const outputsOf = (request: Record<string, unknown>) => {
	const input = (request.input ?? []) as Item[];
	const lastUser = input.findLastIndex((item) => item.role === "user");
	const outputs = new Map<string, string>();
	for (const item of input.slice(lastUser + 1))
		if (item.type === "function_call_output" && item.call_id)
			outputs.set(item.call_id, JSON.stringify(item.output));
	return { outputs, said: JSON.stringify(input[lastUser]?.content ?? "") };
};

const settledOutput = (requests: readonly string[], callId: string) =>
	requests
		.map((raw) => outputsOf(JSON.parse(raw)).outputs.get(callId))
		.findLast((output) => output !== undefined);

const startParcels = async (
	dir: string,
	script: (said: string, outputs: Map<string, string>) => unknown,
) => {
	const { requests, endpoint } = startResponses((request) => {
		const { outputs, said } = outputsOf(request);
		return script(said, outputs) as never;
	});
	const host = await startHost(endpoint.url.origin);
	await host.call("capability.server.save", {
		name: "parcels",
		entry: {
			transport: {
				type: "stdio",
				command: process.execPath,
				args: [join(import.meta.dir, "fixtures", "elicit-mcp-server.ts"), dir],
			},
		},
		gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
	});
	return { host, requests, endpoint };
};

const openInteraction = (host: Awaited<ReturnType<typeof startHost>>, threadId: string) =>
	until(async () => {
		const { interactions } = (await host.call("interaction.list", { threadId })) as {
			interactions: Interaction[];
		};
		return interactions.find((interaction) => interaction.status === "open");
	}, 40000);

const shipScript = (parcel: string) => (said: string, outputs: Map<string, string>) => {
	if (!said.includes("Ship")) return "Ready.";
	if (!outputs.has("search-1"))
		return [{ name: "tool_search", id: "search-1", args: { query: "ship a parcel" } }];
	if (!outputs.has("ship-1"))
		return [
			{ name: "call_tool", id: "ship-1", args: { name: "parcels__ship", arguments: { parcel } } },
		];
	return `Done: ${outputs.get("ship-1")}`;
};

test("an MCP server that asks for input parks the call until the owner answers", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hh-elicit-"));
	const { host, requests, endpoint } = await startParcels(dir, shipScript("lamp"));
	try {
		const threadId = "thr_01J9MANT000000000000000011";
		await host.call("thread.create", { threadId, title: "Parcels", inferenceProfileId: profile });
		await host.call("thread.submit", { threadId, text: "Ship the lamp." });
		const asked = await openInteraction(host, threadId);
		expect(asked.payload).toMatchObject({
			kind: "mcp.elicitation",
			server: "parcels",
			title: "Which address should lamp go to?",
			round: 1,
		});
		expect(settledOutput(requests, "ship-1")).toBeUndefined();
		expect(existsSync(join(dir, "answers.log"))).toBe(false);

		await host.call("interaction.answer", {
			threadId,
			interactionId: asked.id,
			revision: 1,
			resolution: { kind: "elicitation", action: "accept", content: { address: "12 Quay Street" } },
		});
		const output = await until(async () => settledOutput(requests, "ship-1"), 40000);
		expect(output).toContain("shipped lamp to 12 Quay Street");
		expect(JSON.parse((await readFile(join(dir, "answers.log"), "utf8")).trim())).toEqual({
			action: "accept",
			content: { address: "12 Quay Street" },
		});
		const { interactions } = (await host.call("interaction.list", { threadId })) as {
			interactions: Interaction[];
		};
		expect(interactions.filter((interaction) => interaction.status === "open")).toHaveLength(0);
		const shipOutputs = requests.filter((raw) => outputsOf(JSON.parse(raw)).outputs.has("ship-1"));
		expect(
			new Set(shipOutputs.map((raw) => outputsOf(JSON.parse(raw)).outputs.get("ship-1"))).size,
		).toBe(1);
	} finally {
		await host.stop();
		endpoint.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
}, 120000);

test("an owner who declines an MCP question sends the decline to the server and the model hears it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hh-elicit-"));
	const { host, requests, endpoint } = await startParcels(dir, shipScript("vase"));
	try {
		const threadId = "thr_01J9MANT000000000000000012";
		await host.call("thread.create", { threadId, title: "Parcels", inferenceProfileId: profile });
		await host.call("thread.submit", { threadId, text: "Ship the vase." });
		const asked = await openInteraction(host, threadId);
		await host.call("interaction.answer", {
			threadId,
			interactionId: asked.id,
			revision: 1,
			resolution: { kind: "elicitation", action: "decline" },
		});
		const output = await until(async () => settledOutput(requests, "ship-1"), 40000);
		expect(output).toContain("not shipped: owner chose decline");
		expect(JSON.parse((await readFile(join(dir, "answers.log"), "utf8")).trim())).toMatchObject({
			action: "decline",
		});
	} finally {
		await host.stop();
		endpoint.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
}, 120000);

test("a long-running MCP task is polled to completion and its result reaches the model", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hh-mcptask-"));
	const { host, requests, endpoint } = await startParcels(dir, (said, outputs) => {
		if (!said.includes("Export")) return "Ready.";
		if (!outputs.has("search-1"))
			return [{ name: "tool_search", id: "search-1", args: { query: "export the archive" } }];
		if (!outputs.has("export-1"))
			return [
				{ name: "call_tool", id: "export-1", args: { name: "parcels__export", arguments: {} } },
			];
		return "Exported.";
	});
	try {
		const threadId = "thr_01J9MANT000000000000000013";
		await host.call("thread.create", { threadId, title: "Export", inferenceProfileId: profile });
		await host.call("thread.submit", { threadId, text: "Export the archive." });
		const output = await until(async () => settledOutput(requests, "export-1"), 60000);
		expect(output).toContain("exported archive for task-");
		const log = await readFile(join(dir, "tasks.log"), "utf8");
		expect(log.match(/^created /gmu)).toHaveLength(1);
		expect(log).toMatch(/polled task-\d+ completed/u);
	} finally {
		await host.stop();
		endpoint.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
}, 120000);

test("the owner lists, fills and completes an MCP server's prompts through the host", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hh-mcpprompt-"));
	const { host, endpoint } = await startParcels(dir, () => "Ready.");
	try {
		const threadId = "thr_01J9MANT000000000000000014";
		await host.call("thread.create", { threadId, title: "Prompts", inferenceProfileId: profile });
		const listed = await until(async () => {
			const result = (await host.call("mcp.prompts.list", { threadId })) as {
				prompts: { server: string; name: string; description?: string }[];
			};
			return result.prompts.length > 0 ? result : undefined;
		}, 30000);
		expect(listed.prompts).toEqual([
			expect.objectContaining({
				server: "parcels",
				name: "label",
				description: "Drafts a shipping label for a parcel.",
			}),
		]);
		const filled = (await host.call("mcp.prompts.get", {
			threadId,
			server: "parcels",
			name: "label",
			arguments: { city: "Antwerp" },
		})) as { messages: { role: string; content: unknown }[] };
		expect(JSON.stringify(filled.messages)).toContain("Draft a label for Antwerp.");
		const completed = await host.call("mcp.complete", {
			threadId,
			server: "parcels",
			ref: { type: "ref/prompt", name: "label" },
			argument: { name: "city", value: "a" },
		});
		expect(completed).toEqual({ values: ["Amsterdam", "Antwerp"], hasMore: false });
	} finally {
		await host.stop();
		endpoint.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
}, 120000);

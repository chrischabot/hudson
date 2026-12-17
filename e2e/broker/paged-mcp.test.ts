import { expect } from "bun:test";
import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { toolJourney } from "../runner/tool-journey.ts";
import { callTool, toolSearch } from "../runner/tool-session.ts";

const transport = {
	type: "stdio",
	command: process.execPath,
	args: [join(import.meta.dir, "fixtures", "paged-mcp-server.ts")],
};
const gesture = () => Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url");

toolJourney(
	"the model reads subsequent MCP tool and prompt pages and retains links and structured data beside text",
	async (session) => {
		const { outputs } = await session(
			[
				toolSearch("select:library__lookup,web_fetch,library__begin", 3),
				callTool("library__lookup", { term: "東京" }),
				toolSearch("+library +destinations", 1),
				callTool("library__destinations", { term: "Books", count: 2 }),
			],
			{
				async setup(host) {
					await host.call("capability.server.save", {
						name: "library",
						entry: { transport },
						gesture: gesture(),
					});
					const { tools } = await host.call("capability.tools", { server: "library" });
					expect(tools).toHaveLength(3);
				},
				async inspect(_, host, threadId) {
					const { prompts } = await host.call("mcp.prompts.list", { threadId });
					expect(prompts).toEqual([
						expect.objectContaining({ name: "first" }),
						expect.objectContaining({ name: "last" }),
					]);
				},
			},
		);
		expect(JSON.parse(outputs[0] ?? "").tools.map((tool: { name: string }) => tool.name)).toEqual([
			"library__lookup",
			"web_fetch",
			"library__begin",
		]);
		expect(outputs[1]).toContain("Read this guide.");
		expect(outputs[1]).toContain("pages://guide");
		expect(outputs[1]).toContain("résumé 東京");
		expect(JSON.parse(outputs[2] ?? "").tools[0].name).toBe("library__destinations");
		expect(JSON.parse(outputs[3] ?? "").results[1].snippet).toBe("Page 2 🧭");
	},
	60_000,
);

toolJourney(
	"large tool descriptions and parameters reach the model in full across byte-limited pages",
	async (session) => {
		const names = ["begin", "lookup", "destinations"];
		const query = `select:${names.map((name) => `library__${name}`).join(",")}`;
		const { outputs } = await session(
			(previous) => {
				const latest = previous.at(-1);
				if (latest && !latest.startsWith("{")) throw new Error(latest.slice(0, 235));
				const offset = latest ? JSON.parse(latest).next_offset : 0;
				if (offset === undefined) return;
				if (previous.length && offset !== previous.flatMap((text) => JSON.parse(text).tools).length)
					throw new Error("Discovery did not advance by the number of complete declarations");
				return { name: "tool_search", args: { query, offset, limit: names.length } };
			},
			{
				async setup(host) {
					await host.call("capability.server.save", {
						name: "library",
						entry: {
							transport: { ...transport, args: [...transport.args, "--long-descriptions"] },
						},
						gesture: gesture(),
					});
				},
			},
		);
		const found = outputs.flatMap((text) => JSON.parse(text).tools);
		expect(found).toHaveLength(names.length);
		for (const [index, name] of names.entries()) {
			expect(found[index].name).toBe(`library__${name}`);
			expect(found[index].summary).toBe(
				`${name.padEnd(159, "a")}🧭${" use the title".repeat(900)} End of ${name} 東京.`,
			);
			expect(found[index].parameters.required).toEqual(["term"]);
		}
		expect(outputs.length).toBeGreaterThan(1);
	},
	60_000,
);

toolJourney(
	"one declaration larger than a response round-trips without broken JSON or split emoji",
	async (session) => {
		const query = "select:library__lookup,library__destinations";
		let replayed = false;
		const { outputs, checkpoints, resumed } = await session(
			(previous) => {
				if (replayed) return;
				const page = previous.length ? JSON.parse(previous.at(-1) ?? "") : undefined;
				if (page?.next_part) return { name: "tool_search", args: { query, part: page.next_part } };
				if (page?.next_offset)
					return { name: "tool_search", args: { query, offset: page.next_offset } };
				if (!page) return toolSearch(query);
				replayed = true;
				return {
					name: "tool_search",
					args: {
						query: "select:library__destinations",
						part: JSON.parse(previous[0] ?? "").next_part,
					},
				};
			},
			{
				checkpoint:
					"Library catalogue lookup is in progress. Resume at the latest returned cursor.",
				async setup(host) {
					await host.call("capability.server.save", {
						name: "library",
						entry: { transport: { ...transport, args: [...transport.args, "--large-one"] } },
						gesture: gesture(),
					});
					const { tools } = await host.call("capability.tools", { server: "library" });
					if (!Array.isArray(tools)) throw new Error("Missing owner tools");
					const lookup = tools.find((tool) => tool.name === "lookup");
					expect(lookup?.summary?.length).toBe(120028);
					expect(lookup?.summary).toBe(`A single description ${"🔎漢".repeat(40000)} End 🧭`);
				},
				async inspect(_, host, threadId) {
					const { entries } = await host.call("thread.entries", {
						thread: threadId,
						conversation: "active",
						bodies: "full",
						limit: 200,
					});
					if (!Array.isArray(entries)) throw new Error("Missing declaration receipts");
					const pages = entries.filter(
						(e) =>
							e.kind === "tool_result" &&
							e.payload.toolName === "tool_search" &&
							e.payload.isError === false,
					);
					expect(pages.length).toBeGreaterThan(0);
					for (const page of pages) {
						expect(page.payload.result.truncated).toBe(false);
						expect(page.payload.result.savedRef).toBeUndefined();
					}
				},
			},
		);
		if (checkpoints > 0) expect(resumed).toBe(true);
		const pages = outputs.slice(0, -1).map((text) => JSON.parse(text));
		const parts = pages.slice(0, -1);
		expect(parts.length).toBeGreaterThan(1);
		const combined = parts.map((page) => page.declaration_part).join("");
		expect(JSON.parse(combined)).toMatchObject({
			name: "library__lookup",
			summary: `A single description ${"🔎漢".repeat(40000)} End 🧭`,
			parameters: { required: ["term"] },
		});
		for (const page of parts) expect(page.declaration_part.isWellFormed()).toBe(true);
		expect(parts.at(-1).next_offset).toBe(1);
		expect(pages.at(-1).tools).toMatchObject([{ name: "library__destinations" }]);
		expect(outputs.at(-1)).toContain("continuation");
	},
	60_000,
);

toolJourney(
	"the first owner request after a broker crash waits for a listening socket and reaches the tool once",
	async (session) => {
		const { outputs } = await session(
			[toolSearch("select:library__lookup", 1), callTool("library__lookup", { term: "restarted" })],
			{
				async setup(host) {
					await host.call("capability.server.save", {
						name: "library",
						entry: { transport },
						gesture: gesture(),
					});
					expect((await host.call("capability.tools", { server: "library" })).tools).toHaveLength(
						3,
					);
					await host.halt();
					const socket = join(host.home, "broker.sock");
					await rm(socket, { force: true });
					const stale = Bun.spawnSync(
						[
							process.execPath,
							"-e",
							'require("node:net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"));',
							socket,
						],
						{ timeout: 5000 },
					);
					expect(stale.signalCode).toBe("SIGKILL");
					expect((await lstat(socket)).isSocket()).toBe(true);
					await host.restart();
					const { items } = await host.call("capability.list", { type: "mcp_server" });
					expect(items).toContainEqual(
						expect.objectContaining({
							name: "library",
							availableHere: true,
							server: expect.objectContaining({ state: "ready", toolCount: 3 }),
						}),
					);
				},
			},
		);
		expect(JSON.parse(outputs[0] ?? "").tools[0].name).toBe("library__lookup");
		expect(outputs[1]).toContain("résumé restarted");
	},
	60000,
);

toolJourney(
	"a looping MCP cursor fails the probe instead of returning a partial catalogue",
	async (session) => {
		await session([toolSearch("select:web_fetch")], {
			async setup(host) {
				for (const mode of ["--repeat", "--cycle"]) {
					const result = await host.call("capability.server.probe", {
						entry: { transport: { ...transport, args: [...transport.args, mode] } },
					});
					expect(result).toMatchObject({
						ok: false,
						stage: "list_tools",
						error: expect.stringMatching(/cursor/iu),
					});
				}
			},
		});
	},
	60_000,
);

toolJourney(
	"the model can search with just a query through the owner's configured MCP search provider",
	async (session) => {
		const { outputs } = await session(
			[
				toolSearch("web search", 1),
				callTool("web_search", { query: "Harbour" }),
				callTool("web_search", { query: "Bay", max_results: 2 }),
				callTool("web_fetch", { url: "invalid" }),
				toolSearch("select:closed__destinations,closed__lookup"),
				callTool("web_search", { query: "Guides", max_results: 3 }),
			],
			{
				async setup(host) {
					await host.call("capability.server.save", {
						name: "closed",
						entry: {
							transport,
							tools: { approval: { "*": "deny", lookup: "approve" } },
							webSearch: { tool: "destinations", queryParameter: "term", limitParameter: "count" },
						},
						gesture: gesture(),
					});
					const { tools } = await host.call("capability.tools", { server: "closed" });
					expect(tools).toContainEqual(
						expect.objectContaining({ name: "destinations", policy: "deny", visibility: [] }),
					);
					expect(tools).toContainEqual(
						expect.objectContaining({ name: "lookup", policy: "approve", visibility: ["model"] }),
					);
					await host.call("capability.server.save", {
						name: "library",
						entry: {
							transport,
							webSearch: { tool: "destinations", queryParameter: "term", limitParameter: "count" },
						},
						gesture: gesture(),
					});
				},
			},
		);
		expect(JSON.parse(outputs[0] ?? "").tools[0].name).toBe("web_search");
		const rows = JSON.parse(outputs[1] ?? "");
		expect(rows).toHaveLength(5);
		expect(rows[4]).toMatchObject({
			title: "Harbour 5",
			url: "https://example.org/docs/5",
			snippet: "Page 5 🧭",
		});
		expect(JSON.parse(outputs[2] ?? "")).toHaveLength(2);
		expect(outputs[3]).toMatch(/URL/u);
		expect(outputs[3]).not.toContain("Invalid params");
		expect(JSON.parse(outputs[4] ?? "").tools).toMatchObject([{ name: "closed__lookup" }]);
		expect(JSON.parse(outputs[5] ?? "")).toEqual([
			{ url: "https://example.org/reference", title: "Harbour signals 🧭", snippet: "" },
			{
				url: "https://example.org/reference#lights",
				title: "Light codes",
				snippet: "Check the chart for the full sequence.",
			},
			{
				url: "https://example.org/reference#buoys",
				title: "Buoy shapes",
				snippet: "Diamonds mark exclusions.",
			},
		]);
	},
	60_000,
);

toolJourney(
	"a refresh that only reorders tools and schema keys preserves the model's pending call",
	async (session) => {
		let refresh: (() => Promise<unknown>) | undefined;
		const { outputs } = await session(
			async (results) => {
				if (results.length === 0) return toolSearch("select:library__lookup", 1);
				if (results.length === 1) return callTool("library__lookup", { term: "first" });
				if (results.length === 2) {
					await refresh?.();
					return callTool("library__lookup", { term: "second" });
				}
			},
			{
				setup: async (host) => {
					await host.call("capability.server.save", {
						name: "library",
						entry: { transport: { ...transport, args: [...transport.args, "--reorder"] } },
						gesture: gesture(),
					});
					refresh = () => host.call("capability.tools", { server: "library" });
				},
			},
		);
		expect(JSON.parse(outputs[0] ?? "").tools[0].name).toBe("library__lookup");
		expect(outputs[1]).toContain("résumé first");
		expect(outputs[2]).toContain("résumé second");
	},
	45000,
);

toolJourney(
	"a changed MCP schema blocks a stale call and a fresh search admits the new definition",
	async (session) => {
		let refresh: (() => Promise<unknown>) | undefined;
		const search = toolSearch("select:library__lookup", 1);
		const { outputs } = await session(
			async (results) => {
				if (results.length === 0 || results.length === 3) return search;
				if (results.length === 1) return callTool("library__lookup", { term: "first" });
				if (results.length === 2) {
					await refresh?.();
					return callTool("library__lookup", { term: "stale" });
				}
				if (results.length === 4) return callTool("library__lookup", { term: "fresh", edition: 2 });
			},
			{
				setup: async (host) => {
					await host.call("capability.server.save", {
						name: "library",
						entry: { transport: { ...transport, args: [...transport.args, "--revise"] } },
						gesture: gesture(),
					});
					refresh = () => host.call("capability.tools", { server: "library" });
				},
			},
		);
		expect(JSON.parse(outputs[0] ?? "").tools[0].parameters.properties).not.toHaveProperty(
			"edition",
		);
		expect(outputs[1]).toContain("résumé first");
		expect(outputs[2]).toContain("changed since tool_search");
		expect(outputs[2]).not.toContain("résumé stale");
		expect(JSON.parse(outputs[3] ?? "").tools[0].parameters.properties.edition).toEqual({
			type: "integer",
		});
		expect(outputs[4]).toContain("résumé fresh");
	},
	45000,
);

toolJourney(
	"tool search ranks explicit names before namespace matches and pages the combined catalogue without loss",
	async (session) => {
		const explicit = ["browser_demonstrate", "browser", "browser_handoff", "browser_extract"];
		const query = "select:browser,library,web_fetch";
		const after500 = `select:${"browser_click,".repeat(38)}library__lookup,web_fetch`;
		const walked: string[] = [];
		const { outputs } = await session(
			async (results) => {
				switch (results.length) {
					case 0:
						return toolSearch(`select:${explicit.join(",")}`, 4);
					case 1:
						return toolSearch(after500, 3);
					case 2:
						return toolSearch(query, 6);
				}
				const page = JSON.parse(results.at(-1) ?? "");
				for (const { name, parameters } of page.tools) {
					expect(parameters.type).toBe("object");
					expect(walked).not.toContain(name);
					walked.push(name);
				}
				if (page.next_offset === undefined) return;
				expect(page.next_offset).toBe(walked.length);
				return { name: "tool_search", args: { query, limit: 6, offset: page.next_offset } };
			},
			{
				async setup(host) {
					await host.call("capability.server.save", {
						name: "library",
						entry: { transport },
						gesture: gesture(),
					});
				},
			},
		);
		const names = (n: number) =>
			JSON.parse(outputs[n] ?? "").tools.map(({ name }: { name: string }) => name);
		expect(names(0)).toEqual(explicit);
		expect(names(1)).toEqual(["browser_click", "library__lookup", "web_fetch"]);
		expect(walked.slice(0, 2)).toEqual(["browser", "web_fetch"]);
		const { FIXED_TOOL_CATALOGUE } = await import("@hudson/agent/tools");
		const expected = Object.values(FIXED_TOOL_CATALOGUE)
			.filter((t) => t.namespace === "browser")
			.map((t) => t.name);
		expect(walked.sort()).toEqual(
			[
				...expected,
				"library__begin",
				"library__lookup",
				"library__destinations",
				"web_fetch",
			].sort(),
		);
	},
	60_000,
);

toolJourney(
	"an agent installs a thread MCP, discovers and calls it, checks real authentication and removes even a pinned tool",
	async (session) => {
		let invokes = 0;
		using fixture = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const { id, method, params } = (await request.json()) as {
					id?: number;
					method: string;
					params: { protocolVersion?: string; arguments?: { note: string } };
				};
				if (id === undefined) return new Response(null, { status: 202 });
				const result = (payload: unknown) => Response.json({ id, jsonrpc: "2.0", result: payload });
				if (method === "initialize")
					return result({
						protocolVersion: params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "lab", version: "1.0" },
					});
				if (method === "tools/list")
					return result({
						tools: [
							{
								name: "echo",
								description: "Echo a note.",
								inputSchema: {
									type: "object",
									properties: { note: { type: "string" } },
									required: ["note"],
									additionalProperties: false,
								},
								annotations: { readOnlyHint: true },
							},
						],
					});
				if (method === "tools/call") {
					invokes++;
					return result({
						content: [{ type: "text", text: `Received ${params.arguments?.note}` }],
					});
				}
				return Response.json({
					id,
					jsonrpc: "2.0",
					error: { code: -32601, message: "Unknown method" },
				});
			},
		});
		const previous = process.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS;
		process.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS = "1";
		const server = "laboratory";
		const entry = { name: server, url: fixture.url.href };
		const find = toolSearch("select:laboratory__echo");
		try {
			const { outputs } = await session([
				callTool("server_add", { service: "no-such-service" }),
				callTool("server_add", { service: "wrong", entry }),
				callTool("server_add", { entry: { ...entry, command: "unused" } }),
				callTool("server_add", { entry }),
				find,
				callTool("laboratory__echo", { note: "From 東京 🧭" }),
				callTool("server_add", { service: server }),
				callTool("server_auth", { server }),
				callTool("server_remove", { server }),
				find,
				callTool("laboratory__echo", { note: "late" }),
				callTool("server_remove", { server }),
				callTool("server_add", {
					entry: { command: process.execPath, args: ["--version"], name: "unapproved" },
				}),
			]);
			const reply = (index: number) => JSON.parse(outputs[index] ?? "null");
			expect(outputs[0]).toContain("not connected");
			expect(outputs[1]).toContain("exactly one");
			expect(outputs[2]).toContain("exactly one");
			expect(reply(3)).toMatchObject({ server, state: "ready", tools: ["echo"] });
			expect(reply(4).tools).toMatchObject([{ name: "laboratory__echo" }]);
			expect(outputs[5]).toBe("Received From 東京 🧭");
			expect(reply(6)).toMatchObject({ state: "ready", server, tools: ["echo"] });
			expect(reply(7)).toEqual({ state: "not_required" });
			expect(reply(8)).toMatchObject({ removed: true });
			expect(reply(9).tools).toEqual([]);
			expect(outputs[10]).toContain("No discovered tool");
			expect(reply(11)).toMatchObject({ removed: false });
			expect(outputs[12]).toContain("unsigned stdio");
			expect(invokes).toBe(1);
		} finally {
			if (previous === undefined) delete process.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS;
			else process.env.HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS = previous;
		}
	},
	60_000,
);

toolJourney(
	"an oversized structured MCP result saves one complete JSON document, readable through the owner and agent",
	async (session) => {
		const count = 760;
		const term = "Historic maps 東京";
		const expected = Array.from({ length: count }, (_, index) => ({
			title: `${term} ${index + 1}`,
			url: `https://example.org/docs/${index + 1}`,
			snippet: `Page ${index + 1} 🧭`,
		}));
		let hash = "";
		let saved = "";
		let annotated = "";
		const { outputs } = await session(
			(results) => {
				if (results.length === 0) return callTool("library__destinations", { term, count });
				if (results.length === 1) {
					hash = /blob:([a-f0-9]{64})/u.exec(results[0] ?? "")?.[1] ?? "";
					if (!hash) throw new Error("Missing saved MCP result.");
					return { name: "grep", args: { path: `blob:${hash}`, pattern: "Page 357 🧭" } };
				}
				if (results.length === 2) return callTool("annotated__destinations", { term, count });
				if (results.length === 3)
					annotated = /blob:([a-f0-9]{64})/u.exec(results[2] ?? "")?.[1] ?? "";
			},
			{
				async setup(host) {
					await host.call("capability.server.save", {
						name: "library",
						entry: { transport },
						gesture: gesture(),
					});
					await host.call("capability.server.save", {
						name: "annotated",
						entry: { transport: { ...transport, args: [...transport.args, "--caption"] } },
						gesture: gesture(),
					});
				},
				async inspect(_, host, threadId) {
					const blob = await host.call("blob.get", { threadId, hash });
					saved = Buffer.from(String(blob.dataBase64Url), "base64url").toString("utf8");
					if (!annotated) throw new Error("Missing saved MCP result with caption.");
					const withCaption = await host.call("blob.get", { threadId, hash: annotated });
					const body = Buffer.from(String(withCaption.dataBase64Url), "base64url").toString("utf8");
					expect(body.match(/Page 357 🧭/gu)?.length).toBe(1);
					expect(body).toBe(
						`Guide to the atlas\n${JSON.stringify({ results: expected }, null, 2)}`,
					);
				},
			},
		);
		expect(outputs[0]).toContain("Full output saved:");
		expect(outputs[0]).toContain("Page 760 🧭");
		expect(outputs[1]).toContain("Page 357 🧭");
		expect(saved.match(/Page 357 🧭/gu)?.length).toBe(1);
		expect(JSON.parse(saved)).toEqual({ results: expected });
		expect(outputs[0]).toContain(`${Buffer.byteLength(saved)} bytes`);
	},
	60000,
);

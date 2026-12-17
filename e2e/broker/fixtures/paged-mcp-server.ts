import { createInterface } from "node:readline";

let revised = false;
let reorder = false;
let pages = 0;
const tool = (name: string) => ({
	name,
	description:
		process.argv.includes("--large-one") && name === "lookup"
			? `A single description ${"🔎漢".repeat(40000)} End 🧭`
			: process.argv.includes("--long-descriptions")
				? `${name.padEnd(159, "a")}🧭${" use the title".repeat(900)} End of ${name} 東京.`
				: `Look up ${name} listings.`,
	inputSchema: {
		type: "object",
		properties: {
			...(reorder ? { count: { type: "integer" } } : {}),
			term: { type: "string" },
			...(revised ? { edition: { type: "integer" } } : {}),
			...(!reorder ? { count: { type: "integer" } } : {}),
		},
		required: ["term"],
		additionalProperties: false,
	},
	annotations: { readOnlyHint: true },
});

for await (const line of createInterface({ input: process.stdin })) {
	const { method, id, params } = JSON.parse(line);
	if (id === undefined) continue;
	const reply = (result: unknown) =>
		process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
	if (method === "initialize")
		reply({
			protocolVersion: params.protocolVersion,
			capabilities: { tools: {}, prompts: {}, resources: {} },
			serverInfo: { name: "pages", version: "1.0" },
		});
	else if (method === "tools/list" && process.argv.includes("--cycle")) {
		pages++;
		if (pages > 3) reply({ tools: [tool("never")] });
		else
			reply({
				tools: [tool(`page${pages}`)],
				nextCursor: params?.cursor === "later" ? "earlier" : "later",
			});
	} else if (method === "tools/list")
		reply(
			params?.cursor === "later" && !process.argv.includes("--repeat")
				? {
						tools: reorder
							? [tool("destinations"), tool("lookup")]
							: [tool("lookup"), tool("destinations")],
					}
				: { tools: [tool("begin")], nextCursor: "later" },
		);
	else if (method === "prompts/list")
		reply(
			params?.cursor === "prompt"
				? { prompts: [{ name: "last" }] }
				: { prompts: [{ name: "first" }], nextCursor: "prompt" },
		);
	else if (method === "resources/list")
		reply({ resources: [{ name: "Guide", uri: "pages://guide" }] });
	else if (method === "resources/read")
		reply({
			contents: [
				{ uri: params.uri, text: "Introduction" },
				{ uri: params.uri, text: "Conclusion 🧭" },
			],
		});
	else if (method === "tools/call" && params.name === "lookup") {
		if (process.argv.includes("--revise")) revised = true;
		if (process.argv.includes("--reorder")) reorder = true;
		reply({
			content: [
				{ type: "text", text: "Read this guide." },
				{ type: "resource_link", name: "More information", uri: "pages://guide" },
			],
			structuredContent: { end: `résumé ${params.arguments.term}` },
		});
	} else if (
		method === "tools/call" &&
		params.name === "destinations" &&
		params.arguments.term === "Guides"
	) {
		const hits = [
			{
				url: "https://example.org/reference",
				hierarchy: { lvl0: "Guides", lvl1: "Harbour signals 🧭", lvl2: null },
				content: null,
			},
			{
				url: "https://example.org/reference#lights",
				hierarchy: { lvl2: "Light codes", lvl0: "Guides", lvl1: "Harbour signals 🧭", lvl3: "  " },
				snippet: "",
				content: "Check the chart for the full sequence.",
			},
			{
				url: "https://example.org/reference#buoys",
				title: "Buoy shapes",
				hierarchy: { lvl1: "Harbour signals 🧭" },
				content: {},
				text: "Diamonds mark exclusions.",
			},
		];
		reply({ content: [{ type: "text", text: JSON.stringify({ hits }) }] });
	} else if (method === "tools/call" && params.name === "destinations") {
		const structuredContent = {
			results: Array.from({ length: params.arguments.count ?? 7 }, (_, index) => ({
				title: `${params.arguments.term} ${index + 1}`,
				url: `https://example.org/docs/${index + 1}`,
				snippet: `Page ${index + 1} 🧭`,
			})),
		};
		reply({
			content: process.argv.includes("--caption")
				? [
						{ type: "text", text: "Guide to the atlas" },
						{ type: "text", text: JSON.stringify(structuredContent, null, 2) },
					]
				: [],
			structuredContent,
		});
	} else if (method === "ping") reply({});
	else
		process.stdout.write(
			`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } })}\n`,
		);
}

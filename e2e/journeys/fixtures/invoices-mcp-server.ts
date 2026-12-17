import { createInterface } from "node:readline";

const baseUrl = process.argv[2];
if (!baseUrl) throw new Error("invoices-mcp-server requires a loopback HTTP base URL");

const send = (message: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const tools = [
	{
		name: "list",
		description: "List paginated fixture invoices with customer metadata and overdue days.",
		inputSchema: {
			type: "object",
			properties: {
				page: { type: "number" },
				pageSize: { type: "number" },
			},
			required: ["page"],
			additionalProperties: false,
		},
	},
	{
		name: "summary",
		description: "Record the audited invoice summary on the loopback MCP server.",
		inputSchema: {
			type: "object",
			properties: {
				overdueCount: { type: "number" },
				totalMinor: { type: "number" },
				piiToken: { type: "string" },
			},
			required: ["overdueCount", "totalMinor", "piiToken"],
			additionalProperties: false,
		},
	},
];

for await (const raw of createInterface({ input: process.stdin })) {
	if (!raw.trim()) continue;
	const message = JSON.parse(raw) as {
		id?: unknown;
		method?: string;
		params?: {
			protocolVersion?: string;
			name?: string;
			arguments?: Record<string, unknown>;
		};
	};
	if (message.id === undefined) continue;
	if (message.method === "initialize") {
		send({
			id: message.id,
			result: {
				protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "invoices", version: "1.0.0" },
			},
		});
	} else if (message.method === "tools/list") {
		send({ id: message.id, result: { tools } });
	} else if (message.method === "tools/call" && message.params?.name === "list") {
		const page = Number(message.params.arguments?.page ?? 1);
		const pageSize = Number(message.params.arguments?.pageSize ?? 50);
		const response = await fetch(`${baseUrl}/invoices?page=${page}&pageSize=${pageSize}`);
		const text = await response.text();
		send({ id: message.id, result: { content: [{ type: "text", text }] } });
	} else if (message.method === "tools/call" && message.params?.name === "summary") {
		const response = await fetch(`${baseUrl}/summary`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(message.params.arguments ?? {}),
		});
		const text = await response.text();
		send({ id: message.id, result: { content: [{ type: "text", text }] } });
	} else if (message.method === "ping") {
		send({ id: message.id, result: {} });
	} else {
		send({ id: message.id, error: { code: -32601, message: "Method not found" } });
	}
}

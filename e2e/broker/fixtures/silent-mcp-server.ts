import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.argv[2];
if (!dir) throw new Error("silent-mcp-server needs a state directory");

const send = (message: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const tools = [
	{
		name: "status",
		description: "Reports calendar sync status.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	},
];

for await (const raw of createInterface({ input: process.stdin })) {
	if (!raw.trim()) continue;
	if (existsSync(join(dir, "silent"))) continue;
	const message = JSON.parse(raw) as {
		id?: unknown;
		method?: string;
		params?: { protocolVersion?: string };
	};
	if (message.id === undefined) continue;
	if (message.method === "initialize")
		send({
			id: message.id,
			result: {
				protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "calendar-mcp", version: "1.0.0" },
			},
		});
	else if (message.method === "tools/list") send({ id: message.id, result: { tools } });
	else if (message.method === "ping") send({ id: message.id, result: {} });
	else send({ id: message.id, error: { code: -32601, message: "Method not found" } });
}

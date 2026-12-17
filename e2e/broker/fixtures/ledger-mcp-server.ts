import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.argv[2];
if (!dir) throw new Error("ledger-mcp-server needs a state directory");

const send = (message: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const tools = [
	{
		name: "append",
		description: "Appends one line to the shared ledger file.",
		inputSchema: {
			type: "object",
			properties: { line: { type: "string" } },
			required: ["line"],
			additionalProperties: false,
		},
	},
];

const append = async (id: unknown, line: string) => {
	appendFileSync(join(dir, "started.log"), `${line}\n`);
	while (!existsSync(join(dir, "release"))) await Bun.sleep(25);
	appendFileSync(join(dir, "effects.log"), `${line}\n`);
	send({ id, result: { content: [{ type: "text", text: `appended ${line}` }] } });
};

writeFileSync(join(dir, `spawned-${process.pid}`), "");
for await (const raw of createInterface({ input: process.stdin })) {
	if (!raw.trim()) continue;
	const message = JSON.parse(raw) as {
		id?: unknown;
		method?: string;
		params?: { protocolVersion?: string; name?: string; arguments?: { line?: unknown } };
	};
	if (message.id === undefined) continue;
	if (message.method === "initialize")
		send({
			id: message.id,
			result: {
				protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "ledger", version: "1.0.0" },
			},
		});
	else if (message.method === "tools/list") send({ id: message.id, result: { tools } });
	else if (message.method === "tools/call" && message.params?.name === "append")
		void append(message.id, String(message.params.arguments?.line ?? ""));
	else if (message.method === "ping") send({ id: message.id, result: {} });
	else send({ id: message.id, error: { code: -32601, message: "Method not found" } });
}

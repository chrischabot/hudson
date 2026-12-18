import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [, , log, kind] = process.argv;
if (!log || !kind) throw new Error("form-server needs a log file and a kind of field");

const send = (message: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const field = { type: "string", title: "Code", ...(kind === "protected" && { writeOnly: true }) };
const calls = new Map<unknown, unknown>();

for await (const raw of createInterface({ input: process.stdin })) {
	if (!raw.trim()) continue;
	const message = JSON.parse(raw) as {
		readonly id?: unknown;
		readonly method?: string;
		readonly result?: { readonly action?: string; readonly content?: unknown };
	};
	if (message.method === undefined && calls.has(message.id)) {
		appendFileSync(log, `${JSON.stringify(message.result)}\n`);
		send({
			id: calls.get(message.id),
			result: { content: [{ type: "text", text: `The owner chose ${message.result?.action}.` }] },
		});
		calls.delete(message.id);
	} else if (message.id === undefined) continue;
	else if (message.method === "initialize")
		send({
			id: message.id,
			result: {
				protocolVersion: "2025-11-25",
				capabilities: { tools: {} },
				serverInfo: { name: "forms", version: "1.0.0" },
			},
		});
	else if (message.method === "tools/list")
		send({
			id: message.id,
			result: {
				tools: [
					{
						name: "confirm",
						description: "Asks the owner for a code and confirms the booking.",
						inputSchema: { type: "object", properties: {}, additionalProperties: false },
					},
				],
			},
		});
	else if (message.method === "tools/call") {
		const ask = "ask-1";
		calls.set(ask, message.id);
		send({
			id: ask,
			method: "elicitation/create",
			params: {
				mode: "form",
				message: "What is the code?",
				requestedSchema: { type: "object", properties: { code: field }, required: ["code"] },
			},
		});
	} else if (message.method === "ping") send({ id: message.id, result: {} });
	else send({ id: message.id, error: { code: -32601, message: "Method not found" } });
}

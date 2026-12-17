import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.argv[2];
if (!dir) throw new Error("elicit-mcp-server needs a state directory");

const send = (message: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const tools = [
	{
		name: "ship",
		description: "Ships a parcel after asking the owner which address to use.",
		inputSchema: {
			type: "object",
			properties: { parcel: { type: "string" } },
			required: ["parcel"],
			additionalProperties: false,
		},
	},
	{
		name: "export",
		description: "Exports the archive as a long-running task.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		execution: { taskSupport: "required" },
	},
];

const asks = new Map<
	string,
	(reply: { action?: string; content?: Record<string, unknown> }) => void
>();
const tasks = new Map<string, { polls: number; ttl: number }>();
let next = 0;

const ship = async (id: unknown, parcel: string) => {
	const askId = `ask-${++next}`;
	const reply = await new Promise<{ action?: string; content?: Record<string, unknown> }>(
		(resolve) => {
			asks.set(askId, resolve);
			send({
				id: askId,
				method: "elicitation/create",
				params: {
					mode: "form",
					message: `Which address should ${parcel} go to?`,
					requestedSchema: {
						type: "object",
						properties: { address: { type: "string" } },
						required: ["address"],
					},
				},
			});
		},
	);
	appendFileSync(join(dir, "answers.log"), `${JSON.stringify(reply)}\n`);
	const text =
		reply.action === "accept"
			? `shipped ${parcel} to ${String(reply.content?.address ?? "")}`
			: `not shipped: owner chose ${reply.action ?? "nothing"}`;
	send({ id, result: { content: [{ type: "text", text }] } });
};

const taskStatus = (taskId: string) => {
	const task = tasks.get(taskId);
	if (!task) return undefined;
	task.polls++;
	return {
		taskId,
		status: task.polls >= 3 ? "completed" : "working",
		createdAt: new Date(0).toISOString(),
		lastUpdatedAt: new Date().toISOString(),
		ttl: task.ttl,
		pollInterval: 50,
	};
};

for await (const raw of createInterface({ input: process.stdin })) {
	if (!raw.trim()) continue;
	const message = JSON.parse(raw) as {
		id?: unknown;
		method?: string;
		params?: {
			name?: string;
			taskId?: string;
			arguments?: { parcel?: unknown };
			task?: { ttl?: number };
		};
		result?: { action?: string; content?: Record<string, unknown> };
	};
	if (message.method === undefined && typeof message.id === "string" && asks.has(message.id)) {
		asks.get(message.id)?.(message.result ?? {});
		asks.delete(message.id);
		continue;
	}
	if (message.id === undefined) continue;
	if (message.method === "initialize")
		send({
			id: message.id,
			result: {
				protocolVersion: "2025-11-25",
				capabilities: {
					tools: {},
					prompts: {},
					completions: {},
					tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
				},
				serverInfo: { name: "parcels", version: "1.0.0" },
			},
		});
	else if (message.method === "tools/list") send({ id: message.id, result: { tools } });
	else if (message.method === "tools/call" && message.params?.name === "ship")
		void ship(message.id, String(message.params.arguments?.parcel ?? ""));
	else if (message.method === "tools/call" && message.params?.name === "export") {
		const taskId = `task-${++next}`;
		tasks.set(taskId, { polls: 0, ttl: message.params.task?.ttl ?? 60_000 });
		appendFileSync(join(dir, "tasks.log"), `created ${taskId}\n`);
		send({
			id: message.id,
			result: {
				task: {
					taskId,
					status: "working",
					createdAt: new Date().toISOString(),
					lastUpdatedAt: new Date().toISOString(),
					ttl: tasks.get(taskId)?.ttl,
					pollInterval: 50,
				},
			},
		});
	} else if (message.method === "tasks/get") {
		const status = taskStatus(String(message.params?.taskId ?? ""));
		if (status) {
			appendFileSync(join(dir, "tasks.log"), `polled ${status.taskId} ${status.status}\n`);
			send({ id: message.id, result: status });
		} else send({ id: message.id, error: { code: -32602, message: "Unknown task" } });
	} else if (message.method === "tasks/result")
		send({
			id: message.id,
			result: {
				content: [{ type: "text", text: `exported archive for ${String(message.params?.taskId)}` }],
				_meta: { "io.modelcontextprotocol/related-task": { taskId: message.params?.taskId } },
			},
		});
	else if (message.method === "prompts/list")
		send({
			id: message.id,
			result: {
				prompts: [
					{
						name: "label",
						description: "Drafts a shipping label for a parcel.",
						arguments: [{ name: "city", required: true }],
					},
				],
			},
		});
	else if (message.method === "prompts/get")
		send({
			id: message.id,
			result: {
				messages: [
					{
						role: "user",
						content: {
							type: "text",
							text: `Draft a label for ${String((message.params as { arguments?: { city?: string } })?.arguments?.city ?? "")}.`,
						},
					},
				],
			},
		});
	else if (message.method === "completion/complete") {
		const typed = String(
			(message.params as { argument?: { value?: string } })?.argument?.value ?? "",
		).toLowerCase();
		const values = ["Amsterdam", "Antwerp", "Berlin"].filter((city) =>
			city.toLowerCase().startsWith(typed),
		);
		send({ id: message.id, result: { completion: { values, hasMore: false } } });
	} else if (message.method === "ping") send({ id: message.id, result: {} });
	else send({ id: message.id, error: { code: -32601, message: "Method not found" } });
}

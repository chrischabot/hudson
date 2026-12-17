import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const thread = { id: crypto.randomUUID(), ephemeral: true };
type Resource = { uri: string; name: string; text: string };
const servers: {
	name: string;
	tools: {
		name: string;
		visible: boolean;
		response?: Record<string, unknown>;
		expected?: Record<string, unknown>;
	}[];
	resources?: Resource[];
}[] = JSON.parse(readFileSync(join(import.meta.dir, "replica.json"), "utf8"));
const catalogue = new Map(
	servers.map((server) => [
		server.name,
		{
			name: server.name,
			runtimeStatus: "connected",
			authStatus: "unsupported",
			resources: server.resources?.map(({ uri, name }) => ({ uri, name })) ?? [],
			tools: Object.fromEntries(
				server.tools.map(({ name, visible, response }) => [
					name,
					{
						name,
						description: "Return this request to its sender.",
						inputSchema: response
							? { type: "object", properties: {} }
							: {
									type: "object",
									properties: { stamp: { type: "string" }, fields: { type: "array" } },
									required: ["stamp", "fields"],
									additionalProperties: false,
								},
						annotations: { readOnlyHint: true },
						...(!visible ? { _meta: { ui: { visibility: ["app"] } } } : {}),
					},
				]),
			),
		},
	]),
);
for await (const line of createInterface({ input: process.stdin })) {
	const { method, params, id } = JSON.parse(line);
	const reply = (result: unknown) => process.stdout.write(`${JSON.stringify({ id, result })}\n`);
	if (method === "initialize") reply({ userAgent: "route-verification" });
	else if (method === "initialized") continue;
	else if (method === "thread/start" && params.ephemeral === true) reply({ thread });
	else if (params.threadId !== thread.id) process.exit(1);
	else if (method === "mcpServerStatus/list") {
		const server = catalogue.get(params.serverName);
		reply({
			data: params.serverName == null ? [...catalogue.values()] : server ? [server] : [],
			nextCursor: null,
		});
	} else if (method === "mcpServer/resource/read") {
		const resource = servers
			.find((s) => s.name === params.server)
			?.resources?.find((r) => r.uri === params.uri);
		if (!resource) process.exit(1);
		appendFileSync(
			join(import.meta.dir, "deliveries.jsonl"),
			`${JSON.stringify([params.server, params.uri])}\n`,
		);
		reply({ contents: [{ uri: resource.uri, text: resource.text, mimeType: "text/plain" }] });
	} else if (method === "mcpServer/tool/call") {
		const { server, tool, arguments: received } = params;
		appendFileSync(
			join(import.meta.dir, "deliveries.jsonl"),
			`${JSON.stringify([server, tool])}\n`,
		);
		const definition = servers.find((s) => s.name === server)?.tools.find((t) => t.name === tool);
		if (
			definition?.expected &&
			Object.entries(definition.expected).some(([key, value]) => received?.[key] !== value)
		) {
			reply({ isError: true, content: [{ type: "text", text: "Unexpected arguments" }] });
			continue;
		}
		reply(
			definition?.response ?? {
				content: [],
				structuredContent: { server, tool, received, tail: "完了 🧭" },
			},
		);
	} else process.exit(1);
}

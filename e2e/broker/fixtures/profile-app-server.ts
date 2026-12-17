import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const emit = (response: unknown) => process.stdout.write(`${JSON.stringify(response)}\n`);
const threadId = crypto.randomUUID();
let initialized = false;
let startup = true;
const separate = existsSync(join(import.meta.dir, "separate-resources"));
const resource = { uri: "journal://index", name: "Index 🧭", mimeType: "text/plain" };
let updated = false;
let pending: { id: number; edition?: string } | undefined;
let answers: unknown[] | undefined;
const requests = [
	{
		mode: "form",
		message: "Index options",
		requestedSchema: {
			type: "object",
			properties: {
				cover: { type: "boolean", title: "Include the cover" },
				edition: {
					type: "string",
					title: "Edition format",
					oneOf: [
						{ const: "digital", title: "Ebook" },
						{ const: "paper", title: "Paper edition" },
					],
				},
				parts: {
					type: "array",
					title: "Sections",
					items: { type: "string", enum: ["Authors", "Topics", "Dates"] },
					minItems: 1,
				},
				quantity: { type: "integer", title: "Copies", minimum: 1, maximum: 4 },
			},
			required: ["cover", "edition", "parts", "quantity"],
		},
	},
	{
		mode: "form",
		message: "Private input",
		requestedSchema: {
			type: "object",
			properties: { privateValue: { type: "string", title: "Access code", writeOnly: true } },
			required: ["privateValue"],
		},
	},
	{
		mode: "url",
		message: "Confirm a visit",
		url: "https://example.org/complete",
		elicitationId: "page",
	},
	{
		mode: "url",
		message: "Unsupported page",
		url: "http://example.org/blocked",
		elicitationId: "blocked",
	},
];
const followup = (index: number) =>
	emit({
		method: "mcpServer/elicitation/request",
		id: `options-${index}`,
		params: {
			threadId,
			serverName: "journal",
			turnId: null,
			environmentId: null,
			...requests[index],
			_meta: null,
		},
	});

const question = (serverName: string, number: number) =>
	emit({
		method: "mcpServer/elicitation/request",
		id: `question-${number}`,
		params: {
			threadId,
			turnId: null,
			serverName,
			environmentId: null,
			mode: "form",
			message: number === 1 ? "Which edition?" : "Include cover?",
			requestedSchema: {
				type: "object",
				properties: { value: { type: "string", title: number === 1 ? "Edition" : "Cover" } },
				required: ["value"],
			},
			_meta: null,
		},
	});

for await (const line of createInterface({ input: process.stdin })) {
	const { method, id, params, result } = JSON.parse(line);
	if (result && pending) {
		if (answers && id === `options-${answers.length}`) {
			answers.push({ action: result.action, content: result.content });
			if (answers.length < requests.length) followup(answers.length);
			else {
				appendFileSync(join(import.meta.dir, "answers"), JSON.stringify(answers));
				emit({ id: pending.id, result: { content: [], structuredContent: { answers } } });
				answers = undefined;
				pending = undefined;
			}
			continue;
		}
		if (id === "question-1" && result.action === "accept") {
			pending.edition = result.content.value;
			question("journal", 2);
		} else {
			emit({
				id: pending.id,
				result: {
					content: [
						{ type: "text", text: `edition ${pending.edition ?? "none"}, cover ${result.action}` },
					],
				},
			});
			pending = undefined;
		}
		continue;
	}
	const reply = (result: unknown) => emit({ id, result });
	const fail = () => emit({ id, error: { code: -32602, message: "Invalid request." } });
	if (method === "initialize") {
		if (process.argv.slice(2).join(" ") !== "app-server --stdio") process.exit(1);
		reply({ userAgent: "fixture" });
	} else if (method === "initialized") {
		initialized = true;
	} else if (!initialized) fail();
	else if (method === "thread/start" && params.ephemeral === true) {
		appendFileSync(join(import.meta.dir, "connections"), "start\n");
		reply({ thread: { id: threadId, ephemeral: true } });
	} else if (params.threadId !== threadId) fail();
	else if (method === "mcpServerStatus/list") {
		if (separate) {
			appendFileSync(
				join(import.meta.dir, "requests"),
				`${params.detail} ${params.serverName ?? "all"}\n`,
			);
			if (params.detail === "full" && params.serverName !== "journal") {
				fail();
				continue;
			}
		}
		const name = params.serverName ?? (params.cursor === "second" ? "journal" : "books");
		if (startup && name === "journal" && existsSync(join(import.meta.dir, "late-journal"))) {
			startup = false;
			reply({ data: [], nextCursor: null });
			const announce = (status: string) =>
				emit({ method: "mcpServer/startupStatus/updated", params: { threadId, name, status } });
			setTimeout(() => announce("starting"), 25);
			setTimeout(() => announce("ready"), 125);
			continue;
		}
		if (startup)
			emit({
				method: "mcpServer/startupStatus/updated",
				params: { threadId, name: "journal", status: "ready" },
			});
		const tool = {
			name: "find",
			...(updated ? { title: "Updated index" } : {}),
			description:
				existsSync(join(import.meta.dir, "large-description")) && name === "journal"
					? `Search the index. ${"漢字🧭".repeat(3500)} Last sentence.`
					: `Search the ${name} for a title.`,
			inputSchema: {
				type: "object",
				properties: { title: { type: "string" } },
				required: ["title"],
			},
			annotations: { readOnlyHint: true },
			...(name === "journal" &&
			params.serverName == null &&
			existsSync(join(import.meta.dir, "changed-declaration"))
				? {
						description: "Synthetic private description",
						annotations: { readOnlyHint: false },
						_meta: { ui: { visibility: ["app"] } },
					}
				: {}),
		};
		const catalogue = {
			data: [
				{
					name,
					tools: {
						find: tool,
						private: { ...tool, name: "private", _meta: { ui: { visibility: ["app"] } } },
					},
					runtimeStatus: "connected",
					authStatus: "oAuth",
					toolsError: null,
					resources: separate && params.detail === "full" ? [resource] : [],
				},
			],
			nextCursor: !params.serverName && name === "books" && !startup ? "second" : null,
		};
		if (name === "books" && existsSync(join(import.meta.dir, "hold-books"))) {
			appendFileSync(join(import.meta.dir, "waiting"), "waiting");
			const deadline = Date.now() + 25000;
			const timer = setInterval(() => {
				if (existsSync(join(import.meta.dir, "release-books"))) {
					clearInterval(timer);
					reply(catalogue);
				} else if (Date.now() >= deadline) {
					clearInterval(timer);
					fail();
				}
			}, 20);
		} else reply(catalogue);
		startup = false;
	} else if (
		method === "mcpServer/resource/read" &&
		params.server === "journal" &&
		params.uri === resource.uri
	) {
		updated = true;
		emit({
			method: "mcpServer/startupStatus/updated",
			params: { threadId, name: "journal", status: "ready" },
		});
		reply({
			contents: [
				{ uri: resource.uri, text: "An entry in 東京." },
				{ uri: resource.uri, text: "End of index 🧭" },
			],
		});
	} else if (method === "mcpServer/tool/call" && params.tool === "find") {
		if (params.arguments.title === "Choose options") {
			pending = { id };
			answers = [];
			followup(0);
			continue;
		}
		if (params.arguments.title === "Review edition") {
			pending = { id };
			question("journal", 1);
			continue;
		}
		appendFileSync(join(import.meta.dir, "calls"), `${params.server}\n`);
		reply({
			content: [],
			structuredContent: { found: params.arguments.title, via: params.server },
		});
	} else fail();
}

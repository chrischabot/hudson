import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
if (!directory) throw new Error("Expected the provider double's directory");
const inbox = join(directory, "inbox.jsonl");
const sent = join(directory, "sent.jsonl");
const nextSend = join(directory, "next-send.json");
const releases: (() => void)[] = [];
let delivered = 0;
let watching = false;
let nextGuid = 1;
const write = (frame: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify(frame)}\n`);

const readLines = (path: string) =>
	existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Record<string, unknown>)
		: [];

const send = async (id: number, params: Record<string, unknown>) => {
	const guid = `sent-guid-${process.pid}-${nextGuid++}`;
	const row = { guid, ...params, is_from_me: true, created_at: new Date().toISOString() };
	appendFileSync(sent, `${JSON.stringify(row)}\n`);
	const [scripted] = readLines(nextSend);
	if (scripted?.text === params.text && scripted?.outcome === "uncertain") {
		rmSync(nextSend);
		write({
			jsonrpc: "2.0",
			id,
			error: {
				code: -32001,
				message: "Delivery uncertain",
				data: { retry_safe: false, disposition: "may_have_completed", operation: "send" },
			},
		});
		return;
	}
	if (scripted?.text === params.text) await new Promise<void>((resolve) => releases.push(resolve));
	write({ jsonrpc: "2.0", id, result: { ok: true, guid } });
};

setInterval(() => {
	if (!existsSync(nextSend)) for (const release of releases.splice(0)) release();
	if (!watching || !existsSync(inbox)) return;
	const lines = readFileSync(inbox, "utf8").split("\n").filter(Boolean);
	for (const line of lines.slice(delivered))
		write({ jsonrpc: "2.0", method: "message", params: { message: JSON.parse(line) } });
	delivered = lines.length;
}, 50);

let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
	buffered += new TextDecoder().decode(chunk);
	for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
		const request = JSON.parse(buffered.slice(0, newline)) as {
			id: number;
			method: string;
			params: Record<string, unknown>;
		};
		buffered = buffered.slice(newline + 1);
		if (request.method === "watch.subscribe") {
			watching = true;
			write({ jsonrpc: "2.0", id: request.id, result: { subscription: 1 } });
		} else if (request.method === "send") {
			void send(request.id, request.params);
		} else if (request.method === "messages.search") {
			appendFileSync(join(directory, "searches.txt"), "search\n");
			const messages = readLines(sent).filter((row) => row.text === request.params.query);
			write({ jsonrpc: "2.0", id: request.id, result: { messages } });
		} else if (request.method === "initialize") {
			write({ jsonrpc: "2.0", id: request.id, result: { protocol_version: 1 } });
		} else {
			write({
				jsonrpc: "2.0",
				id: request.id,
				error: { code: -32601, message: `unknown method ${request.method}` },
			});
		}
	}
}

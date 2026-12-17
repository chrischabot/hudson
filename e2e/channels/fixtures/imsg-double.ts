import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
if (!directory) throw new Error("Expected the provider double's directory");
const inbox = join(directory, "inbox.jsonl");
const sent = join(directory, "sent.jsonl");
let delivered = 0;
let watching = false;
let nextGuid = 1;
const write = (frame: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify(frame)}\n`);

setInterval(() => {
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
			const guid = `sent-guid-${nextGuid++}`;
			appendFileSync(sent, `${JSON.stringify({ guid, ...request.params })}\n`);
			write({ jsonrpc: "2.0", id: request.id, result: { guid } });
		} else {
			write({
				jsonrpc: "2.0",
				id: request.id,
				error: { code: -32601, message: `unknown method ${request.method}` },
			});
		}
	}
}

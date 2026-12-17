import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

import { holdForRestart, reattachCommand } from "./reattach.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as { call_id?: string; output?: string }[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

test("a command survives a runner SIGKILL, is reattached on reopen and runs exactly once", async () => {
	let marker = "";
	const { endpoint } = startResponses((request) => {
		const output = outputOf(request, "cmd-1");
		if (output === undefined)
			return [
				{
					name: "exec_command",
					id: "cmd-1",
					args: {
						cmd: `echo run >> "${marker}"; ${holdForRestart(marker)}; echo reattached-finish`,
						yield_time_ms: 30000,
					},
				},
			];
		return `Command said: ${output}`;
	});
	const host = await startHost(endpoint.url.origin);
	try {
		marker = join(host.home, "runs.log");
		const threadId = "thr_01J9MANT000000000000000101";
		await host.call("thread.create", { threadId, title: "Commands", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", { threadId, text: "Run the command." });
		await until(async () => (existsSync(marker) ? true : undefined));
		await reattachCommand(host, threadId, marker);
		const answer = await until(async () => {
			const page = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			const text = JSON.stringify(page);
			return text.includes("Command said:") ? text : undefined;
		}, 30000);
		expect(answer).toContain('"reconciliationReason":"reattached"');
		expect(answer).toContain("reattached-finish");
		expect(answer).toContain("Process exited with code 0");
		expect(readFileSync(marker, "utf8")).toBe("run\n");
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 60000);

test("spilled command output and an uploaded file stay readable from the thread after a daemon restart", async () => {
	const { endpoint } = startResponses((request) =>
		outputOf(request, "big-1") === undefined
			? [
					{
						name: "exec_command",
						id: "big-1",
						args: { cmd: "yes hudson-line | head -n 20000", yield_time_ms: 30000 },
					},
				]
			: "Printed.",
	);
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000102";
		await host.call("thread.create", { threadId, title: "Spill", inferenceProfileId: PROFILE });
		const upload = new TextEncoder().encode("attached notes ".repeat(4000));
		const hash = new Bun.CryptoHasher("sha256").update(upload).digest("hex");
		expect(
			await host.call("blob.put.begin", { hash, size: upload.byteLength, mime: "text/plain" }),
		).toMatchObject({ have: false, offset: 0 });
		const half = upload.byteLength >> 1;
		await host.call("blob.put.part", {
			hash,
			offset: 0,
			dataBase64Url: Buffer.from(upload.subarray(0, half)).toString("base64url"),
		});
		await host.crash();
		await host.restart();
		expect(
			await host.call("blob.put.begin", { hash, size: upload.byteLength, mime: "text/plain" }),
		).toMatchObject({ have: false, offset: half });
		await host.call("blob.put.part", {
			hash,
			offset: half,
			dataBase64Url: Buffer.from(upload.subarray(half)).toString("base64url"),
		});
		await host.call("blob.put.end", { hash });
		await host.call("thread.submit", {
			threadId,
			text: "Print a lot.",
			attachments: [{ hash, mediaType: "text/plain", name: "notes.txt", size: upload.byteLength }],
		});
		const page = await until(async () => {
			const entries = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			return JSON.stringify(entries).includes("Printed.") ? JSON.stringify(entries) : undefined;
		}, 30000);
		const cmdId = /"commandId":"(cmd_[A-Z0-9]+)"/u.exec(page)?.[1];
		expect(cmdId).toBeDefined();
		await host.crash();
		await host.restart();
		const output = await host.call("blob.get", { threadId, cmdId });
		const text = Buffer.from(String(output.dataBase64Url), "base64url").toString("utf8");
		expect(text).toBe("hudson-line\n".repeat(20000));
		const attached = await host.call("blob.get", { threadId, hash });
		expect(
			Buffer.from(String(attached.dataBase64Url), "base64url").equals(Buffer.from(upload)),
		).toBe(true);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

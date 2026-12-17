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

test("a runner killed during a nested Code Mode call resumes the script without repeating an effect", async () => {
	let effects = "";
	const { endpoint } = startResponses((request) => {
		const output = outputOf(request, "script-1");
		if (output === undefined)
			return [
				{
					name: "exec",
					id: "script-1",
					args: {
						source: [
							`const first = await tools.exec_command({ cmd: ${JSON.stringify(`echo first >> "${effects}"; ${holdForRestart(effects)}; echo first-finished`)}, yield_time_ms: 30000 });`,
							`const second = await tools.exec_command({ cmd: "echo second >> ${effects}", yield_time_ms: 30000 });`,
							"return [JSON.stringify(first), JSON.stringify(second)].join(' | ');",
						].join("\n"),
					},
				},
			];
		return `Script said: ${output}`;
	});
	const host = await startHost(endpoint.url.origin);
	try {
		effects = join(host.home, "effects.log");
		const threadId = "thr_01J9MANT000000000000000701";
		await host.call("thread.create", { threadId, title: "Scripts", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", { threadId, text: "Run the script." });
		await until(async () => (existsSync(effects) ? true : undefined));
		await reattachCommand(host, threadId, effects);
		const answer = await until(async () => {
			const page = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			const text = JSON.stringify(page);
			return text.includes("Script said:") ? text : undefined;
		}, 45000);
		expect(answer).toContain("Script said: ");
		expect(answer).toContain('"runId":"exec:script-1"');
		expect(answer).toContain('"reconciliationReason":"reattached"');
		const said = (
			JSON.parse(answer) as { entries: { kind: string; payload: { text?: string } }[] }
		).entries.find(
			(entry) => entry.kind === "assistant" && entry.payload.text?.startsWith("Script said:"),
		);
		expect(said?.payload.text).toContain("first-finished");
		expect(readFileSync(effects, "utf8")).toBe("first\nsecond\n");
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

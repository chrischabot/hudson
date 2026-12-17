import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../e2e/executive/driver/host.ts";
import { startResponses } from "../e2e/executive/fixtures/responses.ts";
import {
	array,
	asRow,
	CheckFailed,
	fail,
	type Row,
	receiptStatus,
	verificationEntries,
	verificationOwner,
} from "./verification-owner.ts";

export type ServerCheck = {
	name: string;
	server: string;
	policy: Row;
	timeouts: unknown;
	tools: readonly { name: string; visible: boolean }[];
};
type Sweep = {
	servers: readonly ServerCheck[];
	finished: () => boolean;
	check: (result: string) => "ok" | "tool_error";
	current: () => string;
} & (
	| { mode: "discovery"; command: string; next: () => Row }
	| { mode: "replica"; next: () => Row; expected: readonly [string, string][] }
);

async function replica(home: string, servers: readonly ServerCheck[]) {
	const command = join(home, "echo-profile");
	const input = servers.map(({ server, tools }) => ({
		name: server,
		tools: tools.map(({ name, visible }) => ({ name, visible })),
	}));
	await writeFile(join(home, "replica.json"), JSON.stringify(input), { mode: 0o600 });
	await writeFile(join(home, "deliveries.jsonl"), "", { mode: 0o600 });
	const script = await readFile(
		join(import.meta.dir, "../e2e/broker/fixtures/route-profile.ts"),
		"utf8",
	);
	await writeFile(command, `#!${process.execPath}\n${script}`, { mode: 0o700 });
	return command;
}

export async function sweep(options: Sweep) {
	let steps = 0;
	const outcomes: ("ok" | "tool_error")[] = [];
	let done = Promise.withResolvers<void>();
	let error: CheckFailed | undefined;
	const { endpoint } = startResponses(
		(request) => {
			if (!Array.isArray(request.tools)) return JSON.stringify({ title: "Profile verification" });
			try {
				if (steps) {
					const output = array(request.input).findLast(
						(item) => item.call_id === `probe_${steps}` && item.output !== undefined,
					)?.output;
					if (typeof output !== "string") fail("Missing output.");
					outcomes.push(options.check(output));
				}
				if (!options.finished() && steps < 24) {
					const args = options.next();
					steps++;
					return [
						{
							name: options.mode === "discovery" ? "tool_search" : "call_tool",
							id: `probe_${steps}`,
							args,
						},
					];
				}
			} catch (cause) {
				error =
					cause instanceof CheckFailed
						? cause
						: new CheckFailed(`Invalid ${options.mode} result for ${options.current()}.`);
			}
			done.resolve();
			return "Complete.";
		},
		["gpt-5.2-pro", "gpt-5.2-codex", "gpt-5-mini"],
	);
	try {
		const host = await startHost(endpoint.url.origin);
		try {
			const { call } = await verificationOwner(host.home);
			const command =
				options.mode === "discovery" ? options.command : await replica(host.home, options.servers);
			for (const { name, server, policy, timeouts } of options.servers) {
				await call("capability.server.save", {
					name,
					entry: {
						transport: { type: "codex", server, command },
						tools: policy,
						timeouts,
					},
					gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
				});
			}
			const { items } = await call("capability.list", { type: "mcp_server" });
			if (array(items).filter((item) => item.availableHere).length !== options.servers.length)
				fail(`One or more ${options.mode} connections are unavailable.`);
			while (!options.finished()) {
				steps = 0;
				outcomes.length = 0;
				done = Promise.withResolvers<void>();
				const { threadId } = await host.call("thread.create", {
					kind: "direct",
					title: "MCP verification",
					inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				});
				await host.call("thread.submit", { threadId, text: "Verify this tool catalogue." });
				const timer = setTimeout(() => {
					error = new CheckFailed(`No ${options.mode} response for ${options.current()}.`);
					done.resolve();
				}, 90000);
				try {
					await done.promise;
				} finally {
					clearTimeout(timer);
				}
				if (error) throw error;
				const events = await until(async () => {
					const entries = await verificationEntries(host.call, threadId);
					const end = entries.find((entry) => asRow(entry.payload).kind === "run_end");
					if (!end) return;
					if (asRow(end.payload).outcome !== "done")
						fail("The catalogue verification turn did not finish.");
					return entries;
				});
				const results = events
					.filter((entry) => entry.kind === "tool_result")
					.map((entry) => asRow(entry.payload));
				if (results.length !== steps || outcomes.length !== steps)
					fail("Incomplete catalogue receipts.");
				for (const [index, expected] of outcomes.entries()) {
					const result = results[index];
					if (
						!result ||
						result.callId !== `probe_${index + 1}` ||
						result.toolName !== (options.mode === "discovery" ? "tool_search" : "call_tool") ||
						receiptStatus(result) !== expected
					)
						fail(`Unexpected ${options.mode} receipt at step ${index + 1}.`);
				}
				if (steps === 0) fail("Incomplete catalogue sweep.");
			}
			if (options.mode === "replica") {
				const deliveries = await readFile(join(host.home, "deliveries.jsonl"), "utf8");
				if (deliveries !== options.expected.map((pair) => `${JSON.stringify(pair)}\n`).join(""))
					fail("The isolated peer received duplicate, reordered, missing or forbidden calls.");
			}
		} finally {
			await host.stop();
		}
	} finally {
		endpoint.stop(true);
	}
}

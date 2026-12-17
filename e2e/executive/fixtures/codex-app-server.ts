#!/usr/bin/env bun
import { readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import * as Schema from "effect/Schema";

const home = process.env.CODEX_HOME;
if (!home || process.argv[2] !== "app-server")
	throw new Error("Expected private app-server profile");
const config = Schema.decodeUnknownSync(
	Schema.Struct({
		model_providers: Schema.Struct({
			openai_token_sharing: Schema.Struct({
				base_url: Schema.String,
				auth: Schema.Struct({ command: Schema.String, args: Schema.Array(Schema.String) }),
			}),
		}),
	}),
)(Bun.TOML.parse(await readFile(join(home, "config.toml"), "utf8"))).model_providers
	.openai_token_sharing;
if (new URL(config.base_url).hostname !== "127.0.0.1")
	throw new Error("Expected loopback inference");
const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
	const { method, id, params } = JSON.parse(line);
	if (method === "initialize") send({ id, result: { serverInfo: { name: "fixture" } } });
	if (method === "thread/start" || method === "thread/resume")
		send({ id, result: { thread: { id: "fixture-thread" } } });
	if (method === "turn/start") {
		const policy = params.sandboxPolicy;
		const workspace = await realpath(process.cwd());
		const configPath = await realpath(join(home, "config.toml"));
		const journal = await realpath(join(dirname(workspace), "thread.sqlite"));
		if (
			policy.type !== "workspaceWrite" ||
			!policy.excludeSlashTmp ||
			!policy.excludeTmpdirEnvVar ||
			policy.writableRoots.length !== 1 ||
			(await realpath(policy.writableRoots[0])) !== workspace ||
			![journal, configPath].every((path) => relative(workspace, path).startsWith(`..${sep}`))
		)
			throw new Error("Unsafe external turn sandbox.");
		await writeFile(join(workspace, "external-result.txt"), "Verified external workspace.");
		const helper = Bun.spawn([config.auth.command, ...config.auth.args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const token = (await new Response(helper.stdout).text()).trim();
		if ((await helper.exited) !== 0) throw new Error("Grant refused");
		const response = await fetch(`${config.base_url}/responses`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			body: JSON.stringify({ model: "fixture-external", input: "Verify external delivery" }),
		});
		if (!response.ok) throw new Error("Subscription refused");
		const answer = await response.text();
		send({ id, result: { turn: { id: "turn" } } });
		send({ method: "item/agentMessage/delta", params: { delta: answer } });
		send({ method: "turn/completed", params: { turn: { status: "completed" } } });
	}
}

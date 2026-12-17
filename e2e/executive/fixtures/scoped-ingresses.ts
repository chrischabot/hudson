import { readdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { connectSandboxProxy } from "@hudson/runner/sandbox-proxy";
import { workspaceTransport } from "@hudson/runner/workspace-ingress";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { startHost } from "../driver/host.ts";

export function openWorkspaceIngresses(
	host: Awaited<ReturnType<typeof startHost>>,
	thread: string,
) {
	return Effect.gen(function* () {
		const endpoint = Schema.decodeUnknownSync(
			Schema.Struct({
				mcpUrl: Schema.String,
				mcpToken: Schema.String,
				helperUrl: Schema.String,
				helperToken: Schema.String,
				sandboxPort: Schema.Int,
				sandboxToken: Schema.String,
			}),
		)(yield* Effect.promise(() => host.brokerTicket(thread, true)));
		const workspace = join(host.home, "threads", thread, "workspace");
		const patch = (path: string) => ({
			input: `*** Begin Patch\n*** Add File: ${path}\n+receipt\n*** End Patch`,
		});
		const call = async (method: string, params: unknown) => {
			const response = await fetch(endpoint.mcpUrl, {
				method: "POST",
				headers: {
					authorization: `Bearer ${endpoint.mcpToken}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			});
			return response.json();
		};
		const socket = connect(endpoint.sandboxPort, "127.0.0.1");
		const proxy = yield* connectSandboxProxy({
			transport: workspaceTransport(socket),
			authToken: endpoint.sandboxToken,
		});
		const write = (path: string) =>
			Effect.runPromise(
				proxy.writeFile({ path, truncate: true }, new TextEncoder().encode("receipt")),
			);
		const helper = async (path: string) => {
			const proc = Bun.spawn(
				[
					process.execPath,
					new URL("../../../packages/runner/src/workspace-helper.ts", import.meta.url).pathname,
				],
				{
					env: {},
					stdin: new Blob([
						JSON.stringify({
							url: endpoint.helperUrl,
							token: endpoint.helperToken,
							name: "apply_patch",
							args: patch(path),
						}),
					]),
					stdout: "pipe",
					stderr: "ignore",
				},
			);
			const text = await new Response(proc.stdout).text();
			if ((await proc.exited) !== 0) throw new Error("Helper refused.");
			return JSON.parse(text);
		};
		const stage = "after:workspace-nested-call";
		yield* Effect.promise(async () => {
			await writeFile(join(workspace, "sandbox-allowed"), "");
			await writeFile(join(workspace, "sandbox-denied"), "");
			await host.pauseAt(stage);
		});
		const worker = call("tools/call", {
			name: "mcp__hudson__exec",
			arguments: {
				source:
					"await tools.apply_patch(" +
					JSON.stringify(patch("worker-allowed")) +
					");await tools.apply_patch(" +
					JSON.stringify(patch("worker-denied")) +
					");",
			},
		}).catch(() => undefined);
		return {
			inside: Promise.race([
				host.paused(stage),
				worker.then((receipt) => {
					throw new Error(
						`Code Mode ended before its first workspace call: ${JSON.stringify(receipt)}`,
					);
				}),
			]),
			resume: () => host.resume(stage),
			worker,
			discover: () => call("tools/list", {}),
			mcp: (path: string) =>
				call("tools/call", { name: "mcp__hudson__apply_patch", arguments: patch(path) }),
			write,
			helper,
			files: async () => {
				const files = [];
				for (const name of await readdir(workspace))
					if ((await readFile(join(workspace, name), "utf8")).trim() === "receipt")
						files.push(name);
				return files.sort();
			},
		};
	});
}

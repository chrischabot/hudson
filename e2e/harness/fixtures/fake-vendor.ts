#!/usr/bin/env bun
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { doTeamWork, isTeamWork } from "./team-work.ts";

interface GateEntry {
	readonly deferred: Deferred.Deferred<void>;
	readonly parkedAtMs: number;
}

interface GateRegistry {
	readonly isWaiting: (name: string) => boolean;
	readonly listWaiting: () => readonly string[];
	readonly park: (
		name: string,
		signal?: AbortSignal,
	) => Promise<"released" | "conflict" | "aborted">;
	readonly release: (name: string) => boolean;
	readonly clear: (name?: string) => void;
}

function createVendorGateRegistry(): GateRegistry {
	const gates = new Map<string, GateEntry>();

	return {
		isWaiting: (name) => gates.has(name),
		listWaiting: () => Array.from(gates.keys()).sort(),
		park: async (name, signal) => {
			if (gates.has(name)) {
				return "conflict";
			}
			const deferred = Effect.runSync(Deferred.make<void>());
			const entry: GateEntry = { deferred, parkedAtMs: Date.now() };
			gates.set(name, entry);
			let aborted = false;
			const onAbort = () => {
				aborted = true;
				if (gates.get(name) === entry) {
					gates.delete(name);
				}
				Effect.runSync(Deferred.succeed(deferred, undefined));
			};
			if (signal) {
				if (signal.aborted) {
					onAbort();
					return "aborted";
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
			try {
				await Effect.runPromise(Deferred.await(deferred));
				return aborted ? "aborted" : "released";
			} finally {
				signal?.removeEventListener("abort", onAbort);
				if (gates.get(name) === entry) {
					gates.delete(name);
				}
			}
		},
		release: (name) => {
			const entry = gates.get(name);
			if (!entry) return false;
			gates.delete(name);
			Effect.runSync(Deferred.succeed(entry.deferred, undefined));
			return true;
		},
		clear: (name) => {
			if (name !== undefined) {
				const entry = gates.get(name);
				if (entry) {
					gates.delete(name);
					Effect.runSync(Deferred.succeed(entry.deferred, undefined));
				}
				return;
			}
			for (const [key, entry] of gates.entries()) {
				gates.delete(key);
				Effect.runSync(Deferred.succeed(entry.deferred, undefined));
			}
		},
	};
}

interface GateServerHandle {
	readonly origin: string;
	readonly port: number;
	readonly gates: GateRegistry;
	readonly handleRequest: (req: Request) => Promise<Response> | Response;
	readonly close: () => void;
}

async function startVendorGateServer(options?: {
	readonly hostname?: string;
	readonly port?: number;
	readonly gates?: GateRegistry;
}): Promise<GateServerHandle> {
	const gates = options?.gates ?? createVendorGateRegistry();

	const handleRequest = async (req: Request): Promise<Response> => {
		const url = new URL(req.url);
		if (url.pathname === "/test/gates" && req.method === "GET") {
			return Response.json({ waiting: gates.listWaiting() }, { status: 200 });
		}
		if (!url.pathname.startsWith("/test/gates/")) {
			return new Response("Not Found", { status: 404 });
		}
		const rawName = url.pathname.slice("/test/gates/".length);
		const name = decodeURIComponent(rawName);
		if (!name || name.includes("/")) {
			return Response.json({ error: "invalid gate name" }, { status: 400 });
		}
		if (req.method === "GET") {
			return Response.json({ name, waiting: gates.isWaiting(name) }, { status: 200 });
		}
		if (req.method === "PUT") {
			const outcome = await gates.park(name, req.signal);
			if (outcome === "conflict") {
				return Response.json({ name, waiting: true, error: "already waiting" }, { status: 409 });
			}
			if (outcome === "aborted") {
				return new Response(null, { status: 499 });
			}
			return new Response(null, { status: 204 });
		}
		if (req.method === "POST") {
			const released = gates.release(name);
			if (!released) {
				return Response.json({ name, waiting: false, error: "no waiter parked" }, { status: 409 });
			}
			return new Response(null, { status: 204 });
		}
		if (req.method === "DELETE") {
			gates.clear(name);
			return new Response(null, { status: 204 });
		}
		return new Response("Method Not Allowed", { status: 405 });
	};

	const server = Bun.serve({
		hostname: options?.hostname ?? "127.0.0.1",
		port: options?.port ?? 0,
		fetch: handleRequest,
	});

	return {
		origin: server.url.origin,
		port: server.port ?? 0,
		gates,
		handleRequest,
		close: () => {
			gates.clear();
			server.stop(true);
		},
	};
}

async function runCliFixture(): Promise<void> {
	const [harness = "", ...args] = process.argv.slice(2);
	if (harness === "gates") {
		const portArg = Number(process.env.HH_GATE_PORT ?? 0);
		const gateServer = await startVendorGateServer({
			port: Number.isFinite(portArg) ? portArg : 0,
		});
		process.stdout.write(
			`${JSON.stringify({ origin: gateServer.origin, port: gateServer.port })}\n`,
		);
		await new Promise<void>((resolve) => {
			for (const sig of ["SIGTERM", "SIGINT"] as const) {
				process.on(sig, () => {
					gateServer.close();
					resolve();
				});
			}
		});
		process.exit(0);
	}

	const state = process.env.HH_FAKE_STATE ?? "";
	if (!state || !["codex", "claude", "antigravity"].includes(harness))
		throw new Error("Expected a fixture vendor and state directory");

	const log = (event: Record<string, unknown>) =>
		appendFileSync(join(state, "vendor.jsonl"), `${JSON.stringify({ harness, ...event })}\n`);
	const out = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
	const forbidden = [
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
	].find((key) => process.env[key]);
	if (forbidden) throw new Error(`Ambient ${forbidden} reached the vendor`);

	const stubborn = existsSync(join(state, "stubborn")) && args.includes("--stdio");
	if (stubborn)
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
			process.on(signal, () => log({ event: "ignored", signal, pid: process.pid }));

	let bridge: { url: string; authorization: string } | undefined;

	const plain = (blocks: unknown): string =>
		typeof blocks === "string"
			? blocks
			: Array.isArray(blocks)
				? blocks
						.map((block: { text?: unknown }) => (typeof block?.text === "string" ? block.text : ""))
						.join("\n")
				: "";

	const callBridge = async (name: string, callArgs: Record<string, unknown>) => {
		if (!bridge) throw new Error("Hudson MCP bridge was not configured");
		const response = await fetch(bridge.url, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: bridge.authorization },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: callArgs },
			}),
		});
		const body = (await response.json()) as {
			result?: { isError?: boolean; content?: { text?: string }[] };
			error?: { message?: string };
		};
		const text = body.error?.message ?? plain(body.result?.content);
		return { text, refused: body.error !== undefined || body.result?.isError === true };
	};

	const behave = async (text: string, session: string) => {
		log({ event: "prompt", session, text, pid: process.pid });
		if (isTeamWork(text))
			return doTeamWork(text, state, async (name, callArgs) => {
				const reply = await callBridge(name, callArgs);
				log({ event: "tool", session, name, ok: !reply.refused, detail: reply.text });
				return reply;
			});
		const ask = text.trim().split("\n").at(-1) ?? "";
		const gateMatch = /\[gate:([A-Za-z0-9_.-]+)\]/u.exec(ask);
		if (gateMatch?.[1]) {
			const gateUrl = process.env.HH_FAKE_GATE_URL;
			if (!gateUrl) {
				throw new Error("HH_FAKE_GATE_URL must be set when using [gate:<name>]");
			}
			const gateName = gateMatch[1];
			log({ event: "gate_wait", session, gate: gateName, pid: process.pid });
			const res = await fetch(`${gateUrl}/test/gates/${encodeURIComponent(gateName)}`, {
				method: "PUT",
			});
			log({ event: "gate_released", session, gate: gateName, status: res.status });
		}
		if (ask.includes("[hang]")) {
			writeFileSync(join(state, `hang-${harness}.pid`), `${process.pid}`);
			await new Promise(() => undefined);
		}
		let tool = "";
		if (ask.includes("[render]")) {
			const { refused, text: detail } = await callBridge("html_render", {
				title: `${harness} card`,
				html: `<p>${harness} rendered</p>`,
			});
			tool = refused ? ` bridge refused: ${detail}` : " bridge rendered";
			log({ event: "tool", session, ok: !refused, detail: refused ? detail : null });
		}
		return `${harness} answered${tool}.`;
	};

	const version = {
		codex: "codex-cli 0.140.0",
		claude: "2.3.0 (Claude Code)",
		antigravity: "agy 1.6.0",
	}[harness];
	if (args[0] === "--version") {
		console.log(version);
		process.exit(0);
	}

	if (harness === "codex" && args[0] === "login" && args[1] === "status") {
		const away = existsSync(join(state, "signed-out-codex"));
		console.log(away ? "Not logged in" : "Logged in using ChatGPT");
		process.exit(away ? 1 : 0);
	}
	if (harness === "codex" && args[0] === "login" && args[1] === "--device-auth") {
		console.log("Open https://auth.fixture.test/codex/device and enter ABCD-12345");
		await Bun.sleep(300);
		rmSync(join(state, "signed-out-codex"), { force: true });
		process.exit(0);
	}
	if (harness === "claude" && args[0] === "auth" && args[1] === "status") {
		const named = process.env.CLAUDE_CONFIG_DIR?.split("/").at(-1) ?? "owner";
		console.log(
			JSON.stringify(
				existsSync(join(state, `signed-out-${named}`))
					? { loggedIn: false }
					: {
							loggedIn: true,
							authMethod: "claude.ai",
							email: existsSync(join(state, `swapped-${named}`))
								? "someone-else@fixture.test"
								: `${named}@fixture.test`,
						},
			),
		);
		process.exit(0);
	}
	if (harness === "antigravity" && args[0] === "acp" && args[1] === "--login") {
		console.log("Visit https://accounts.fixture.test/o/oauth2/auth?client=agy and paste the code:");
		for await (const line of createInterface({ input: process.stdin })) {
			log({ event: "login", code: line.trim() });
			process.exit(line.trim() === "fixture-code" ? 0 : 1);
		}
		process.exit(1);
	}

	const where = {
		cwd: process.cwd(),
		profile:
			process.env.CLAUDE_CONFIG_DIR ?? process.env.GEMINI_HOME ?? process.env.CODEX_HOME ?? null,
	};
	const lines = createInterface({ input: process.stdin });

	if (harness === "codex" && args[0] === "app-server") {
		const token = process.env.HUDSON_MCP_BRIDGE_TOKEN ?? "";
		log({ event: "spawn", pid: process.pid });
		let thread = "";
		for await (const line of lines) {
			const { method, id, params } = JSON.parse(line);
			if (method === "initialize") out({ id, result: { userAgent: "fixture" } });
			if (method === "account/read") out({ id, result: { account: { type: "chatgpt" } } });
			if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
				const server = params.config?.["mcp_servers.hudson"];
				if (server?.url) bridge = { url: server.url, authorization: `Bearer ${token}` };
				thread = method === "thread/resume" ? params.threadId : `codex-${crypto.randomUUID()}`;
				log({ event: method, session: thread });
				out({ id, result: { thread: { id: thread } } });
			}
			if (method === "turn/interrupt") out({ id, result: {} });
			if (method === "thread/inject_items") {
				log({ event: "inject", session: params.threadId, text: plain(params.items?.[0]?.content) });
				out({ id, result: {} });
			}
			if (
				id !== undefined &&
				![
					"initialize",
					"account/read",
					"thread/start",
					"thread/resume",
					"thread/fork",
					"turn/interrupt",
					"thread/inject_items",
					"turn/start",
				].includes(method)
			)
				out({ id, error: { code: -32601, message: `Unsupported ${method}` } });
			if (method === "turn/start") {
				const text = plain(params.input);
				out({ id, result: { turn: { id: "turn-1" } } });
				out({ method: "turn/started", params: { turn: { id: "turn-1" } } });
				void behave(text, thread).then((answer) => {
					out({ method: "item/agentMessage/delta", params: { delta: answer } });
					out({
						method: "thread/tokenUsage/updated",
						params: { tokenUsage: { last: { inputTokens: 120, outputTokens: 30 } } },
					});
					out({ method: "turn/completed", params: { turn: { status: "completed" } } });
				});
			}
		}
		process.exit(0);
	}

	if (harness === "claude" && args.includes("stream-json")) {
		if (process.env.CLAUDE_CODE_ENTRYPOINT !== "hudson") throw new Error("Unexpected entrypoint");
		const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : undefined;
		const session = resume ?? `claude-${crypto.randomUUID()}`;
		log({ event: "spawn", pid: process.pid, resume: resume ?? null, session, ...where, args });
		out({ type: "system", subtype: "init", session_id: session, claude_code_version: "2.3.0" });
		for await (const line of lines) {
			const frame = JSON.parse(line);
			if (frame.type === "control_request") {
				const servers = frame.request?.servers;
				if (frame.request?.subtype === "mcp_set_servers" && servers?.hudson?.url)
					bridge = {
						url: servers.hudson.url,
						authorization: servers.hudson.headers?.Authorization ?? "",
					};
				out({
					type: "control_response",
					response: { subtype: "success", request_id: frame.request_id, response: {} },
				});
			}
			if (frame.type === "user") {
				const text = plain(frame.message?.content);
				if (typeof frame.uuid === "string") out({ type: "user", uuid: frame.uuid });
				if (text.includes("[showcase]")) {
					log({ event: "prompt", session, text, pid: process.pid });
					const editId = `toolu_edit_${crypto.randomUUID().slice(0, 8)}`;
					const htmlId = `toolu_html_${crypto.randomUUID().slice(0, 8)}`;
					const htmlCard =
						'<section id="isolated-card"><h3>Isolated Harness Card</h3><p data-card-status="ok">Rendered inside sandbox</p></section>';
					out({
						type: "assistant",
						message: {
							model: "claude-sonnet-fixture",
							content: [
								{
									type: "tool_use",
									id: editId,
									name: "Edit",
									input: {
										file_path: "src/greeting.ts",
										old_string: "return 'hi';",
										new_string: "return 'hello world';",
									},
								},
							],
						},
					});
					out({
						type: "tool_result",
						tool_use_id: editId,
						tool_name: "Edit",
						is_error: false,
						content: "Updated src/greeting.ts",
					});
					out({
						type: "assistant",
						message: {
							model: "claude-sonnet-fixture",
							content: [
								{
									type: "tool_use",
									id: htmlId,
									name: "mcp__hudson__html_render",
									input: {
										title: "Isolated Harness Card",
										html: htmlCard,
										height: 220,
									},
								},
							],
						},
					});
					out({
						type: "tool_result",
						tool_use_id: htmlId,
						tool_name: "mcp__hudson__html_render",
						is_error: false,
						content: "Rendered Isolated Harness Card",
					});
					const uiId = `toolu_ui_${crypto.randomUUID().slice(0, 8)}`;
					out({
						type: "assistant",
						message: {
							model: "claude-sonnet-fixture",
							content: [
								{
									type: "tool_use",
									id: uiId,
									name: "mcp__hudson__ui_render",
									input: {
										title: "Harness Status",
										summary: "Every harness is ready",
										spec: JSON.stringify({
											root: "status",
											elements: {
												status: {
													type: "Card",
													props: { title: "Harness status" },
													children: ["ready"],
												},
												ready: {
													type: "Metric",
													props: { label: "Harnesses ready", value: "3" },
												},
											},
										}),
									},
								},
							],
						},
					});
					out({
						type: "tool_result",
						tool_use_id: uiId,
						tool_name: "mcp__hudson__ui_render",
						is_error: false,
						content: "Rendered Harness Status",
					});
					const markdown = [
						"## Harness Report",
						"",
						"| Harness | Status |",
						"| --- | --- |",
						"| claude | ready |",
						"| codex | ready |",
						"",
						"```ts",
						"export const greeting = () => 'hello world';",
						"```",
					].join("\n");
					out({
						type: "stream_event",
						event: { type: "content_block_delta", delta: { type: "text_delta", text: markdown } },
					});
					out({
						type: "result",
						subtype: "success",
						is_error: false,
						result: markdown,
						session_id: session,
						usage: { input_tokens: 180, output_tokens: 65 },
					});
					continue;
				}
				void behave(text, session).then((answer) => {
					out({
						type: "stream_event",
						event: { type: "content_block_delta", delta: { type: "text_delta", text: answer } },
					});
					out({
						type: "result",
						subtype: "success",
						is_error: false,
						result: answer,
						session_id: session,
						usage: { input_tokens: 140, output_tokens: 40 },
					});
				});
			}
		}
		process.exit(0);
	}

	if (harness === "antigravity" && args[0] === "acp" && args.includes("--stdio")) {
		log({ event: "spawn", pid: process.pid, ...where });
		for await (const line of lines) {
			const { method, id, params } = JSON.parse(line);
			const reply = (result: unknown) => out({ jsonrpc: "2.0", id, result });
			if (method === "initialize") {
				if (params.clientInfo?.name !== "hudson") throw new Error("Unexpected ACP client");
				reply({
					protocolVersion: 1,
					agentInfo: { name: "agy", version: "1.6.0" },
					authMethods: [],
				});
			}
			if (method === "session/new" || method === "session/resume") {
				const server = params.mcpServers?.find((item: { name: string }) => item.name === "hudson");
				if (server)
					bridge = {
						url: server.url,
						authorization:
							server.headers.find((header: { name: string }) => header.name === "Authorization")
								?.value ?? "",
					};
				const session =
					method === "session/resume" ? params.sessionId : `agy-${crypto.randomUUID()}`;
				log({ event: method, session });
				reply({ sessionId: session });
			}
			if (method === "session/set_model") {
				log({ event: method, session: params.sessionId, model: params.modelId });
				reply({});
			}
			if (method === "session/cancel") {
				log({ event: method, session: params.sessionId });
				if (id !== undefined) reply({});
			}
			if (method === "session/prompt") {
				const text = plain(params.prompt);
				void behave(text, params.sessionId).then((answer) => {
					out({
						jsonrpc: "2.0",
						method: "session/update",
						params: {
							sessionId: params.sessionId,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: { type: "text", text: answer },
							},
						},
					});
					reply({ stopReason: "end_turn", usage: { inputTokens: 160, outputTokens: 50 } });
				});
			}
		}
		while (stubborn) await Bun.sleep(1_000);
		process.exit(0);
	}

	throw new Error(`Unexpected fixture invocation: ${harness} ${args.join(" ")}`);
}

if (import.meta.main) {
	void runCliFixture();
}

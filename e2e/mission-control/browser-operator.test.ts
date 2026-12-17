import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { connectBrokerUnix } from "@hudson/broker/transport";
import { bpMethodNames, nativeBrowserTools } from "@hudson/protocol/bp";
import {
	BROWSER_OPERATOR_METHODS,
	BROWSER_OPERATOR_PAGE_TOOLS,
} from "@hudson/protocol/browser-operator";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { until } from "../executive/driver/host.ts";
import { requireHudsonBrowse } from "../executive/fixtures/hudson-browse.ts";
import { PRO_MODEL, type Sent, startEngine } from "./engine.ts";

const PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><title>Move</title>
<style>.phone{display:none}@media(max-width:600px){.phone{display:block}.desk{display:none}}</style>
<h1>Finish day</h1><p class="desk">Thursday</p><p class="phone">Friday</p>`;

test("MC26 checking a page is handed to Vision with nothing but the browser, and the answer comes back as what it saw", async () => {
	requireHudsonBrowse();
	await using clean = new AsyncDisposableStack();
	using site = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }),
	});
	const outputs = (request: Sent) =>
		new Map(
			(request.input as { call_id?: string; output?: unknown }[]).flatMap((item) =>
				item.call_id && item.output !== undefined
					? [[item.call_id, JSON.stringify(item.output)] as const]
					: [],
			),
		);
	let spawned = "";
	const engine = await startEngine(clean, {
		script: (request) => {
			const text = JSON.stringify(request.input);
			const done = outputs(request);
			if (text.includes("Assignment for helper phone_check")) {
				const call = (id: string, name: string, args: Record<string, unknown>) => [
					{ id, name, args: { target: "isolated", ...args } },
				];
				if (!done.has("open"))
					return call("open", "browser_tabs", { action: "open", url: site.url.href });
				const tab = /tabId[^0-9]+(\d+)/u.exec(done.get("open") ?? "")?.[1];
				if (!done.has("wide")) return call("wide", "browser_snapshot", { tab });
				if (!done.has("small"))
					return call("small", "browser_emulate", { tab, viewport: { width: 390, height: 844 } });
				if (!done.has("narrow")) return call("narrow", "browser_snapshot", { tab });
				return `Desktop says ${/Thursday|Friday/u.exec(done.get("wide") ?? "")?.[0]}. Phone, 390 wide, says ${/Thursday|Friday/u.exec(done.get("narrow") ?? "")?.[0]}.`;
			}
			if (!text.includes("What does Marketing see on a phone?")) return undefined;
			spawned = done.get("spawn") ?? "";
			if (!spawned)
				return [
					{
						id: "spawn",
						name: "spawn_agent",
						args: {
							task_name: "phone_check",
							agent_type: "browser",
							message: `Open ${site.url.href} wide and at 390 and report the finish day on each.`,
						},
					},
				];
			const report = /Desktop says[^"\\]*/u.exec(text)?.[0];
			return report ? `The two views disagree. ${report}` : "I’m looking.";
		},
	});
	const chat = await engine.chat("Move");
	await chat.say("What does Marketing see on a phone?");
	const told = await until(
		async () =>
			(await engine.entries(chat.threadId))
				.map((entry) => (entry.kind === "assistant" ? entry.payload.text : undefined))
				.find((text) => text?.startsWith("The two views disagree.")),
		60_000,
	);
	expect(told).toBe("The two views disagree. Desktop says Thursday. Phone, 390 wide, says Friday.");
	const looks = engine
		.sent()
		.filter(
			(request) =>
				JSON.stringify(request.input).includes("Assignment for helper phone_check") &&
				request.model !== PRO_MODEL,
		);
	expect(looks.length).toBeGreaterThan(3);
	for (const look of looks) {
		expect(look).toMatchObject({ model: "gpt-5.1-vision", reasoning: { effort: "low" } });
		expect(JSON.stringify(look)).not.toContain("browser_pay");
		expect(JSON.stringify(look)).not.toContain("browser_login");
		expect(JSON.stringify(look)).not.toContain("exec_command");
	}
}, 120_000);

test("MC26 without vision the page check is refused with a choice, not quietly moved to another model", async () => {
	await using clean = new AsyncDisposableStack();
	let refusal = "";
	const engine = await startEngine(clean, {
		families: ["gpt-5.2-codex", "gpt-5-mini", PRO_MODEL],
		script: (request) => {
			const output = (request.input as { call_id?: string; output?: unknown }[]).find(
				(item) => item.call_id === "spawn" && item.output !== undefined,
			);
			if (!output)
				return [
					{
						id: "spawn",
						name: "spawn_agent",
						args: { task_name: "look", agent_type: "browser", message: "Open the page." },
					},
				];
			refusal = JSON.stringify(output.output);
			return "Vision isn’t on this account. Use Pro for the browser?";
		},
	});
	await (await engine.chat("Move")).say("What does Marketing see on a phone?");
	await until(async () => refusal || undefined);
	expect(refusal).toContain("GPT-5.1 Vision is not available on this account");
	expect(engine.sent().every((request) => request.model === PRO_MODEL)).toBe(true);
}, 120_000);

test("MC26 a browser helper's broker ticket opens pages and nothing else, and ends when the helper is closed", async () => {
	await using clean = new AsyncDisposableStack();
	const hold = Promise.withResolvers<void>();
	clean.defer(() => hold.resolve());
	const engine = await startEngine(clean, {
		script: async (request) => {
			const text = JSON.stringify(request.input);
			if (text.includes("Assignment for helper")) {
				await hold.promise;
				return "Stopped.";
			}
			const spawn = (id: string, agent_type: string) => ({
				id,
				name: "spawn_agent",
				args: { task_name: id, agent_type, message: "Hold." },
			});
			if (!text.includes("Look at it")) return undefined;
			if (!text.includes('"looker"'))
				return [spawn("looker", "browser"), spawn("reader", "explorer")];
			return text.includes("Close it") && !text.includes('"shut"')
				? [{ id: "shut", name: "close_agent", args: { target: "looker" } }]
				: "Watching.";
		},
	});
	const chat = await engine.chat("Move");
	await chat.say("Look at it.");
	using db = new Database(join(engine.host.home, "host.sqlite"), { readonly: true });
	const helper = (name: string) =>
		until(async () => {
			const row = db
				.query<{ value_json: string }, [string]>("SELECT value_json FROM kv WHERE key = ?")
				.get(`thread_helper:${chat.threadId}:${name}`);
			return row ? (JSON.parse(row.value_json) as { threadId: string }).threadId : undefined;
		});
	const looker = await helper("looker");
	const issued = await until(async () => {
		const reply = await engine.host.brokerTicket(looker);
		return reply.allowed ? reply : undefined;
	});
	expect(await engine.host.brokerTicket(await helper("reader"))).toEqual({ allowed: false });
	const { ticket = "", runnerInstanceId = "", placementEpoch = 0 } = issued;
	expect(ticket.split(".")[3]).toBe("browser_operator");

	const scope = await Effect.runPromise(Scope.make());
	clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const connect = () =>
		until(() =>
			Effect.runPromise(
				connectBrokerUnix(`${engine.host.home}/broker.sock`).pipe(Scope.provide(scope)),
			).catch(() => undefined),
		);
	const hello = { ticket, threadId: looker, runnerInstanceId, placementEpoch };
	await expect(
		Effect.runPromise(
			(await connect()).hello({ ...hello, ticket: ticket.replace("browser_operator", "runner") }),
		),
	).rejects.toThrow();
	const broker = await connect();
	await Effect.runPromise(broker.hello(hello));
	const refusal = async (method: string, params: Record<string, unknown>) => {
		const reply = await Effect.runPromise(
			Effect.result(broker.callRaw(method, { threadId: looker, callId: method, ...params })),
		);
		return reply._tag === "Failure" && "detail" in reply.failure
			? reply.failure.detail?.reason
			: undefined;
	};
	for (const method of bpMethodNames)
		if (method !== "hello" && !BROWSER_OPERATOR_METHODS.includes(method))
			expect([method, await refusal(method, {})]).toEqual([method, "page_operations_only"]);
	for (const tool of nativeBrowserTools)
		if (!BROWSER_OPERATOR_PAGE_TOOLS.includes(tool))
			expect([tool, await refusal("browser.call", { tool })]).toEqual([
				tool,
				"page_operations_only",
			]);
	const status = () => Effect.runPromise(broker.callRaw("browser.status", { threadId: looker }));
	await status();

	await chat.say("Close it.");
	expect(await engine.host.brokerTicket(looker)).toEqual({ allowed: false });
	await expect(status()).rejects.toThrow();
}, 120_000);

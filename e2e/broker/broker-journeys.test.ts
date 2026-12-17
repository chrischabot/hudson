import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectBrokerUnix } from "@hudson/broker/transport";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const profile = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Item = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };

const turnOf = (request: Record<string, unknown>) => {
	const input = (request.input ?? []) as Item[];
	const lastUser = input.findLastIndex((item) => item.role === "user");
	const outputs = new Map<string, string>();
	for (const item of input.slice(lastUser + 1))
		if (item.type === "function_call_output" && item.call_id)
			outputs.set(item.call_id, JSON.stringify(item.output));
	return { said: JSON.stringify(input[lastUser]?.content ?? ""), outputs, input };
};

const activePid = async (host: Awaited<ReturnType<typeof startHost>>, threadId: string) =>
	((await host.call("thread.get", { threadId })).activeRunner as { pid?: number } | undefined)?.pid;

const answered = (host: Awaited<ReturnType<typeof startHost>>, threadId: string, text: string) =>
	until(async () => {
		const entries = await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		});
		return JSON.stringify(entries).includes(text) ? entries : undefined;
	}, 40000);

test("UJ-15 an MCP call cut by a runner SIGKILL settles exactly once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hh-ledger-"));
	const { requests, endpoint } = startResponses((request) => {
		const { outputs } = turnOf(request);
		if (!outputs.has("search-1"))
			return [{ name: "tool_search", id: "search-1", args: { query: "append ledger line" } }];
		if (!outputs.has("call-1"))
			return [
				{
					name: "call_tool",
					id: "call-1",
					args: { name: "ledger__append", arguments: { line: "alpha" } },
				},
			];
		return "Ledger updated.";
	});
	const host = await startHost(endpoint.url.origin);
	try {
		await host.call("capability.server.save", {
			name: "ledger",
			entry: {
				transport: {
					type: "stdio",
					command: process.execPath,
					args: [join(import.meta.dir, "fixtures", "ledger-mcp-server.ts"), dir],
				},
			},
			gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
		});
		const threadId = "thr_01J9MANT000000000000000001";
		await host.call("thread.create", { threadId, title: "Ledger", inferenceProfileId: profile });
		await host.call("thread.submit", { threadId, text: "Append alpha to the ledger." });
		await until(async () => (existsSync(join(dir, "started.log")) ? true : undefined), 40000);
		const cut = await activePid(host, threadId);
		if (cut === undefined) throw new Error("Expected active runner pid");
		expect(cut).toBeGreaterThan(1);
		process.kill(cut, "SIGKILL");
		await until(async () => {
			const pid = await activePid(host, threadId);
			return pid && pid !== cut ? pid : undefined;
		}, 40000);
		await writeFile(join(dir, "release"), "");
		await answered(host, threadId, "Ledger updated.");
		expect(await readFile(join(dir, "effects.log"), "utf8")).toBe("alpha\n");
		expect(await readFile(join(dir, "started.log"), "utf8")).toBe("alpha\n");
		expect((await readdir(dir)).filter((name) => name.startsWith("spawned-"))).toHaveLength(1);
		const searchRaw = requests.findLast((raw) => raw.includes("search-1"));
		if (searchRaw === undefined) throw new Error("Expected search-1 request");
		const search = turnOf(JSON.parse(searchRaw));
		expect(search.outputs.get("search-1")).toContain("ledger__append");
		const finalRaw = requests.at(-1);
		if (finalRaw === undefined) throw new Error("Expected final request");
		const final = turnOf(JSON.parse(finalRaw));
		const settled = final.input.filter(
			(item) => item.type === "function_call_output" && item.call_id === "call-1",
		);
		expect(settled).toHaveLength(1);
		const [firstSettled] = settled;
		if (!firstSettled) throw new Error("Expected settled function_call_output");
		expect(JSON.stringify(firstSettled.output)).toContain("appended alpha");
	} finally {
		await host.stop();
		endpoint.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
}, 120000);

test("a loaded bundled skill keeps its revision across reopen while new threads see the owner's update", async () => {
	let load = 0;
	const { requests, endpoint } = startResponses((request) => {
		const { said, outputs } = turnOf(request);
		if (!said.includes("guide")) return "Ready.";
		const id = `load-${said.length}-${said.charCodeAt(said.length - 3)}`;
		if (!outputs.has(id)) {
			load++;
			return [{ name: "load_skill", id, args: { name: "hudson-guide" } }];
		}
		return "Guide loaded.";
	});
	const revisions = () => [
		...new Map(
			requests
				.flatMap((raw) => turnOf(JSON.parse(raw)).input)
				.filter(
					(item) => item.type === "function_call_output" && /^load-/u.test(item.call_id ?? ""),
				)
				.map((item) => [
					item.call_id,
					/rev=\\?"([0-9a-z_]+)\\?"/u.exec(JSON.stringify(item.output))?.[1],
				]),
		).values(),
	];
	const host = await startHost(endpoint.url.origin);
	const scope = Effect.runSync(Scope.make());
	try {
		const pinned = "thr_01J9MANT000000000000000001";
		const editor = "thr_01J9MANT000000000000000002";
		const fresh = "thr_01J9MANT000000000000000003";
		await host.call("thread.create", {
			threadId: pinned,
			title: "Pinned",
			inferenceProfileId: profile,
		});
		await host.call("thread.submit", { threadId: pinned, text: "Load the guide." });
		await answered(host, pinned, "Guide loaded.");
		const [first] = revisions();
		if (first === undefined) throw new Error("Expected initial skill revision");
		expect(first).toBeDefined();

		await host.call("thread.create", {
			threadId: editor,
			title: "Editor",
			inferenceProfileId: profile,
		});
		await host.call("thread.submit", { threadId: editor, text: "Stand by." });
		await answered(host, editor, "Ready.");
		const ticket = await until(async () => {
			const issued = await host.brokerTicket(editor);
			return issued.allowed ? issued : undefined;
		});
		if (!ticket.ticket || !ticket.runnerInstanceId) {
			throw new Error("Expected allowed broker ticket with ticket and runnerInstanceId");
		}
		const broker = await Effect.runPromise(
			connectBrokerUnix(join(host.home, "broker.sock")).pipe(Scope.provide(scope)),
		);
		await Effect.runPromise(
			broker.hello({
				ticket: ticket.ticket,
				threadId: editor,
				runnerInstanceId: ticket.runnerInstanceId,
				placementEpoch: 1,
			}),
		);
		const resolved = (
			await Effect.runPromise(broker.call("skills.resolve", { threadId: editor, scope: {} }))
		).result as { skills: { name: string; rev: string }[] };
		const guideSkill = resolved.skills.find((skill) => skill.name === "hudson-guide");
		if (!guideSkill) throw new Error("Expected hudson-guide skill in resolved skills");
		const base = guideSkill.rev;
		expect(base.startsWith(first)).toBe(true);
		const draft = (
			await Effect.runPromise(
				broker.call("skills.draft", {
					threadId: editor,
					callId: "owner-edit",
					skill: "hudson-guide",
					scope: "owner",
					baseRev: base,
					ops: [{ op: "patch", patch: "Owner addendum: confirm the plan before acting." }],
				}),
			)
		).result as { draftRev: string };
		await Effect.runPromise(
			broker.call("skills.submit", {
				threadId: editor,
				callId: "owner-publish",
				skill: "hudson-guide",
				draftRev: draft.draftRev,
				summary: "Add an owner addendum.",
			}),
		);

		const cut = await activePid(host, pinned);
		if (cut) {
			process.kill(cut, "SIGKILL");
			await until(async () => ((await activePid(host, pinned)) === cut ? undefined : true));
		}
		await host.call("thread.submit", { threadId: pinned, text: "Load the guide once more." });
		await until(async () => (revisions().length >= 2 ? true : undefined), 40000);
		expect(revisions()[1]).toBe(first);

		await host.call("thread.create", {
			threadId: fresh,
			title: "Fresh",
			inferenceProfileId: profile,
		});
		await host.call("thread.submit", { threadId: fresh, text: "Load the guide for me." });
		await until(async () => (revisions().length >= 3 ? true : undefined), 40000);
		expect(revisions()[2]).toBe(draft.draftRev.slice(0, first.length));
		expect(revisions()[2]).not.toBe(first);
		expect(load).toBeGreaterThanOrEqual(3);
	} finally {
		await Effect.runPromise(Scope.close(scope, Exit.void));
		await host.stop();
		endpoint.stop(true);
	}
}, 180000);

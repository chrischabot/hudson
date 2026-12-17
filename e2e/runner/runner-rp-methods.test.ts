import { expect, test } from "bun:test";
import { join } from "node:path";
import { connectBrokerUnix } from "@hudson/broker/transport";
import { OwnerSocketRefusal } from "@hudson/client/owner-socket";
import { rpMethodTable, rpMountDescriptors } from "@hudson/protocol/rp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { toolSession } from "./tool-session.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const UNSERVED = /^Runner cannot accept /u;

type Item = { type?: string; role?: string; call_id?: string; content?: unknown };
type Entry = {
	kind: string;
	conversationId?: number;
	payload: { kind?: string; name?: string; callId?: string; text?: string };
};

const lastUserText = (request: Record<string, unknown>) => {
	const input = (request.input ?? []) as Item[];
	return JSON.stringify(input[input.findLastIndex((item) => item.role === "user")]?.content ?? "");
};

test("an owner undoes a loaded skill through the thread's real runner, the broker pin goes and the model is told", async () => {
	const { requests, endpoint } = startResponses((request) => {
		const said = lastUserText(request);
		const input = (request.input ?? []) as Item[];
		if (said.includes("Load the guide")) {
			const loaded = input.some(
				(item) => item.type === "function_call_output" && item.call_id === "load-guide",
			);
			return loaded
				? "Guide loaded."
				: [{ name: "load_skill", id: "load-guide", args: { name: "hudson-guide" } }];
		}
		return "Carrying on without the guide.";
	});
	const host = await startHost(endpoint.url.origin);
	const threadId = "thr_01J9MANT000000000000000301";
	const entries = async () =>
		(
			(await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] }
		).entries;
	const undo = (callId: string) =>
		host.call("thread.skill.undo", { threadId, conversationId: 1, callId });
	const scope = Effect.runSync(Scope.make());
	try {
		await host.call("thread.create", { threadId, title: "Guide", inferenceProfileId: PROFILE });
		await host.call("thread.submit", { threadId, text: "Load the guide." });
		await until(async () => {
			const list = await entries();
			return list.some(
				(entry) => entry.kind === "assistant" && entry.payload.text === "Guide loaded.",
			)
				? list
				: undefined;
		}, 40000);

		const ticket = await until(async () => {
			const issued = await host.brokerTicket(threadId);
			return issued.allowed ? issued : undefined;
		});
		if (!ticket.ticket || !ticket.runnerInstanceId) throw new Error("Expected a broker ticket");
		const broker = await Effect.runPromise(
			connectBrokerUnix(join(host.home, "broker.sock")).pipe(Scope.provide(scope)),
		);
		await Effect.runPromise(
			broker.hello({
				ticket: ticket.ticket,
				threadId,
				runnerInstanceId: ticket.runnerInstanceId,
				placementEpoch: 1,
			}),
		);
		const guideRev = async () => {
			const reply = await Effect.runPromise(broker.call("skills.resolve", { threadId, scope: {} }));
			const { skills } = reply.result as { skills: { name: string; rev: string }[] };
			return skills.find((skill) => skill.name === "hudson-guide")?.rev;
		};
		const pinned = await guideRev();
		if (pinned === undefined) throw new Error("Expected hudson-guide to resolve");
		const draft = (
			await Effect.runPromise(
				broker.call("skills.draft", {
					threadId,
					callId: "owner-edit",
					skill: "hudson-guide",
					scope: "owner",
					baseRev: pinned,
					ops: [{ op: "patch", patch: "Owner addendum: confirm the plan before acting." }],
				}),
			)
		).result as { draftRev: string };
		await Effect.runPromise(
			broker.call("skills.submit", {
				threadId,
				callId: "owner-publish",
				skill: "hudson-guide",
				draftRev: draft.draftRev,
				summary: "Add an owner addendum.",
			}),
		);
		expect(draft.draftRev).not.toBe(pinned);
		expect(await guideRev()).toBe(pinned);

		expect(await undo("load-guide")).toMatchObject({ applied: true });
		expect(await guideRev()).toBe(draft.draftRev);
		const notice = (await entries()).filter(
			(entry) => entry.kind === "system" && entry.payload.kind === "skill_undone",
		);
		expect(notice).toHaveLength(1);
		expect(notice[0]?.payload).toMatchObject({ name: "hudson-guide", callId: "load-guide" });
		expect(notice[0]?.payload.text).toContain("undid loading the hudson-guide skill");

		expect(await undo("load-guide")).toMatchObject({ applied: false });
		const refusal = await undo("never-called").then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(refusal).toBeInstanceOf(OwnerSocketRefusal);
		expect(refusal).toMatchObject({ code: "not_found" });
		expect(String(refusal)).toMatch(/No skill was loaded by that call/u);

		await host.crash();
		await host.restart();
		expect(await undo("load-guide")).toMatchObject({ applied: false });

		await host.call("thread.submit", { threadId, text: "What now?" });
		await until(async () =>
			(await entries()).some((entry) => entry.payload.text === "Carrying on without the guide.")
				? true
				: undefined,
		);
		const next = requests.findLast((raw) => raw.includes("What now?"));
		if (next === undefined) throw new Error("Expected a model request after the undo");
		const input = (JSON.parse(next) as { input: Item[] }).input;
		const withdrawal = input.find(
			(item) =>
				item.role === "developer" &&
				JSON.stringify(item.content).includes("undid loading the hudson-guide skill"),
		);
		expect(withdrawal).toBeDefined();
		expect((await entries()).filter((entry) => entry.payload.kind === "skill_undone")).toHaveLength(
			1,
		);
	} finally {
		await Effect.runPromise(Scope.close(scope, Exit.void));
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);

test("thread entries honor the requested preview length, keep whole characters and return the complete original on demand", async () => {
	const text = `A🧭é${"b".repeat(8500)} fin.`;
	await toolSession([], {
		text,
		async inspect(_, host, thread) {
			const params = { thread, conversation: "active" };
			const read = async (bodies: string, previewChars?: number) => {
				const page = await host.call("thread.entries", { ...params, bodies, previewChars });
				if (!Array.isArray(page.entries)) throw new Error("No transcript page");
				return page.entries.find((e) => e.kind === "user")?.payload;
			};
			const short = await read("preview", 2);
			expect(short?.preview).toBe("A🧭");
			expect(short?.previewTruncated).toBe(true);
			expect((await read("preview", 0))?.preview).toBe("");
			expect((await read("preview", 700))?.preview).toBe(`A🧭é${"b".repeat(697)}`);
			const longer = await read("preview", 9000);
			expect(longer?.preview).toBe(text);
			expect(longer?.previewTruncated).not.toBe(true);
			expect((await read("preview"))?.previewTruncated).toBe(true);
			expect((await read("full", 2))?.text).toBe(text);
			for (const bad of [{ limit: 201 }, { previewChars: -1 }, { before: 3, after: 2 }]) {
				await expect(host.call("thread.entries", { ...params, ...bad })).rejects.toMatchObject({
					code: "invalid",
				});
			}
		},
	});
}, 60_000);

test("a real work runner serves every request method the RP table assigns to it", async () => {
	const { endpoint } = startResponses(() => "Ready.");
	const host = await startHost(endpoint.url.origin);
	const threadId = "thr_01J9MANT000000000000000302";
	try {
		await host.call("thread.create", { threadId, title: "Coverage", inferenceProfileId: PROFILE });
		await host.call("thread.submit", { threadId, text: "Stand by." });
		await until(async () => {
			const listed = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			return JSON.stringify(listed).includes("Ready.") ? true : undefined;
		}, 40000);

		expect(await host.call("thread.prepare", { threadId })).toEqual({});
		expect(await host.runnerCall(threadId, "thread.prepare", {})).toMatchObject({
			allowed: true,
			result: { prepared: true },
		});

		const unknown = await host.runnerCall(threadId, "thread.notInTheTable", {});
		expect(unknown.allowed).toBe(false);
		expect(unknown.message).toMatch(UNSERVED);
		expect(unknown.code).toBe("unsupported");

		const runnerRequests = rpMountDescriptors
			.filter((mount) => mount.owner === "runner" && mount.allowedModes.includes("work"))
			.flatMap((mount) => mount.methods)
			.filter((method) => rpMethodTable[method]?.kind === "request")
			.sort((a, b) => Number(a === "runner.unload") - Number(b === "runner.unload"));
		expect(runnerRequests.at(-1)).toBe("runner.unload");
		const unserved: string[] = [];
		for (const method of runnerRequests) {
			const reply = await host.runnerCall(threadId, method, {});
			if (!reply.allowed && UNSERVED.test(reply.message ?? "")) unserved.push(method);
		}
		expect(unserved).toEqual([]);

		const notifications = Object.entries(rpMethodTable)
			.filter(
				([, entry]) => entry.direction === "daemon_to_runner" && entry.kind === "notification",
			)
			.map(([method]) => method);
		expect(notifications).not.toContain("runner.superseded");
		expect(notifications).not.toContain("broker.ticket");
		const ignored: string[] = [];
		for (const method of notifications) {
			const reply = await host.runnerCall(threadId, method, {});
			if (!reply.allowed && UNSERVED.test(reply.message ?? "")) ignored.push(method);
		}
		expect(ignored).toEqual([]);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 120000);

test("transcript readers keep the same complete answer across an idle runner unload", async () => {
	const { endpoint } = startResponses(() => "Entry complete 🧭");
	const host = await startHost(endpoint.url.origin);
	const threadId = "thr_01J9MANT000000000000000307";
	try {
		const read = async () => {
			const { entries } = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			if (!Array.isArray(entries)) throw new Error("Expected transcript entries");
			return entries.filter((e) => e.kind === "assistant").map((e) => [e.id, e.payload.text]);
		};
		await host.call("thread.create", { threadId, inferenceProfileId: PROFILE });
		await host.call("thread.submit", { threadId, text: "Record a line." });
		const settled = await until(async () => {
			const rows = await read();
			return rows.some(([, text]) => text === "Entry complete 🧭") ? rows : undefined;
		}, 40_000);
		for (let i = 0; i < 3; i++) {
			const unloaded = await until(async () => {
				const reply = await host.runnerCall(threadId, "runner.unload");
				if (
					reply.allowed &&
					typeof reply.result === "object" &&
					reply.result &&
					"ok" in reply.result &&
					reply.result.ok === true
				)
					return reply;
				return;
			});
			expect(unloaded.allowed).toBe(true);
			const replies = await Promise.allSettled(Array.from({ length: 8 }, read));
			for (const reply of replies) {
				if (reply.status === "rejected") throw reply.reason;
				expect(reply.value).toEqual(settled);
			}
		}
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 100_000);

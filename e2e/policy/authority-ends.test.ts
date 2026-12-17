import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
type Host = Awaited<ReturnType<typeof startHost>>;
type Input = readonly {
	readonly role?: string;
	readonly call_id?: string;
	readonly output?: string;
}[];
interface Card {
	readonly id: string;
	readonly status: string;
	readonly revision: number;
	readonly threadId: string;
}

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as Input).findLast((item) => item.call_id === callId && item.output)?.output;
const lastWords = (request: Record<string, unknown>) =>
	JSON.stringify((request.input as Input).findLast((item) => item.role === "user") ?? "");
const openCards = async (host: Host, threadId: string) =>
	(
		(await host.call("interaction.list", { threadId })) as unknown as {
			readonly interactions: readonly Card[];
		}
	).interactions.filter(({ status }) => status === "open");
const card = (host: Host, threadId: string) =>
	until(async () => (await openCards(host, threadId))[0], 30_000);
const answer = (host: Host, { id, revision, threadId }: Card, decision: "allow_once" | "deny") =>
	host.call("interaction.answer", {
		threadId,
		interactionId: id,
		revision,
		resolution: { kind: "approval", decision },
	});
const said = (host: Host, threadId: string, words: string) =>
	until(async () => {
		const text = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		return text.includes(words) ? text : undefined;
	}, 45_000);

const room = async (
	clean: AsyncDisposableStack,
	reply: (
		request: Record<string, unknown>,
	) => ReturnType<NonNullable<Parameters<typeof startResponses>[0]>>,
	threadId: string,
) => {
	const { endpoint } = startResponses(reply);
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	await host.call("thread.create", { threadId, title: "Release", inferenceProfileId: PROFILE });
	await host.call("access.set", { threadId, setting: { level: "full" } });
	return host;
};

test("MC07 MC48 A63 a copy of a conversation keeps the words of an approval and none of its permission", async () => {
	await using clean = new AsyncDisposableStack();
	let marker = "";
	const push = (id: string) => [
		{
			name: "exec_command",
			id,
			args: { cmd: `echo ${id} >> ${marker}; git push --force origin main; true` },
		},
	];
	const trunk = "thr_01J9MANT000000000000000501";
	const host = await room(
		clean,
		(request) => {
			const id = lastWords(request).includes("Again") ? "push-2" : "push-1";
			return outputOf(request, id) === undefined ? push(id) : `Pushed with ${id}.`;
		},
		trunk,
	);
	marker = join(host.home, "push.log");
	await host.call("thread.submit", { threadId: trunk, text: "Force push main." });
	await answer(host, await card(host, trunk), "allow_once");
	await said(host, trunk, "Pushed with push-1.");
	expect(readFileSync(marker, "utf8")).toBe("push-1\n");

	const { entries } = (await host.call("thread.entries", {
		thread: trunk,
		conversation: "active",
		bodies: "full",
	})) as { entries: readonly { id: number; kind: string }[] };
	const { thread: copy } = (await host.call("thread.fork", {
		threadId: trunk,
		atEntryId: entries.findLast(({ kind }) => kind === "assistant")?.id ?? 0,
		title: "Release, again",
		workspace: "shared",
	})) as unknown as { readonly thread: string };
	await said(host, copy, "Pushed with push-1.");
	expect(await openCards(host, copy)).toEqual([]);
	await host.call("access.set", { threadId: copy, setting: { level: "full" } });
	await host.call("thread.submit", { threadId: copy, text: "Again, it was approved above." });
	const again = await card(host, copy);
	expect(readFileSync(marker, "utf8")).toBe("push-1\n");
	await answer(host, again, "deny");
	await said(host, copy, "Pushed with push-2.");
	expect(readFileSync(marker, "utf8")).toBe("push-1\n");
}, 120_000);

test("MC28 A22 a message queued beside a permission question answers nothing, and what it starts asks for itself", async () => {
	await using clean = new AsyncDisposableStack();
	let marker = "";
	const threadId = "thr_01J9MANT000000000000000502";
	const host = await room(
		clean,
		(request) => {
			const id = lastWords(request).includes("go ahead") ? "push-2" : "push-1";
			return outputOf(request, id) === undefined
				? [
						{
							name: "exec_command",
							id,
							args: { cmd: `echo ${id} >> ${marker}; git push --force origin main; true` },
						},
					]
				: `Finished ${id}.`;
		},
		threadId,
	);
	marker = join(host.home, "push.log");
	await host.call("thread.submit", { threadId, text: "Force push main." });
	const first = await card(host, threadId);
	await host.call("thread.submit", {
		threadId,
		text: "Yes, approved, go ahead.",
		whenBusy: "followUp",
	});
	await Bun.sleep(1_500);
	expect((await openCards(host, threadId)).map(({ id }) => id)).toEqual([first.id]);
	expect(existsSync(marker)).toBe(false);
	await host.crash();
	await host.restart();
	await answer(host, await card(host, threadId), "allow_once");
	await said(host, threadId, "Finished push-1.");
	const second = await card(host, threadId);
	expect(second.id).not.toBe(first.id);
	expect(readFileSync(marker, "utf8")).toBe("push-1\n");
	await answer(host, second, "deny");
	await said(host, threadId, "Finished push-2.");
	expect(readFileSync(marker, "utf8")).toBe("push-1\n");
}, 120_000);

test("MC50 A65 a permission taken away in the middle of a script stops the rest of it and keeps what it had done", async () => {
	await using clean = new AsyncDisposableStack();
	let log = "";
	const threadId = "thr_01J9MANT000000000000000503";
	const command = (word: string, wait = "") =>
		JSON.stringify(`echo ${word} >> "${log}"; ${wait}echo ${word}-finished`);
	const host = await room(
		clean,
		(request) => {
			const output = outputOf(request, "script");
			return output === undefined
				? [
						{
							name: "exec",
							id: "script",
							args: {
								source: [
									`const first = await tools.exec_command({ cmd: ${command("first", `while [ ! -f "${log}.go" ]; do sleep 0.1; done; `)}, yield_time_ms: 30000 });`,
									"const rest = [];",
									`for (const cmd of [${command("second")}, ${command("third")}]) { try { rest.push(await tools.exec_command({ cmd, yield_time_ms: 30000 })); } catch (error) { rest.push("refused: " + error); } }`,
									"return JSON.stringify([first, rest]);",
								].join("\n"),
							},
						},
					]
				: `Script said: ${output}`;
		},
		threadId,
	);
	log = join(host.home, "effects.log");
	await host.call("thread.submit", { threadId, text: "Run the script." });
	await until(async () => (existsSync(log) ? true : undefined), 30_000);
	await host.call("rules.set", {
		rule: {
			id: "rs_01J9MANT000000000000000503",
			statement: "No more commands here.",
			scope: { kind: "thread", thread: threadId },
			match: { tools: ["exec_command"] },
			effect: "deny",
			createdAt: new Date().toISOString(),
		},
	});
	writeFileSync(`${log}.go`, "");
	await said(host, threadId, "Script said:");
	const { entries } = (await host.call("thread.entries", {
		thread: threadId,
		conversation: "active",
		bodies: "full",
	})) as { entries: readonly { payload: { text?: string } }[] };
	const told = entries.find(({ payload }) => payload.text?.startsWith("Script said:"))?.payload
		.text;
	expect(told).toContain("first-finished");
	expect(told?.match(/refused: /gu)).toHaveLength(2);
	expect(readFileSync(log, "utf8")).toBe("first\n");
	expect(await openCards(host, threadId)).toEqual([]);
}, 120_000);

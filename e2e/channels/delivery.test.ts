import { expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startResponses } from "../executive/fixtures/responses.ts";
import { startDiscordDouble } from "./chat-doubles.ts";
import {
	chiefThreadId,
	connectSlack,
	createChief,
	startChannelHost,
	startSlackDouble,
	until,
} from "./driver.ts";

const SPAN_MS = 1_500;
const OUTBOX_LEASE_MS = 61_000;
const QUESTION = "Is the filing ready?";
const ANSWER = "The quarterly filing is ready for your review";
const FOLLOW_UP = "Thanks";
const SMALL_TALK = "Noted.";
const isReply = (text: string) =>
	text !== "Linked to Hudson" && text !== SMALL_TALK && !text.startsWith("Good morning");
const answersFiling = (request: Record<string, unknown>) => {
	const input = JSON.stringify(request.input);
	return input.lastIndexOf(QUESTION) > input.lastIndexOf(FOLLOW_UP) ? ANSWER : SMALL_TALK;
};

const carriers = [
	{
		name: "Slack",
		throttled: () =>
			Response.json(
				{ ok: false, error: "ratelimited" },
				{ status: 429, headers: { "retry-after": "600" } },
			),
		brokenOk: () => Response.json({ ok: false, error: "internal_error" }),
	},
	{
		name: "Discord",
		throttled: () =>
			Response.json(
				{ message: "You are being rate limited.", retry_after: 599.57, global: false },
				{ status: 429, headers: { "retry-after": "600" } },
			),
		brokenOk: () =>
			new Response("<html><body>502 Bad Gateway</body></html>", {
				headers: { "content-type": "text/html" },
			}),
	},
] as const;

async function open(clean: AsyncDisposableStack, name: "Slack" | "Discord") {
	const model = startResponses(answersFiling);
	clean.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	if (name === "Slack") {
		const slack = startSlackDouble();
		clean.defer(async () => slack.stop());
		await createChief(host);
		await connectSlack(host, slack);
		const resume = async () => {
			await until(() => (slack.connected() ? true : undefined));
			slack.dm(FOLLOW_UP);
			await until(
				() => ([...slack.messages.values()].some((m) => m.text === SMALL_TALK) ? true : undefined),
				30_000,
			);
		};
		return { host, chat: slack, ask: () => void slack.dm(QUESTION), resume };
	}
	const discord = startDiscordDouble();
	clean.defer(async () => discord.stop());
	const bindingId = "bnd_01J9CHAN000000000000000D15";
	await host.serveDiscord({ bindingId, apiBaseUrl: discord.apiBaseUrl });
	const ask = () =>
		void host.reply({
			bindingId,
			conversationId: "discord:@me:5100000000000001",
			threadId: chiefThreadId,
			markdown: ANSWER,
		});
	return { host, chat: discord, ask, resume: async () => ask() };
}

async function start(clean: AsyncDisposableStack, name: "Slack" | "Discord") {
	const opened = await open(clean, name);
	const { host, chat } = opened;
	const replies = () => chat.calls.filter((call) => call.verb === "read" || isReply(call.text));
	const texts = (verb: "send" | "edit") =>
		replies()
			.filter((call) => call.verb === verb)
			.map((call) => call.text);
	const shown = () => [...chat.messages.values()].map((m) => m.text).filter(isReply);
	const quiet = async () => {
		const before = replies().length;
		await host.pass(SPAN_MS);
		return replies().length - before;
	};
	const answered = () => until(() => (shown().includes(ANSWER) ? true : undefined), 30_000);
	return { ...opened, texts, shown, quiet, answered };
}

for (const { name, throttled, brokenOk } of carriers) {
	test(`UJ-12: a first message slow to land on ${name} is sent once and becomes the answer`, async () => {
		await using clean = new AsyncDisposableStack();
		const { chat, ask, texts, shown, quiet, answered } = await start(clean, name);
		chat.holdNext((call) => call.text === "…");
		ask();
		await until(() => (shown().includes("…") ? true : undefined));
		expect(await quiet()).toBe(0);
		chat.release();
		await answered();
		expect(await quiet()).toBe(0);
		expect(texts("send")).toEqual(["…"]);
		expect(texts("edit")).toEqual([ANSWER]);
		expect(shown()).toEqual([ANSWER]);
	}, 90_000);

	test(`UJ-12: a host killed before it recorded its ${name} message finds that message again and fills it in`, async () => {
		await using clean = new AsyncDisposableStack();
		const { host, chat, ask, resume, texts, shown, quiet, answered } = await start(clean, name);
		chat.holdNext((call) => call.text === "…");
		ask();
		await until(() => (shown().includes("…") ? true : undefined));
		await host.crash();
		chat.release();
		await host.restart();
		await resume();
		await answered();
		expect(await quiet()).toBe(0);
		expect(texts("send")).not.toContain(ANSWER);
		expect(shown()).toEqual([ANSWER]);
	}, 90_000);

	test(`UJ-12: an answer whose ${name} message was deleted arrives once as a new message`, async () => {
		await using clean = new AsyncDisposableStack();
		const { chat, ask, texts, shown, quiet, answered } = await start(clean, name);
		chat.holdNext((call) => call.text === "…");
		ask();
		const [id] = await until(() => [...chat.messages].find(([, m]) => m.text === "…"));
		chat.messages.delete(id);
		chat.release();
		await answered();
		expect(await quiet()).toBe(0);
		expect(texts("send")).toEqual(["…", ANSWER]);
		expect(shown()).toEqual([ANSWER]);
	}, 90_000);

	test(`UJ-12: Hudson leaves ${name} alone for as long as a rate limit asks, then finishes the answer`, async () => {
		await using clean = new AsyncDisposableStack();
		const { host, chat, ask, texts, shown, quiet, answered } = await start(clean, name);
		chat.refuse((call) => (call.verb === "edit" ? throttled() : undefined));
		ask();
		await until(() => (texts("edit").length > 0 ? true : undefined));
		expect(await quiet()).toBe(0);
		chat.refuse(undefined);
		await host.advance(590_000);
		expect(await quiet()).toBe(0);
		await host.advance(10_000);
		await answered();
		expect(await quiet()).toBe(0);
		expect(texts("send")).toEqual(["…"]);
		expect(texts("edit")).toEqual([ANSWER, ANSWER]);
		expect(shown()).toEqual([ANSWER]);
	}, 90_000);

	test(`UJ-12: an HTTP 200 from ${name} that carries an error is not taken for a delivery, nor for a loss`, async () => {
		await using clean = new AsyncDisposableStack();
		const { host, chat, ask, texts, shown, quiet } = await start(clean, name);
		let refusals = 0;
		chat.loseNext((call) => (call.text === "…" ? brokenOk() : undefined));
		chat.refuse((call) => (call.verb === "edit" && refusals++ === 0 ? brokenOk() : undefined));
		ask();
		await until(async () => {
			await host.pass(1_000);
			return shown().includes(ANSWER) ? true : undefined;
		}, 30_000);
		expect(await quiet()).toBe(0);
		expect(refusals).toBeGreaterThan(1);
		expect(texts("send")).toEqual(["…"]);
		expect(shown()).toEqual([ANSWER]);
	}, 90_000);
}

async function startMessages(clean: AsyncDisposableStack) {
	const directory = mkdtempSync(join(tmpdir(), "hh-imsg-delivery-"));
	clean.defer(() => rmSync(directory, { recursive: true, force: true }));
	const model = startResponses(answersFiling);
	clean.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`, {
		imsgDirectory: directory,
	});
	clean.defer(host.stop);
	await createChief(host);
	const created = await host.call("channel.binding.create", {
		platform: "imessage",
		label: "Owner Mac",
		runtime: "local",
		secrets: {},
	});
	let rowid = 100;
	const incoming = (text: string) =>
		appendFileSync(
			join(directory, "inbox.jsonl"),
			`${JSON.stringify({
				id: ++rowid,
				guid: `guid-${rowid}`,
				sender: "+15550001",
				chat_guid: "iMessage;-;+15550001",
				text,
				is_from_me: false,
				is_group: false,
			})}\n`,
		);
	const shown = () =>
		(existsSync(join(directory, "sent.jsonl"))
			? readFileSync(join(directory, "sent.jsonl"), "utf8").split("\n").filter(Boolean)
			: []
		).map((line) => String((JSON.parse(line) as { text: string }).text));
	const { bindingId } = created.binding as { bindingId: string };
	const link = await host.call("channel.link.begin", { bindingId });
	incoming(String(link.code));
	await until(() => (shown().includes("Linked to Hudson") ? true : undefined));
	return {
		host,
		shown: () => shown().filter(isReply),
		ask: () => incoming(QUESTION),
		nextSend: (outcome: "hold" | "uncertain") =>
			writeFileSync(join(directory, "next-send.json"), JSON.stringify({ outcome, text: ANSWER })),
		release: () => rmSync(join(directory, "next-send.json"), { force: true }),
		searches: () =>
			existsSync(join(directory, "searches.txt"))
				? readFileSync(join(directory, "searches.txt"), "utf8").split("\n").filter(Boolean).length
				: 0,
	};
}

test("UJ-12: an answer slow to leave Messages is sent once", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, ask, shown, nextSend, release } = await startMessages(clean);
	nextSend("hold");
	ask();
	await until(() => (shown().includes(ANSWER) ? true : undefined));
	await host.pass(SPAN_MS);
	expect(shown()).toEqual([ANSWER]);
	release();
	await host.pass(OUTBOX_LEASE_MS);
	expect(shown()).toEqual([ANSWER]);
}, 90_000);

test("UJ-12: a host killed before it recorded an iMessage finds the sent message instead of sending it again", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, ask, shown, nextSend, release, searches } = await startMessages(clean);
	nextSend("hold");
	ask();
	await until(() => (shown().includes(ANSWER) ? true : undefined));
	await host.crash();
	release();
	await host.restart();
	await host.advance(OUTBOX_LEASE_MS);
	await until(async () => {
		await host.pass(30_000);
		return searches() > 0 || shown().length > 1 ? true : undefined;
	});
	await host.pass(OUTBOX_LEASE_MS);
	expect(shown()).toEqual([ANSWER]);
	expect(searches()).toBe(1);
}, 90_000);

test("UJ-12: an iMessage that Messages can't vouch for is looked up before it is sent again", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, ask, shown, nextSend, searches } = await startMessages(clean);
	nextSend("uncertain");
	ask();
	await until(() => (shown().includes(ANSWER) ? true : undefined));
	await until(async () => {
		await host.pass(30_000);
		return searches() > 0 || shown().length > 1 ? true : undefined;
	});
	await host.pass(OUTBOX_LEASE_MS);
	expect(shown()).toEqual([ANSWER]);
	expect(searches()).toBe(1);
}, 90_000);

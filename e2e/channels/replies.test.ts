import { expect, test } from "bun:test";
import { startResponses } from "../executive/fixtures/responses.ts";
import {
	connectTelegram,
	createChief,
	startChannelHost,
	startTelegramDouble,
	until,
} from "./driver.ts";

const OWNER_CHAT = 4242;
const SPAN_MS = 1_500;
const ANSWER = "The quarterly filing is ready for your review";
const isReply = (text: unknown) =>
	text !== "Linked to Hudson" && !String(text).startsWith("Good morning");

const QUESTION = "Is the filing ready?";

async function ask(clean: AsyncDisposableStack) {
	const model = startResponses((request) =>
		JSON.stringify(request.input).includes(QUESTION) ? ANSWER : "Noted.",
	);
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);
	await connectTelegram(host, telegram, OWNER_CHAT);
	const texts = (method: string) =>
		telegram.calls
			.filter((c) => c.method === method && isReply(c.body.text))
			.map((c) => String(c.body.text));
	const shown = () => [...telegram.messages.values()].map((m) => m.text).filter(isReply);
	const quiet = async () => {
		const count = () => telegram.calls.filter((c) => isReply(c.body.text)).length;
		const before = count();
		await host.pass(SPAN_MS);
		return count() - before;
	};
	return { host, telegram, texts, shown, quiet };
}

test("UJ-12: a host killed mid-stream delivers the Chief's reply to the owner exactly once, and then leaves it alone", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, telegram, texts, shown, quiet } = await ask(clean);
	telegram.holdNextEdit((call) => call.body.text === ANSWER);
	telegram.sendText(OWNER_CHAT, QUESTION);
	await until(() => (shown().includes(ANSWER) ? true : undefined));
	await host.crash();
	telegram.release();
	await host.restart();

	await until(() => (texts("editMessageText").length >= 2 ? true : undefined), 30000);
	expect(await quiet()).toBe(0);
	expect(texts("sendMessage")).toEqual(["…"]);
	expect(texts("editMessageText")).toEqual([ANSWER, ANSWER]);
	expect(shown()).toEqual([ANSWER]);
}, 90000);

test("UJ-12: a message still on its way to a slow Telegram is not sent a second time", async () => {
	await using clean = new AsyncDisposableStack();
	const { telegram, texts, shown, quiet } = await ask(clean);
	telegram.holdNextSend((call) => call.body.text === "…");
	telegram.sendText(OWNER_CHAT, QUESTION);
	await until(() => (texts("sendMessage").length > 0 ? true : undefined));
	expect(await quiet()).toBe(0);
	telegram.release();
	await until(() => (shown().includes(ANSWER) ? true : undefined));
	expect(texts("sendMessage")).toEqual(["…"]);
	expect(shown()).toEqual([ANSWER]);
}, 90000);

test("UJ-12: an answer whose message the owner deleted arrives once as a new message", async () => {
	await using clean = new AsyncDisposableStack();
	const { telegram, texts, shown, quiet } = await ask(clean);
	telegram.holdNextSend((call) => call.body.text === "…");
	telegram.sendText(OWNER_CHAT, QUESTION);
	const [id] = await until(() => [...telegram.messages].find(([, m]) => m.text === "…"));
	telegram.messages.delete(id);
	telegram.release();
	await until(() => (shown().includes(ANSWER) ? true : undefined), 30000);
	expect(await quiet()).toBe(0);
	expect(texts("sendMessage")).toEqual(["…", ANSWER]);
	expect(shown()).toEqual([ANSWER]);
}, 90000);

test("UJ-12: Hudson waits as long as Telegram asks before it tries an edit again", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, telegram, texts, shown, quiet } = await ask(clean);
	telegram.refuse(({ method }) =>
		method === "editMessageText"
			? Response.json(
					{ ok: false, error_code: 429, parameters: { retry_after: 600 } },
					{ status: 429, headers: { "retry-after": "600" } },
				)
			: undefined,
	);
	telegram.sendText(OWNER_CHAT, QUESTION);
	await until(() => (texts("editMessageText").length > 0 ? true : undefined));
	expect(await quiet()).toBe(0);
	telegram.refuse(undefined);
	expect(await quiet()).toBe(0);
	await host.advance(601_000);
	await until(() => (shown().includes(ANSWER) ? true : undefined));
	expect(texts("sendMessage")).toEqual(["…"]);
	expect(texts("editMessageText")).toEqual([ANSWER, ANSWER]);
	expect(await quiet()).toBe(0);
}, 90000);

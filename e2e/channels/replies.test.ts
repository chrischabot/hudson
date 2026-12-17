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
const ANSWER = "The quarterly filing is ready for your review";
const isReply = (text: unknown) =>
	text !== "Linked to Hudson" && !String(text).startsWith("Good morning");

test("UJ-12: a host killed mid-stream delivers the Chief's reply to the owner exactly once", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses((request) =>
		JSON.stringify(request.input).includes("Is the filing ready?") ? ANSWER : "Noted.",
	);
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);
	await connectTelegram(host, telegram, OWNER_CHAT);

	telegram.holdNextEdit((call) => call.body.text === ANSWER);
	telegram.sendText(OWNER_CHAT, "Is the filing ready?");
	const placeholder = await until(() =>
		telegram.calls.find((c) => c.method === "sendMessage" && isReply(c.body.text)),
	);
	await until(() =>
		[...telegram.messages.values()].some((m) => m.text === ANSWER) ? true : undefined,
	);
	await host.crash();
	telegram.release();
	await host.restart();

	const replyMessages = () =>
		telegram.calls.filter((c) => c.method === "sendMessage" && isReply(c.body.text));
	await until(
		() =>
			telegram.calls.filter((c) => c.method === "editMessageText" && c.body.text === ANSWER)
				.length >= 2
				? true
				: undefined,
		30000,
	);
	await Bun.sleep(250);
	expect(replyMessages()).toHaveLength(1);
	expect(String(placeholder.body.chat_id)).toBe(String(OWNER_CHAT));
	const delivered = [...telegram.messages.values()].filter(
		(m) => m.chatId === String(OWNER_CHAT) && isReply(m.text),
	);
	expect(delivered.map((m) => m.text)).toEqual([ANSWER]);
}, 90000);

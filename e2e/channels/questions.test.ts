import { expect, test } from "bun:test";
import { startResponses } from "../executive/fixtures/responses.ts";
import { connectTelegram, startChannelHost, startTelegramDouble, until } from "./driver.ts";

const OWNER_CHAT = 7171;
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const QUESTION = "Which environment should I deploy to?";

const buttons = (markup: unknown) =>
	((markup as { inline_keyboard?: { text: string }[][] } | undefined)?.inline_keyboard ?? [])
		.flat()
		.map((b) => b.text);

async function questionHost(clean: AsyncDisposableStack) {
	const model = startResponses((request) => {
		const output = (request.input as { call_id?: string; output?: string }[]).findLast(
			(item) => item.call_id === "ask-1" && typeof item.output === "string",
		)?.output;
		if (output === undefined)
			return [
				{
					name: "request_user_input",
					id: "ask-1",
					args: {
						context: "The release is tagged and ready.",
						questions: [
							{
								id: "target",
								header: "Target",
								question: QUESTION,
								options: [{ label: "Staging" }, { label: "Production" }],
							},
						],
					},
				},
			];
		return `Deploying. ${output}`;
	});
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await connectTelegram(host, telegram, OWNER_CHAT);
	const ask = async (threadId: string) => {
		await host.call("thread.create", { threadId, title: "Release", inferenceProfileId: PROFILE });
		await host.call("thread.submit", { threadId, text: "Ship the release." });
		return until(
			() => [...telegram.messages].find(([, m]) => buttons(m.markup).includes("Production")),
			45000,
		);
	};
	const interactions = async (threadId: string) =>
		((await host.call("interaction.list", { threadId })) as { interactions: { status: string }[] })
			.interactions;
	return { host, telegram, ask, interactions };
}

test("a direct thread's question is carded to the owner's Telegram and answered from a button", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, telegram, ask, interactions } = await questionHost(clean);
	const threadId = "thr_01J9CHAN000000000000000921";
	const [, card] = await ask(threadId);
	expect(card.chatId).toBe(String(OWNER_CHAT));
	expect(card.text.replaceAll("\\", "")).toContain(QUESTION);
	expect(buttons(card.markup)).toEqual(["Staging", "Production", "Other…"]);
	expect(await interactions(threadId)).toEqual([expect.objectContaining({ status: "open" })]);

	telegram.press(OWNER_CHAT, "Production");
	const answered = await until(async () => {
		const text = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		return text.includes("Deploying.") ? text : undefined;
	}, 45000);
	expect(answered).toContain("Target: Production");
	expect((await interactions(threadId)).map((i) => i.status)).toEqual(["answered"]);
}, 120000);

test("stopping a turn that waits on a question withdraws its card", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, telegram, ask, interactions } = await questionHost(clean);
	const threadId = "thr_01J9CHAN000000000000000922";
	const [messageId] = await ask(threadId);

	await host.call("thread.interrupt", { thread: threadId, queue: "keep" });
	const withdrawn = await until(() => {
		const message = telegram.messages.get(messageId);
		return message && buttons(message.markup).length === 0 ? message : undefined;
	}, 45000);
	expect(withdrawn.text).toContain("Withdrawn");
	expect(
		await until(async () => {
			const statuses = (await interactions(threadId)).map((i) => i.status);
			return statuses[0] === "cancelled" ? statuses : undefined;
		}),
	).toEqual(["cancelled"]);
	expect(() => telegram.press(OWNER_CHAT, "Production")).toThrow();
}, 120000);

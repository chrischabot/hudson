import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startResponses } from "../executive/fixtures/responses.ts";
import { connectTelegram, startChannelHost, startTelegramDouble, until } from "./driver.ts";

const OWNER_CHAT = 6161;
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as { call_id?: string; output?: string }[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

test("a held force push is carded to the owner's Telegram, allowed from the card, and runs once", async () => {
	await using clean = new AsyncDisposableStack();
	let marker = "";
	const model = startResponses((request) => {
		const output = outputOf(request, "push-1");
		if (output === undefined)
			return [
				{
					name: "exec_command",
					id: "push-1",
					args: {
						cmd: `echo run >> ${marker}; git push --force origin main; true`,
						yield_time_ms: 30000,
					},
				},
			];
		return `Push finished: ${output}`;
	});
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await connectTelegram(host, telegram, OWNER_CHAT);

	const threadId = "thr_01J9CHAN000000000000000901";
	marker = join(host.home, "push.log");
	await host.call("thread.create", { threadId, title: "Push", inferenceProfileId: PROFILE });
	await host.call("access.set", { threadId, setting: { level: "full" } });
	await host.call("thread.submit", { threadId, text: "Force push main." });

	const card = await until(
		() =>
			[...telegram.messages.values()].find((m) =>
				JSON.stringify(m.markup ?? {}).includes('"Allow"'),
			),
		45000,
	);
	expect(card.chatId).toBe(String(OWNER_CHAT));
	expect(card.text.replaceAll("\\", "")).toContain("git push --force");
	expect(existsSync(marker)).toBe(false);

	telegram.press(OWNER_CHAT, "Allow");
	const answered = await until(async () => {
		const text = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		return text.includes("Push finished:") ? text : undefined;
	}, 45000);
	expect(answered).toContain("Process exited with code 0");
	expect(readFileSync(marker, "utf8")).toBe("run\n");
	const { interactions } = (await host.call("interaction.list", { threadId })) as {
		interactions: { status: string }[];
	};
	expect(interactions.map((i) => i.status)).toEqual(["answered"]);
}, 120000);

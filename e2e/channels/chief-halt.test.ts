import { expect, test } from "bun:test";
import { startResponses } from "../executive/fixtures/responses.ts";
import {
	chiefThreadId,
	connectTelegram,
	createChief,
	profileId,
	startChannelHost,
	startTelegramDouble,
	until,
} from "./driver.ts";

const OWNER_CHAT = 6262;
const QUESTION = "Is the filing ready?";
const ANSWER = "The filing is ready for your review";
const HOUR_MS = 3_600_000;
const OTHER_WORK = "Sort the photo archive.";

test("a halted chief takes no turn and sends no briefing until the owner resumes it", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses((request) =>
		JSON.stringify(request.input).includes(QUESTION) ? ANSWER : "Noted.",
	);
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const hour = new Date().getUTCHours();
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`, {
		clockOffsetMs: hour < 9 ? (12 - hour) * HOUR_MS : 0,
	});
	clean.defer(host.stop);
	await createChief(host);

	expect(await host.call("chief.halt", { reason: "Owner is taking over" })).toEqual({
		halted: true,
		threadIds: [chiefThreadId],
	});
	expect((await host.call("chief.status")).halted).toBe(true);

	await connectTelegram(host, telegram, OWNER_CHAT);
	telegram.sendText(OWNER_CHAT, QUESTION);
	await until(async () => {
		const listed = await host.call("delivery.list", {
			threadId: chiefThreadId,
			states: ["pending"],
		});
		return (listed.deliveries as unknown[]).length > 0 ? true : undefined;
	});
	await host.pass(1_500);
	const fence = "thr_01J9CHAN000000000000000971";
	await host.call("thread.create", {
		threadId: fence,
		title: "Other work",
		inferenceProfileId: profileId,
	});
	await host.call("thread.submit", { threadId: fence, text: OTHER_WORK });
	await until(async () => {
		const entries = await host.call("thread.entries", {
			thread: fence,
			conversation: "active",
			bodies: "full",
		});
		return JSON.stringify(entries).includes("Noted.") ? true : undefined;
	}, 30000);
	const briefings = () =>
		telegram.calls.filter(
			(c) => c.method === "sendMessage" && String(c.body.text).startsWith("Good morning"),
		);
	const answered = () => [...telegram.messages.values()].some((m) => m.text === ANSWER);
	expect(model.requests.filter((body) => !body.includes(OTHER_WORK))).toEqual([]);
	expect(answered()).toBe(false);
	expect(briefings()).toHaveLength(0);
	const refused = await host.call("chief.briefing", { dispatch: true }).then(
		() => undefined,
		(error: unknown) => String(error),
	);
	expect(refused).toContain("The chief is halted");

	expect(await host.call("chief.resume")).toEqual({ halted: false, threadIds: [chiefThreadId] });
	expect((await host.call("chief.status")).halted).toBe(false);
	await until(() => (answered() ? true : undefined), 30000);
	await until(() => (briefings().length > 0 ? true : undefined));
	expect(model.requests.some((body) => body.includes(QUESTION))).toBe(true);
}, 90000);

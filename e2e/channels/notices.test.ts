import { expect, test } from "bun:test";
import { startResponses } from "../executive/fixtures/responses.ts";
import {
	chiefThreadId,
	connectTelegram,
	createChief,
	startChannelHost,
	startTelegramDouble,
	until,
} from "./driver.ts";

const OWNER_CHAT = 5151;
const hhmm = (hour: number) => `${String((hour + 24) % 24).padStart(2, "0")}:00`;

test("important notices are held through quiet hours, released as one summary, and replays stay idempotent", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses(() => "Noted.");
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);
	await connectTelegram(host, telegram, OWNER_CHAT);

	const hour = new Date().getUTCHours();
	await host.call("channel.notify.preferences", {
		quietHours: { start: hhmm(hour), end: hhmm(hour + 1) },
		timezone: "UTC",
	});
	const noticeSends = () =>
		telegram.calls.filter(
			(c) =>
				c.method === "sendMessage" &&
				c.body.text !== "Linked to Hudson" &&
				!String(c.body.text).startsWith("Good morning"),
		);

	const notices = [
		{ noticeId: "ntc_quiet_build", markdown: "Nightly build finished" },
		{ noticeId: "ntc_quiet_invoice", markdown: "Invoice 42 was paid" },
		{ noticeId: "ntc_quiet_backup", markdown: "Backup verified" },
	];
	const held = [];
	for (const notice of notices)
		held.push(await host.notify({ threadId: chiefThreadId, urgency: "important", ...notice }));
	expect(held.map((n) => n.disposition)).toEqual(["held", "held", "held"]);
	const routine = await host.notify({
		threadId: chiefThreadId,
		noticeId: "ntc_quiet_routine",
		urgency: "routine",
		markdown: "Disk usage is normal",
	});
	expect(routine.disposition).toBe("logged");

	await Bun.sleep(250);
	expect(noticeSends()).toHaveLength(0);
	const listed = await host.call("channel.notices.list", {});
	expect(
		(listed.notices as { noticeId: string; disposition: string }[])
			.filter((n) => notices.some((m) => m.noticeId === n.noticeId))
			.map((n) => n.disposition),
	).toEqual(["held", "held", "held"]);

	await host.advance(61 * 60_000);
	const summary = await until(() => noticeSends()[0]);
	const text = String(summary.body.text);
	expect(text).toStartWith("3 notices");
	expect(text.indexOf("Nightly build finished")).toBeLessThan(text.indexOf("Invoice 42 was paid"));
	expect(text.indexOf("Invoice 42 was paid")).toBeLessThan(text.indexOf("Backup verified"));
	expect(text).not.toContain("Disk usage is normal");
	expect(String(summary.body.chat_id)).toBe(String(OWNER_CHAT));

	const secondNotice = notices[1];
	const secondHeld = held[1];
	if (!secondNotice || !secondHeld) throw new Error("Missing second notice receipt");
	const replayed = await host.notify({
		threadId: chiefThreadId,
		urgency: "important",
		...secondNotice,
	});
	expect(replayed.seq).toBe(secondHeld.seq);
	await host.crash();
	await host.restart();
	await Bun.sleep(250);
	expect(noticeSends()).toHaveLength(1);

	const first = (await host.call("chief.briefing", {})).briefing as {
		body: string;
		digest: string;
		occurrenceKey: string;
	};
	const second = (await host.call("chief.briefing", {})).briefing as {
		body: string;
		digest: string;
		replayed: boolean;
	};
	expect(first.body).toContain("Good morning, Owner");
	expect(first.occurrenceKey).toStartWith("brief:");
	expect(second.digest).toBe(first.digest);
	expect(second.replayed).toBe(true);
	const briefings = telegram.calls.filter(
		(c) => c.method === "sendMessage" && String(c.body.text).startsWith("Good morning"),
	);
	expect(briefings.length).toBeLessThanOrEqual(1);
}, 90000);

test("a turn that calls notify reaches the owner's Telegram once, even when the runner replays the call", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses((request) => {
		const input = request.input as { call_id?: string; output?: string }[];
		const output = input.findLast((item) => item.call_id === "notice-1" && item.output)?.output;
		if (output === undefined)
			return [
				{
					name: "notify",
					id: "notice-1",
					args: { urgency: "urgent", markdown: "The staging database is down", fold_key: "db" },
				},
			];
		return `Told the owner: ${output}`;
	});
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await connectTelegram(host, telegram, OWNER_CHAT);

	const threadId = "thr_01J9CHAN000000000000000902";
	await host.call("thread.create", {
		threadId,
		title: "Ops",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	await host.call("thread.submit", { threadId, text: "Tell me if staging breaks." });
	const sent = await until(() =>
		telegram.calls.find(
			(c) => c.method === "sendMessage" && String(c.body.text).includes("staging database is down"),
		),
	);
	expect(String(sent.body.chat_id)).toBe(String(OWNER_CHAT));
	const answer = await until(async () => {
		const text = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		return text.includes("Told the owner:") ? text : undefined;
	});
	expect(answer).toContain("on its way to the owner now");
	const listed = (await host.call("channel.notices.list", {})).notices as {
		fromThreadId: string;
		urgency: string;
		disposition: string;
	}[];
	expect(listed.filter((n) => n.fromThreadId === threadId)).toEqual([
		expect.objectContaining({ urgency: "urgent", disposition: "sent" }),
	]);
	await host.crash();
	await host.restart();
	await Bun.sleep(250);
	expect(
		telegram.calls.filter((c) => String(c.body.text).includes("staging database is down")),
	).toHaveLength(1);
}, 90000);

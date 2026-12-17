import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

type Entry = { id: number; kind: string; payload: { text?: string } };
type TimerRows = { rows: { id: string; state: string; schedule: Record<string, unknown> }[] };

test("a thread timer fires after the runner is gone, once, and owner cancellation is idempotent", async () => {
	const fireAt = new Date(Date.now() + 15_000).toISOString();
	let firedAnswers = 0;
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title"))
			return JSON.stringify({ title: "Fern reminders" });
		if (raw.includes("Both reminders are set.")) {
			firedAnswers += 1;
			return "The ferns are watered.";
		}
		if (raw.includes("function_call_output")) return "Both reminders are set.";
		return [
			{
				name: "timer_create",
				id: "call-ferns",
				args: { schedule: { at: fireAt }, text: "Water the ferns." },
			},
			{
				name: "timer_create",
				id: "call-orchids",
				args: { schedule: { in: 90 }, text: "Mist the orchids." },
			},
		];
	});
	const host = await startHost(endpoint.url.origin);
	const entries = async (thread: string) =>
		(
			(await host.call("thread.entries", {
				thread,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] }
		).entries;
	try {
		const threadId = "thr_01J9MANT000000000000000401";
		await host.call("thread.create", { threadId, title: "Garden", inferenceProfileId: PROFILE });
		await host.call("thread.submit", {
			threadId,
			text: "Remind me shortly to water the ferns, and in ninety minutes to mist the orchids.",
		});
		await until(async () => {
			const list = await entries(threadId);
			return list.some((entry) => entry.payload.text === "Both reminders are set.")
				? list
				: undefined;
		}, 30000);

		const listed = (await host.call("thread.timers.list", { threadId })) as TimerRows;
		expect(listed.rows.map((row) => row.state)).toEqual(["active", "active"]);
		const orchids = listed.rows.find((row) => "in" in row.schedule);
		expect(orchids).toBeDefined();
		if (!orchids) {
			throw new Error("Expected orchids timer row");
		}

		await host.crash();
		await host.restart();

		const fired = await until(async () => {
			const list = await entries(threadId);
			return list.some((entry) => entry.payload.text === "The ferns are watered.")
				? list
				: undefined;
		}, 60000);
		expect(fired.filter((entry) => entry.payload.text === "Water the ferns.")).toHaveLength(1);

		await host.crash();
		await host.restart();
		const after = (await host.call("thread.timers.list", { threadId })) as TimerRows;
		expect(after.rows.map((row) => row.id)).toEqual([orchids.id]);

		expect(
			await host.call("thread.timers.control", { threadId, id: orchids.id, control: "pause" }),
		).toMatchObject({ state: "paused" });
		expect(
			await host.call("thread.timers.control", { threadId, id: orchids.id, control: "remove" }),
		).toMatchObject({ state: "ended" });
		expect(
			await host.call("thread.timers.control", { threadId, id: orchids.id, control: "remove" }),
		).toMatchObject({ state: "ended" });
		expect(((await host.call("thread.timers.list", { threadId })) as TimerRows).rows).toHaveLength(
			0,
		);

		const settled = await entries(threadId);
		expect(settled.filter((entry) => entry.payload.text === "Water the ferns.")).toHaveLength(1);
		expect(firedAnswers).toBe(1);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 150000);

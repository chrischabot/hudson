import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { watchAnswer, writes } from "./answer-stream.ts";
import { PERSONAL, PROFILE, startMorning } from "./morning.ts";

const WORDS = 200;
const WORD_MS = 16;
const HISTORY = 10_000;
const SEEN_MS = 150;
const OPEN_MS = 1_200;
const OPEN_BYTES = 400_000;
const TRIES = 3;

const p95 = (values: readonly number[]) =>
	Math.round(values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? Number.NaN);

test("each word of an answer is on the page a moment after the model writes it", async () => {
	await using clean = new AsyncDisposableStack();
	const written = new Map<string, number>();
	const { host } = await startMorning(clean, (request) => {
		const round = /Count round (\d)/u.exec(JSON.stringify(request.input))?.[1];
		return round === undefined
			? "Counting"
			: writes(async (write) => {
					write(`Round${round}: `);
					for (let index = 0; index < WORDS; index++) {
						written.set(`${round}w${index}x`, Date.now());
						write(`${round}w${index}x `);
						await Bun.sleep(WORD_MS);
					}
				});
	});
	const tries: number[] = [];
	while (tries.length < TRIES && !tries.some((value) => value < SEEN_MS)) {
		const round = tries.length;
		const threadId = `thr_${String(round + 1).padStart(26, "0")}`;
		await host.call("thread.create", { threadId, title: "Count", inferenceProfileId: PROFILE });
		const { page, send } = await chromeRoom(clean, host, threadId);
		const watched = await watchAnswer(page, `Round${round}:`);
		await send(`Count round ${round}`);
		await page.getByText(`${round}w${WORDS - 1}x`).waitFor();
		const { blank, shown } = await watched();
		expect(blank).toBe(0);
		const waits = [...written].flatMap(([word, at]) => {
			const seen = shown.find(([text]) => text.includes(word));
			return word.startsWith(`${round}w`) && seen ? [seen[1] - at] : [];
		});
		expect(waits).toHaveLength(WORDS);
		expect(shown.length).toBeGreaterThan(WORDS / 10);
		tries.push(p95(waits));
	}
	console.log("a written word is seen after", tries);
	expect(Math.min(...tries)).toBeLessThan(SEEN_MS);
}, 120_000);

test("a conversation with ten thousand messages opens on its newest ones without fetching the rest", async () => {
	await using clean = new AsyncDisposableStack();
	const { host } = await startMorning(clean, async () => "Noted.");
	await host.call("thread.create", {
		threadId: PERSONAL,
		title: "Long",
		inferenceProfileId: PROFILE,
	});
	await host.call("thread.submit", { thread: PERSONAL, text: "Hello" });
	await until(async () =>
		JSON.stringify(
			await host.call("thread.entries", {
				thread: PERSONAL,
				conversation: "active",
				bodies: "full",
			}),
		).includes("run_end")
			? true
			: undefined,
	);
	await host.halt();
	{
		using db = new Database(join(host.home, "threads", PERSONAL, "thread.sqlite"));
		db.run("PRAGMA busy_timeout = 10000");
		db.run(
			"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?1), base AS (SELECT MAX(id) AS id, MAX(commit_seq) AS seq, MAX(conversation_id) AS conversation FROM thread_entries) INSERT INTO thread_entries(id,conversation_id,commit_seq,kind,created_ms,payload_json,search_text) SELECT base.id+i,base.conversation,base.seq,CASE i%2 WHEN 1 THEN 'user' ELSE 'assistant' END,?2-(?1-i)*1000,json_object('text',CASE i%2 WHEN 1 THEN 'Question '||i ELSE 'Answer '||i||'. '||?3 END),'' FROM n, base",
			[
				HISTORY,
				Date.now(),
				"What was measured, and what it means for the people waiting. ".repeat(8),
			],
		);
	}
	await host.restart();
	const { page } = await chromeRoom(clean, host, PERSONAL);
	const newest = page.getByText(`Answer ${HISTORY}.`);
	await newest.waitFor();
	const url = page.url();
	let bytes = 0;
	page.on("response", async (response) => {
		if (new URL(response.url()).pathname === "/room/events")
			bytes += (await response.body().catch(() => Buffer.alloc(0))).length;
	});
	const tries: number[] = [];
	while (tries.length < TRIES && !tries.some((value) => value < OPEN_MS)) {
		await page.goto("about:blank");
		bytes = 0;
		const from = performance.now();
		await page.goto(url, { waitUntil: "commit" });
		await newest.waitFor();
		tries.push(Math.round(performance.now() - from));
		await page.waitForLoadState("load");
		expect(bytes).toBeLessThan(OPEN_BYTES);
	}
	console.log("ten thousand messages open after", tries, "with", bytes, "bytes");
	expect(Math.min(...tries)).toBeLessThan(OPEN_MS);
	const oldest = page.getByText(`Question ${HISTORY - 399}`, { exact: true });
	await until(async () => {
		if ((await oldest.count()) > 0) return true;
		await page.getByRole("button", { name: "Load earlier messages" }).click();
		return undefined;
	}, 30_000);
}, 120_000);

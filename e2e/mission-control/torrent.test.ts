import { expect, test } from "bun:test";
import type { Development, InboxCoverage, InboxItem } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { fieldnotes, floodedMorning, PAUSE } from "./flood.ts";

const TOTAL = Number(process.env.HUDSON_TORRENT ?? 1_500);
const FIRST = "First collection imported";
const LAST = "another person's private notes in my export";

test(
	"MC03 MC16 MC51 A03 A66 a torrent of messages keeps the first one that was promised and the last one that matters, and never says it is caught up in between",
	async () => {
		await using clean = new AsyncDisposableStack();
		const { connect, deliver, groups, hears, host } = await floodedMorning(clean);
		for (const source of ["support", "import-receipt", "social"]) await connect(source);
		const packet = (id: string, source: string, body: string, topic: string) => ({
			id,
			source,
			body,
			topic,
			revision: 1,
		});
		const list = async () =>
			(await host.call("inbox.list", {})) as unknown as {
				readonly items: readonly InboxItem[];
				readonly coverage: InboxCoverage;
			};
		const post = `decision:${fieldnotes.id}/effect:${PAUSE}`;
		await until(async () =>
			(await list()).items.some(({ itemId }) => itemId === post) ? true : undefined,
		);
		const { page } = await chromeRoom(clean, host, fieldnotes.manager);
		await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
		const subjects = page.locator('[data-slot="inbox-subject"]');
		await subjects.first().waitFor();
		const shown = await subjects.allTextContents();

		const routine = Array.from({ length: TOTAL - 2 }, (_, i) =>
			packet(`r-${i}`, i % 3 === 0 ? "support" : "social", `Routine note ${i % 40}`, `t-${i % 12}`),
		);
		expect(await deliver([packet("first", "import-receipt", FIRST, "import")])).toBe(1);
		expect(await deliver(routine)).toBe(routine.length);
		await deliver(routine.slice(0, 200));
		expect(await deliver([packet("last", "support", LAST, "privacy")])).toBe(1);

		const coming = page.getByText(/New messages are still coming in\./u);
		await coming.waitFor({ timeout: 30_000 });
		expect((await list()).coverage.complete).toBe(false);
		expect(await page.getByText(/all caught up/u).count()).toBe(0);
		expect(await subjects.allTextContents()).toEqual(shown);
		const started = performance.now();
		const slowest = { ms: 0 };
		const total = async () => (await groups()).reduce((sum, { count }) => sum + count, 0);
		await until(
			async () => {
				const at = performance.now();
				await list();
				slowest.ms = Math.max(slowest.ms, performance.now() - at);
				await Bun.sleep(500);
				return (await total()) >= TOTAL ? true : undefined;
			},
			TOTAL * 120 + 60_000,
		);
		expect(await total()).toBe(TOTAL);
		console.log(
			`${TOTAL} read in ${Math.round((performance.now() - started) / 1000)} s, slowest list ${Math.round(slowest.ms)} ms`,
		);
		await coming.waitFor({ state: "detached", timeout: 60_000 });

		await hears(LAST);
		await until(async () =>
			(await list()).items.some(({ itemId }) => itemId.endsWith("/privacy")) ? true : undefined,
		);
		await until(async () => {
			const { developments } = (await host.call("inbox.recap", {
				scope: fieldnotes.id,
			})) as unknown as { readonly developments: readonly Development[] };
			return developments.filter(({ text }) => text.includes("The first import worked")).length ===
				1
				? true
				: undefined;
		}, 60_000);
		const { items } = await list();
		expect(items.map(({ itemId }) => itemId.split("/").at(-1)).sort()).toEqual([
			`effect:${PAUSE}`,
			"privacy",
		]);
	},
	TOTAL * 150 + 240_000,
);

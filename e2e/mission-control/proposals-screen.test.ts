import { expect, test } from "bun:test";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { desk, type Turn, tool } from "./asks.ts";
import { type Morning, PROJECTS, startMorning } from "./morning.ts";
import { publishPages, VALID } from "./versions.ts";

const { finance } = PROJECTS;
const itemId = (id: string) => `decision:${finance.id}/${id}`;
const price = (question: string) => ({
	decisionId: "price",
	question,
	options: ["£5 a person", "£7 a person"],
	recommendation: "£5 a person",
	detail: JSON.stringify({
		title: "Team pricing",
		why: "It matches what people told us they would pay.",
		doubt: "The adoption number is a guess.",
		waiting: "The pricing page can’t go live until this is set.",
		outcomes: [
			{ option: 0, result: "The page goes live tomorrow." },
			{ option: 1, result: "The page goes live tomorrow.", risk: "Three teams said no." },
		],
		view: {
			kind: "amount",
			result: "Monthly revenue",
			currency: "GBP",
			per: "month",
			inputs: [
				{ id: "people", label: "Eligible people", unit: "count", value: 100, basis: "observed" },
				{ id: "adoption", label: "Take it up", unit: "percent", value: 10, basis: "assumed" },
				{ id: "price", label: "Price a person", unit: "money", value: 5, basis: "assumed" },
			],
			plans: [
				{ option: 0, values: { price: 5 } },
				{ option: 1, values: { price: 7 } },
			],
		},
	}),
});

const front =
	(asks: Readonly<Record<string, () => Record<string, unknown>>>, answer = "") =>
	(turn: Turn, role: string) => {
		if (role !== "manager") return undefined;
		for (const [words, args] of Object.entries(asks))
			if (turn.text.includes(words) && turn.output(words) === undefined)
				return tool("decision_propose", words, args());
		return answer && turn.text.includes("What would change your mind?") ? answer : undefined;
	};
const say = (host: Morning["host"], text: string) =>
	host.call("thread.submit", { thread: finance.manager, text });
const settled = (host: Morning["host"], id: string, tab: string) =>
	until(async () => {
		const { item } = (await host.call("inbox.get", { itemId: itemId(id) })) as unknown as {
			readonly item: InboxItem | null;
		};
		return item?.tab === tab ? item : undefined;
	}, 60_000);
const inboxAt = (page: Page, id: string) =>
	page.goto(new URL(`/needs-you?item=${encodeURIComponent(itemId(id))}`, page.url()).href);

test("MC04 a person tries their own numbers, asks what would change the advice, is interrupted and comes back to all of it", async () => {
	await using clean = new AsyncDisposableStack();
	const { host } = await startMorning(
		clean,
		desk({
			missions: {},
			front: front(
				{
					"Ask about the price": () => price("What should a team pay each month?"),
					"Support said something": () =>
						price("What should a team pay, now Support needs a discount?"),
				},
				"If fewer than eight in a hundred take it up, £7 is better.",
			),
		}),
	);
	await say(host, "Ask about the price");
	await settled(host, "price", "needs_you");
	const { page } = await chromeRoom(clean, host, finance.manager);
	await inboxAt(page, "price");
	const main = page.getByRole("main");
	await main.getByText("£50 a month").first().waitFor();
	await main.getByText("£70 a month").waitFor();
	expect(await main.getByText("£5 a person", { exact: true }).count()).toBe(1);
	const adoption = main.getByRole("spinbutton", { name: /Take it up/u });
	await adoption.fill("20");
	await main.getByRole("status").or(main.locator("output")).getByText("£100 a month").waitFor();
	await main.getByRole("spinbutton", { name: /Price a person/u }).fill("");
	await main.getByText("Not known without price a person").waitFor();
	await main.getByRole("spinbutton", { name: /Price a person/u }).fill("6");
	await main.getByText("£120 a month").waitFor();

	await main.getByRole("button", { name: /^Reply to your product manager/u }).click();
	const reply = main.getByRole("textbox", { name: "Reply to your product manager" });
	await reply.fill("What would change your mind?");
	await page.waitForTimeout(700);
	await page.goto(new URL("/chats", page.url()).href);
	await host.crash();
	await host.restart();
	await inboxAt(page, "price");
	await main.getByText("£120 a month").waitFor({ timeout: 60_000 });
	expect(await reply.inputValue()).toBe("What would change your mind?");
	await main.getByRole("button", { name: "Send to your product manager" }).click();
	const talk = main.getByRole("list", { name: "What you asked" });
	await talk.getByText("What would change your mind?").waitFor();
	await talk.getByText("If fewer than eight in a hundred take it up, £7 is better.").waitFor();
	const heard = JSON.stringify(
		await host.call("thread.entries", {
			thread: finance.manager,
			conversation: "active",
			bodies: "full",
		}),
	);
	expect(heard).toContain("Take it up 20%, Price a person £6: £120 a month");
	expect(await settled(host, "price", "needs_you")).toMatchObject({ status: "Decision needed" });

	await say(host, "Support said something");
	await main.getByText("This changed since you opened it.").waitFor({ timeout: 60_000 });
	expect(await main.getByRole("button", { name: "Send answer" }).count()).toBe(0);
	await main.getByRole("button", { name: "I’ve read the change" }).click();
	await main.getByText("The question changed since you tried this.").waitFor();
	await talk.getByText("This was about an earlier version of the question.").waitFor();
	await main.getByRole("radio", { name: "£7 a person" }).check();
	await main.getByRole("button", { name: "Send answer" }).click();
	await settled(host, "price", "closed");
	await main.getByText("Decided: £7 a person").waitFor();
	expect(new URL(page.url()).searchParams.get("item")).toBe(itemId("price"));
}, 200_000);

test("MC09 one question can be worked on beside the conversation and is answered once for both places", async () => {
	await using clean = new AsyncDisposableStack();
	const { host } = await startMorning(
		clean,
		desk({
			missions: {},
			front: front({ "Ask about the price": () => price("What should a team pay each month?") }),
		}),
	);
	await say(host, "Ask about the price");
	await settled(host, "price", "needs_you");
	const { composer, page } = await chromeRoom(clean, host, finance.manager);
	await page.getByRole("button", { name: /Team pricing/u }).click();
	const beside = page.getByRole("complementary", { name: "Team pricing" });
	await beside.getByRole("radio", { name: "£5 a person" }).waitFor();
	await composer.fill("Half a thought");
	await beside.getByRole("spinbutton", { name: /Take it up/u }).fill("30");
	await beside.getByText("£150 a month").waitFor();
	await page.waitForTimeout(700);
	await page.reload();
	await beside.getByText("£150 a month").waitFor();
	expect(await composer.inputValue()).toBe("Half a thought");
	await beside.getByRole("button", { name: "Close the question" }).click();
	await beside.waitFor({ state: "hidden" });

	await inboxAt(page, "price");
	const main = page.getByRole("main");
	await main.getByText("£150 a month").waitFor();
	await main.getByRole("button", { name: /^Open the conversation with/u }).click();
	await page.waitForURL((url) => url.pathname === `/p/${finance.id}`);
	await beside.getByText("£150 a month").waitFor();
	await beside.getByRole("button", { name: "Send answer" }).click();
	await beside.getByText("Decided: £5 a person").waitFor();
	expect(await settled(host, "price", "closed")).toMatchObject({
		disposition: "Decided: £5 a person",
	});
	expect(new URL(page.url()).pathname).toBe(`/p/${finance.id}`);
	await page
		.getByRole("navigation", { name: "Back to Inbox" })
		.getByRole("button", { name: "Inbox" })
		.click();
	await page.waitForURL((url) => url.pathname === "/needs-you");
	await main.getByText("Decided: £5 a person").waitFor();
}, 200_000);

test("MC33 two versions are tried side by side with the same input, together or apart, and neither trial decides anything", async () => {
	await using clean = new AsyncDisposableStack();
	const pages: string[] = [];
	const morning = await startMorning(
		clean,
		desk({
			missions: publishPages.missions,
			workers: publishPages.workers,
			front: front({
				"Ask about duplicates": () => ({
					decisionId: "duplicates",
					question: "What should happen to duplicates?",
					options: ["Keep both", "Stop the import"],
					detail: JSON.stringify({
						title: "Import with duplicates",
						view: {
							kind: "versions",
							versions: [
								{ option: 0, digest: pages[0], name: "Keep both" },
								{ option: 1, digest: pages[1], name: "Stop the import" },
							],
						},
					}),
				}),
			}),
		}),
	);
	const { host } = morning;
	pages.push(...(await publishPages.run(morning, "finance")));
	await say(host, "Ask about duplicates");
	const before = await settled(host, "duplicates", "needs_you");
	const { page } = await chromeRoom(clean, host, finance.manager);
	await inboxAt(page, "duplicates");
	await page.getByRole("button", { name: "Try them side by side" }).click();
	const both = page.frameLocator('iframe[title="Keep both"][data-slot="review-frame"]');
	const stop = page.frameLocator('iframe[title="Stop the import"][data-slot="review-frame"]');
	await both.getByRole("textbox", { name: "List name" }).fill("October");
	await until(async () =>
		(await stop.getByRole("textbox", { name: "List name" }).inputValue()) === "October"
			? true
			: undefined,
	);
	await both.getByRole("button", { name: "Import" }).click();
	await both.getByText(`${VALID + 2} imported, 2 people twice`).waitFor();
	await stop.getByText("Stopped. 0 imported, 2 to fix").waitFor();
	await page.getByRole("button", { name: "Move together" }).click();
	await stop.getByRole("textbox", { name: "List name" }).fill("November");
	await page.waitForTimeout(500);
	expect(await both.getByRole("textbox", { name: "List name" }).inputValue()).toBe("October");
	await page.keyboard.press("Escape");
	await page.getByRole("radio", { name: "Keep both" }).waitFor();
	expect((await settled(host, "duplicates", "needs_you")).revision).toBe(before.revision);
}, 200_000);

import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { everyWay } from "./access.ts";
import { fieldnotes, HOLD, RULE, writingMorning } from "./writing.ts";

const OWN = "Private: Ada is about to leave, so go easy on her list.";

test("J71 the owner stays in the project, writes, sends one sentence, tries what came back, is interrupted mid-sentence, and saves an idea of their own", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await writingMorning(clean);
	const { ask, heard, host, open, pages, script } = morning;
	const { composer, page } = await chromeRoom(clean, host, fieldnotes.manager);
	await page.setViewportSize({ width: 1632, height: 1020 });
	await page.goto(new URL(`/p/${fieldnotes.id}`, page.url()).href);
	await composer.fill("Half a thought");
	await page.getByRole("button", { name: "Plan", exact: true }).click();
	const plan = page.getByRole("complementary", { name: "Plan" });
	await plan.getByRole("heading", { name: "Bringing in a list" }).waitFor();
	const focused = () =>
		page.evaluate(() => {
			const now = document.activeElement;
			return now?.getAttribute("aria-label") ?? now?.textContent ?? "";
		});
	const nowOn = (name: string | RegExp) =>
		until(async () => ((await focused()).match(name) ? true : undefined), 20_000);

	await plan.getByRole("button", { name: "Keep writing…" }).focus();
	await page.keyboard.press("Enter");
	await nowOn("Your words");
	await page.keyboard.type(OWN);
	await page.keyboard.press("Tab");
	await page.keyboard.press("Tab");
	await page.keyboard.press("Enter");
	await plan.getByText(OWN).first().waitFor();
	expect((await open()).blocks.at(-1)?.text).toBe(OWN);

	const rule = plan
		.locator('[data-slot="document-block"]')
		.filter({ hasText: "Support asked for one thing." });
	await rule.getByText(RULE).evaluate((element, words) => {
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			const node = walker.currentNode as Text;
			const at = node.data.indexOf(words);
			if (at < 0) continue;
			const range = document.createRange();
			range.setStart(node, at);
			range.setEnd(node, at + words.length);
			getSelection()?.removeAllRanges();
			getSelection()?.addRange(range);
		}
	}, RULE);
	await rule.hover();
	await rule.getByRole("button", { name: /^Ask about/u }).click();
	await nowOn("Your question or idea");
	expect(await rule.getByRole("textbox", { name: "The part you’re sending" }).inputValue()).toBe(
		RULE,
	);
	script.suggest = {
		edits: [
			{ find: "stop the import", replace: "hold that person for review", why: "The rest get in." },
		],
		show: { digest: pages[2], label: "Hold the conflicts" },
	};
	await page.keyboard.type("What if we keep going and only stop for these?");
	await rule.getByRole("button", { name: "Make one to try" }).click();
	await rule.getByRole("button", { name: "Use “hold that person for review”" }).waitFor({
		timeout: 60_000,
	});
	expect(await composer.inputValue()).toBe("Half a thought");
	expect(heard.join(" ")).not.toContain("Ada is about to leave");

	expect(await everyWay(page, "plan", '[data-slot="document-panel"]')).toEqual([]);
	await rule.getByRole("button", { name: "Try Hold the conflicts" }).click();
	const trial = page.frameLocator('iframe[data-slot="review-frame"]');
	await trial.getByRole("button", { name: "Import" }).click();
	await trial.getByText("8 imported, 2 held, 0 overwritten").waitFor();
	await page.keyboard.press("Escape");
	await rule.getByRole("button", { name: "Use “hold that person for review”" }).click();
	await rule.getByText("hold that person for review.").waitFor();
	await plan.getByRole("button", { name: "Undo", exact: true }).click();
	await rule.getByText("stop the import.").first().waitFor();

	await rule.hover();
	await rule.getByRole("button", { name: /^Edit/u }).click();
	await nowOn("Your words");
	const editor = plan.getByRole("textbox", { name: "Your words" });
	await editor.fill(HOLD.slice(0, 24));
	await ask("finance", "budget", "Can Finance move tonight?", ["Yes", "No"]);
	await page.goto(new URL("/needs-you", page.url()).href);
	await page.getByRole("button", { name: "Can Finance move tonight?" }).waitFor();
	await host.crash();
	await host.restart();
	await page.goBack();
	await editor.waitFor({ timeout: 60_000 });
	await nowOn("Your words");
	expect(await editor.inputValue()).toBe(HOLD.slice(0, 24));
	await editor.fill(HOLD);

	const other = await page.context().newPage();
	await other.goto(page.url());
	const there = other.getByRole("complementary", { name: "Plan" });
	await there.getByRole("textbox", { name: "Your words" }).fill("Stop, but say who.");
	await there.getByRole("button", { name: "Done", exact: true }).click();
	await there.getByText("Stop, but say who.").waitFor();
	await other.close();
	await plan.getByRole("button", { name: "Done", exact: true }).click();
	await plan.getByText("In your other window:").waitFor();
	await plan.getByText("Stop, but say who.").waitFor();
	await plan.getByRole("button", { name: "Keep mine" }).click();
	await plan.getByText(HOLD).first().waitFor();
	await plan.getByText("Made before you changed this").waitFor();

	const own = plan.locator('[data-slot="document-block"]').filter({ hasText: OWN });
	await own.hover();
	await own.getByRole("button", { name: /^Edit/u }).click();
	await editor.fill("");
	await plan.getByRole("textbox", { name: "Why" }).fill("Nobody waits for two conflicts.");
	await plan.getByRole("button", { name: "Save to the plan" }).click();
	await plan.getByText("Saved to the plan. Nothing else has started.").waitFor();
	expect((await open()).versions[0]).toMatchObject({
		by: "you",
		why: "Nobody waits for two conflicts.",
	});
	expect((await open()).blocks.map(({ text }) => text)).not.toContain(OWN);
	await page.reload();
	await plan.getByText(HOLD).first().waitFor();
	expect(await plan.getByRole("button", { name: "Save to the plan" }).count()).toBe(0);
	await plan.getByRole("button", { name: "Close the plan" }).click();
	await plan.waitFor({ state: "detached" });
	expect(await composer.inputValue()).toBe("Half a thought");
}, 280_000);

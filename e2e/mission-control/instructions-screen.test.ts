import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { finance, instructedMorning, RULE } from "./instructions.ts";

const DAYS = ["Tuesday 5 January", "Tuesday 29 December"] as const;

test("J72 the owner agrees to an instruction, sees what it settled, takes one back and ends it", async () => {
	await using clean = new AsyncDisposableStack();
	const { ask, estimate, host, list, propose, say } = await instructedMorning(clean);
	await propose();
	const { page } = await chromeRoom(clean, host, finance.manager);
	await page.setViewportSize({ width: 1632, height: 1020 });
	const at = (id: string) =>
		new URL(`/needs-you?item=${encodeURIComponent(`decision:${finance.id}/${id}`)}`, page.url())
			.href;
	await page.goto(at("rule"));
	const main = page.getByRole("main");
	await main.getByText(RULE.example).waitFor();
	await main.getByText(RULE.except).waitFor();
	await main.getByRole("button", { name: "Yes, use this" }).click();
	const rule = await until(async () => (await list())[0], 60_000);

	const settle = (id: string) =>
		say(
			finance,
			`Estimate ${id}`,
			"decision_propose",
			estimate(id, `When does ${id} end?`, DAYS, {
				settledBy: {
					instruction: rule.instructionId,
					option: 0,
					because: "Five working days after 24 December.",
				},
			}),
		);
	await settle("invoices");
	await settle("refunds");
	await ask("fieldnotes", "name", "What should the release be called?", ["October", "Autumn"]);
	await page.goto(new URL("/needs-you", page.url()).href);
	await page.getByRole("button", { name: "What should the release be called?" }).waitFor();
	expect(await page.getByRole("button", { name: "When does invoices end?" }).count()).toBe(0);

	await page.goto(at("refunds"));
	const why = main.getByRole("group", { name: "Your instruction" });
	await why.getByText("Five working days after 24 December.").waitFor();
	await main.getByText(`Settled by your instruction: ${DAYS[0]}`).waitFor();
	await why.getByRole("button", { name: "Ask me this one" }).focus();
	await page.keyboard.press("Enter");
	await main.getByText(`Not covered by your instruction: ${DAYS[0]}`).waitFor();

	await page.goto(new URL(`/p/${finance.id}?plan=1`, page.url()).href);
	const advance = page.getByRole("region", { name: "Settled in advance" });
	const mine = advance.getByRole("article", { name: RULE.words });
	await mine.getByText("Settled 2 questions").click();
	await mine.getByText("You took this one back").waitFor();
	await mine.getByRole("button", { name: "When does invoices end?" }).click();
	const beside = page.getByRole("complementary", { name: "When does invoices end?" });
	await beside.getByText("Five working days after 24 December.").waitFor();
	await page.goBack();
	await mine.getByRole("button", { name: /^Change/u }).click();
	const form = advance.getByRole("form", { name: "Instruction" });
	await form.getByRole("textbox", { name: "Still ask when" }).fill("money leaves the account");
	await host.crash();
	await host.restart();
	await page.reload();
	await form.waitFor({ timeout: 60_000 });
	expect(await form.getByRole("textbox", { name: "Still ask when" }).inputValue()).toBe(
		"money leaves the account",
	);
	expect((await list())[0]?.version).toBe(1);
	await form.getByRole("button", { name: "Save" }).click();
	await mine.getByText("money leaves the account").waitFor();
	await mine.getByRole("button", { name: /^End/u }).click();
	await mine.waitFor({ state: "detached" });
	expect((await list())[0]).toMatchObject({ version: 2, active: false });

	await advance.getByRole("button", { name: "Settle something in advance…" }).click();
	await form
		.getByRole("textbox", { name: "From now on" })
		.fill("Round estimates up to a full day.");
	expect(await form.getByRole("button", { name: "Save" }).isDisabled()).toBe(true);
	await form.getByRole("textbox", { name: "For example" }).fill("Six hours is one day.");
	await form.getByRole("textbox", { name: "Still ask when" }).fill("it is under an hour");
	await form.getByRole("button", { name: "Save" }).click();
	await advance.getByRole("article", { name: "Round estimates up to a full day." }).waitFor();
}, 240_000);

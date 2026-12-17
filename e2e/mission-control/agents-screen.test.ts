import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { everyWay } from "./access.ts";
import { crew, dispatchTeam, installAgents } from "./crew.ts";
import { PROJECTS, startMorning } from "./morning.ts";

const go = (page: Page, path: string) => page.goto(new URL(path, page.url()).href);
const focused = (target: Locator) =>
	until(async () =>
		(await target.evaluate((node) => node === document.activeElement)) ? true : undefined,
	);
const picker = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });

test("J37 a person changes who builds and who reviews from the team line, by keyboard, and only waiting work moves", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const { reply } = crew({
		builders: ["Finish dates [wait]", "Team status [wait]", "Old links [wait]"],
		reviewers: ["Check the numbers."],
	});
	const morning = await startMorning(clean, reply, { agents: agents.bin });
	const { host } = morning;
	const folder = join(agents.root, "work-claude");
	await mkdir(folder);
	await host.call("agents.save", { harness: "claude", label: "Work", directory: folder });
	await host.call("agents.save", { harness: "antigravity", profileId: "default", atOnce: 1 });
	await host.call("agents.save", { harness: "codex", profileId: "default", atOnce: 1 });
	await dispatchTeam(
		morning,
		[
			{ stage: "build", count: 3, agent: "Gemini 2.5 Pro" },
			{ stage: "review", count: 1, agent: "Opus" },
		],
		{ show_first: true },
	);
	const { page } = await chromeRoom(clean, host, PROJECTS.finance.manager);
	await go(page, "/needs-you");
	await page
		.getByRole("listitem")
		.filter({ hasText: "Which Opus should review this?" })
		.getByRole("button", { name: "Plan the office move." })
		.click();
	const team = page.getByText("Team", { exact: true });
	await team.click();
	const build = page.getByRole("button", { name: /^Build with 3 × Gemini 2\.5 Pro/u });
	const review = page.getByRole("button", { name: /^Review with 1 × /u });

	await review.click();
	const reviewing = picker(page, "Review with");
	const search = reviewing.getByRole("searchbox", { name: "Find a model" });
	expect(await search.inputValue()).toBe("Opus");
	await search.fill("opus 4.5");
	await reviewing.getByRole("status").filter({ hasText: "2 matches" }).waitFor();
	expect(await everyWay(page, "agent picker", '[role="dialog"]')).toEqual([]);
	const work = reviewing.getByRole("button", {
		name: "Claude Opus 4.5, Claude Code · Work",
		exact: true,
	});
	await reviewing.getByRole("button", { name: /^Favorite .+Claude Code · Work$/u }).click();
	await page.keyboard.press("Escape");
	await reviewing.waitFor({ state: "detached" });
	await focused(review);

	await page.keyboard.press("Enter");
	await search.fill("");
	await reviewing.getByRole("heading", { name: "Favorites" }).waitFor();
	await page.keyboard.press("ArrowDown");
	await focused(work);
	await page.keyboard.press("Enter");
	await reviewing.getByText("Can Claude Code · Work work on this?").waitFor();
	await page.keyboard.press("Escape");
	await focused(work);
	await page.keyboard.press("Enter");
	await reviewing.getByRole("button", { name: "Just this once" }).click();
	await page.getByRole("heading", { name: /^Can Gemini 2\.5 Pro/u }).waitFor();
	await team.click();
	await page.getByRole("button", { name: /^Review with 1 × Claude Opus 4\.5/u }).waitFor();

	await build.click();
	const building = picker(page, "Build with");
	await building.getByRole("searchbox", { name: "Find a model" }).fill("gemini 2.5");
	await page.keyboard.press("Enter");
	await building.getByRole("button", { name: "Yes, for this project" }).click();
	await building.waitFor({ state: "detached" });

	await go(page, "/needs-you?tab=in_progress");
	await page.getByRole("tabpanel").getByText("Antigravity", { exact: true }).waitFor();
	await page.getByRole("button", { name: "Plan the office move.", exact: true }).click();
	await page.getByRole("button", { name: /Builder · Working$/u }).waitFor();
	expect(
		await page.getByRole("button", { name: /Builder · Waiting for a free place$/u }).count(),
	).toBe(2);
	await build.click();
	await building.getByText("Changes the 2 that haven’t started.").waitFor();
	await building.getByRole("searchbox", { name: "Find a model" }).fill("codex 5.2");
	await building
		.getByRole("button", { name: /^GPT.+Codex$/u })
		.first()
		.click();
	await building.getByRole("button", { name: "Yes, for this project" }).click();
	await page.getByRole("button", { name: /^Build with 3 × GPT/u }).waitFor();
	await until(async () =>
		(await agents.events()).some((event) => event.harness === "codex" && event.event === "spawn")
			? true
			: undefined,
	);
	expect(
		(await agents.events()).filter(
			(event) => event.harness === "antigravity" && event.event === "spawn",
		),
	).toHaveLength(1);

	await page.getByRole("button", { name: /^Chat with Gemini 2\.5 Pro.+Working$/u }).click();
	await page
		.getByText("Finish dates")
		.or(page.getByText("Team status"))
		.or(page.getByText("Old links"))
		.first()
		.waitFor();
	await page.getByPlaceholder("Reply to Gemini 2.5 Pro…").waitFor();
	expect(await page.getByText("hudson_message").count()).toBe(0);
	await page.getByRole("button", { name: "More thread actions" }).click();
	expect(await page.getByRole("button", { name: /Switch agent/u }).count()).toBe(0);
	await page
		.getByRole("navigation", { name: "Back to Inbox" })
		.getByRole("button", { name: "Inbox" })
		.click();
	await build
		.or(page.getByRole("button", { name: /^Build with 3 × GPT/u }))
		.first()
		.waitFor();
}, 240_000);

test("J36 an ordinary chat moves to another agent and back, and takes the conversation along", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	const morning = await startMorning(clean, async () => "Thursday still works.", {
		agents: agents.bin,
	});
	const { threadId } = (await morning.host.call("thread.create", {
		title: "Move plan",
		inferenceProfileId: profileId,
	})) as {
		threadId: string;
	};
	const { page } = await chromeRoom(clean, morning.host, threadId);
	const say = async (text: string, answer: string) => {
		await page.getByRole("textbox", { name: "Message composer" }).fill(text);
		await page.getByRole("button", { name: "Send message" }).click();
		await page.getByText(answer).first().waitFor();
		await page.getByText("Running", { exact: true }).waitFor({ state: "detached" });
	};
	await say("Is Thursday safe?", "Thursday still works.");
	await page.getByRole("button", { name: "More thread actions" }).click();
	await page.getByRole("button", { name: "Switch agent…" }).click();
	const talking = picker(page, "Talk with");
	await talking.getByRole("heading", { name: "Antigravity Starts fresh" }).waitFor();
	await talking.getByRole("searchbox", { name: "Find a model" }).fill("opus 4.5");
	await page.keyboard.press("Enter");
	const chip = page.getByRole("button", { name: "Claude Opus 4.5. Switch agent" });
	await chip.waitFor();
	expect(await page.getByPlaceholder("Reply to Claude Opus 4.5…").count()).toBe(1);
	await say("And Friday?", "claude answered.");
	const prompt = (await agents.events()).find((event) => event.event === "prompt");
	expect(prompt?.text).toContain("Is Thursday safe?");
	expect(prompt?.cwd ?? "").not.toContain("-work/");
	await chip.click();
	await talking.getByRole("button", { name: "Hudson", exact: true }).click();
	await chip.waitFor({ state: "detached" });
	await page.getByPlaceholder("Reply to Hudson…").waitFor();
}, 240_000);

test("J36 accounts are added, named, limited, signed in and removed in Settings without touching their folders", async () => {
	await using clean = new AsyncDisposableStack();
	const agents = await installAgents(clean);
	await agents.mark("signed-out-codex");
	const morning = await startMorning(clean, async () => "Fine.", { agents: agents.bin });
	const folder = join(agents.root, "work-claude");
	await mkdir(folder);
	const { page } = await chromeRoom(clean, morning.host, PROJECTS.finance.manager);
	await go(page, "/settings/models");
	const list = page.getByRole("group", { name: "Your accounts" });
	const row = (name: string) => list.locator("details").filter({ hasText: name });
	await row("Codex").getByText("Needs you to sign in").waitFor();
	await row("Codex").getByRole("button", { name: "Sign in" }).click();
	await page.getByText("Enter ABCD-12345 on the page that opens.").waitFor();
	expect(await page.getByRole("link", { name: "Open the page" }).getAttribute("href")).toBe(
		"https://auth.fixture.test/codex/device",
	);
	await row("Codex").getByText("Signed in").waitFor();

	await row("Antigravity").locator("summary").click();
	await row("Antigravity").getByRole("button", { name: "Sign in" }).click();
	await page.getByRole("textbox", { name: "Code from the page" }).fill("fixture-code");
	await page.getByRole("button", { name: "Finish" }).click();
	await page.getByText("Signed in.", { exact: true }).waitFor();

	await page.getByText("Add another account").click();
	const add = page.getByRole("form", { name: "Add" });
	await add.getByRole("textbox", { name: "Name" }).fill("Work");
	await add.getByRole("textbox", { name: "Folder" }).fill(join(folder, "nowhere"));
	await add.getByRole("button", { name: "Add" }).click();
	await page.getByText("Choose a folder that exists on this computer.").waitFor();
	await add.getByRole("textbox", { name: "Folder" }).fill(folder);
	await add.getByRole("button", { name: "Add" }).click();
	await row("Claude Code · Work").getByText("work-claude@fixture.test").waitFor();
	expect(await everyWay(page, "accounts", '[data-slot="model-agents"]')).toEqual([]);
	await row("Claude Code · Work").locator("summary").click();
	await row("Claude Code · Work")
		.getByLabel("How many can work at the same time on Claude Code · Work")
		.selectOption("2");
	await page.getByText("Saved.").waitFor();
	await row("Claude Code · Work").locator("summary").click();
	await row("Claude Code · Work").getByRole("textbox", { name: "Name" }).fill("Studio");
	await page.keyboard.press("Enter");
	await row("Claude Code · Studio").waitFor();
	const { accounts } = (await morning.host.call("agents.list", {})) as {
		accounts: readonly { connection: { label: string }; atOnce: number }[];
	};
	expect(accounts.find((entry) => entry.connection.label === "Studio")?.atOnce).toBe(2);
	await row("Claude Code · Studio").locator("summary").click();
	await row("Claude Code · Studio").getByRole("button", { name: "Remove" }).click();
	await row("Claude Code · Studio").waitFor({ state: "detached" });
	expect(
		await Bun.file(folder)
			.stat()
			.then((found) => found.isDirectory()),
	).toBe(true);
}, 240_000);

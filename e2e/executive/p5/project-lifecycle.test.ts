import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { frontThreadId, installFront } from "../driver/mission.ts";

type Call = { call_id?: string; output?: string };
const outputOf = (body: Record<string, unknown>, id: string) =>
	(body.input as Call[]).findLast((item) => item.call_id === id && item.output)?.output;

async function createProject(
	page: Page,
	goal: string,
	existing?: { name: string; projectId: string },
) {
	await page.getByLabel("Describe the project in one paragraph").fill(goal);
	const previewed = page.waitForResponse(
		(r) => r.url().endsWith("/room/setup") && r.request().postDataJSON()?.goal === goal && r.ok(),
	);
	await page.getByRole("button", { name: "Preview setup" }).click();
	const { card } = (await (await previewed).json()).setup as {
		card: { name: string; projectId: string };
	};
	const setup = page.locator('[data-slot="setup-card"]');
	await setup.getByRole("heading", { name: card.name, exact: true }).waitFor();
	expect(await setup.getByRole("list", { name: "Proposed team" }).textContent()).toContain(
		"Project manager",
	);
	expect(await setup.textContent()).toContain("Nothing is preauthorized to spend money.");
	if (existing) {
		const project = page.locator('[data-slot="project-entry"]', { hasText: existing.name });
		expect(await project.getAttribute("data-room-value")).toBe(existing.projectId);
	}
	await setup.getByRole("button", { name: "Activate project" }).click();
	await setup.getByRole("button", { name: "Open project" }).waitFor({ timeout: 30000 });
	await page.getByRole("button", { name: "Close", exact: true }).click();
	return card;
}

const status = async (
	home: Awaited<ReturnType<typeof executive>>["home"],
	projectId: string,
	expected: string,
) =>
	until(async () => {
		const { projects } = (await home.call("project.list")) as {
			projects: { projectId: string; status: string }[];
		};
		return projects.find((p) => p.projectId === projectId)?.status === expected || undefined;
	});

test("The owner creates two projects, then pauses, archives, finds and restores one from its room", async () => {
	await using stack = new AsyncDisposableStack();
	const account = `acct_${"c".repeat(26)}`;
	const p = await executive(stack, { scope: account });
	await installFront(p.home, account);
	const { page } = await chromeRoom(stack, p.home, frontThreadId);
	await page.goto(new URL("/projects", page.url()).href, { waitUntil: "domcontentloaded" });
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.getByRole("heading", { name: "No projects yet" }).waitFor();

	const opened = Promise.withResolvers<void>();
	await page.route("**/room/setup", async (route) => {
		if (route.request().postDataJSON()?.action === "state") await opened.promise;
		await route.continue();
	});
	await page.locator("main").getByRole("button", { name: "New project", exact: true }).click();
	await until(async () =>
		(await page.evaluate(() => document.activeElement?.getAttribute("data-slot"))) ===
		"setup-textarea"
			? true
			: undefined,
	);
	await page.getByRole("button", { name: "Preview setup" }).click();
	const refused = page
		.getByRole("alert")
		.filter({ hasText: "Describe the project first, then preview its setup." });
	await refused.waitFor();
	const late = page.waitForResponse(
		(r) => r.url().endsWith("/room/setup") && r.request().postDataJSON()?.action === "state",
	);
	opened.resolve();
	await (await late).finished();
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
	);
	expect(await refused.count()).toBe(1);
	await page.unroute("**/room/setup");
	const garden = await createProject(
		page,
		"Plan the garden renovation for spring. Brief me when supplier prices change.",
	);

	await page.locator("main").getByRole("button", { name: "New project", exact: true }).click();
	const goal = page.getByLabel("Describe the project in one paragraph");
	await goal.waitFor();
	expect(await goal.inputValue()).toBe("");
	expect(await page.locator('[data-slot="setup-card"]').count()).toBe(0);
	const shop = await createProject(page, "Organise the spring book club reading list.", garden);

	const list = page.getByRole("region", { name: "Active projects" });
	const entry = (name: string) =>
		page.locator('[data-slot="project-entry"]', { hasText: name }).first();
	await list.locator('[data-slot="project-entry"]', { hasText: garden.name }).waitFor();
	await list.locator('[data-slot="project-entry"]', { hasText: shop.name }).waitFor();

	await entry(garden.name).click();
	await page.waitForURL(/\/p\/proj_/);
	await page.getByRole("heading", { name: garden.name, level: 1 }).waitFor();
	const banner = page.locator('[data-slot="project-held-banner"]');
	const menu = async (item: string) => {
		await page.getByRole("button", { name: "More thread actions" }).click();
		await page.getByRole("button", { name: item, exact: true }).click();
	};
	await menu("Pause project");
	await banner.filter({ hasText: "This project is paused." }).waitFor();
	await status(p.home, garden.projectId, "paused");
	await page.reload({ waitUntil: "domcontentloaded" });
	await banner.filter({ hasText: "This project is paused." }).waitFor();
	await banner.getByRole("button", { name: "Resume project" }).click();
	await banner.waitFor({ state: "detached" });
	await status(p.home, garden.projectId, "active");

	await menu("Archive project");
	await banner.filter({ hasText: "This project is archived." }).waitFor();
	await status(p.home, garden.projectId, "archived");
	const projectRoom = new URL(page.url()).origin;
	await page.getByRole("button", { name: "Projects", exact: true }).click();
	await page.waitForURL((url) => url.origin !== projectRoom && url.pathname === "/projects");
	const archived = page.getByRole("region", { name: "Archived projects" });
	await archived.getByRole("heading", { name: "Archived" }).waitFor();
	await archived.locator('[data-slot="project-entry"]', { hasText: garden.name }).waitFor();
	await list.locator('[data-slot="project-entry"]', { hasText: shop.name }).waitFor();
	expect(await list.locator('[data-slot="project-entry"]', { hasText: garden.name }).count()).toBe(
		0,
	);

	await archived.locator('[data-slot="project-entry"]', { hasText: garden.name }).click();
	await page.waitForURL(/\/p\/proj_/);
	await banner.getByRole("button", { name: "Restore project" }).click();
	await banner.waitFor({ state: "detached" });
	await status(p.home, garden.projectId, "active");
	await page.getByRole("button", { name: "Chief", exact: true }).click();
	await page.waitForURL(/\/chief$/);
}, 120000);

test("Settings lists a project the owner started with a readable status, and Open goes to its room", async () => {
	await using stack = new AsyncDisposableStack();
	const account = `acct_${"c".repeat(26)}`;
	const p = await executive(stack, { scope: account });
	await installFront(p.home, account);
	const { page } = await chromeRoom(stack, p.home, frontThreadId);
	await page.goto(new URL("/projects", page.url()).href, { waitUntil: "domcontentloaded" });
	await page.locator("main").getByRole("button", { name: "New project", exact: true }).click();
	const garden = await createProject(
		page,
		"Plan the garden renovation for spring. Brief me when supplier prices change.",
	);
	await status(p.home, garden.projectId, "active");

	await page.locator("#sidebar-settings-trigger").click();
	await page
		.locator('[data-slot="settings-nav"]')
		.getByRole("button", { name: "Projects", exact: true })
		.click();
	const row = page.getByRole("row").filter({ hasText: garden.name });
	await row.getByRole("cell", { name: "Active", exact: true }).waitFor();
	await row.getByRole("button", { name: `Open ${garden.name}` }).click();
	await page.waitForURL(new RegExp(`/p/${garden.projectId}$`, "u"));
	await page.getByRole("heading", { name: garden.name, level: 1 }).waitFor();
	expect(await page.getByText("Page not found").count()).toBe(0);
}, 120000);

test("A settled mission reaches the manager as a readable notice and report, with plain tool steps", async () => {
	await using stack = new AsyncDisposableStack();
	const summary = "Compared three supplier price lists; prices unchanged this week.";
	const goal = "Compare this week's supplier price lists.";
	const p = await executive(stack, {
		script: (body) => {
			if (!String(body.instructions).includes("Execute the assigned mission"))
				return "Verified supervised answer.";
			return outputOf(body, "settle")
				? "NO_REPLY"
				: [
						{
							name: "mission_settle",
							id: "settle",
							args: {
								outcome: "succeeded",
								outcome_summary: summary,
								metrics_delta: [],
								goal_progress: ["Weekly supplier price check complete"],
								risks_and_stalls: [],
								artifact_refs: [],
								decisions_needed: [],
								strategic_fact_candidates: [],
							},
						},
					];
		},
	});
	const { room } = await p.model.dispatchFromRoom(stack, p.home, goal);
	const { page } = room;
	const reports = page.getByRole("region", { name: "Mission briefings" });
	await reports.getByText(summary, { exact: true }).waitFor({ timeout: 60000 });
	await reports.getByRole("heading", { name: "Mission completed" }).waitFor();
	await reports
		.getByText("Progress: Weekly supplier price check complete", { exact: true })
		.waitFor();
	const notice = page
		.locator('[data-row-kind="wake"]')
		.filter({ hasText: "The report is under Mission briefings." });
	await notice.waitFor();
	expect(await notice.locator("strong").textContent()).toBe("Mission completed");
	expect(await page.getByText(summary, { exact: true }).count()).toBe(1);
	expect(await page.getByText('"seatGeneration"', { exact: false }).count()).toBe(0);
	for (const cruft of ["Not verified", "Delivered", "Accept report"])
		expect(await reports.getByText(cruft, { exact: true }).count()).toBe(0);
	await reports.getByRole("button", { name: `Dismiss briefing: ${summary}` }).click();
	await reports.waitFor({ state: "detached" });
	await page.reload({ waitUntil: "domcontentloaded" });
	await notice.waitFor();
	expect(await page.getByRole("region", { name: "Mission briefings" }).count()).toBe(0);
	await page.getByRole("button", { name: /specialists? active/ }).click();
	const earlier = page
		.getByRole("complementary", { name: "Backstage Drawer" })
		.getByRole("region", { name: "Earlier briefings" });
	await earlier.getByText(summary, { exact: true }).waitFor();
	expect(await earlier.getByRole("button", { name: /^Dismiss/u }).count()).toBe(0);
	await page.keyboard.press("Escape");
	await page.getByText(`Started a mission: “${goal}”`, { exact: true }).first().waitFor();
	await page
		.getByText("Hudson accepted the mission and handed it to Backstage Ops.", { exact: true })
		.first()
		.waitFor();
	expect(await page.getByText('"disposition"', { exact: false }).count()).toBe(0);
}, 120000);

test("The owner reads a hired specialist's charter and the project plan in the activity drawer", async () => {
	await using stack = new AsyncDisposableStack();
	const seatId = "st_01J9MANT000000000000000099";
	const charter = "Check supplier prices every Monday and report changes over 5 percent.";
	let refusal = "";
	const p = await executive(stack, {
		script: (body) => {
			if (!String(body.instructions).includes("You manage this project")) return "NO_REPLY";
			if (!JSON.stringify(body.input).includes("Hire a price researcher")) return "NO_REPLY";
			if (!outputOf(body, "hire"))
				return [
					{
						name: "staff_hire",
						id: "hire",
						args: { seatId, roleId: "researcher", title: "Price researcher" },
					},
				];
			const first = outputOf(body, "charter");
			if (!first)
				return [
					{
						name: "staff_charter_update",
						id: "charter",
						args: { seatId, text: charter, expectedVersion: 0 },
					},
				];
			const version = /Retry with expectedVersion (\d+)/u.exec(first)?.[1];
			if (version && !outputOf(body, "charter-retry")) {
				refusal = first;
				return [
					{
						name: "staff_charter_update",
						id: "charter-retry",
						args: { seatId, text: charter, expectedVersion: Number(version) },
					},
				];
			}
			if (!outputOf(body, "goal"))
				return [
					{
						name: "goal_update",
						id: "goal",
						args: { text: "Finish planting by April.", expectedVersion: 0 },
					},
				];
			return "The price researcher is hired and the goals are written down.";
		},
	});
	const thread = await installFront(p.home);
	const room = await chromeRoom(stack, p.home, thread);
	await room.send("Hire a price researcher and write down the goals.");
	await room.page
		.getByText("The price researcher is hired and the goals are written down.", { exact: true })
		.first()
		.waitFor({ timeout: 60000 });
	expect(refusal).toContain("is at version 3, not 0");
	await room.page.getByText("Hired a Price researcher", { exact: true }).first().waitFor();
	await room.page.getByRole("button", { name: /specialists? active/ }).click();
	const drawer = room.page.getByRole("complementary", { name: "Backstage Drawer" });
	const researcher = drawer.locator('[data-slot="drawer-roster-row"]', {
		hasText: "Price researcher",
	});
	await researcher.waitFor();
	expect(await researcher.textContent()).toContain(charter);
	const goals = drawer.locator('[data-document-id="goal"]');
	await goals.locator("summary").click();
	await goals.getByText("Finish planting by April.", { exact: true }).waitFor();
}, 120000);

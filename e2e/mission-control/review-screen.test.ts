import { expect, test } from "bun:test";
import type { ReviewNote } from "@hudson/protocol/ssp/review";
import type { Page } from "playwright";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { everyWay } from "./access.ts";
import { type Morning, PROJECTS, startMorning } from "./morning.ts";
import { buildDashboard, dashboard, type Result, studio } from "./studio.ts";

const REVISED = {
	time: "THU",
	note: "Done Thursday at 4pm",
	flags: { Finance: "Next", Marketing: "Behind" },
};
const DONE: readonly Result[] = [
	{ number: 1, outcome: "applied", detail: "Shows THU, done Thursday at 4pm." },
	{ number: 2, outcome: "applied", detail: "Marketing is marked Behind." },
];

const openRoom = async (clean: AsyncDisposableStack, { host }: Morning, thread: string) => {
	const { page } = await chromeRoom(clean, host, thread);
	await page.setViewportSize({ width: 1440, height: 900 });
	return page;
};
const frameOf = (page: Page) => page.frameLocator('[data-slot="review-frame"]');
const clickInside = async (page: Page, selector: string) => {
	const box = await frameOf(page).locator(selector).boundingBox();
	if (!box) throw new Error(`${selector} is not on the page.`);
	await page.mouse.click(box.x + box.width * 0.7, box.y + box.height * 0.6);
};

test("MC34 one person comments on their own page, sends it once, checks before and after, and accepts", async () => {
	await using clean = new AsyncDisposableStack();
	const gate = Promise.withResolvers<void>();
	clean.defer(() => gate.resolve());
	const { reply } = studio({ revised: REVISED, results: DONE, onChange: () => gate.promise });
	const morning = await startMorning(clean, reply);
	const built = await buildDashboard(morning);
	await morning.ask(
		"fieldnotes",
		"move",
		"The move dashboard is built. Want the team to try it?",
		["Share it with the team", "Not yet"],
		{
			recommendation: "Share it with the team",
			card: {
				title: "Move dashboard",
				evidence: [{ label: "Move dashboard", outcome: "passed", artifact: built.digest }],
			},
		},
	);
	const page = await openRoom(clean, morning, PROJECTS.finance.manager);
	await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
	await page.getByRole("button", { name: "Move dashboard", exact: true }).click();
	await page.getByRole("button", { name: "Open Move dashboard beside this" }).click();
	const preview = page.getByRole("region", { name: "Move dashboard preview" });
	await preview.waitFor();
	expect(await page.getByRole("button", { name: /Share it with the team/u }).isVisible()).toBe(
		true,
	);
	await frameOf(page).getByRole("button", { name: "Finance" }).click();
	expect(
		await frameOf(page).getByRole("button", { name: "Finance" }).getAttribute("aria-pressed"),
	).toBe("true");

	expect(await everyWay(page, "preview beside")).toEqual([]);
	await preview.getByRole("button", { name: "Comment", exact: true }).click();
	const full = page.getByRole("dialog", { name: "Move dashboard preview" });
	await full.waitFor();
	expect(
		await frameOf(page).getByRole("button", { name: "Finance" }).getAttribute("aria-pressed"),
	).toBe("true");
	await clickInside(page, 'nav button:has-text("Design")');
	expect(
		await frameOf(page).getByRole("button", { name: "Design" }).getAttribute("aria-pressed"),
	).toBe("false");
	const composer = full.getByRole("textbox", { name: "Add a comment" });
	await full.getByRole("button", { name: "Remove from this spot" }).click();
	await clickInside(page, "#time-left");
	await full.getByRole("group", { name: /^On Time left/u }).waitFor();
	await composer.fill("Show the finish day, not days left");
	await until(async () => {
		const { notes } = (await morning.host.call("review.get", {
			source: built.source,
			digest: built.digest,
		})) as { notes: readonly ReviewNote[] };
		return notes.some((note) => note.state === "draft" && note.anchor?.label === "Time left")
			? true
			: undefined;
	});
	await page.reload({ waitUntil: "domcontentloaded" });
	await full.waitFor();
	await page.waitForFunction(
		() =>
			document.querySelector<HTMLTextAreaElement>('[data-slot="review-composer"] textarea')
				?.value === "Show the finish day, not days left",
	);
	await composer.press("Enter");
	const notes = full.getByRole("list", { name: "Your notes" });
	await notes.getByText("Show the finish day, not days left").waitFor();
	expect(await everyWay(page, "comments", '[role="dialog"]')).toEqual([]);

	await full.getByRole("button", { name: "Attach to…" }).click();
	await full
		.getByRole("list", { name: "Places on this page" })
		.getByText("Marketing")
		.last()
		.click();
	await composer.fill("Make the late teams stand out");
	await page.keyboard.press("Control+Enter");
	await full.getByText("You have a note you haven’t added yet.").waitFor();
	expect((await morning.host.call("inbox.list", { tab: "in_progress" })).items).toEqual([]);
	await full.getByRole("button", { name: "Add it and send" }).click();

	await page.getByText("sent 2 changes to your agents").waitFor();
	await page.getByRole("button", { name: /^Chat with Hudson · Builder · Working/u }).waitFor();
	gate.resolve();
	await page.getByRole("heading", { name: "All 2 changes are in. Does it look right?" }).waitFor({
		timeout: 30_000,
	});
	expect(await page.getByRole("button", { name: /^Chat with Hudson/u }).count()).toBe(0);
	await page.getByRole("button", { name: "Open Move dashboard in full" }).first().click();
	await full.waitFor();
	const changes = full.getByRole("list", { name: "Changes you asked for" });
	await changes.getByText("Time left 2.5 days, done before Thursday").waitFor();
	await changes.getByText("Time left THU Done Thursday at 4pm").waitFor();
	await full.getByRole("button", { name: "Compare", exact: true }).click();
	await page.locator('iframe[title$="before the changes"]').waitFor();
	await full.getByRole("button", { name: "Looks right" }).click();
	await page.getByText("You accepted the new version").first().waitFor();
}, 110_000);

const HOSTILE = `<!doctype html><html><head><title>Trip plan</title></head><body>
<h1 id="plan">Trip plan</h1><p id="state">waiting</p>
<script>
const found = [];
try { parent.document.title = "taken"; found.push("parent"); } catch {}
try { localStorage.setItem("a", "b"); found.push("storage"); } catch {}
try { top.location = "https://example.com/"; found.push("top"); } catch {}
try { if (window.open("https://example.com/")) found.push("popup"); } catch {}
fetch("/room/info").then(() => found.push("fetch"), () => {}).finally(() => {
	document.getElementById("state").textContent = "blocked:" + (found.join(",") || "all");
});
</script></body></html>`;

test("MC34 a page shown in a conversation stays isolated and can be revised from its comments", async () => {
	await using clean = new AsyncDisposableStack();
	const asked: string[] = [];
	const morning = await startMorning(clean, (request) => {
		const input = request.input as readonly { call_id?: string; output?: string }[];
		const text = JSON.stringify(input);
		const done = (id: string) => input.some((item) => item.call_id === id && item.output);
		if (!text.includes("Plan my trip")) return "NO_REPLY";
		if (!done("first"))
			return [{ name: "html_render", id: "first", args: { title: "Trip plan", html: HOSTILE } }];
		if (!/Make 1 change to/u.test(text)) return "Here is the plan.";
		asked.push(text);
		if (!done("second"))
			return [
				{
					name: "html_render",
					id: "second",
					args: {
						title: "Trip plan",
						html: dashboard(REVISED).replace("Move dashboard", "Trip plan"),
					},
				},
			];
		return "Changed it.";
	});
	const ROOM = PROJECTS.fieldnotes.manager;
	await morning.host.call("thread.submit", { thread: ROOM, text: "Plan my trip" });
	const page = await openRoom(clean, morning, ROOM);
	await page.getByRole("button", { name: "Open Trip plan and comment" }).click();
	const full = page.getByRole("dialog", { name: "Trip plan preview" });
	await full.waitFor();
	await frameOf(page).getByText("blocked:all").waitFor();
	expect(page.context().pages()).toHaveLength(1);
	expect(await page.title()).not.toBe("taken");
	await frameOf(page).locator("#plan").click();
	await page.keyboard.press("Escape");
	await full.waitFor({ state: "detached" });

	await page.getByRole("button", { name: "Open Trip plan and comment" }).click();
	await full.getByRole("button", { name: "Comment", exact: true }).click();
	await frameOf(page).getByText("blocked:all").waitFor();
	await clickInside(page, "#plan");
	const composer = full.getByRole("textbox", { name: "Add a comment" });
	await composer.fill("Show the dates");
	await composer.press("Enter");
	await full.getByRole("button", { name: /^Send 1 change to this conversation/u }).click();
	await full.getByText("Sent. The new version will appear in this conversation.").waitFor();
	await until(async () => {
		const { artifacts } = (await morning.host.call("artifact.list", { source: ROOM })) as {
			artifacts: readonly { digest: string }[];
		};
		const { job } = (await morning.host
			.call("review.get", {
				source: ROOM,
				digest: artifacts[0]?.digest ?? "",
			})
			.then((review) => ({ job: (review.jobs as readonly unknown[])[0] }))
			.catch(() => ({ job: undefined }))) as { job: { state: string } | undefined };
		return job?.state === "returned" ? true : undefined;
	}, 30_000);
	expect(asked[0]).toContain("Show the dates");
}, 110_000);

test("MC34 A43 J08 when the new version no longer has the place, the comment says so and points at nothing else", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({
		revised: { ...REVISED, without: "Marketing" },
		results: [{ number: 1, outcome: "applied", detail: "Marketing has its own page now." }],
	});
	const morning = await startMorning(clean, reply);
	const built = await buildDashboard(morning);
	await morning.host.call("review.note", {
		source: built.source,
		digest: built.digest,
		noteId: "late",
		expectedRevision: 0,
		state: "staged",
		text: "Move Marketing somewhere else",
		anchor: {
			label: "Marketing",
			target: "#marketing",
			quote: "Marketing 9.6k files 71%",
			x: 5_000,
			y: 5_000,
			route: "",
			viewport: "desktop",
		},
	});
	const { job } = (await morning.host.call(
		"review.apply",
		{ source: built.source, digest: built.digest, notes: [{ noteId: "late", revision: 1 }] },
		Bun.randomUUIDv7(),
	)) as { job: { jobId: string } };
	const output = await until(async () => {
		const { jobs } = (await morning.host.call("review.get", {
			source: built.source,
			digest: built.digest,
		})) as { jobs: readonly { jobId: string; output: string | null; state: string }[] };
		const done = jobs.find(({ jobId }) => jobId === job.jobId);
		return done?.state === "returned" ? (done.output ?? undefined) : undefined;
	}, 60_000);
	const page = await openRoom(clean, morning, PROJECTS.finance.manager);
	await page.goto(
		new URL(`/needs-you?preview=full~comment~${output}~${built.source}`, page.url()).href,
		{ waitUntil: "domcontentloaded" },
	);
	const full = page.getByRole("dialog", { name: "Move dashboard preview" });
	await full.getByText("Location changed. Compare the two versions.").waitFor();
	expect(await page.locator('[data-slot="review-pin"]:visible').count()).toBe(0);
	await full.getByRole("button", { name: "Compare", exact: true }).click();
	await page.locator('iframe[title$="before the changes"]').waitFor();
}, 100_000);

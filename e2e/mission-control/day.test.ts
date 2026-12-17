import { expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { domainService } from "../executive/fixtures/domain-service.ts";
import { desk, park, tool } from "./asks.ts";
import { keepEvidence } from "./evidence.ts";
import { holdAction } from "./held.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { buildDashboard, studio } from "./studio.ts";

const { fieldnotes, finance } = PROJECTS;
const PAUSE = "pause-post";
const CARE = "Look after the launch.";
const DRAFT = "Old links keep working for 90 days after launch.";
const POST = "Pause the announcement planned for 10:00.";

interface Step {
	readonly at: string;
	readonly expected: unknown;
	readonly observed: unknown;
}

test("MC03 MC02 MC16 MC34 MC05 MC39 MC11 one morning from the first look to a real stopping point, with the same work all the way", async () => {
	await using clean = new AsyncDisposableStack();
	const making = Promise.withResolvers<void>();
	clean.defer(() => making.resolve());
	const service = domainService(clean);
	const morning = await startMorning(
		clean,
		studio({
			revised: { time: "THU", note: "Done Thursday at 4pm", flags: { Finance: "Next" } },
			results: [{ number: 1, outcome: "applied", detail: "It shows Thursday at 4pm." }],
			onChange: () => making.promise,
			otherwise: desk({
				missions: { [CARE]: ({ text }) => park(`wait-${text.length}`) },
				front: ({ output, text }, role) =>
					role !== "manager"
						? undefined
						: text.includes("Hold the announcement") && output("hold") === undefined
							? tool("decision_propose", "hold", { heldEffectKey: PAUSE })
							: text.includes(DRAFT)
								? "That matches what we agreed in October."
								: undefined,
			}),
		}).reply,
	);
	const { ask, homes, host } = morning;
	await service.configure(host.home, fieldnotes.id, ["launch_board"]);
	service.offer("launch_board", "announcement", { merchant: "The scheduler" });

	const steps: Step[] = [];
	const wrong: string[] = [];
	const saw = (at: string, expected: unknown, observed: unknown) => {
		steps.push({ at, expected, observed });
		if (!isDeepStrictEqual(expected, observed)) wrong.push(at);
		expect({ at, observed }).toEqual({ at, observed: expected });
	};
	try {
		const built = await buildDashboard(morning);
		await homes.fieldnotes.op("mission_dispatch", {
			missionId: "01JAAAAAAAAAAAAAAAAAAAAAAA",
			missionThreadId: "thr_01JAAAAAAAAAAAAAAAAAAAAAAA",
			opsThreadId: fieldnotes.ops,
			causeKey: "care",
			brief: CARE,
			targetHostId: host.hostId,
			audience: ["owner"],
		});
		await holdAction(morning, "fieldnotes", PAUSE, CARE, { target: "announcement", body: POST });
		await ask(
			"fieldnotes",
			"links",
			"How long should old links keep working?",
			["90 days", "A year"],
			{
				card: { title: "Old share links" },
			},
		);
		await ask(
			"fieldnotes",
			"page",
			"The move dashboard is built. Does it look right?",
			["It looks right", "Not yet"],
			{
				card: {
					title: "Move dashboard",
					evidence: [{ label: "Move dashboard", outcome: "passed", artifact: built.digest }],
				},
			},
		);
		await host.call("thread.submit", { thread: fieldnotes.manager, text: "Hold the announcement" });

		const id = (name: string) => `decision:${fieldnotes.id}/${name}`;
		const post = id(`effect:${PAUSE}`);
		const shown = async (itemId: string) =>
			((await host.call("inbox.get", { itemId })) as { item: InboxItem | null }).item;
		const list = async (tab: InboxItem["tab"]) =>
			((await host.call("inbox.list", { tab })) as unknown as { items: readonly InboxItem[] })
				.items;
		const reaches = (itemId: string, tab: InboxItem["tab"]) =>
			until(async () => {
				const item = await shown(itemId);
				return item?.tab === tab ? item : undefined;
			}, 60_000);
		await reaches(post, "needs_you");

		const { page } = await chromeRoom(clean, host, finance.manager);
		await page.setViewportSize({ width: 1632, height: 1020 });
		await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
		const inbox = page.locator('[data-slot="inbox-screen"]');
		const subjects = inbox.locator('[data-slot="inbox-subject"]');
		const open = (name: string) => inbox.getByRole("button", { name, exact: true }).click();
		await subjects.nth(2).waitFor();
		saw("MC03 three questions, once each", 3, (await list("needs_you")).length);
		saw(
			"MC03 the work that needs nobody stays out of the way",
			1,
			(await list("in_progress")).length,
		);

		await open("Old share links");
		await inbox.getByRole("button", { name: /^Reply to your product manager/u }).click();
		const reply = inbox.getByRole("textbox", { name: "Reply to your product manager" });
		await reply.fill(DRAFT);
		await inbox.getByRole("button", { name: "Send to your product manager" }).click();
		await inbox.getByText("That matches what we agreed in October.").waitFor();
		saw("MC02 the reply asks and settles nothing", "needs_you", (await shown(id("links")))?.tab);

		await page.goto(new URL(`/needs-you?item=${encodeURIComponent(post)}`, page.url()).href);
		await inbox.getByRole("heading", { name: "Update “announcement”?" }).waitFor();
		await inbox.getByText(POST).waitFor();
		await inbox.getByRole("button", { name: "Approve", exact: true }).click();
		await inbox.getByRole("heading", { name: "Check this before it happens" }).waitFor();
		saw("MC16 looking at the terms pauses nothing", 0, service.ledger.size);
		service.loseAck();
		await inbox.getByRole("button", { name: "Approve", exact: true }).click();
		await until(async () => (service.ledger.has(PAUSE) ? true : undefined), 60_000);
		saw("MC16 one pause at the scheduler", POST, service.ledger.get(PAUSE)?.quote.body);

		await page.goto(new URL(`/needs-you?item=${encodeURIComponent(id("page"))}`, page.url()).href);
		await inbox.getByRole("button", { name: "Open Move dashboard in full" }).click();
		const full = page.getByRole("dialog", { name: "Move dashboard preview" });
		await full.getByRole("button", { name: "Comment", exact: true }).click();
		const box = await page
			.frameLocator('[data-slot="review-frame"]')
			.locator("#time-left")
			.boundingBox();
		if (!box) throw new Error("The page is not on screen.");
		await page.mouse.click(box.x + box.width * 0.7, box.y + box.height * 0.6);
		await full.getByRole("group", { name: /^On Time left/u }).waitFor();
		await full.getByRole("textbox", { name: "Add a comment" }).fill("Show the finish day");
		await page.keyboard.press("Enter");
		await full.getByRole("button", { name: /^Send 1 change/u }).click();
		await page.getByText("sent 1 change to your agents").waitFor();
		saw(
			"MC34 one private comment, one request",
			1,
			(await list("in_progress")).filter(({ subject }) => subject === "Move dashboard").length,
		);

		await page.goto(new URL(`/needs-you?item=${encodeURIComponent(id("links"))}`, page.url()).href);
		await inbox.getByRole("button", { name: /^Reply to your product manager/u }).click();
		await reply.fill("Say it in the first line, and");
		await page.waitForTimeout(700);
		await ask("finance", "window", "Can support cover the move until 4?", ["Yes", "No"], {
			card: { title: "Support window" },
		});
		await host.crash();
		await host.restart();
		await host.advance(40 * 60_000);
		making.resolve();
		await page.reload({ waitUntil: "domcontentloaded" });
		await reply.waitFor();
		saw(
			"MC05 the sentence is where it was left",
			"Say it in the first line, and",
			await reply.inputValue(),
		);
		saw(
			"MC05 the new question waited its turn",
			"needs_you",
			(await shown(`decision:${finance.id}/window`))?.tab,
		);
		saw("MC16 the pause still happened once", [PAUSE], [...service.ledger.keys()]);

		const change = await until(
			async () =>
				(await list("needs_you")).find(({ ask: text }) => text.startsWith("Your change is in")),
			90_000,
		);
		await page.goto(
			new URL(`/needs-you?item=${encodeURIComponent(change.itemId)}`, page.url()).href,
		);
		await inbox.getByRole("heading", { name: "Your change is in. Does it look right?" }).waitFor();
		await inbox.getByRole("button", { name: "Looks right" }).click();
		saw(
			"MC39 accepting the change closes it",
			"closed",
			(await reaches(change.itemId, "closed")).tab,
		);

		for (const [subject, answer] of [
			["Support window", "Yes"],
			["Old share links", "90 days"],
			["Move dashboard", "It looks right"],
		] as const) {
			await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
			await open(subject);
			if (subject === "Old share links") {
				await reply.waitFor();
				await inbox.getByRole("button", { name: "Close", exact: true }).click();
			}
			await inbox.getByRole("button", { name: answer, exact: true }).click();
			await until(async () =>
				(await list("needs_you")).some((item) => item.subject === subject) ? undefined : true,
			);
		}
		const news = (await host.call("inbox.updates", { unseen: true })) as unknown as {
			readonly updates: readonly { readonly updateId: string; readonly revision: number }[];
		};
		for (const { revision, updateId } of news.updates)
			await host.call("inbox.mark", { itemId: updateId, revision, mark: "seen" });
		await inbox
			.getByRole("heading", { name: "You’re all caught up!" })
			.waitFor({ timeout: 40_000 });
		saw("MC11 nothing waits for the person", 0, (await list("needs_you")).length);
		saw(
			"MC11 the work that goes on says so",
			true,
			(await list("in_progress")).some(({ subject }) => subject === CARE),
		);
		saw(
			"MC11 the reply that was never sent is still there",
			true,
			await (async () => {
				const { draft } = (await host.call("inbox.get", { itemId: id("links") })) as unknown as {
					draft: { text: string } | null;
				};
				return draft?.text === "Say it in the first line, and";
			})(),
		);
		saw(
			"MC11 one pause in the whole day",
			1,
			service.requests.filter(({ op }) => op === "commit").length,
		);
	} catch (error) {
		wrong.push(error instanceof Error ? error.message.slice(0, 300) : String(error));
		throw error;
	} finally {
		keepEvidence(
			{
				run: "first-morning",
				kind: "scripted",
				cases: ["J01", "J02", "J05", "J10", "J54", "J55", "J68"],
				steps,
				unexercised: ["How a person judges the explanations", "A live model"],
			},
			wrong.length === 0 ? "passed" : "failed",
			wrong[0],
		);
	}
}, 240_000);

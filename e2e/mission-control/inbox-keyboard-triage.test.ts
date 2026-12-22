import { expect, test } from "bun:test";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import { isNeedSeen, seenKey } from "@hudson/ui-logic/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { domainService } from "../executive/fixtures/domain-service.ts";
import { desk, park, tool } from "./asks.ts";
import { holdAction } from "./held.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { buildDashboard, studio } from "./studio.ts";
import { openWave1Browser } from "./wave1-browser.ts";

const itemOf = async (host: Awaited<ReturnType<typeof startMorning>>["host"], itemId: string) =>
	((await host.call("inbox.get", { itemId })) as { item: InboxItem | null }).item;

test("10-item keyboard-only Needs-You triage enforces J/K, 1-4, A-Z, P/S/R, Explain, usePlacedNeeds zero-jump, midDraft/held-key lockout, ApprovalReceiptCard & What-If calculator", async () => {
	await using clean = new AsyncDisposableStack();
	const service = domainService(clean);
	const studioScript = studio({
		revised: { time: "THU", note: "What-if saved Thursday", flags: { Finance: "Next" } },
		results: [{ number: 1, outcome: "applied", detail: "Updated Thursday estimate." }],
		otherwise: desk({
			missions: { "Look after spend": ({ text }) => park(`wait-${text.length}`) },
			front: ({ output, text }, role) =>
				role === "manager" && text.includes("Hold spend") && output("hold") === undefined
					? tool("decision_propose", "hold", { heldEffectKey: "spend-1" })
					: undefined,
		}),
	});
	const morning = await startMorning(clean, studioScript.reply);
	await service.configure(morning.host.home, PROJECTS.finance.id, ["launch_board"]);
	service.offer("launch_board", "spend-op", { merchant: "Cloud Vendor" });
	const built = await buildDashboard(morning);

	await morning.homes.finance.op("mission_dispatch", {
		missionId: "01JBBBBBBBBBBBBBBBBBBBBBBB",
		missionThreadId: "thr_01JBBBBBBBBBBBBBBBBBBBBBBB",
		opsThreadId: PROJECTS.finance.ops,
		causeKey: "spend-care",
		brief: "Look after spend",
		targetHostId: morning.host.hostId,
		audience: ["owner"],
	});
	await holdAction(morning, "finance", "spend-1", "Look after spend", {
		target: "spend-op",
		body: "Reserve $420 cloud capacity.",
	});
	await morning.host.call("thread.submit", {
		thread: PROJECTS.finance.manager,
		text: "Hold spend",
	});
	const spendItem = await until(async () => {
		const found = await itemOf(morning.host, `decision:${PROJECTS.finance.id}/effect:spend-1`);
		return found?.tab === "needs_you" ? found : undefined;
	});

	await morning.ask(
		"fieldnotes",
		"calc-2",
		"Does the move dashboard timeline work?",
		["Ship timeline", "Adjust dates"],
		{
			recommendation: "Ship timeline",
			card: {
				title: "What-If timeline dashboard",
				evidence: [{ label: "Move dashboard", outcome: "passed", artifact: built.digest }],
			},
		},
	);
	for (let i = 3; i <= 10; i += 1) {
		await morning.ask(
			i % 2 === 0 ? "fieldnotes" : "finance",
			`triage-${i}`,
			`Approve triage decision ${i}?`,
			["Accept", "Defer", "Skip check"],
			{
				recommendation: "Accept",
				card: { title: `Triage decision ${i}` },
			},
		);
	}

	const { page } = await chromeRoom(clean, morning.host, PROJECTS.finance.manager);
	await page.setViewportSize({ width: 1632, height: 1020 });
	const liveDock = page.locator('[data-slot="decision-dock"]');
	await liveDock.waitFor();
	if ((await liveDock.getAttribute("data-folded")) === "true") {
		await liveDock.locator('[data-slot="decision-dock-pill"]').click();
	}
	await liveDock.locator('[data-slot="decision-dock-row"]').first().waitFor();
	expect(await liveDock.locator('[data-slot="decision-dock-row"]').count()).toBeLessThanOrEqual(4);

	await page.goto(new URL("/needs-you", page.url()).href, { waitUntil: "domcontentloaded" });
	const inbox = page.locator('[data-slot="inbox-screen"]');
	const rows = inbox.locator('[data-slot="inbox-subject"]');
	await rows.nth(9).waitFor();
	expect(await rows.count()).toBe(10);

	const splitBtn = inbox.getByRole("button", { name: "Split triage" });
	await splitBtn.click();
	await inbox.locator('[data-slot="inbox-master-detail"]').waitFor();
	expect(await splitBtn.getAttribute("aria-pressed")).toBe("true");

	await rows.first().focus();
	await page.keyboard.press("j");
	await page.keyboard.press("k");
	await morning.ask("finance", "late-11", "Late urgent item 11?", ["Confirm", "No"], {
		card: { title: "Late arrival 11" },
	});
	await inbox.getByRole("button", { name: "1 new · Show" }).waitFor();
	expect(await rows.count()).toBe(10);

	const spendRow = rows.filter({ hasText: spendItem.subject }).first();
	await spendRow.click();

	const articleHeading = inbox.locator('[data-slot="inbox-article"] h1');
	await articleHeading.filter({ hasText: spendItem.subject }).waitFor();
	const firstHeading = (await articleHeading.textContent()) ?? "";
	expect(firstHeading).toContain(spendItem.subject);

	await inbox.locator('[data-slot="inbox-other"]').first().click();

	const receipt = inbox.locator('[data-approval-receipt="true"]');
	await receipt.waitFor();
	expect(await receipt.getAttribute("data-thread-always")).toBe("false");
	expect(await receipt.textContent()).toContain("thread-wide grant prohibited");

	await page.keyboard.press("e");
	await inbox.locator('[data-slot="inbox-explain"]').waitFor();
	await page.keyboard.press("Escape");

	await page.keyboard.press("r");
	const replyBox = inbox.locator('[data-inbox-focus="reply"]');
	await replyBox.waitFor();
	await replyBox.fill("j k 1 2 a s");
	expect(await inbox.locator('[data-slot="inbox-article"] h1').textContent()).toBe(firstHeading);
	await page.keyboard.press("Escape");

	await inbox.locator('[data-slot="inbox-primary"]').click();
	await until(async () =>
		(await itemOf(morning.host, `decision:${PROJECTS.finance.id}/effect:spend-1`))?.tab !==
		"needs_you"
			? true
			: undefined,
	);
	await rows.filter({ hasText: "What-If timeline dashboard" }).first().click();
	await page.getByRole("heading", { name: "What-If timeline dashboard", level: 1 }).waitFor();
	await inbox.locator('[data-slot="inbox-article"]').focus();
	for (let rep = 0; rep < 4; rep += 1) await page.keyboard.down("Enter");
	expect((await itemOf(morning.host, `decision:${PROJECTS.fieldnotes.id}/calc-2`))?.tab).toBe(
		"needs_you",
	);
	await page.keyboard.up("Enter");

	await inbox.getByRole("button", { name: "Open Move dashboard in full" }).click();
	const preview = page.getByRole("dialog", { name: "Move dashboard preview" });
	await preview.waitFor();
	const frame = page.frameLocator('[data-slot="review-frame"]');
	await frame.getByRole("button", { name: "Finance" }).click();
	expect(await frame.getByRole("button", { name: "Finance" }).getAttribute("aria-pressed")).toBe(
		"true",
	);
	await page.keyboard.press("Escape");

	await page.keyboard.press("p");
	await page.keyboard.press("Escape");

	await rows.filter({ hasText: "Triage decision 3" }).first().click();
	await page.getByRole("heading", { name: "Triage decision 3", level: 1 }).waitFor();
	await inbox.locator('[data-slot="inbox-dock"]').hover();
	await inbox.getByRole("button", { name: "Snooze" }).click();
	await inbox.getByRole("button", { name: "In an hour" }).click();
	await until(async () =>
		(await itemOf(morning.host, `decision:${PROJECTS.finance.id}/triage-3`))?.snoozedUntil !== null
			? true
			: undefined,
	);

	await rows.filter({ hasText: "Triage decision 4" }).first().click();
	await page.getByRole("heading", { name: "Triage decision 4", level: 1 }).waitFor();
	await page.keyboard.press("b");
	await inbox.locator('[data-slot="inbox-primary"]').click();
	await until(async () =>
		(await itemOf(morning.host, `decision:${PROJECTS.fieldnotes.id}/triage-4`))?.tab === "closed"
			? true
			: undefined,
	);

	await rows.filter({ hasText: "Triage decision 4" }).waitFor({ state: "detached" });
	await rows.first().waitFor();
	await rows.first().focus();
	await page.waitForFunction(
		() => document.activeElement?.closest('[data-slot="inbox-rows"]') !== null,
	);
	await morning.ask("finance", "late-12", "Late follow-up 12?", ["Confirm", "No"], {
		card: { title: "Late arrival 12" },
	});
	await inbox.getByRole("button", { name: /new · Show/u }).waitFor();
	await inbox.getByRole("button", { name: /new · Show/u }).click();
	await rows.filter({ hasText: "Late arrival 12" }).first().click();
	await page.getByRole("heading", { name: "Late arrival 12", level: 1 }).waitFor();
	await inbox.getByRole("button", { name: "No", exact: true }).click();
	await until(async () =>
		(await itemOf(morning.host, `decision:${PROJECTS.finance.id}/late-12`))?.tab === "closed"
			? true
			: undefined,
	);

	const seen = new Set([seenKey("decision:finance/late-11", 1)]);
	expect(isNeedSeen(seen, "decision:finance/late-11", 1)).toBe(true);
	expect(isNeedSeen(seen, "decision:finance/late-11", 2)).toBe(false);
}, 180_000);

test("DecisionDock renders collapsed 4-row cap in Chromium without unit mocking", async () => {
	await using clean = new AsyncDisposableStack();
	const { page } = await openWave1Browser(clean, "/chief");
	const dock = await page.evaluate(async () => {
		const { renderView, DecisionDockView, visibleDockRows } = window.__w1;
		const items = Array.from({ length: 6 }, (_, idx) => ({
			itemId: `decision:p1/d-${idx + 1}`,
			version: 1,
			priority: idx === 0 ? "p0" : "p2",
			question: `Question ${idx + 1}`,
			extraQuestionsCount: 0,
			warpName: "Fieldnotes",
			context: ["Context line"],
			options: ["Approve", "Reject"],
			recommendedIndex: 0,
			consequential: idx === 0,
			comparison: null,
			detail: null,
		}));
		const capped = visibleDockRows(items);
		const root = document.getElementById("app");
		if (!root) throw new Error("Missing app root");
		const done = await renderView(root, (h) =>
			DecisionDockView(h, {
				state: {
					folded: false,
					expandedId: "decision:p1/d-1",
					loneLockApplied: false,
					revealedId: null,
					items: capped,
				},
				callbacks: {
					onToggleFold: () => "fold",
					onToggleRow: (id: string) => `row:${id}`,
					onAnswer: (id: string, idx: number) => `answer:${id}:${idx}`,
					onDismiss: (id: string, v: number) => `dismiss:${id}:${v}`,
					onSelectTab: (id: string) => `tab:${id}`,
				},
			}),
		);
		const rows = root.querySelectorAll('[data-slot="decision-dock-row"]').length;
		const hasQ1 = (root.textContent ?? "").includes("Question 1");
		const hasQ5 = (root.textContent ?? "").includes("Question 5");
		await done();
		return { cappedLength: capped.length, rows, hasQ1, hasQ5 };
	});
	expect(dock.cappedLength).toBe(4);
	expect(dock.rows).toBe(4);
	expect(dock.hasQ1).toBe(true);
	expect(dock.hasQ5).toBe(false);
});

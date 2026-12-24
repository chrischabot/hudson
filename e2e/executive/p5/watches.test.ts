import { expect, test } from "bun:test";
import type { Locator, Page } from "playwright";
import { domainJourney } from "../driver/domain.ts";
import {
	chromeRoom,
	confirmObjective,
	recordControlReceipt,
	visibleReceipt,
} from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

const openWatches = async (page: Page) => {
	await page.getByRole("button", { name: "Watches & signals" }).click();
	return page.getByRole("complementary", { name: "Watches & signals" });
};
const confirmed = async (page: Page, op: string, press: Locator) => {
	const reply = page.waitForResponse(
		(r) =>
			r.url().endsWith("/room/submit") &&
			String(r.request().postDataJSON()?.content?.[0]?.text).startsWith(`/${op} `),
	);
	await press.click();
	const panel = page.getByRole("region", { name: "Confirm request" });
	await panel.getByRole("heading").waitFor();
	expect(await panel.textContent()).not.toContain(`/${op}`);
	await confirmObjective(page);
	const response = await reply;
	expect(response.status()).toBe(200);
	await recordControlReceipt(page, response);
	await panel.waitFor({ state: "detached" });
	return (await response.json()).controlResult as Record<string, unknown>;
};

test("J41 the Watches & signals drawer edits filters, pauses, rejects hits and grants and revokes consent through Home", async () => {
	await using stack = new AsyncDisposableStack();
	const { service, d, watch, front, row } = await domainJourney(stack, ["lectures", "calendar"]);
	await watch("gresham", "lectures", "summary", {
		severity: 2,
		filters: [{ attribute: "venue", test: "eq", value: "Gresham College" }],
	});
	service.records.set("calendar", []);
	const { page } = await chromeRoom(stack, d.home, front);
	const drawer = await openWatches(page);
	const card = drawer.getByRole("article", { name: "Watch gresham" });
	await visibleReceipt(page, card.getByText(/^Version 1 · active/u));

	service.records.set("lectures", [
		row("optics", "London optics lecture", { venue: "Gresham College", fee: 0, currency: "GBP" }),
	]);
	await d.home.advance(60001);
	const reject = card.getByRole("button", { name: "Reject optics" });
	await reject.waitFor();
	await drawer.getByRole("table", { name: "Signal ledger" }).getByText("gresham").first().waitFor();

	await card.getByLabel(/^Filters/u).fill("venue eq Gresham College; fee lte 0");
	expect(
		await confirmed(page, "domain_watch", card.getByRole("button", { name: "Save filters" })),
	).toMatchObject({ source: "gresham" });
	await visibleReceipt(page, card.getByText(/^Version 2 · active/u));
	expect(await card.getByLabel(/^Filters/u).inputValue()).toBe(
		"venue eq Gresham College; fee lte 0",
	);

	await confirmed(page, "domain_watch", card.getByRole("button", { name: "Pause watch" }));
	await visibleReceipt(page, card.getByText(/^Version 3 · paused/u));
	await confirmed(page, "domain_watch", card.getByRole("button", { name: "Resume watch" }));
	await visibleReceipt(page, card.getByText(/^Version 4 · active/u));

	expect(await confirmed(page, "domain_reject", reject)).toMatchObject({
		disposition: "rejected",
	});
	await card
		.getByRole("table", { name: "Hits for gresham" })
		.getByText("rejected", { exact: true })
		.waitFor();
	await expect(reject.count()).resolves.toBe(0);

	await card.getByText("Grant RSVP consent for gresham").click();
	const terms: Record<string, string> = {
		Merchant: "Gresham College",
		"Recipients (comma separated)": "registrar",
		"Disclosed fields (comma separated)": "attendee email",
		"Message body": "One free seat",
		"Exact booking terms": "Single fulfillment",
		Currency: "gbp",
		"Maximum reservations": "2",
		"Expires at (UTC, ISO 8601)": new Date(Date.now() + 86400000).toISOString(),
	};
	for (const [label, value] of Object.entries(terms)) await card.getByLabel(label).fill(value);
	expect(
		await confirmed(page, "lecture_consent", card.getByRole("button", { name: "Grant consent" })),
	).toBeDefined();
	const revoke = card.getByRole("button", { name: "Revoke consent" });
	await revoke.waitFor();
	await card.getByText(/^Consent epoch \d+ · Gresham College · up to 2 GBP/u).waitFor();

	expect(await confirmed(page, "lecture_revoke", revoke)).toMatchObject({
		disposition: "revoked",
	});
	await card.locator('[data-room-action="consent-grant"]').waitFor({ state: "attached" });
	await expect(revoke.count()).resolves.toBe(0);

	await card.locator("details").evaluate((el) => el.setAttribute("open", ""));
	await card.getByLabel("Expires at (UTC, ISO 8601)").fill("next tuesday");
	await card.getByRole("button", { name: "Grant consent" }).click();
	const refused = drawer.getByRole("alert").filter({ hasText: "ISO 8601" });
	await refused.waitFor();
	service.records.set("lectures", [
		row("tides", "London tides lecture", { venue: "Gresham College", fee: 0, currency: "GBP" }),
	]);
	await d.home.advance(60001);
	await card.getByRole("button", { name: "Reject tides" }).waitFor();
	expect(await refused.count()).toBe(1);

	const stale = page.waitForResponse((r) => r.url().endsWith("/room/submit"));
	await page.evaluate(() => {
		const button = document.querySelector<HTMLElement>('[data-room-action="watch-pause"]');
		if (button) button.dataset.roomValue = JSON.stringify(["gresham", 1]);
	});
	await card.getByRole("button", { name: "Pause watch" }).click();
	await confirmObjective(page);
	expect((await stale).status()).toBe(409);
	await page
		.getByLabel("Request status")
		.filter({ hasText: /^Not applied\. / })
		.waitFor();
	await visibleReceipt(page, card.getByText(/^Version 4 · active/u));
}, 90000);

test("J42 the Watches & signals drawer steers and then cancels a running Mission with Home receipts", async () => {
	await using clean = new AsyncDisposableStack();
	let steered = false;
	const model = startResponses(async (body) => {
		const text = JSON.stringify(body.input);
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (text.includes("Revised drawer brief")) steered = true;
			return [{ name: "await", id: "hold", args: { mode: "sleep", timeout_s: 60 } }];
		}
		return "Ops acknowledged.";
	});
	clean.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(clean, model.endpoint.url.origin, 1);
	const { id, room } = await model.dispatchFromRoom(clean, p.home, "Original drawer brief");
	const { page } = room;
	const first = await until(async () => {
		const state = await p.mission(id);
		return state?.state === "waiting" ? state : undefined;
	});
	const drawer = await openWatches(page);
	const mission = drawer.getByRole("article", { name: `Mission ${id}` });
	await visibleReceipt(
		page,
		mission.getByText(`Original drawer brief · Waiting · attempt ${first.generation}`),
	);
	await mission.getByLabel("New brief").fill("Revised drawer brief");
	expect(
		await confirmed(page, "mission_steer", mission.getByRole("button", { name: "Steer mission" })),
	).toMatchObject({ generation: first.generation + 1 });
	const next = await until(async () => {
		const state = await p.mission(id);
		return steered && state?.generation === first.generation + 1 && state.state === "waiting"
			? state
			: undefined;
	});
	await mission.getByText(`Revised drawer brief · Waiting · attempt ${next.generation}`).waitFor();
	expect(
		await confirmed(
			page,
			"mission_cancel",
			mission.getByRole("button", { name: "Cancel mission" }),
		),
	).toMatchObject({ state: "cancelled" });
	await visibleReceipt(
		page,
		mission.getByText("Revised drawer brief · Cancelled", { exact: true }),
	);
	await expect(mission.getByRole("button", { name: "Steer mission" }).count()).resolves.toBe(0);
}, 90000);

import { expect, test } from "bun:test";
import { domainJourney } from "../driver/domain.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";

test("J08 twice-daily jacket watch stays quiet on an empty scan and refuses an approved sold-out offer", async () => {
	await using stack = new AsyncDisposableStack();
	const { ownerSurfaces, d, watch, notices, notice, service, row, front, action, card, click } =
		await domainJourney(stack, ["inventory", "stores"]);
	await ownerSurfaces();
	const every = 12 * 3600000;
	await watch("jacket-discounts", "inventory", "comparison", {
		intervalMs: every,
		filters: [{ attribute: "discount", test: "gte", value: 30 }],
	});
	await until(async () =>
		((await d.call("signal_ledger", {})).occurrences as { tier: number }[]).find(
			(r) => r.tier === 1,
		),
	);
	expect(await notices()).toHaveLength(0);
	service.records.set("inventory", [
		row("jacket", "Navy waxed jacket", {
			sku: "wx-1",
			price: 7500,
			currency: "GBP",
			discount: 40,
			stock: 1,
		}),
	]);
	service.offer("inventory", "jacket", { amountMinor: 7500, merchant: "Independent store" });
	await d.home.advance(every);
	await notice("Navy waxed jacket");
	const browser = await chromeRoom(stack, d.home, front);
	await browser.page
		.locator('[data-slot="ui-comparison-card"]')
		.getByText("Navy waxed jacket")
		.waitFor();
	const order = await action("inventory", "purchase", "jacket"),
		run = await d.open();
	expect(order).toMatchObject({ recipient: "Independent store", amountMinor: 7500 });
	expect(await d.step(run, "jacket", order)).toMatchObject({ state: "held" });
	await card("jacket", order, "Buy the navy jacket?", Date.now() + every + 120000);
	service.offer("inventory", "jacket", { block: "stale" });
	await click("Buy the navy jacket?");
	expect(await d.step(run, "jacket", order)).toMatchObject({
		state: "failed",
		result: { reason: "stale_quote" },
	});
	expect(service.ledger.size).toBe(0);
	service.offer("inventory", "replacement", { amountMinor: 7500, merchant: "Independent store" });
	const replacement = await action("inventory", "purchase", "replacement");
	await d.step(run, "replacement", replacement);
	await card("replacement", replacement, "Buy the available jacket?");
	await click("Buy the available jacket?");
	expect(await d.step(run, "replacement", replacement)).toMatchObject({ state: "committed" });
	expect(service.ledger.get("replacement")?.quote.amountMinor).toBe(7500);
}, 60000);

test("A paginated watch delivers each match across overflow, restart and page boundaries", async () => {
	await using stack = new AsyncDisposableStack();
	const { service, d, watch, notices, row, profile } = await domainJourney(stack, ["inventory"]);
	const records = Array.from({ length: 12 }, (_, i) => ({
		...row(`sku-${i}`, `Jacket ${i}`, { sku: "x".repeat(960), size: "s", discount: 40 }),
		evidence: "e".repeat(970),
	}));
	service.records.set("inventory", records);
	await d.call("room_presence", { surface: "web", typing: true });
	await watch("overflow", "inventory", "comparison", { read: { domain: "inventory", limit: 8 } }, [
		"owner",
		"chief",
	]);
	const read = async () => {
		const seen = await notices();
		for (const n of seen) expect(Buffer.byteLength(JSON.stringify(n))).toBeLessThanOrEqual(8192);
		return seen.flatMap((n) => (n.body.records ?? []) as { id: string }[]);
	};
	await until(async () => (service.reads.length >= 2 ? true : undefined));
	expect(await read()).toEqual([]);
	const withheldRecord = records[7];
	if (!withheldRecord) throw new Error("Expected record at index 7");
	await d.call("domain_reject", { source: "overflow", item: withheldRecord.id });
	const narrowed = await profile("overflow", ["owner"]);
	await d.home.crash();
	await d.home.restart();
	for (let i = 0; i < 14 && (await read()).length < 11; i++) {
		const scans = service.reads.length;
		await d.home.advance(60001);
		await until(async () => (service.reads.length > scans ? true : undefined));
	}
	expect((await read()).map((r) => r.id).sort()).toEqual(
		records
			.filter((r) => r.id !== withheldRecord.id)
			.map((r) => r.id)
			.sort(),
	);
	const pages = (await notices()).filter((n) => String(n.body.occurrence).startsWith("page-"));
	expect(pages.length).toBeGreaterThan(0);
	for (const page of pages) {
		expect(page.body.profileDigest).toBe(narrowed.profileDigest);
		expect(JSON.stringify(page.body)).not.toContain(withheldRecord.title);
	}
}, 60000);

test("Only enrolled principals can prepare or refresh a connector quote", async () => {
	await using stack = new AsyncDisposableStack();
	const { service, scope, d, action } = await domainJourney(stack, ["inventory"]);
	service.offer("inventory", "private", { amountMinor: 400 });
	const quote = await action("inventory", "purchase", "private");
	const run = await d.open();
	const request = Bun.randomUUIDv7();
	service.records.set("inventory", [
		{
			id: "secret",
			revision: "v1",
			title: "Private restock",
			evidence: "stock-check",
			attributes: {},
		},
	]);
	const replay = () => d.seatCall("connector_read", { domain: "inventory" }, request);
	expect(await replay()).toMatchObject({ records: [{ title: "Private restock" }] });
	await d.approve("private-receipt", quote);
	service.loseAck();
	expect(await d.step(run, "private-receipt", quote)).toMatchObject({ state: "unknown" });
	await service.configure(d.home.home, scope, ["inventory"], ["owner"]);
	const args = {
		domain: "inventory",
		operation: "purchase",
		target: "private",
		body: "",
		recipients: [],
	};
	const before = service.requests.length;
	expect(await replay()).toMatchObject({ state: "unavailable" });
	expect(
		await d.seatCall("connector_reconcile", { domain: "inventory", effectKey: "private-receipt" }),
	).toMatchObject({ state: "unavailable" });
	expect(await d.seatCall("connector_prepare", args)).toMatchObject({ state: "unavailable" });
	await d.approve("enrolled", quote);
	expect(await d.step(run, "enrolled", quote)).toMatchObject({
		state: "failed",
		result: { reason: "unavailable" },
	});
	expect(service.requests.length).toBe(before);
	expect([...service.ledger.keys()]).toEqual(["private-receipt"]);
	expect(
		await d.call("connector_reconcile", { domain: "inventory", effectKey: "private-receipt" }),
	).toMatchObject({ state: "committed" });
	const privateReceipt = service.ledger.get("private-receipt");
	if (!privateReceipt) throw new Error("Expected private-receipt ledger entry");
	const receipt = privateReceipt.receipt;
	expect(JSON.stringify(await d.call("effect_receipts", { run }))).toContain(receipt);
	await service.configure(d.home.home, scope, ["inventory"], ["dream"]);
	const revokedAt = service.requests.length;
	expect(await d.step(run, "private-receipt", quote)).toMatchObject({ state: "unavailable" });
	const entries = (await d.call("effect_receipts", { run })).effects;
	expect(entries).toMatchObject([{ state: "unavailable" }, { state: "unavailable" }]);
	expect(JSON.stringify(entries)).not.toContain(receipt);
	const gate = Promise.withResolvers<void>();
	stack.defer(() => gate.resolve());
	d.missionGates.set(run, gate.promise);
	d.transferred.set(run, { effectKey: "private-receipt", action: quote });
	await d.home.advance(120001);
	const transferred = await d.missionLedger(run);
	expect(transferred).toMatchObject({ run, state: "mission", effects: entries });
	expect(JSON.stringify(transferred)).not.toContain(receipt);
	gate.resolve();
	await until(async () => d.replayed.get(run));
	expect(d.replayed.get(run)).toMatchObject({ state: "unavailable" });
	expect(d.observed.get(run)).toContain("unavailable");
	expect(d.observed.get(run)).not.toContain(receipt);
	expect(service.requests.length).toBe(revokedAt);
}, 60000);

test("A definite commit refusal releases the purchase and reports one actionable handoff", async () => {
	await using stack = new AsyncDisposableStack();
	const { service, d, action, notice, notices } = await domainJourney(stack, ["inventory"]);
	service.offer("inventory", "stock", { amountMinor: 3500 });
	const quote = await action("inventory", "purchase", "stock");
	for (const disposition of ["human_required", "stale", "unavailable"] as const) {
		const run = await d.open();
		await d.approve(disposition, quote);
		service.commitRefusals.set(disposition, disposition);
		expect(await d.step(run, disposition, quote)).toMatchObject({
			state: "failed",
			result: { committed: false, disposition },
		});
		expect(await d.step(run, disposition, quote)).toMatchObject({ state: "failed" });
		await d.finish(run);
	}
	await notice("Destination refused this attempt.");
	expect((await notices()).filter((n) => n.body.effectKey === "human_required")).toHaveLength(1);
	expect(service.ledger.size).toBe(0);
}, 30000);

test("A watch reports one outage per transition and resumes with its versioned filter", async () => {
	await using stack = new AsyncDisposableStack();
	const j = await domainJourney(stack, ["inventory"]);
	const { d, service, notices, notice } = j;
	await service.configure(d.home.home, j.scope, []);
	await j.watch("stock", "inventory", "comparison");
	await notice("Check its configuration");
	const current = async () => {
		const watchRow = (
			(await d.call("investigator_status", {})).watches as {
				source: string;
				health: string;
				nextMs: number;
				version: number;
				watch: Record<string, unknown>;
			}[]
		).find((w) => w.source === "stock");
		if (!watchRow) throw new Error("Expected stock watch row");
		return watchRow;
	};
	for (let i = 0; i < 3; i++) {
		const before = await current();
		await d.home.advance(60001);
		await until(async () => ((await current()).nextMs > before.nextMs ? true : undefined));
	}
	expect(
		(await notices()).filter((n) => JSON.stringify(n.body).includes("Check its configuration")),
	).toHaveLength(1);
	await service.configure(d.home.home, j.scope, ["inventory"]);
	await d.home.advance(60001);
	await until(async () => ((await current()).health === "healthy" ? true : undefined));
	const first = await current(),
		change = (action: string, expectedVersion: number, watch?: Record<string, unknown>) =>
			j.control("domain_watch", {
				source: "stock",
				expectedVersion,
				action,
				...(watch ? { watch } : {}),
			});
	expect(await change("pause", first.version)).toMatchObject({ status: "paused" });
	const scans = service.reads.length;
	await d.home.advance(60001);
	expect(service.reads.length).toBe(scans);
	service.records.set("inventory", [
		j.row("fits", "Matching jacket", { size: "M", taste: "classic", price: 999 }),
		j.row("wrong", "Different jacket", { size: "L", taste: "classic", price: 999 }),
	]);
	expect(
		await j.control("domain_watch", {
			action: "filters",
			source: "stock",
			expectedVersion: first.version + 1,
			filters: [
				{ attribute: "size", test: "eq", value: "M" },
				{ attribute: "taste", test: "eq", value: "classic" },
				{ attribute: "price", test: "lte", value: 1000 },
			],
		}),
	).toMatchObject({ status: "paused" });
	expect(await change("resume", first.version + 2)).toMatchObject({ status: "active" });
	await d.home.advance(60001);
	await notice("Matching jacket");
	expect(JSON.stringify(await notices())).not.toContain("Different jacket");
	expect(await change("delete", first.version + 3)).toMatchObject({ status: "deleted" });
}, 30000);

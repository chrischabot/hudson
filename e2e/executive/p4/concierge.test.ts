import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { domainJourney, personal } from "../driver/domain.ts";
import { chromeRoom, visibleReceipt } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { opsThreadId } from "../driver/mission.ts";

test("J07 Gresham lectures respect free RSVP disclosure, paid terms and the Chief morning digest", async () => {
	await using stack = new AsyncDisposableStack();
	const { control, service, d, watch, notice, notices, row, click } = await domainJourney(stack, [
		"lectures",
		"calendar",
	]);
	const enrolled = await watch("gresham", "lectures", "summary", {
		severity: 2,
		filters: [{ attribute: "venue", test: "eq", value: "Gresham College" }],
	});
	await until(async () =>
		((await d.call("signal_ledger", {})).occurrences as { tier: number }[]).find(
			(r) => r.tier === 1,
		),
	);
	expect(await notices()).toHaveLength(0);
	await control("lecture_consent", {
		source: "gresham",
		watchDigest: enrolled.watchDigest,
		homeEpoch: 1,
		thread: opsThreadId,
		generation: 1,
		merchant: "Gresham College",
		fields: ["attendee email"],
		recipients: ["registrar"],
		body: "One free seat",
		terms: "Single fulfillment",
		currency: "GBP",
		limit: 2,
		expiresMs: Date.now() + 86400000,
	});
	service.records.set("lectures", [
		row("optics", "London optics lecture", { venue: "Gresham College", fee: 0, currency: "GBP" }),
	]);
	service.records.set("calendar", []);
	service.offer("lectures", "optics", {
		block: "unavailable",
		fields: ["attendee email"],
		merchant: "Gresham College",
	});
	await d.home.advance(60001);
	await until(async () =>
		((await d.call("signal_ledger", {})).occurrences as { tier: number }[]).find(
			(r) => r.tier === 2,
		),
	);
	await until(async () => {
		using db = new Database(join(d.home.home, "projects", "account.sqlite"), {
			readwrite: true,
			create: false,
		});
		return (
			db
				.query(
					"SELECT 1 FROM lecture_reservations WHERE item='optics' AND attempts=1 AND lease_ms>0",
				)
				.get() ?? undefined
		);
	});
	expect(service.requests.some((r) => r.domain === "lectures" && r.op === "prepare")).toBe(true);
	service.offer("lectures", "optics", { fields: ["attendee email"], merchant: "Gresham College" });
	const lost = Promise.withResolvers<void>();
	service.loseAck(lost.promise);
	await d.home.advance(60001);
	await until(async () => (service.ledger.size === 1 ? true : undefined));
	expect([...service.ledger.values()][0]?.quote).toMatchObject({
		target: "optics",
		amountMinor: 0,
		fields: ["attendee email"],
		recipients: ["registrar"],
	});
	await d.home.advance(130000);
	await notice("London optics lecture");
	lost.resolve();
	await until(async () =>
		service.requests.some((r) => r.domain === "lectures" && r.op === "reconcile")
			? true
			: undefined,
	);
	await d.home.advance(60001);
	await notice("RSVP confirmed for optics");
	expect(service.requests.filter((r) => r.domain === "lectures" && r.op === "commit")).toHaveLength(
		1,
	);
	service.offer("lectures", "paid", { amountMinor: 2000, merchant: "Gresham College" });
	service.records.set("calendar", [
		row("conflict", "Existing owner appointment", { conflict: true }),
	]);
	service.records.set("lectures", [
		row("paid", "Paid London lecture", { venue: "Gresham College", fee: 2000, currency: "GBP" }),
	]);
	await d.home.advance(60001);
	const question = await until(
		async () =>
			((await d.call("room_state", {})).cards as { question: string }[]).find((r) =>
				r.question.includes("Reserve paid"),
			)?.question,
	);
	expect(question).toContain("calendar conflict");
	expect(service.ledger.size).toBe(1);
	await click(question);
	await until(async () => (service.ledger.size === 2 ? true : undefined));
	expect([...service.ledger.values()].map((r) => r.quote.target)).toEqual(["optics", "paid"]);
	await control("lecture_revoke", { source: "gresham", watchDigest: enrolled.watchDigest });
	service.records.set("calendar", []);
	service.offer("lectures", "coding", { fields: ["attendee email"], merchant: "Gresham College" });
	service.records.set("lectures", [
		row("coding", "Computing lecture", { venue: "Gresham College", fee: 0, currency: "GBP" }),
	]);
	const issued = async () =>
		(
			(await d.call("signal_ledger", {})).occurrences as { occurrence: string; tier: number }[]
		).filter((r) => r.occurrence.startsWith("gresham/") && r.tier === 2).length;
	const previous = await issued();
	await d.home.advance(60001);
	await until(async () => ((await issued()) > previous ? true : undefined));
	await d.home.advance(60001);
	await notice("Computing lecture");
	expect(service.ledger.size).toBe(2);
}, 60000);
test("J12 job radar suppresses rejected vacancies and sends only an approved recruiter message", async () => {
	await using stack = new AsyncDisposableStack();
	const { ownerSurfaces, d, service, watch, action, notice, notices, card, click, row } =
		await domainJourney(stack, ["vacancies", "email"]);
	await ownerSurfaces();
	service.records.set("vacancies", [
		row("role-a", "Research engineer", { employer: "London Lab", salary: 110000 }),
		row("role-b", "Systems lead", { employer: "Regional Lab", salary: 120000 }),
	]);
	await watch("jobs", "vacancies", "comparison");
	await notice("Systems lead");
	await d.call("domain_reject", { source: "jobs", item: "role-b" });
	service.records.set("vacancies", [
		row("role-a", "Research engineer updated", { salary: 115000 }, "v2"),
		row("role-b", "Rejected role repeated", { salary: 130000 }, "v2"),
	]);
	await d.home.advance(60001);
	await notice("Research engineer updated");
	expect(JSON.stringify(await notices())).not.toContain("Rejected role repeated");
	service.offer("email", "recruiter");
	service.offer("vacancies", "role-a");
	const draft = await action(
		"email",
		"send",
		"recruiter",
		"I am interested in the research role.",
		["recruiter@lab.test"],
	);
	const application = await action("vacancies", "apply", "role-a", "Application with attached CV", [
		"hr@lab.test",
	]);
	const run = await d.open();
	expect(await d.step(run, "mail", draft)).toMatchObject({ state: "held" });
	expect(await d.step(run, "application", application)).toMatchObject({ state: "held" });
	expect(service.ledger.size).toBe(0);
	await card("mail", draft, "Send this recruiter email?", Date.now() + 600000);
	await click("Send this recruiter email?");
	expect(await d.step(run, "mail", draft)).toMatchObject({ state: "committed" });
	expect([...service.ledger.values()].map((r) => r.quote.body)).toEqual([
		"I am interested in the research role.",
	]);
	await card("application", application, "Submit the approved application?");
	await click("Submit the approved application?");
	expect(await d.step(run, "application", application)).toMatchObject({ state: "committed" });
	expect(service.ledger.get("application")?.quote.body).toBe("Application with attached CV");
}, 60000);
test("J13 itinerary shows both legs and binds checkout to the refreshed exact fare", async () => {
	await using stack = new AsyncDisposableStack();
	let run = "",
		offerKey = "";
	const { service, d, watch, notice, front, row, click } = await domainJourney(
		stack,
		["transport"],
		personal,
		undefined,
		(body) => {
			const history = JSON.stringify(body.input);
			const lines = body.input as { call_id?: string; output?: string }[];
			if (
				run &&
				offerKey &&
				String(body.instructions).includes("Coordinate missions") &&
				history.includes(`Please arrange checkout ${offerKey} using the current two-leg fare`)
			) {
				const preparedOutput = lines.find(
					(l) => l.call_id === `quote-${offerKey}` && l.output,
				)?.output;
				if (!preparedOutput)
					return [
						{
							name: "connector_prepare",
							id: `quote-${offerKey}`,
							args: {
								domain: "transport",
								operation: "book",
								target: "journey",
								body: "",
								recipients: [],
							},
						},
					];
				if (!lines.some((l) => l.call_id === `book-${offerKey}` && l.output)) {
					const { action } = JSON.parse(preparedOutput);
					return [
						{
							name: "fast_path",
							id: `book-${offerKey}`,
							args: { run, effectKey: offerKey, action, requestApproval: offerKey === "trip-v2" },
						},
					];
				}
				return "Checkout is held for owner approval.";
			}
			if (
				!offerKey ||
				!history.includes("Book the two-leg itinerary") ||
				(!String(body.instructions).includes("chief") &&
					!String(body.instructions).includes("Chief"))
			)
				return;
			if (!lines.some((l) => l.call_id === `present-${offerKey}` && l.output))
				return [
					{
						name: "decision_propose",
						id: `present-${offerKey}`,
						args: { heldEffectKey: offerKey },
					},
				];
			return "The itinerary is ready for your approval.";
		},
	);
	service.records.set("transport", [
		row("a", "London to Paris", {
			fare: 9000,
			currency: "GBP",
			departure: "2027-01-01T08:00Z",
			arrival: "2027-01-01T10:30Z",
		}),
		row("b", "Paris to Lyon", {
			fare: 4000,
			currency: "GBP",
			departure: "2027-01-01T11:30Z",
			arrival: "2027-01-01T13:30Z",
		}),
	]);
	await watch("travel", "transport", "itinerary");
	await notice("Paris to Lyon");
	const b = await chromeRoom(stack, d.home, front);
	await b.page.locator('[data-slot="ui-comparison-card"]').getByText("London to Paris").waitFor();
	await b.page.locator('[data-slot="ui-time-span-bar"]').getByText("Paris to Lyon").waitFor();
	service.offer("transport", "journey", { amountMinor: 13000 });
	run = await d.open();
	const offer = async (key: string) => {
		offerKey = key;
		await d.home.call("thread.submit", {
			thread: opsThreadId,
			text: `Please arrange checkout ${key} using the current two-leg fare.`,
		});
		await until(async () =>
			(
				(await d.call("effect_receipts", { run })).effects as { effectKey: string; state: string }[]
			).find((r) => r.effectKey === key && r.state === "held"),
		);
		if (key === "trip") await b.send(`Book the two-leg itinerary at the quoted fare for ${key}.`);
		await b.page.getByRole("heading", { name: "Approve book for journey?", exact: true }).waitFor();
	};
	await offer("trip");
	service.offer("transport", "journey", { amountMinor: 15000, revision: "v2" });
	await click("Approve book for journey?");
	await until(async () =>
		(
			(await d.call("effect_receipts", { run })).effects as {
				effectKey: string;
				state: string;
				result?: { reason: string };
			}[]
		).find(
			(e) => e.effectKey === "trip" && e.state === "failed" && e.result?.reason === "stale_quote",
		),
	);
	expect(service.ledger.size).toBe(0);
	await offer("trip-v2");
	const checkoutCards = async () =>
		(await d.call("room_state", {})).cards as {
			id: string;
			approval: { terms: { thread: string; effectKey: string } };
		}[];
	const [opsCard] = await checkoutCards();
	if (!opsCard) throw new Error("Expected ops checkout card");
	expect(opsCard.approval.terms).toMatchObject({ thread: opsThreadId, effectKey: "trip-v2" });
	const gate = Promise.withResolvers<void>();
	d.missionGates.set(run, gate.promise);
	stack.defer(() => gate.resolve());
	await d.home.advance(120001);
	const delivered = await d.missionLedger(run);
	const mission = String((await d.call("effect_receipts", { run })).missionThreadId);
	expect(delivered).toMatchObject({
		run,
		state: "mission",
		missionThreadId: mission,
	});
	const successors = await checkoutCards();
	expect(successors).toHaveLength(1);
	const [successorCard] = successors;
	if (!successorCard) throw new Error("Expected successor checkout card");
	expect(successorCard.id).not.toBe(opsCard.id);
	expect(successorCard.approval.terms).toMatchObject({
		...opsCard.approval.terms,
		thread: mission,
	});
	service.loseAck();
	await click("Approve book for journey?");
	await until(async () => service.ledger.get("trip-v2"));
	expect(
		await d.call("connector_reconcile", { domain: "transport", effectKey: "trip-v2" }),
	).toMatchObject({ state: "committed" });
	const provider = service.ledger.get("trip-v2");
	if (!provider) throw new Error("Expected committed trip-v2 ledger entry");
	const committed = (
		(await d.call("effect_receipts", { run })).effects as { effectKey: string; state: string }[]
	).filter((e) => e.effectKey === "trip-v2" && e.state === "committed");
	expect(committed).toMatchObject([
		{
			result: {
				effectKey: "trip-v2",
				receipt: provider.receipt,
				bindingDigest: provider.bindingDigest,
			},
		},
	]);
	expect(
		service.requests.filter((r) => r.domain === "transport" && r.op === "commit"),
	).toHaveLength(1);
	gate.resolve();
	expect(provider.quote.amountMinor).toBe(15000);
}, 60000);
test("J14 London day trip revises its shortlist on changed rail and weather and holds the venue deposit", async () => {
	await using stack = new AsyncDisposableStack();
	const { click, ownerSurfaces, d, front, service, watch, notice, row, read, action, card } =
		await domainJourney(stack, ["weather", "transport", "venues"]);
	await ownerSurfaces();
	service.records.set("weather", [
		row("forecast", "Clear skies", { precipitation: 0, location: "London" }),
	]);
	service.records.set("transport", [
		row("rail", "Brighton trains on time", { service: "running" }),
	]);
	service.records.set("venues", [
		row("gallery", "Coastal exhibition", { deposit: 0, currency: "GBP" }),
	]);
	await watch("trip", "venues", "comparison", {
		contextReads: [{ domain: "weather" }, { domain: "transport" }],
	});
	await notice("Coastal exhibition");
	service.records.set("weather", [
		row("forecast", "Heavy rain", { warning: "rain", location: "London" }, "v2"),
	]);
	service.records.set("transport", [
		row("rail", "Coastal rail suspended", { service: "cancelled" }, "v2"),
	]);
	await d.home.advance(60001);
	const revised = await notice("Heavy rain");
	expect(revised.body.records).toMatchObject([{ id: "gallery", revision: "v1" }]);
	expect(revised.body.context).toMatchObject([
		{ title: "Heavy rain" },
		{ title: "Coastal rail suspended" },
	]);
	service.records.set("venues", [
		row("museum", "London indoor collection", { deposit: 0, currency: "GBP" }, "v2"),
	]);
	await d.home.advance(60001);
	expect(await read("weather")).toMatchObject({ records: [{ evidence: "record/forecast/v2" }] });
	expect(await read("transport")).toMatchObject({ records: [{ evidence: "record/rail/v2" }] });
	await notice("London indoor collection");
	const freshBrowser = await chromeRoom(stack, d.home, front);
	await freshBrowser.page
		.getByRole("heading", { name: "London indoor collection", exact: true })
		.waitFor();
	for (const title of ["Coastal exhibition", "London indoor collection"]) {
		const revision = freshBrowser.page
			.getByRole("status")
			.filter({ has: freshBrowser.page.getByRole("heading", { name: title, exact: true }) })
			.filter({ hasText: "Heavy rain · record/forecast/v2" });
		for (const reason of [
			"Heavy rain · record/forecast/v2",
			"Coastal rail suspended · record/rail/v2",
		])
			await visibleReceipt(freshBrowser.page, revision.getByText(reason, { exact: true }));
	}
	service.offer("venues", "museum");
	service.offer("venues", "terrace", { amountMinor: 2500 });
	const free = await action("venues", "reserve", "museum");
	await d.approve("museum", free, Date.now() + 600000);
	const run = await d.open();
	expect(await d.step(run, "museum", free)).toMatchObject({ state: "committed" });
	const paid = await action("venues", "reserve", "terrace");
	expect(await d.step(run, "deposit", paid)).toMatchObject({ state: "held" });
	await card("deposit", paid, "Accept the terrace deposit?", Date.now() + 600000);
	expect([...service.ledger.keys()]).toEqual(["museum"]);
	await click("Accept the terrace deposit?");
	expect(await d.step(run, "deposit", paid)).toMatchObject({ state: "committed" });
	expect(service.ledger.get("deposit")?.quote.amountMinor).toBe(2500);
}, 60000);

import { expect, test } from "bun:test";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { barriers, everyWay, tabThrough } from "./access.ts";
import { desk, type Turn, tool } from "./asks.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { publishPages } from "./versions.ts";

const { finance } = PROJECTS;
const at = (day: number, hour: number) => `2027-03-${day}T${String(hour).padStart(2, "0")}:00`;

const asks = (files: readonly string[]) => {
	const [both = "", stop = "", hold = ""] = files;
	const say = (question: string, options: readonly string[], detail: Record<string, unknown>) => ({
		question,
		options,
		recommendation: options[0],
		detail: JSON.stringify({
			why: "It keeps the promise to Support.",
			doubt: "Nobody has tried it on a phone.",
			waiting: "The page can’t go live until this is set.",
			...detail,
		}),
	});
	return {
		release: say("Who gets the new import first?", ["Twenty people", "Everyone"], {
			outcomes: [
				{ option: 0, result: "Twenty people have it on Thursday." },
				{ option: 1, result: "Everyone has it on Thursday.", risk: "400 lists could break." },
			],
			view: {
				kind: "release",
				build: hold,
				tested: hold,
				reach: [
					{ option: 0, who: "People who asked", people: 20 },
					{ option: 1, who: "Everyone", people: 4100 },
				],
				back: "Turn the old import on again. It takes a minute.",
			},
		}),
		versions: say("What should happen to two addresses?", ["Hold both", "Keep both"], {
			view: {
				kind: "versions",
				versions: [
					{ option: 0, digest: hold, name: "Hold both" },
					{ option: 1, digest: both, name: "Keep both" },
				],
			},
			title: stop ? "The import" : "Import",
		}),
		amount: say("What should a team pay each month?", ["£5 a person", "£7 a person"], {
			view: {
				kind: "amount",
				result: "Monthly revenue",
				currency: "GBP",
				per: "month",
				inputs: [
					{ id: "people", label: "Eligible people", unit: "count", value: 100, basis: "observed" },
					{ id: "adoption", label: "Take it up", unit: "percent", value: 10, basis: "assumed" },
					{ id: "price", label: "Price a person", unit: "money", value: 5, basis: "assumed" },
				],
				plans: [
					{ option: 0, values: { price: 5 } },
					{ option: 1, values: { price: 7 } },
				],
			},
		}),
		approach: say("How should search find old notes?", ["Extend search", "Build it new"], {
			view: {
				kind: "approach",
				rows: [
					{ label: "Ready", cells: ["This week", "In a month"] },
					{ label: "Easy to undo", cells: ["Yes", "No, the notes are moved"] },
					{ label: "Reviewer", cells: ["Agrees", "Would wait for real use"] },
				],
			},
		}),
		schedule: say("When should Finance move?", ["Saturday night", "Sunday night"], {
			view: {
				kind: "schedule",
				zones: ["Europe/London", "America/New_York"],
				windows: [{ label: "Sam", from: at(27, 20), until: at(28, 2) }],
				plans: [
					{ option: 0, from: at(27, 22), until: at(28, 2) },
					{ option: 1, from: at(28, 22), until: at(29, 2) },
				],
			},
		}),
		wide: say(
			"Welche Rückgabebedingungen gelten für Bestandskundinnen?",
			["Alte Bedingungen behalten, bis die Rechtsabteilung zustimmt", "Neue Bedingungen"],
			{
				title: "Donaudampfschifffahrtsgesellschaftskapitänsvertragsverlängerung",
			},
		),
	};
};

const SAID = {
	versions: ["Hold both", "Keep both"],
	amount: ["£50 a month", "£70 a month"],
	approach: ["Easy to undo", "No, the notes are moved", "Would wait for real use"],
	schedule: ["Covered by Sam", "Nobody covers", "New York"],
} as const;

test("MC10 J13 J67 every question can be read and answered with a keyboard, a screen reader, a narrow window, either theme and high contrast", async () => {
	await using clean = new AsyncDisposableStack();
	let pages: readonly string[] = [];
	const names = Object.keys(asks(pages));
	const morning = await startMorning(
		clean,
		desk({
			missions: publishPages.missions,
			workers: publishPages.workers,
			front: (turn: Turn, role) => {
				if (role !== "manager") return undefined;
				for (const [id, args] of Object.entries(asks(pages)))
					if (turn.text.includes(`Ask ${id}.`) && turn.output(id) === undefined)
						return tool("decision_propose", id, { decisionId: id, ...args });
				return undefined;
			},
		}),
	);
	const { host } = morning;
	pages = await publishPages.run(morning, "finance");
	await host.call("thread.submit", {
		thread: finance.manager,
		text: names.map((id) => `Ask ${id}.`).join(" "),
	});
	await until(async () => {
		const { items } = (await host.call("inbox.list", {})) as unknown as {
			readonly items: readonly InboxItem[];
		};
		return items.length === names.length ? true : undefined;
	}, 90_000);
	const { page } = await chromeRoom(clean, host, finance.manager);
	const problems: string[] = [];
	const reached = new Map<string, string>();
	const open = (id: string | null) =>
		page.goto(
			new URL(
				id === null
					? "/needs-you"
					: `/needs-you?item=${encodeURIComponent(`decision:${finance.id}/${id}`)}`,
				page.url(),
			).href,
		);
	const ready = (id: string | null) =>
		(id === null
			? page.locator('[data-slot="inbox-subject"]').nth(names.length - 1)
			: page.locator('[data-slot="inbox-primary"]')
		).waitFor();
	for (const id of [null, ...names]) {
		await page.setViewportSize({ width: 1632, height: 1020 });
		await open(id);
		await ready(id);
		problems.push(...(await everyWay(page, id ?? "list")));
		await page.emulateMedia({ forcedColors: "active" });
		const { lost, order } = await tabThrough(page);
		await page.emulateMedia({ forcedColors: "none" });
		for (const { detail, what } of lost)
			problems.push(`${id ?? "list"} keyboard: ${what} ${detail}`);
		reached.set(id ?? "list", order.join("\n"));
	}
	expect(problems).toEqual([]);
	for (const question of Object.values(asks(pages)))
		expect(reached.get("list")).toContain(
			(JSON.parse(question.detail) as { title?: string }).title ?? question.question,
		);
	for (const [id, said] of Object.entries(SAID)) {
		expect(reached.get(id)).toContain("inbox-primary");
		await open(id);
		await ready(id);
		const read = await page.getByRole("main").ariaSnapshot();
		for (const words of said) expect(read).toContain(words);
	}

	await open("amount");
	await ready("amount");
	const radio = page.getByRole("radio", { name: /£5 a person/u });
	await radio.focus();
	await page.keyboard.press("ArrowDown");
	expect(await page.getByRole("radio", { name: /£7 a person/u }).isChecked()).toBe(true);
	const send = page.getByRole("button", { name: "Send answer" });
	for (let press = 0; press < 12; press++) {
		if (await send.evaluate((button) => button === document.activeElement)) break;
		await page.keyboard.press("Tab");
	}
	await page.keyboard.press("Enter");
	await until(async () => {
		const { item } = (await host.call("inbox.get", {
			itemId: `decision:${finance.id}/amount`,
		})) as unknown as { readonly item: InboxItem | null };
		return item?.disposition === "Decided: £7 a person" ? true : undefined;
	});

	await page.evaluate(() => {
		const main = document.querySelector("main");
		main?.insertAdjacentHTML(
			"afterbegin",
			`<div id="faults" style="position:relative;z-index:0;overflow:hidden;background:#fff"><button style="width:10px;height:10px"></button><p style="color:#aaa">Too faint</p><p style="position:absolute;top:0;left:0;color:#000">One line</p><p style="position:absolute;top:2px;left:4px;color:#000">Another line</p><p style="white-space:nowrap;color:#000">${"Too wide ".repeat(400)}</p><h1>Top</h1><h4>Far below</h4></div>`,
		);
	});
	const planted = new Set((await barriers(page, "#faults")).map(({ rule }) => rule));
	expect([...planted].toSorted()).toEqual([
		"contrast",
		"heading",
		"name",
		"overflow",
		"overlap",
		"size",
	]);
}, 300_000);

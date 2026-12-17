import { expect, test } from "bun:test";
import { until } from "../executive/driver/host.ts";
import { messagesTo } from "./directing.ts";
import { fieldnotes, finance, instructedMorning, RULE, workingDaysAfter } from "./instructions.ts";

const DAYS = ["Tuesday 5 January", "Tuesday 29 December"] as const;

test("J72 an agreed instruction settles only what it covers, in its own project, until the owner ends it", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await instructedMorning(clean);
	const { decide, estimate, host, list, propose, said, say, shown, waiting } = morning;
	const ask = (id: string, detail: Record<string, unknown> = {}) =>
		say(
			finance,
			`Estimate ${id}`,
			"decision_propose",
			estimate(id, `When does ${id} end?`, DAYS, detail),
		);
	for (const id of ["audit", "ledger", "payroll"]) {
		await ask(id);
		await decide(`decision:${finance.id}/${id}`, DAYS[0]);
	}
	expect(await list()).toHaveLength(0);

	await propose();
	expect(await waiting()).toBe(1);
	await decide(`decision:${finance.id}/rule`, "Yes, use this");
	const [rule] = await list();
	if (!rule) throw new Error("Nothing was saved.");
	expect(rule).toMatchObject({ ...RULE, version: 1, active: true, uses: [] });
	expect(await say(finance, "Read the plan", "plan_page", {})).toContain(rule.instructionId);

	const settledBy = {
		instruction: rule.instructionId,
		option: 0,
		because: "Five working days after 24 December, without the three bank holidays.",
	};
	expect(await ask("invoices", { settledBy })).toContain("settled");
	expect(workingDaysAfter("2026-12-24", 5)).toBe(DAYS[0]);
	expect(await waiting()).toBe(0);
	expect(await shown("invoices")).toMatchObject({
		item: { tab: "closed", disposition: `Settled by your instruction: ${DAYS[0]}` },
		instruction: { words: RULE.words, because: settledBy.because, active: true, refused: false },
	});

	expect(
		await say(fieldnotes, "Estimate elsewhere", "decision_propose", {
			...estimate("elsewhere", "When does the list end?", DAYS, { settledBy }),
		}),
	).toContain("no such instruction in this project");
	const digest = "a".repeat(64);
	expect(
		await ask("release", {
			settledBy,
			view: { kind: "release", build: digest, tested: digest, reach: [], back: null },
		}),
	).toContain("never approves a release");
	expect(await ask("contract")).toContain("needs_owner");
	expect(await waiting()).toBe(1);
	expect((await shown("release")).item).toBeNull();

	const edited = { ...RULE, words: "Use London working days for every Finance date.", until: null };
	const at = { scope: finance.id, instructionId: rule.instructionId, body: edited };
	await host.call("instruction.save", { ...at, version: 1 });
	await expect(
		host.call("instruction.save", { ...at, version: 1, body: RULE_LATER }),
	).rejects.toThrow("changed since you opened it");
	expect((await shown("invoices")).instruction?.words).toBe(RULE.words);
	expect(await ask("refunds", { settledBy })).toContain("settled");
	expect((await shown("refunds")).instruction?.words).toBe(edited.words);

	await host.call("instruction.refuse", { scope: finance.id, decisionId: "refunds" });
	await host.call("instruction.refuse", { scope: finance.id, decisionId: "refunds" });
	expect((await shown("refunds")).item?.disposition).toBe(
		`Not covered by your instruction: ${DAYS[0]}`,
	);
	await until(
		async () => ((await said(finance.manager)).includes("Ask me that one.") ? true : undefined),
		60_000,
	);
	await host.call("instruction.end", { scope: finance.id, instructionId: rule.instructionId });
	await host.crash();
	await host.restart();
	expect(await ask("late", { settledBy })).toContain("The owner ended this instruction");
	expect((await shown("late")).item).toBeNull();
	expect(await shown("invoices")).toMatchObject({
		item: { disposition: `Settled by your instruction: ${DAYS[0]}` },
		instruction: { active: false },
	});
	expect((await list())[0]).toMatchObject({
		active: false,
		version: 2,
		uses: [
			{ decisionId: "refunds", refused: true },
			{ decisionId: "invoices", refused: false },
		],
	});
	expect(await messagesTo(host, finance.manager, "Ask me that one.")).toHaveLength(1);
}, 240_000);

const RULE_LATER = { ...RULE, words: "Something else.", until: null };

test("J72 an instruction runs out on its date, and the owner can write one alone", async () => {
	await using clean = new AsyncDisposableStack();
	const { estimate, host, list, said, say, waiting } = await instructedMorning(clean);
	const body = { ...RULE, until: { at: Date.now() + 4_000 } };
	const save = { scope: finance.id, instructionId: null, version: 0, body };
	const requestId = Bun.randomUUIDv7();
	await host.call("instruction.save", save, requestId);
	await host.call("instruction.save", save, requestId);
	const [own, ...more] = await list();
	expect(more).toHaveLength(0);
	await until(
		async () =>
			(await said(finance.manager)).includes(own?.instructionId ?? "?") ? true : undefined,
		60_000,
	);
	await until(async () => ((await list())[0]?.active === false ? true : undefined), 60_000);
	const settledBy = { instruction: own?.instructionId, option: 0, because: "Five working days." };
	expect(
		await say(
			finance,
			"Estimate after",
			"decision_propose",
			estimate("after", "When does it end?", DAYS, { settledBy }),
		),
	).toContain("has run out");
	expect(await waiting()).toBe(0);
	await expect(
		host.call("instruction.save", { ...save, body: { ...RULE, until: { at: 1 } } }),
	).rejects.toThrow("still to come");
}, 240_000);

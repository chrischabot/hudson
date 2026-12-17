import { expect, test } from "bun:test";
import type { InboxAction, InboxItem } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { pairedEdge } from "../executive/driver/paired-edge.ts";
import { domainService } from "../executive/fixtures/domain-service.ts";
import { desk, startWork, tool } from "./asks.ts";
import { holdAction } from "./held.ts";
import { ACCOUNT, type Morning, PROJECTS, startMorning } from "./morning.ts";

const { fieldnotes, finance } = PROJECTS;

interface Shown {
	readonly item: InboxItem | null;
	readonly body: readonly string[];
	readonly action: InboxAction | null;
}
const shown = ({ host }: Pick<Morning, "host">, itemId: string) =>
	host.call("inbox.get", { itemId }) as unknown as Promise<Shown>;
const needs = async ({ host }: Pick<Morning, "host">) =>
	((await host.call("inbox.list", {})) as unknown as { items: readonly InboxItem[] }).items;

const answerFor = ({ action }: Shown, option: string) => {
	if (action?.kind !== "decision") throw new Error("It cannot be decided.");
	return {
		scope: action.scope,
		seat: action.seat,
		thread: action.seat.thread,
		reply: {
			text: option,
			displayed: [{ id: action.card.id, version: action.card.version, digest: action.digest }],
			selectedId: action.card.id,
			optionIndex: action.card.options.indexOf(option),
		},
	};
};

test("MC04 MC11 J04 A51 an answer kept by an old phone never counts for a corrected question, and reading the old words does not hide the correction", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean);
	const { ask, host } = morning;
	const itemId = `decision:${finance.id}/day`;
	const put = (context: string) =>
		ask("finance", "day", "Can we move Finance today?", ["Move today", "Wait"], {
			card: { title: "Finance day", context: [context] },
		});
	await put("Nobody works on Thursday.");
	const old = await shown(morning, itemId);
	const queued = answerFor(old, "Move today");
	const oldRevision = old.item?.revision ?? 0;

	await put("Payroll moved to Thursday. Four people work late.");
	const corrected = await until(async () => {
		const now = await shown(morning, itemId);
		return (now.item?.revision ?? 0) > oldRevision ? now : undefined;
	});
	await host.call("inbox.mark", { itemId, revision: oldRevision, mark: "seen" });
	expect((await needs(morning)).find((item) => item.itemId === itemId)?.unseen).toBe(true);

	const late = Bun.randomUUIDv7();
	const refused = await host.call("room.answer", queued, late).then(
		(said) => JSON.stringify(said),
		(error) => String(error),
	);
	expect(refused).toContain("refresh");
	expect((await shown(morning, itemId)).item?.tab).toBe("needs_you");

	await host.call("room.answer", answerFor(corrected, "Wait"));
	await host.call("room.answer", queued, late).catch(() => undefined);
	expect((await shown(morning, itemId)).item).toMatchObject({
		tab: "closed",
		disposition: "Decided: Wait",
	});
}, 60_000);

test("MC04 J10 a check that passed earlier never hides the one that failed after it", async () => {
	await using clean = new AsyncDisposableStack();
	const runs = { passed: "", failed: "" };
	const finish = (id: string, outcome: "succeeded" | "failed", words: string) =>
		tool("mission_settle", id, {
			outcome,
			outcome_summary: words,
			metrics_delta: [],
			goal_progress: [],
			risks_and_stalls: [],
			decisions_needed: [],
			strategic_fact_candidates: [],
			artifact_refs: [],
		});
	const morning = await startMorning(
		clean,
		desk({
			missions: {
				"Check the import on Tuesday": ({ output }) =>
					output("s") === undefined ? finish("s", "succeeded", "All 40 files imported.") : "Done.",
				"Check the import on Wednesday": ({ output }) =>
					output("s") === undefined
						? finish("s", "failed", "Six files lost their dates.")
						: "Done.",
			},
			front: ({ output, text }, role) =>
				role === "manager" && text.includes("Shall we ship") && output("propose") === undefined
					? tool("decision_propose", "propose", {
							decisionId: "ship",
							question: "Shall we ship the import?",
							options: ["Ship it", "Hold it"],
							sources: [`mission:${runs.passed}`, `mission:${runs.failed}`],
							detail: JSON.stringify({ title: "The import" }),
						})
					: undefined,
		}),
	);
	const { host } = morning;
	runs.passed = (
		await startWork(host, "fieldnotes", "Check the import on Tuesday", "closed")
	).missionId;
	runs.failed = (
		await startWork(host, "fieldnotes", "Check the import on Wednesday", "closed")
	).missionId;
	await host.call("thread.submit", { thread: fieldnotes.manager, text: "Shall we ship?" });
	const itemId = `decision:${fieldnotes.id}/ship`;
	await until(async () => ((await shown(morning, itemId)).item ? true : undefined));
	const { page } = await chromeRoom(clean, host, finance.manager);
	await page.goto(new URL(`/needs-you?item=${encodeURIComponent(itemId)}`, page.url()).href);
	const rows = page.locator('[data-slot="inbox-evidence-row"]');
	await rows.filter({ hasText: "Six files lost their dates." }).waitFor();
	expect(await rows.first().getAttribute("data-state")).toBe("failed");
	expect(await page.getByText("All 40 files imported.").count()).toBe(0);
	await page.getByRole("button", { name: "Show the proof" }).click();
	await rows
		.filter({ hasText: "All 40 files imported." })
		.getByText(/\d{1,2}:\d{2}/u)
		.waitFor();
}, 120_000);

test("MC14 MC20 MC21 J15 A07 A09 a letter names exactly who gets it, and when the list behind an address changes after the yes, nothing goes out", async () => {
	await using clean = new AsyncDisposableStack();
	const edge = pairedEdge(clean, ACCOUNT);
	const service = domainService(clean);
	const morning = await startMorning(
		clean,
		desk({
			missions: {},
			front: ({ output, text }, role) => {
				if (role !== "manager") return undefined;
				const key = [...text.matchAll(/Ask about (letter[\w-]*)/gu)]
					.map((hit) => hit[1] ?? "")
					.find((name) => output(name) === undefined);
				return key ? tool("decision_propose", key, { heldEffectKey: key }) : undefined;
			},
		}),
		undefined,
		{},
		edge.config,
	);
	await edge.bind(morning.host);
	await service.configure(morning.host.home, fieldnotes.id, ["email"]);
	const letter = "Your plan stays the same until March.";
	service.offer("email", "pricing", { merchant: "Pricing letter", terms: "To 2 people" });
	const send = (
		key: string,
		recipients: readonly string[],
		held?: Parameters<typeof holdAction>[5],
	) =>
		holdAction(
			morning,
			"fieldnotes",
			key,
			"Send the pricing letter.",
			{ domain: "email", operation: "send", target: "pricing", body: letter, recipients },
			held,
		);
	const run = await send("letter", ["alex.kim@example.com", "alex.klm@example.com"]);
	const askAbout = (key: string) =>
		morning.host.call("thread.submit", { thread: fieldnotes.manager, text: `Ask about ${key}` });
	await askAbout("letter");
	const itemOf = (key: string) => `decision:${fieldnotes.id}/effect:${key}`;
	const waiting = await until(async () => {
		const now = await shown(morning, itemOf("letter"));
		return now.item ? now : undefined;
	});
	expect(waiting.item?.ask).toBe("Send this to alex.kim@example.com and alex.klm@example.com?");
	expect(waiting.body).toContain(letter);

	service.offer("email", "pricing", {
		revision: "v2",
		merchant: "Pricing letter",
		terms: "To everyone who follows Fieldnotes",
	});
	await morning.decide(itemOf("letter"), "Approve");
	const after = await until(async () => {
		const now = await shown(morning, itemOf("letter"));
		return now.item?.tab === "closed" ? now : undefined;
	}, 60_000);
	expect(service.ledger.size).toBe(0);
	expect(JSON.stringify(after)).toContain("It didn’t happen");

	await send("letter-again", ["fieldnotes-readers@lists.example.com"], run);
	await askAbout("letter-again");
	const again = await until(async () => {
		const now = await shown(morning, itemOf("letter-again"));
		return now.item ? now : undefined;
	});
	expect(again.item?.ask).toBe("Send this to fieldnotes-readers@lists.example.com?");
	expect(service.ledger.size).toBe(0);
}, 120_000);

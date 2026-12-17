import { expect, test } from "bun:test";
import type { InboxItem, InboxProposal } from "@hudson/protocol/ssp/inbox";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { domainService } from "../executive/fixtures/domain-service.ts";
import { desk, park, type Turn, tool } from "./asks.ts";
import { holdAction } from "./held.ts";
import { PROJECTS, startMorning } from "./morning.ts";

const { fieldnotes, finance } = PROJECTS;
const MOVE = "move-1";
const CARE = "Look after the move.";
const TOLD = "These questions waited for this";

test("J69 the shift and the announcement wait until the move is confirmed, not until it is approved, and one confirmation is worked through once", async () => {
	await using clean = new AsyncDisposableStack();
	let told = false;
	const linked = (move: string, reason: string) =>
		JSON.stringify({ related: [{ decision: move, reason, first: true }] });
	const front = (turn: Turn, role: string) => {
		if (role !== "manager" || !turn.text.includes("Plan the move")) return undefined;
		if (turn.output("move") === undefined)
			return tool("decision_propose", "move", { heldEffectKey: MOVE });
		const move = String(turn.json("move").decisionId);
		const asks: readonly (readonly [string, Record<string, unknown>])[] = [
			[
				"support",
				{
					decisionId: "support",
					question: "Which support shift covers the move?",
					options: ["Today until 4", "Tomorrow from 9"],
					detail: linked(move, "The shift has to match the day."),
				},
			],
			[
				"note",
				{
					decisionId: "note",
					question: "Can the announcement say today?",
					options: ["Yes", "No"],
					detail: linked(move, "It names the day."),
				},
			],
			[
				"roster",
				{
					decisionId: "roster",
					question: "Who tells the roster team?",
					options: ["Robin", "Ada"],
					detail: linked(move, "They plan by the day."),
				},
			],
		];
		for (const [id, args] of asks)
			if (turn.output(id) === undefined) return tool("decision_propose", id, args);
		if (!turn.text.includes(TOLD)) return undefined;
		told = true;
		if (turn.output("fixed") === undefined)
			return tool("decision_propose", "fixed", {
				decisionId: "support",
				question: "Can support cover tomorrow from 9?",
				options: ["Yes", "Find someone else"],
				detail: linked(move, "The shift has to match the day."),
			});
		if (turn.output("dropped") === undefined)
			return tool("decision_propose", "dropped", {
				decisionId: "note",
				detail: JSON.stringify({ withdraw: "It moves tomorrow, so the text was rewritten." }),
			});
		if (turn.output("kept") === undefined)
			return tool("decision_propose", "kept", {
				decisionId: "roster",
				question: "Who tells the roster team about tomorrow?",
				options: ["Robin", "Ada"],
				detail: linked(move, "They plan by the day."),
			});
		return undefined;
	};
	const service = domainService(clean);
	const morning = await startMorning(
		clean,
		desk({ missions: { [CARE]: ({ text }) => park(`wait-${text.length}`) }, front }),
	);
	const { ask, decide, homes, host } = morning;
	await service.configure(host.home, finance.id, ["launch_board"]);
	service.offer("launch_board", "finance", { merchant: "The move schedule" });
	await holdAction(morning, "finance", MOVE, CARE, {
		target: "finance",
		body: "Move Finance tomorrow from 9.",
	});
	await ask("fieldnotes", "cutoff", "Can the preview go out before the cutoff?", ["Yes", "No"]);
	await host.call("thread.submit", { thread: finance.manager, text: "Plan the move" });

	const id = (name: string) => `decision:${finance.id}/${name}`;
	const move = id(`effect:${MOVE}`);
	const shown = (itemId: string) =>
		host.call("inbox.get", { itemId }) as unknown as Promise<{
			readonly item: InboxItem | null;
			readonly proposal: InboxProposal | null;
			readonly body: readonly string[];
		}>;
	const reaches = (itemId: string, ready: (item: InboxItem) => boolean) =>
		until(async () => {
			const { item } = await shown(itemId);
			return item && ready(item) ? item : undefined;
		}, 60_000);
	const asking = ({ tab }: InboxItem) => tab === "needs_you";
	await reaches(move, asking);
	const support = await reaches(id("support"), asking);
	const note = await reaches(id("note"), asking);
	const roster = await reaches(id("roster"), asking);
	const cutoff = (await shown(`decision:${fieldnotes.id}/cutoff`)).item;
	const later = Date.now() + 6 * 3_600_000;
	await host.call("inbox.mark", {
		itemId: roster.itemId,
		revision: roster.revision,
		mark: "snooze",
		until: later,
	});

	const { page } = await chromeRoom(clean, host, finance.manager);
	const main = page.getByRole("main");
	await page.goto(
		new URL(`/needs-you?item=${encodeURIComponent(support.itemId)}`, page.url()).href,
	);
	await main.getByRole("button", { name: /^Reply to your product manager/u }).click();
	const reply = main.getByRole("textbox", { name: "Reply to your product manager" });
	await reply.fill("Only if Sam agrees");

	service.loseAck();
	await decide(move, "Approve");
	await until(async () => (service.ledger.has(MOVE) ? true : undefined), 60_000);
	const unconfirmed = await until(async () => {
		const detail = await shown(support.itemId);
		return detail.proposal?.related[0]?.state === "confirming" ? detail : undefined;
	}, 60_000);
	expect(unconfirmed.item).toMatchObject({ tab: "needs_you", revision: support.revision });
	expect((await shown(note.itemId)).item).toMatchObject({ tab: "needs_you" });
	await main.getByText("Approved, not confirmed yet. The shift has to match the day.").waitFor();
	expect(told).toBe(false);

	await host.crash();
	await host.restart();
	await reaches(support.itemId, ({ status }) => status === "Being updated");
	const held = await shown(support.itemId);
	expect(held.body[0]).toContain("was settled: It happened. The shift has to match the day.");
	expect(await reply.inputValue()).toBe("Only if Sam agrees");

	for (let quarter = 0; quarter < 3 && !told; quarter++) {
		await host.advance(16 * 60_000);
		await until(async () => (told ? true : undefined), 8_000).catch(() => undefined);
	}
	const corrected = await reaches(
		support.itemId,
		({ ask: question, tab }) => tab === "needs_you" && question.includes("tomorrow from 9"),
	);
	expect(corrected.readyAt).toBe(support.readyAt);
	const gone = await reaches(note.itemId, ({ tab }) => tab === "closed");
	expect(gone.disposition).toBe("No longer needed");
	const kept = await reaches(roster.itemId, ({ ask: question }) => question.includes("tomorrow"));
	expect(kept.readyAt).toBe(roster.readyAt);
	expect((await shown(`decision:${fieldnotes.id}/cutoff`)).item).toMatchObject({
		tab: "needs_you",
		revision: cutoff?.revision,
		readyAt: cutoff?.readyAt,
	});
	await main.getByRole("heading", { name: "Can support cover tomorrow from 9?" }).first().waitFor();
	expect(await reply.inputValue()).toBe("Only if Sam agrees");

	for (let again = 0; again < 2; again++)
		await homes.finance.op("connector_reconcile", { domain: "launch_board", effectKey: MOVE });
	await host.advance(16 * 60_000);
	await Bun.sleep(2_000);
	const { entries } = (await host.call("thread.entries", {
		thread: finance.manager,
		conversation: "active",
		bodies: "full",
		limit: 100,
	})) as unknown as { readonly entries: readonly { readonly kind: string }[] };
	expect(
		entries.filter((entry) => entry.kind === "user" && JSON.stringify(entry).includes(TOLD)),
	).toHaveLength(1);
	expect((await shown(support.itemId)).item?.revision).toBe(corrected.revision);
	expect([...service.ledger.keys()]).toEqual([MOVE]);
	expect(service.requests.filter(({ op }) => op === "commit")).toHaveLength(1);
}, 240_000);

import { expect, test } from "bun:test";
import type { InboxAction, InboxItem } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import {
	blockWith,
	fieldnotes,
	HOLD,
	MASKED,
	NEW_LAST,
	PLAN,
	RULE,
	writingMorning,
} from "./writing.ts";

const PRIVATE = "Private: Ada is about to leave, so go easy on her list.";
const LAST = "undone for a day";

test("J71 the owner writes privately, sends one sentence, takes one of two suggestions, survives a crash and a moved plan, and saves once", async () => {
	await using clean = new AsyncDisposableStack();
	const { change, heard, host, open, pages, read, script, writePlan } = await writingMorning(clean);
	const first = await open();
	expect(first.blocks.map(({ text }) => text)).toEqual(PLAN);
	expect(first).toMatchObject({ changed: false, canUndo: false, version: 1 });

	const last = blockWith(first, LAST);
	const added = await change({ do: "add", after: last.blockId, text: PRIVATE });
	expect(added).toMatchObject({ changed: true, canUndo: true });
	expect(blockWith(added, PRIVATE).saved).toBeNull();
	expect((await change({ do: "undo" })).changed).toBe(false);
	expect(blockWith(await change({ do: "redo" }), PRIVATE).text).toBe(PRIVATE);

	const rule = blockWith(first, RULE);
	const reworded = `${rule.text} Say who.`;
	await change({ do: "write", blockId: rule.blockId, was: rule.text, text: reworded });
	await expect(
		change({ do: "write", blockId: rule.blockId, was: rule.text, text: "Something older." }),
	).rejects.toThrow("another window");
	await change({ do: "undo" });

	script.suggest = {
		edits: [
			{ find: "stop the import", replace: "hold that person for review", why: "The rest get in." },
			{ find: "already here", replace: "already in Fieldnotes" },
		],
		show: { digest: pages[2], label: "Hold the conflicts" },
	};
	const ask = {
		scope: fieldnotes.id,
		blockId: rule.blockId,
		text: RULE,
		asked: "What if we keep going and only stop for these?",
		kind: "try",
	};
	const requestId = Bun.randomUUIDv7();
	const sent = await host.call("document.ask", ask, requestId);
	expect(await host.call("document.ask", ask, requestId)).toEqual(sent);
	await expect(
		host.call("document.ask", { ...ask, text: "Words that are not there." }),
	).rejects.toThrow("Select it again");
	const suggested = await until(async () => {
		const now = await open();
		return now.passages[0]?.edits.length === 2 && now.passages[0].trials.length === 1
			? now
			: undefined;
	}, 60_000);
	expect(suggested.passages).toHaveLength(1);
	expect(suggested.passages[0]).toMatchObject({
		blockId: rule.blockId,
		trials: [{ label: "Hold the conflicts", current: true }],
	});
	expect(heard.join(" ")).toContain(RULE);
	expect(heard.join(" ")).not.toContain("Ada is about to leave");
	expect(blockWith(suggested, RULE).text).toBe(rule.text);

	await host.crash();
	await host.restart();
	const [one, two] = suggested.passages[0]?.edits ?? [];
	await change({ do: "leave", editId: two?.editId ?? "" });
	const taken = await change({ do: "take", editId: one?.editId ?? "" });
	expect(blockWith(taken, "hold that person for review").saved).toBe(rule.text);
	expect(taken.passages[0]?.edits.map(({ state }) => state)).toEqual(["taken", "left"]);
	const back = await change({ do: "undo" });
	expect(back.passages[0]?.edits[0]?.state).toBe("open");
	expect((await change({ do: "redo" })).passages[0]?.edits[0]?.state).toBe("taken");
	const own = await change({
		do: "write",
		blockId: rule.blockId,
		was: blockWith(taken, "hold that person").text,
		text: HOLD,
	});
	expect(own.passages[0]?.trials[0]?.current).toBe(false);

	const theirs = PLAN[2]?.replace(RULE, MASKED) ?? "";
	await writePlan([PLAN[0], PLAN[1], theirs, NEW_LAST].join("\n\n"), 1);
	const moved = await open();
	expect(moved.version).toBe(2);
	expect(blockWith(moved, HOLD).theirs).toBe(theirs);
	expect(moved.blocks.map(({ text }) => text)).toContain(NEW_LAST);
	expect(moved.blocks.map(({ text }) => text)).toContain(PRIVATE);
	const save = { version: 2, why: "Nobody waits for two conflicts." };
	await expect(read("document.save", save)).rejects.toThrow("Choose what to keep");
	await change({ do: "settle", blockId: rule.blockId, keep: "mine" });
	const joined = await change({
		do: "write",
		blockId: rule.blockId,
		was: HOLD,
		text: `${HOLD} ${MASKED}`,
	});
	await change({
		do: "write",
		blockId: blockWith(joined, PRIVATE).blockId,
		was: PRIVATE,
		text: "",
	});
	await expect(read("document.save", { ...save, version: 1 })).rejects.toThrow(
		"changed while you were writing",
	);
	const saving = Bun.randomUUIDv7();
	await read("document.save", save, saving);
	const saved = await read("document.save", save, saving);
	expect(saved).toMatchObject({ version: 3, changed: false, canUndo: false });
	expect(saved.versions.map(({ by, version, why }) => [version, by, why])).toEqual([
		[3, "you", "Nobody waits for two conflicts."],
		[2, "manager", ""],
		[1, "manager", ""],
	]);
	expect((await change({ do: "restore", version: 1 })).blocks.map(({ text }) => text)).toEqual(
		PLAN,
	);
	expect((await change({ do: "undo" })).changed).toBe(false);
	const { items } = (await host.call("inbox.list", { tab: "in_progress" })) as unknown as {
		readonly items: readonly unknown[];
	};
	expect(items).toHaveLength(0);
}, 240_000);

test("J68 J71 a question that rests on the plan is refused once the plan says something else, and its private paragraph never reaches the question", async () => {
	await using clean = new AsyncDisposableStack();
	const { change, host, open, read } = await writingMorning(clean);
	await host.call("thread.submit", {
		thread: fieldnotes.manager,
		text: "Ask me about the rule",
	});
	const asked = () =>
		host.call("inbox.get", {
			itemId: `decision:${fieldnotes.id}/rule`,
		}) as unknown as Promise<{
			readonly item: InboxItem | null;
			readonly action: InboxAction | null;
			readonly evidence: readonly { readonly label: string; readonly state: string }[];
		}>;
	const before = await until(async () => {
		const now = await asked();
		return now.item?.tab === "needs_you" && now.action?.kind === "decision" ? now : undefined;
	}, 60_000);
	expect(before.evidence).toMatchObject([{ label: "The plan", state: "observed" }]);
	const { action } = before;
	if (action?.kind !== "decision") throw new Error("This is not a decision.");
	const last = blockWith(await open(), LAST);
	await change({ do: "add", after: last.blockId, text: PRIVATE });
	expect((await asked()).action).toMatchObject({ digest: action.digest });
	await read("document.save", { version: 1, why: "" });
	const after = await asked();
	expect(after.action).not.toMatchObject({ digest: action.digest });
	expect(after.evidence).toMatchObject([{ label: "The plan", state: "stale" }]);
	const reply = await host.call("room.answer", {
		scope: action.scope,
		seat: action.seat,
		thread: action.seat.thread,
		reply: {
			text: "Stop the import",
			displayed: [{ id: action.card.id, version: action.card.version, digest: action.digest }],
			selectedId: action.card.id,
			optionIndex: 0,
		},
	});
	expect(reply).toMatchObject({ kind: "refresh" });
	expect((await asked()).item?.tab).toBe("needs_you");
}, 240_000);

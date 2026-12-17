import { expect, test } from "bun:test";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { Development, InboxEvidence, InboxItem } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { desk, tool } from "./asks.ts";
import { PROJECTS, startMorning } from "./morning.ts";

const { fieldnotes } = PROJECTS;
const FLOOR = "Anna Berg pays 40 euros a month";

test("MC07 MC22 J46 A15 what somebody asked Hudson to forget is gone from every question and summary that used it, and the gap says so", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(
		clean,
		desk({
			missions: {},
			front: ({ output, text }, role) => {
				if (role !== "manager" || !text.includes("Shall we discount")) return undefined;
				if (output("propose") === undefined)
					return tool("decision_propose", "propose", {
						decisionId: "discount",
						question: "Shall we offer a discount?",
						options: ["Yes", "No"],
						sources: ["memory:floor"],
						detail: JSON.stringify({ title: "The discount" }),
					});
				if (output("news") === undefined)
					return tool("brief_update", "news", {
						detail: JSON.stringify({
							news: [
								{ kind: "progress", text: `We learned: ${FLOOR}.`, sources: ["memory:floor"] },
							],
						}),
					});
				return "Asked.";
			},
		}),
	);
	const { homes, host } = morning;
	const heard = await homes.fieldnotes.submit(fieldnotes.manager, FLOOR);
	expect(await homes.fieldnotes.save("floor", FLOOR, [heard.span])).toMatchObject({
		status: "applied",
	});
	await host.call("thread.submit", { thread: fieldnotes.manager, text: "Shall we discount?" });
	const itemId = `decision:${fieldnotes.id}/discount`;
	const shown = async () => {
		const detail = (await host.call("inbox.get", { itemId })) as unknown as {
			readonly item: InboxItem | null;
			readonly evidence: readonly InboxEvidence[];
		};
		const { developments } = (await host.call("inbox.recap", {
			scope: fieldnotes.id,
		})) as unknown as { readonly developments: readonly Development[] };
		return { ...detail, developments };
	};
	const before = await until(async () => {
		const now = await shown();
		return now.item && now.developments.length > 0 ? now : undefined;
	}, 30_000);
	expect(before.evidence[0]).toMatchObject({ label: FLOOR, state: "observed" });
	expect(before.developments[0]?.text).toContain(FLOOR);

	const { submission } = await homes.fieldnotes.submit(fieldnotes.ops, "Forget what Anna pays", {
		objective: {
			operation: "memory_forget",
			target: "floor",
			payloadDigest: sha256Hex(
				canonicalJson({ scope: fieldnotes.id, entryId: "floor", expectedRevision: 1 }),
			),
		},
	});
	expect(await homes.fieldnotes.forget("floor", 1, submission)).toMatchObject({
		status: "applied",
	});
	await host.crash();
	await host.restart();
	const after = await shown();
	expect(after.evidence[0]).toMatchObject({
		label: "One source can’t be opened",
		state: "missing",
		at: null,
	});
	expect(after.developments[0]).toMatchObject({
		text: "Something said here was forgotten, as you asked.",
		occurredAt: before.developments[0]?.occurredAt,
	});
	expect(after.item?.tab).toBe("needs_you");
	expect(JSON.stringify(after)).not.toContain("Anna Berg");
}, 90_000);

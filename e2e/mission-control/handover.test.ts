import { expect, test } from "bun:test";
import type { RecapEntry } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { desk, type Turn, tool } from "./asks.ts";
import { PROFILE, PROJECTS, startMorning } from "./morning.ts";

const { fieldnotes, finance } = PROJECTS;
const SUCCESSOR = `thr_${"F9".padStart(26, "0")}`;
const QUESTION = "What changed since Friday?";
const ASIDE = "Between us, the old manager is leaving";
const PRIVATE = "Dana is paid 90 thousand";
const FACTS = ["INC-101 The import is fixed", "INC-102 The export is late"] as const;
const NEWEST = "INC-103 The cutoff moved to Monday";

interface Found {
	readonly reference: string | null;
	readonly writtenMs: number;
}
const classified = (request: Record<string, unknown>) => {
	const text = JSON.stringify(request.input);
	const sources = JSON.parse(`"${/\[\{\\"index\\":.*?\}\]/u.exec(text)?.[0] ?? "[]"}"`) as string;
	return (JSON.parse(sources) as { index: number; source: string }[]).map(({ index, source }) => ({
		index,
		status: "relevant",
		topic: "incident",
		reference: /INC-\d+/u.exec(source)?.[0] ?? null,
	}));
};

test("MC07 MC22 A27 work that arrives while a recap is being read is in the next one, and half an answer during a change of manager is a stated gap that repeats nobody’s private words", async () => {
	await using clean = new AsyncDisposableStack();
	let reading = Promise.withResolvers<void>();
	let finish = Promise.withResolvers<void>();
	let whole = true;
	let since = 0;
	clean.defer(() => finish.resolve());
	const found = new Map<string, string>();
	const toSuccessor: string[] = [];
	const toReader: string[] = [];
	const script = desk({
		missions: {},
		front: ({ output, text }: Turn, role) => {
			if (role !== "manager") return undefined;
			const asked = [...text.matchAll(/What changed since Friday\? \((\w+)\)/gu)].at(-1)?.[1];
			if (!asked) return "Noted.";
			if (asked === "successor") toSuccessor.push(text);
			const said = output(asked);
			if (said === undefined)
				return tool("history_search", asked, {
					threadId: fieldnotes.ops,
					query: "",
					sinceMs: since,
				});
			found.set(asked, said);
			return `Since Friday (${asked}): ${said}`;
		},
	});
	const morning = await startMorning(clean, async (request) => {
		if (!String(request.instructions).includes("Classify each supplied source"))
			return script(request);
		toReader.push(JSON.stringify(request.input));
		const findings = classified(request);
		reading.resolve();
		await finish.promise;
		return JSON.stringify({
			findings: whole ? findings : findings.slice(0, Math.ceil(findings.length / 2)),
		});
	});
	const { ask, decide, homes, host } = morning;
	const home = homes.fieldnotes;
	const tell = (text: string, audience: string) =>
		home.submit(fieldnotes.ops, text, { historyAudience: [audience] });
	const first = await tell(FACTS[0], "manager");
	since = first.writtenMs ?? 0;
	await tell(FACTS[1], "manager");
	await tell(PRIVATE, "owner");
	await host.call("thread.submit", { thread: fieldnotes.manager, text: ASIDE });
	const question = (thread: string, name: string) =>
		host.call("thread.submit", { thread, text: `${QUESTION} (${name})` });
	const answer = (name: string) => until(async () => found.get(name), 60_000);
	const references = (said: string) =>
		(JSON.parse(said) as Found[]).map(({ reference }) => reference).sort();

	await question(fieldnotes.manager, "early");
	await reading.promise;
	await tell(NEWEST, "manager");
	finish.resolve();
	expect(references(await answer("early"))).toEqual(["INC-101", "INC-102"]);
	await question(fieldnotes.manager, "again");
	expect(references(await answer("again"))).toEqual(["INC-101", "INC-102", "INC-103"]);

	whole = false;
	await question(fieldnotes.manager, "half");
	const half = await answer("half");
	expect(half).toContain("could not verify a bounded, cited result");
	expect(half).not.toContain("INC-");

	reading = Promise.withResolvers<void>();
	finish = Promise.withResolvers<void>();
	await ask("finance", "day", "Which day does Finance move?", ["Monday", "Friday"]);
	await question(fieldnotes.manager, "handover");
	await reading.promise;
	await host.call("thread.create", {
		threadId: SUCCESSOR,
		projectId: fieldnotes.id,
		kind: "project",
		role: "project-manager",
		inferenceProfileId: PROFILE,
	});
	expect(
		await home.op("executive_principal_set", {
			role: "manager",
			threadId: SUCCESSOR,
			expectedGeneration: 1,
			audience: ["owner", "manager"],
			placement: { hostId: host.hostId, epoch: 1 },
		}),
	).toMatchObject({ status: "applied", result: { generation: 2 } });
	await decide(`decision:${finance.id}/day`, "Monday");
	finish.resolve();
	const cut = await answer("handover");
	expect(cut).toContain('"history_search" is not registered');
	expect(cut).not.toContain("INC-");
	const { entries: told } = (await host.call("thread.entries", {
		thread: fieldnotes.manager,
		conversation: "active",
		bodies: "full",
	})) as { readonly entries: readonly { readonly kind: string; readonly payload: unknown }[] };
	expect(
		told.some(
			({ kind, payload }) =>
				kind === "assistant" && JSON.stringify(payload).includes("Since Friday (half): The reader"),
		),
	).toBe(true);

	whole = true;
	await question(SUCCESSOR, "successor");
	expect(references(await answer("successor"))).toEqual(["INC-101", "INC-102", "INC-103"]);
	const recap = (await host.call("inbox.recap", { since: { at: since } })) as unknown as {
		readonly entries: readonly RecapEntry[];
		readonly coverage: { readonly complete: boolean };
	};
	expect(recap.coverage.complete).toBe(true);
	expect(recap.entries.map(({ outcome, subject }) => [subject, outcome])).toEqual([
		["Which day does Finance move?", "Decided: Monday"],
	]);
	for (const words of [ASIDE, PRIVATE])
		for (const read of [toSuccessor, toReader, recap])
			expect(JSON.stringify(read)).not.toContain(words);
}, 240_000);

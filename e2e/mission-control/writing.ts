import type { DocumentChange, WorkingDocument } from "@hudson/protocol/ssp/document";
import { until } from "../executive/driver/host.ts";
import { desk, type Turn, tool } from "./asks.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { publishPages } from "./versions.ts";

export const { fieldnotes } = PROJECTS;
export const RULE = "If someone on the list is already here, stop the import.";
export const HOLD = "Import the rest. Hold only the conflicts for review.";
export const PLAN = [
	"# Bringing in a list",
	"A team pastes a list of people and sees them in Fieldnotes a minute later.",
	`Support asked for one thing. Nobody’s details may be overwritten silently. ${RULE}`,
	"Every import can be undone for a day.",
];
export const NEW_LAST = "Every import can be undone for a week.";
export const MASKED = "Hidden details stay hidden while someone reviews a conflict.";

interface Script {
	plan: string | null;
	suggest: Record<string, unknown> | null;
}

export async function writingMorning(clean: AsyncDisposableStack) {
	const script: Script = { plan: PLAN.join("\n\n"), suggest: null };
	const heard: string[] = [];
	const pages: string[] = [];
	const front = (turn: Turn, role: string) => {
		heard.push(turn.text);
		if (role !== "manager") return undefined;
		for (const [, version = "0"] of turn.text.matchAll(/Write the plan down, version (\d)/gu))
			if (turn.output(`plan-${version}`) === undefined)
				return tool("prd_update", `plan-${version}`, {
					text: script.plan,
					expectedVersion: Number(version),
				});
		if (turn.text.includes("Ask me about the rule") && turn.output("rule") === undefined)
			return tool("decision_propose", "rule", {
				decisionId: "rule",
				question: "What should happen when someone is already here?",
				options: ["Stop the import", "Keep both"],
				sources: ["plan:1"],
			});
		const passages = [...turn.text.matchAll(/Plan passage (pas_[0-9a-f]{16})/gu)];
		const passageId = passages.at(-1)?.[1];
		if (passageId && script.suggest && turn.output(passageId) === undefined)
			return tool("plan_page", passageId, {
				passageId,
				detail: JSON.stringify(script.suggest),
			});
		return passageId
			? "Holding only the conflicts keeps every correction and lets the rest through."
			: "Written down.";
	};
	const morning = await startMorning(
		clean,
		desk({ missions: publishPages.missions, workers: publishPages.workers, front }),
	);
	const { host } = morning;
	pages.push(...(await publishPages.run(morning, "fieldnotes")));
	const read = async (method: string, params: Record<string, unknown>, requestId?: string) => {
		const { document } = (await host.call(
			method,
			{ scope: fieldnotes.id, ...params },
			requestId,
		)) as unknown as { readonly document: WorkingDocument | null };
		if (!document) throw new Error("There is no document.");
		return document;
	};
	const open = () => read("document.open", {});
	const change = (next: DocumentChange, requestId?: string) =>
		read("document.change", { change: next }, requestId);
	const writePlan = async (text: string, version: number) => {
		script.plan = text;
		await host.call("thread.submit", {
			thread: fieldnotes.manager,
			text: `Write the plan down, version ${version}`,
		});
		await until(async () => ((await open()).version > version ? true : undefined), 60_000);
	};
	await writePlan(PLAN.join("\n\n"), 0);
	return { ...morning, script, heard, pages, read, open, change, writePlan };
}

export const blockWith = (document: WorkingDocument, words: string) => {
	const block = document.blocks.find(({ text }) => text.includes(words));
	if (!block) throw new Error(`Nothing says “${words}”.`);
	return block;
};

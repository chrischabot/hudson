import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import type { startResponses } from "../executive/fixtures/responses.ts";
import { type Morning, PROJECTS } from "./morning.ts";

type Reply = NonNullable<Parameters<typeof startResponses>[0]>;
interface Item {
	readonly role?: string;
	readonly call_id?: string;
	readonly output?: string;
}
export interface Turn {
	readonly text: string;
	readonly output: (id: string) => string | undefined;
	readonly json: (id: string) => Record<string, unknown>;
}
type Step = ReturnType<Reply>;

const call = (name: string, id: string, args: Record<string, unknown>) => [{ name, id, args }];
export const tool = call;
export const park = (id: string) => call("await", id, { mode: "sleep", timeout_s: 3600 });
export const askIdIn = (text: string) => /askId (ask_[0-9a-f]{16})/u.exec(text)?.[1] ?? "";
export const settle = (outcome_summary: string) =>
	call("mission_settle", "settle", {
		outcome: "succeeded",
		outcome_summary,
		metrics_delta: [],
		goal_progress: [],
		risks_and_stalls: [],
		decisions_needed: [],
		strategic_fact_candidates: [],
		artifact_refs: [],
	});

const asked = new Map<string, string>();
export const submissionIn = (found: string | undefined) =>
	(JSON.parse(found ?? "[]") as { owner_submission_ref?: unknown }[])[0]?.owner_submission_ref;

export const desk =
	(parts: {
		readonly missions: Readonly<Record<string, (turn: Turn) => Step>>;
		readonly workers?: Readonly<Record<string, (turn: Turn) => Step>>;
		readonly front?: (turn: Turn, role: "manager" | "chief") => Step | undefined;
		readonly companion?: (turn: Turn, request: Record<string, unknown>) => Step | undefined;
	}): Reply =>
	(request) => {
		const input = (Array.isArray(request.input) ? request.input : []) as readonly Item[];
		const role = String(request.instructions);
		if (role.includes("Classify each supplied source"))
			return JSON.stringify({
				findings: [{ index: 0, status: "relevant", topic: "schedule", reference: null }],
			});
		const text = JSON.stringify(input);
		const output = (id: string) =>
			input.findLast((item) => item.call_id === id && item.output)?.output;
		const turn: Turn = {
			text,
			output,
			json: (id) => JSON.parse(output(id) ?? "{}") as Record<string, unknown>,
		};
		if (JSON.stringify(request.tools ?? []).includes("image_generation"))
			return parts.companion?.(turn, request) ?? "No picture.";
		if (role.includes("to think something through with you"))
			return parts.companion?.(turn, request) || "I see.";
		if (role.includes("Execute the assigned mission")) {
			const first = JSON.stringify(input.find((item) => item.role === "user") ?? input[0]);
			const name = Object.keys(parts.missions).find((brief) => first.includes(brief));
			return (name && parts.missions[name]?.(turn)) || "Nothing to do.";
		}
		const task = Object.keys(parts.workers ?? {}).find(
			(words) => text.includes(words) && !role.includes("Coordinate missions"),
		);
		if (task) return parts.workers?.[task]?.(turn) ?? "Nothing to do.";
		const front = role.includes("You manage this project")
			? "manager"
			: role.includes("Coordinate missions")
				? undefined
				: "chief";
		if (!front) return "NO_REPLY";
		const briefs = [...text.matchAll(/Start this: ([^."\\]+)\./gu)].map((hit) => hit[1] ?? "");
		for (const [index, brief] of briefs.entries()) {
			if (output(`words-${index}`) === undefined)
				return tool("history_search", `words-${index}`, {
					threadId: asked.get(brief),
					query: brief,
				});
			if (output(`start-${index}`) === undefined)
				return tool("mission_dispatch", `start-${index}`, {
					owner_submission_ref: submissionIn(output(`words-${index}`)),
					terms: { brief, audience: ["owner", "manager"] },
				});
		}
		return parts.front?.(turn, front) || "NO_REPLY";
	};

export const itemOf = (
	host: Morning["host"],
	match: (item: { readonly subject: string; readonly ask: string }) => boolean,
	tab = "in_progress",
) =>
	until(async () => {
		const { items } = (await host.call("inbox.list", { tab })) as unknown as {
			readonly items: readonly InboxItem[];
		};
		return items.find(match);
	}, 60_000);

export async function startWork(
	host: Morning["host"],
	project: keyof typeof PROJECTS,
	brief: string,
	tab?: string,
) {
	const { id: scope, manager } = PROJECTS[project];
	asked.set(brief, manager);
	await host.call("thread.submit", { thread: manager, text: `Start this: ${brief}.` });
	const { itemId } = await itemOf(host, ({ subject }) => subject === brief, tab);
	const missionId = itemId.slice(`mission:${scope}/`.length);
	const { item } = (await host.call("inbox.get", { itemId })) as unknown as {
		readonly item: InboxItem | null;
	};
	return { itemId, missionId, threadId: item?.actor.threadId ?? "" };
}

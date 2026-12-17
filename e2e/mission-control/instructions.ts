import type { InboxInstruction, InboxItem } from "@hudson/protocol/ssp/inbox";
import type { Instruction } from "@hudson/protocol/ssp/instruction";
import { until } from "../executive/driver/host.ts";
import { desk, type Turn, tool } from "./asks.ts";
import { PROJECTS, startMorning } from "./morning.ts";

export const { finance, fieldnotes } = PROJECTS;
export const RULE = {
	words: "Use London working days for Finance estimates.",
	example: "Five days from Thursday 24 December end on Tuesday 5 January.",
	except: "a contract says calendar days",
};
const HOLIDAYS = new Set(["2026-12-25", "2026-12-28", "2027-01-01"]);
export function workingDaysAfter(day: string, count: number): string {
	const at = new Date(`${day}T12:00:00Z`);
	for (let left = count; left > 0; ) {
		at.setUTCDate(at.getUTCDate() + 1);
		const date = at.toISOString().slice(0, 10);
		if (at.getUTCDay() % 6 !== 0 && !HOLIDAYS.has(date)) left--;
	}
	return new Intl.DateTimeFormat("en-GB", {
		weekday: "long",
		day: "numeric",
		month: "long",
		timeZone: "UTC",
	}).format(at);
}

export async function instructedMorning(clean: AsyncDisposableStack) {
	const calls = new Map<string, readonly [string, Record<string, unknown>]>();
	const front = (turn: Turn, role: string) => {
		if (role !== "manager") return undefined;
		for (const [words, [name, args]] of calls)
			if (turn.text.includes(words) && turn.output(words) === undefined)
				return tool(name, words, args);
		return "Done.";
	};
	const morning = await startMorning(clean, desk({ missions: {}, front }));
	const { host } = morning;
	const said = async (thread: string) =>
		JSON.stringify(
			await host.call("thread.entries", { thread, conversation: "active", bodies: "full" }),
		);
	const say = async (
		project: typeof finance | typeof fieldnotes,
		words: string,
		name: string,
		args: Record<string, unknown>,
	) => {
		calls.set(words, [name, args]);
		await host.call("thread.submit", { thread: project.manager, text: words });
		return until(async () => {
			const { entries } = (await host.call("thread.entries", {
				thread: project.manager,
				conversation: "active",
				bodies: "full",
			})) as { readonly entries: readonly { readonly kind: string; readonly payload: unknown }[] };
			const result = entries.find(
				({ kind, payload }) =>
					kind === "tool_result" && (payload as { callId?: string }).callId === words,
			);
			return result ? JSON.stringify(result.payload) : undefined;
		}, 60_000);
	};
	const estimate = (
		id: string,
		question: string,
		answers: readonly string[],
		detail: Record<string, unknown> = {},
	) => ({
		decisionId: id,
		question,
		options: answers,
		detail: JSON.stringify(detail),
	});
	const shown = (id: string) =>
		host.call("inbox.get", { itemId: `decision:${finance.id}/${id}` }) as unknown as Promise<{
			readonly item: InboxItem | null;
			readonly instruction: InboxInstruction | null;
		}>;
	const list = async () =>
		(
			(await host.call("instruction.list", { scope: finance.id })) as unknown as {
				readonly instructions: readonly Instruction[];
			}
		).instructions;
	const waiting = async () =>
		(
			(await host.call("inbox.list", {})) as unknown as {
				readonly counts: { readonly needsYou: number };
			}
		).counts.needsYou;
	const propose = () =>
		say(finance, "Suggest a rule", "decision_propose", {
			decisionId: "rule",
			question: "Should I stop asking which days to count?",
			options: ["Yes, use this", "Keep asking me"],
			recommendation: "Yes, use this",
			detail: JSON.stringify({ view: { kind: "instruction", ...RULE, until: null } }),
		});
	return { ...morning, say, said, estimate, shown, list, waiting, propose };
}

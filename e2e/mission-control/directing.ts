import type { Development, Place } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { askIdIn, park, settle, type Turn, tool } from "./asks.ts";
import { type Morning, PROJECTS, startMorning } from "./morning.ts";
import { firstBrief, openStudio, STUDIO_NAMES, studio, studioScope } from "./village.ts";

export const NEW_GOAL = "Someone at the gate can already tell that a healer lives here.";
export const QUESTION = "How far away can a lit window still show within the new budget?";
export const ANSWER = "Up to 40 metres, if the window is the only light on that wall.";
const HOUSES = "Shape the village houses";
export const TERRAIN = "Fit the terrain budget";

export const placeAt = async (host: Morning["host"], placeId: string) => {
	const { place } = (await host.call("inbox.place", {
		scope: studioScope,
		placeId,
	})) as unknown as { readonly place: Place | null };
	if (!place) throw new Error("The place is gone.");
	return place;
};
export const news = async (host: Morning["host"]) =>
	(
		(await host.call("inbox.recap", { scope: studioScope })) as unknown as {
			readonly developments: readonly Development[];
		}
	).developments;
export const messagesTo = async (host: Morning["host"], thread: string, words: string) => {
	const { entries } = (await host.call("thread.entries", {
		thread,
		conversation: "active",
		bodies: "full",
	})) as { readonly entries: readonly { readonly kind: string; readonly payload: unknown }[] };
	return entries.filter(
		({ kind, payload }) => kind === "user" && JSON.stringify(payload).includes(words),
	);
};

export async function directedStudio(clean: AsyncDisposableStack, { willing = true } = {}) {
	const calls = new Map<string, Record<string, unknown>>();
	const gate = { taken: false, answered: false };
	const reply = (id: string, turn: Turn, ready: boolean, args: Record<string, unknown>) => {
		const at = turn.text.lastIndexOf("askId ask_");
		if (at < 0 || turn.output(id) !== undefined) return undefined;
		return ready
			? tool("work_message", id, { askId: askIdIn(turn.text.slice(at)), ...args })
			: park(`${id}-wait-${turn.text.length}`);
	};
	const morning = await startMorning(
		clean,
		studio({
			front: (turn, role) => {
				if (role !== "manager") return undefined;
				for (const [words, args] of calls)
					if (turn.text.includes(words) && turn.output(words) === undefined)
						return tool("brief_update", words, args);
				return undefined;
			},
			orchestrators: {
				[HOUSES]: (turn) =>
					turn.text.includes("The owner changed what")
						? reply("take", turn, gate.taken, {
								text: willing
									? "Taken on. The designer starts with the window."
									: "The roof is frozen until the release.",
								holds: willing,
							})
						: undefined,
				[TERRAIN]: (turn) => {
					if (!turn.text.includes(QUESTION)) return undefined;
					if (willing) return reply("tell-owner", turn, gate.answered, { text: ANSWER });
					if (turn.output("settle") !== undefined) return undefined;
					return gate.answered ? settle("The budget is fixed.") : park(`wait-${turn.text.length}`);
				},
			},
		}),
		undefined,
		STUDIO_NAMES,
	);
	const { host } = morning;
	const made = await openStudio(morning);
	const brief = firstBrief(made);
	const tell = async (words: string, args: Record<string, unknown>) => {
		calls.set(words, { ...args, detail: JSON.stringify(args.detail) });
		await host.call("thread.submit", { thread: PROJECTS.fieldnotes.manager, text: words });
	};
	await tell("Describe it", brief.cottage);
	const placeId = await until(async () => (await news(host))[0]?.place?.placeId, 60_000);
	const houses = `thr_${made.missions[HOUSES]}`;
	const terrain = `thr_${made.missions[TERRAIN]}`;
	const goOn = async () => {
		gate.taken = true;
		gate.answered = true;
		for (const thread of [houses, terrain])
			await host.call("thread.submit", { thread, text: "Go on.", whenBusy: "steer" });
	};
	return {
		...morning,
		made,
		brief,
		tell,
		placeId,
		houses,
		terrain,
		goOn,
	};
}

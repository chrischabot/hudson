import { expect, test } from "bun:test";
import type { Development, InboxItem, Place } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import { tool } from "./asks.ts";
import { startMachines } from "./machines.ts";
import { type Morning, PROJECTS, startMorning } from "./morning.ts";
import {
	COTTAGE,
	FILES,
	firstBrief,
	GOAL,
	openStudio,
	RUNS,
	STUDIO_NAMES,
	studio,
	studioScope,
} from "./village.ts";

const { fieldnotes: beyond } = PROJECTS;

interface Listed {
	readonly items: readonly InboxItem[];
	readonly counts: { readonly needsYou: number };
	readonly leading: Development | null;
	readonly developments: number;
}
interface Told {
	readonly developments: readonly Development[];
	readonly coverage: { readonly complete: boolean };
	readonly untilMs: number;
}
const inbox = (host: Morning["host"]) => host.call("inbox.list", {}) as unknown as Promise<Listed>;
const brief = (host: Morning["host"], params: Record<string, unknown> = {}) =>
	host.call("inbox.recap", { scope: studioScope, ...params }) as unknown as Promise<Told>;
const placeAt = async (host: Morning["host"], placeId: string) =>
	(
		(await host.call("inbox.place", { scope: studioScope, placeId })) as unknown as {
			readonly place: Place | null;
		}
	).place;

test("MC51 J73 with nothing to decide, the owner hears what changed, whose idea it is, what nobody checked, and can open the basis of each claim", async () => {
	await using clean = new AsyncDisposableStack();
	const calls = new Map<string, Record<string, unknown>>();
	const replies = new Map<string, string>();
	const morning = await startMorning(
		clean,
		studio({
			front: (turn, role) => {
				if (role !== "manager") return undefined;
				for (const [words, args] of calls) {
					const said = turn.output(words);
					if (said) replies.set(words, said);
					else if (turn.text.includes(words)) return tool("brief_update", words, args);
				}
				return undefined;
			},
		}),
		undefined,
		STUDIO_NAMES,
	);
	const { host } = morning;
	const tell = async (words: string, args: Record<string, unknown>) => {
		calls.set(words, { ...args, detail: JSON.stringify(args.detail) });
		await host.call("thread.submit", { thread: beyond.manager, text: words });
		return until(async () => replies.get(words), 60_000);
	};
	const made = await openStudio(morning);
	const { cottage, village } = firstBrief(made);

	calls.set("Show me the shapes", { detail: "?" });
	await host.call("thread.submit", { thread: beyond.manager, text: "Show me the shapes" });
	expect(await until(async () => replies.get("Show me the shapes"))).toContain("measure");
	expect(
		await tell("Say it without a source", {
			detail: { news: [{ kind: "progress", text: "Everything is better now." }] },
		}),
	).toContain("needs a source");
	expect(
		await tell("Use somebody else’s file", {
			place: COTTAGE,
			detail: { pictures: [{ digest: "f".repeat(64), label: "A house", kind: "build" }] },
		}),
	).toContain("There is no file");
	expect((await inbox(host)).developments).toBe(0);

	expect(await tell("Describe the cottage", cottage)).toContain('"added"');
	expect(await tell("Describe the village", village)).toContain('"added"');
	const quiet = await inbox(host);
	expect(quiet.counts.needsYou).toBe(0);
	expect(quiet.developments).toBe(4);
	expect(quiet.leading).toMatchObject({
		projectName: "Beyond",
		text: "The village is easier to find your way around.",
		measure: {
			now: RUNS.filter((run) => run.now).length,
			of: 10,
			who: "agents",
			before: { now: RUNS.filter((run) => run.before).length, of: 10 },
		},
	});
	const told = await brief(host);
	expect(told.developments.map(({ kind }) => kind)).toEqual([
		"progress",
		"learned",
		"idea",
		"outside",
	]);
	const [progress, learned, idea, outside] = told.developments;
	expect(idea).toMatchObject({ by: { name: "Oren, the storyteller" }, asks: [] });
	expect(learned?.place?.path).toEqual(["Buildings", "The healer’s cottage"]);
	expect(outside?.evidence).toMatchObject([
		{ label: "Fit the terrain budget", state: "missing", detail: "Still running." },
	]);
	const runs = progress?.evidence.find(({ digest }) => digest === made.files["runs.json"]);
	const opened = (await host.call("artifact.open", {
		source: studioScope,
		digest: runs?.digest,
	})) as { readonly data: string };
	expect(Buffer.from(opened.data, "base64url").toString().trim()).toBe(FILES["runs.json"]);

	const placeId = learned?.place?.placeId ?? "";
	const place = await placeAt(host, placeId);
	expect(place).toMatchObject({
		goal: GOAL,
		setAside: [{ what: "A sign over the door" }],
		contributor: {
			name: "Mira",
			threadId: made.people.get("Design the healer’s cottage"),
			state: "finished",
		},
		orchestrator: { state: "working" },
		above: [{ path: ["Buildings"] }],
	});
	expect(place?.pictures.map(({ artifact, kind }) => [kind, artifact?.name])).toEqual([
		["build", "cottage-now.html"],
		["frame", "cottage-before.html"],
		["walk", "walk.html"],
	]);
	const area = await placeAt(host, place?.above[0]?.placeId ?? "");
	expect(area?.inside.map(({ path }) => path.at(-1))).toEqual(["The healer’s cottage"]);
	expect(area?.developments).toHaveLength(2);

	expect(await tell("Describe the cottage again", cottage)).toContain('"unchanged"');
	expect((await brief(host)).developments).toEqual(told.developments);
	expect(
		await tell("Change what it is for", {
			place: COTTAGE,
			detail: { goal: "Make it look expensive." },
		}),
	).toContain("The owner agreed to this goal");
	expect((await placeAt(host, placeId))?.goal).toBe(GOAL);
	calls.set("What did I say already", { detail: "?" });
	await host.call("thread.submit", { thread: beyond.manager, text: "What did I say already" });
	const own = await until(async () => replies.get("What did I say already"));
	expect(own).toContain(progress?.developmentId.split("/")[1] ?? "nothing");
	expect(own).toContain(GOAL);

	await host.call("inbox.read", { through: told.untilMs });
	expect(await inbox(host)).toMatchObject({ leading: null, developments: 0 });
	await tell("Correct the number", {
		detail: {
			news: [
				{
					kind: "progress",
					text: "Fewer runs reached the square than we said.",
					measure: {
						now: 6,
						of: 10,
						label: "found the square",
						who: "agents",
						before: { now: 5, of: 10 },
						differs: "two of the runs started closer",
					},
					corrects: progress?.developmentId.split("/")[1],
					sources: [`mission:${made.missions["Walk the village"]}`],
				},
			],
		},
	});
	await host.crash();
	await host.restart();
	const later = await inbox(host);
	expect(later.developments).toBe(1);
	expect(later.leading).toMatchObject({
		text: "Fewer runs reached the square than we said.",
		corrects: "The village is easier to find your way around.",
	});
	const now = (await brief(host, { since: { date: new Date().toISOString().slice(0, 10) } }))
		.developments;
	expect(now[0]?.text).toBe("Fewer runs reached the square than we said.");
	expect(now.map(({ text }) => text)).not.toContain(
		"The village is easier to find your way around.",
	);
	expect(later.counts.needsYou).toBe(0);
}, 240_000);

test("MC51 J73 news from a project on another computer is in the brief, and when that computer is away the brief says what it could not check", async () => {
	await using clean = new AsyncDisposableStack();
	const { askFieldnotes, laptop, studio } = await startMachines(clean, (request) => {
		const input = (Array.isArray(request.input) ? request.input : []) as readonly {
			readonly call_id?: string;
		}[];
		return JSON.stringify(input).includes("Say how it is going") &&
			!input.some((item) => item.call_id === "news")
			? tool("brief_update", "news", {
					place: "Import",
					detail: JSON.stringify({
						goal: "Nobody loses a correction.",
						news: [
							{
								kind: "learned",
								text: "Most duplicates are corrections, not mistakes.",
								sources: ["decision:cutoff"],
							},
						],
					}),
				})
			: "NO_REPLY";
	});
	await askFieldnotes("cutoff", "Should an import stop at a duplicate?");
	await studio.call("thread.submit", {
		thread: beyond.manager,
		text: "Say how it is going",
	});
	const heard = await until(async () => {
		const { developments } = await brief(laptop);
		return developments[0];
	}, 60_000);
	expect(heard).toMatchObject({
		projectName: "Fieldnotes",
		asks: [`decision:${studioScope}/cutoff`],
	});
	const listed = await inbox(laptop);
	expect(listed.developments).toBe(1);
	expect(listed.leading).toBeNull();
	expect(listed.items.map(({ itemId }) => itemId)).toContain(`decision:${studioScope}/cutoff`);
	expect(await placeAt(laptop, heard.place?.placeId ?? "")).toMatchObject({
		goal: "Nobody loses a correction.",
		orchestrator: null,
	});
	expect((await brief(laptop)).coverage.complete).toBe(true);

	await studio.crash();
	const away = await until(async () => {
		const now = await brief(laptop);
		return now.coverage.complete ? undefined : now;
	}, 60_000);
	expect(away.developments).toMatchObject([{ text: heard.text }]);
	await expect(placeAt(laptop, heard.place?.placeId ?? "")).rejects.toThrow();
}, 180_000);

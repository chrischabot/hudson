import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import type { ReviewJob } from "@hudson/protocol/ssp/review";
import { until } from "../executive/driver/host.ts";
import { domainService } from "../executive/fixtures/domain-service.ts";
import { desk, park, tool } from "./asks.ts";
import { holdAction } from "./held.ts";
import { PROJECTS } from "./morning.ts";
import { anchorOn, startShared } from "./shared.ts";
import { buildDashboard, type Result, studio } from "./studio.ts";

const REVISED = {
	time: "THU",
	note: "Done Thursday at 4pm",
	flags: { Finance: "Next", Marketing: "Behind" },
};
const DONE: readonly Result[] = [1, 2, 3].map((number) => ({
	number,
	outcome: "applied",
	detail: "Done.",
}));
const SAID = [
	["Paloma", "Show the finish day, not days left", "Time left", "#time-left"],
	["Ruben", "Say which team moves next", "Teams", "#teams"],
	["Meher", "Make the late teams stand out", "Marketing", "#marketing"],
] as const;

test("J14 MC40 three people’s comments become a checked version, it goes out only when the owner says so, and it can be taken back", async () => {
	await using clean = new AsyncDisposableStack();
	const site = domainService(clean);
	const words: Readonly<Record<string, string>> = {
		"release-2": "Put the new version on the team site.",
		"release-1": "Put the earlier version back.",
	};
	const { reply } = studio({
		revised: REVISED,
		results: DONE,
		otherwise: desk({
			missions: Object.fromEntries(
				Object.values(words).map((brief) => [brief, ({ text }) => park(`wait-${text.length}`)]),
			),
			front: ({ output, text }, role) => {
				if (role !== "manager") return undefined;
				for (const key of Object.keys(words))
					if (text.includes(`Ask me about ${key}`) && output(key) === undefined)
						return tool("decision_propose", key, { heldEffectKey: key });
				return undefined;
			},
		}),
	});
	const room = await startShared(clean, reply);
	const { act, decide, follow, guests, joined, list, owner, start } = room;
	const page = await buildDashboard(room);
	const scope = page.source;
	await site.configure(owner.home, scope, ["launch_board"]);
	site.offer("launch_board", "move-dashboard", { merchant: "The team site" });
	const serving = () =>
		/version ([0-9a-f]{64})/u.exec([...site.ledger.values()].at(-1)?.quote.body ?? "")?.[1] ?? null;
	const bytesOf = async (digest: string) =>
		Buffer.from(
			((await owner.call("artifact.open", { source: scope, digest })) as { data: string }).data,
			"base64url",
		).toString();

	const review = await start(page, ["Meher", "Paloma", "Ruben"], {
		question: "Can you all try it?",
	});
	for (const [name, body, label, target] of SAID) {
		await joined(guests[name], review);
		await act(guests[name], {
			op: "submit",
			review,
			requestId: randomUUID(),
			digest: page.digest,
			words: "",
			comments: [{ id: randomUUID(), body, anchor: anchorOn(label, target), answers: null }],
		});
	}
	const returned = (await list(owner)).find(({ itemId }) => itemId.startsWith("shared:"));
	expect(returned).toMatchObject({
		ask: "Paloma, Ruben and Meher left 3 comments. Apply them?",
		status: "Everyone replied",
	});
	const { action } = (await owner.call("inbox.get", {
		itemId: returned?.itemId ?? "",
	})) as unknown as {
		action: { comments: readonly unknown[]; digest: string };
	};
	await owner.call(
		"shared.apply",
		{ scope, review, digest: action.digest, comments: action.comments, notes: [] },
		Bun.randomUUIDv7(),
	);
	const back = await until(
		async () => (await list(owner)).find(({ ask }) => ask.startsWith("All 3 changes are in")),
		60_000,
	);
	const { change } = (await owner.call("inbox.get", { itemId: back.itemId })) as unknown as {
		change: ReviewJob;
	};
	const next = change.output ?? "";
	expect(change.changes.map(({ by, outcome }) => [by, outcome])).toEqual([
		["Paloma", "applied"],
		["Ruben", "applied"],
		["Meher", "applied"],
	]);
	await owner.call("review.resolve", {
		source: scope,
		jobId: change.jobId,
		output: next,
		verdict: "accepted",
	});
	expect(serving()).toBeNull();

	let held: Awaited<ReturnType<typeof holdAction>> | undefined;
	const release = async (key: string, digest: string) => {
		held = await holdAction(
			room,
			"fieldnotes",
			key,
			words[key] ?? "",
			{
				target: "move-dashboard",
				body: `Serve version ${digest} of the move dashboard.`,
			},
			held,
		);
		await owner.call("thread.submit", {
			thread: PROJECTS.fieldnotes.manager,
			text: `Ask me about ${key}`,
		});
		return `decision:${scope}/effect:${key}`;
	};
	const settles = (itemId: string, ready: (item: InboxItem) => boolean) =>
		until(async () => {
			const { item } = (await owner.call("inbox.get", { itemId })) as unknown as {
				item: InboxItem | null;
			};
			return item && ready(item) ? item : undefined;
		}, 60_000);
	const out = await release("release-2", next);
	const ask = await settles(out, ({ tab }) => tab === "needs_you");
	expect(serving()).toBeNull();
	expect(JSON.stringify(await owner.call("inbox.get", { itemId: ask.itemId }))).toContain(next);
	site.loseAck();
	await decide(out, "Approve");
	await settles(out, ({ tab }) => tab === "closed");
	expect(serving()).toBe(next);
	expect(await bytesOf(serving() ?? "")).toContain("Done Thursday at 4pm");
	expect(site.requests.filter(({ op }) => op === "commit")).toHaveLength(1);

	const undo = await release("release-1", page.digest);
	await settles(undo, ({ tab }) => tab === "needs_you");
	expect(serving()).toBe(next);
	await decide(undo, "Approve");
	await settles(undo, ({ tab }) => tab === "closed");
	expect(serving()).toBe(page.digest);
	expect(await bytesOf(serving() ?? "")).toContain("days, done before Thursday");
	expect([...site.ledger.keys()]).toEqual(["release-2", "release-1"]);

	await owner.call("shared.move", { scope, review, digest: next, options: [] });
	const seen = await until(async () => {
		const { view } = await follow(guests.Paloma, review);
		return view?.digest === next ? view : undefined;
	});
	expect(seen.comments.map(({ state }) => state)).toEqual(["applied", "applied", "applied"]);
	expect(JSON.stringify(seen)).not.toContain("team site");
}, 200_000);

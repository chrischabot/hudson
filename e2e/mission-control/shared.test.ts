import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ReviewJob } from "@hudson/protocol/ssp/review";
import { until } from "../executive/driver/host.ts";
import { anchorOn, pen, startShared } from "./shared.ts";
import { buildDashboard, type Result, studio } from "./studio.ts";

const REVISED = { time: "THU", note: "Done Thursday at 4pm", flags: { Marketing: "Behind" } };
const DONE: readonly Result[] = [
	{ number: 1, outcome: "applied", detail: "Marketing is marked Behind." },
	{ number: 2, outcome: "applied", detail: "Shows THU." },
];

test("MC37 J16 people who were asked see each other’s words as they are written, and nobody else sees anything", async () => {
	await using clean = new AsyncDisposableStack();
	const { briefs, reply } = studio({ revised: REVISED, results: DONE });
	const room = await startShared(clean, reply);
	const { act, follow, guests, joined, list, owner, relay, start, write } = room;
	const page = await buildDashboard(room);
	const scope = page.source;
	const review = await start(page, ["Meher", "Paloma", "Ruben"]);

	const view = await joined(guests.Meher, review);
	await joined(guests.Paloma, review);
	await joined(guests.Ruben, review);
	expect(view.question).toBe("Does anything look off?");
	expect(view.people.map(({ name }) => name)).toEqual(["Meher", "Paloma", "Ruben"]);
	const { page: seen } = (await guests.Meher.call("shared.page", {
		review,
		digest: page.digest,
	})) as { page: { data: string; title: string } };
	expect(Buffer.from(seen.data, "base64url").toString()).toContain("Marketing");
	expect(await list(guests.Theo)).toEqual([]);
	expect((await follow(guests.Theo, review)).state).toBe("gone");

	const { says, draft } = pen(page.digest, view.generation);
	const words = (host: typeof owner, at?: string) =>
		follow(host, review, at).then(({ live }) => live.map(({ name, text }) => `${name}: ${text}`));
	const showing = (expected: readonly string[]) =>
		until(async () =>
			JSON.stringify([
				await words(guests.Paloma),
				await words(guests.Ruben),
				await words(owner, scope),
			]) === JSON.stringify([expected, expected, expected])
				? true
				: undefined,
		);
	await write(guests.Meher, review, says("The late teams should stend"));
	await showing(["Meher: The late teams should stend"]);
	const old = says("The late teams should st");
	await write(guests.Meher, review, says("The late teams should stand out"));
	await write(guests.Meher, review, old);
	await showing(["Meher: The late teams should stand out"]);
	expect((await list(owner)).filter(({ itemId }) => itemId.startsWith("shared:"))).toEqual([]);
	expect(await words(guests.Theo)).toEqual([]);

	const comment = {
		id: draft,
		body: "The late teams should stand out",
		anchor: anchorOn("Marketing", "#marketing"),
		answers: null,
	};
	const submit = {
		op: "submit" as const,
		review,
		requestId: randomUUID(),
		digest: page.digest,
		words: "",
		comments: [comment],
	};
	expect(await act(guests.Meher, submit)).toEqual({ state: "sent" });
	expect(await act(guests.Meher, submit)).toEqual({ state: "sent" });
	await write(guests.Meher, review, says("The late teams should stand out more"));
	await until(async () => {
		const { live, view: now } = await follow(guests.Ruben, review);
		return live.length === 0 && now?.comments.length === 1 ? true : undefined;
	});
	expect(await words(owner, scope)).toEqual([]);
	const [item] = (await list(owner)).filter(({ itemId }) => itemId.startsWith("shared:"));
	expect(item).toMatchObject({ ask: "Meher left 1 comment. Apply it?", status: "1 of 3 replied" });
	expect(briefs).toEqual([]);
	expect((await room.asked(guests.Meher, review, "closed")).status).toBe("Sent to Alex");

	const carried = relay.carried.join("\n");
	for (const secret of ["stand out", "look off", "Meher", "Marketing", "Move dashboard"])
		expect(carried).not.toContain(secret);
}, 120_000);

test("MC38 the comments the owner picks become one request that names who asked, and the new version goes back to them", async () => {
	await using clean = new AsyncDisposableStack();
	const { briefs, reply } = studio({ revised: REVISED, results: DONE });
	const room = await startShared(clean, reply);
	const { act, asked, follow, guests, joined, list, owner, start } = room;
	const page = await buildDashboard(room);
	const scope = page.source;
	const review = await start(page, ["Meher", "Paloma", "Ruben"]);
	const says = async (name: "Meher" | "Paloma" | "Ruben", body: string, target: string) => {
		await act(guests[name], {
			op: "submit",
			review,
			requestId: randomUUID(),
			digest: page.digest,
			words: "",
			comments: [
				{
					id: randomUUID(),
					body,
					anchor: anchorOn(target, `#${target.toLowerCase()}`),
					answers: null,
				},
			],
		});
	};
	for (const name of ["Meher", "Paloma", "Ruben"] as const) await joined(guests[name], review);
	await says("Meher", "Make the late teams stand out", "Marketing");
	await says("Paloma", "Show the finish day", "Time-left");
	await says("Ruben", "Hide the links card", "Links");
	const { view } = await follow(owner, review, scope);
	const comments = view?.comments ?? [];
	expect(comments.map(({ name }) => name)).toEqual(["Meher", "Paloma", "Ruben"]);
	const picked = comments.slice(0, 2).map(({ id, revision }) => ({ id, revision }));
	await act(guests.Paloma, { op: "withdraw", review, comment: picked[1]?.id ?? "" });
	const terms = { review, scope, digest: page.digest, notes: [] };
	await expect(
		owner.call("shared.apply", { ...terms, comments: picked }, Bun.randomUUIDv7()),
	).rejects.toThrow("changed since you opened it");
	expect((await follow(owner, review, scope)).view?.comments[0]?.state).toBe("submitted");
	await says("Paloma", "Show the finish day, please", "Time-left");
	const fresh = (await follow(owner, review, scope)).view?.comments ?? [];
	const chosen = fresh
		.filter(({ name, state }) => name !== "Ruben" && state === "submitted")
		.map(({ id, revision }) => ({ id, revision }));
	const requestId = Bun.randomUUIDv7();
	const apply = () => owner.call("shared.apply", { ...terms, comments: chosen }, requestId);
	const { job } = (await apply()) as { job: ReviewJob };
	expect(((await apply()) as { job: ReviewJob }).job.jobId).toBe(job.jobId);
	expect(job.changes.map(({ by, text }) => [by, text])).toEqual([
		["Meher", "Make the late teams stand out"],
		["Paloma", "Show the finish day, please"],
	]);
	const back = await until(async () => {
		const items = await list(owner);
		return items.find(({ ask }) => ask === "All 2 changes are in. Does it look right?");
	}, 60_000);
	expect(briefs).toHaveLength(1);
	expect(briefs[0]).toContain("Asked by Meher");
	expect(briefs[0]).not.toContain("Hide the links card");
	const { change } = (await owner.call("inbox.get", { itemId: back.itemId })) as unknown as {
		change: ReviewJob;
	};
	const output = change.output ?? "";
	await expect(guests.Meher.call("shared.page", { review, digest: output })).rejects.toThrow(
		"isn’t open to you",
	);
	await owner.call("shared.move", { scope, review, digest: output, options: [] });
	const again = await asked(guests.Meher, review);
	expect(again.ask).toBe("Alex made a new version. Take another look?");
	const shown = (await guests.Meher.call("shared.page", { review, digest: output })) as {
		page: { data: string };
	};
	expect(Buffer.from(shown.page.data, "base64url").toString()).toContain("Done Thursday at 4pm");
}, 150_000);

import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReviewJob } from "@hudson/protocol/ssp/review";
import { until } from "../executive/driver/host.ts";
import { anchorOn, startShared } from "./shared.ts";
import { buildDashboard, FIRST, type Result, studio } from "./studio.ts";

const DONE: readonly Result[] = [{ number: 1, outcome: "applied", detail: "Done." }];

test("J07 A50 a comment that lands as the owner applies the others stays open, and pausing invitations leaves the review usable to its end", async () => {
	await using clean = new AsyncDisposableStack();
	const making = Promise.withResolvers<void>();
	clean.defer(() => making.resolve());
	const { briefs, reply } = studio({
		revised: { time: "THU", note: "Done Thursday" },
		results: DONE,
		onChange: () => making.promise,
	});
	const room = await startShared(clean, reply, ["Meher", "Paloma", "Ruben"]);
	const { act, follow, guests, joined, keys, owner, start } = room;
	const page = await buildDashboard(room);
	const scope = page.source;
	const review = await start(page, ["Meher", "Paloma"]);
	await joined(guests.Meher, review);
	await joined(guests.Paloma, review);
	const says = (name: "Meher" | "Paloma", body: string, target: string) =>
		act(guests[name], {
			op: "submit",
			review,
			requestId: randomUUID(),
			digest: page.digest,
			words: "",
			comments: [{ id: randomUUID(), body, anchor: anchorOn(target, `#${target}`), answers: null }],
		});
	const view = async () => {
		const { view: seen } = await follow(owner, review, scope);
		if (!seen) throw new Error("The review is gone.");
		return seen;
	};
	await says("Meher", "Show the finish day", "time-left");
	const chosen = (await view()).comments.map(({ id, revision }) => ({ id, revision }));
	const [applied] = await Promise.all([
		owner.call(
			"shared.apply",
			{ scope, review, digest: page.digest, comments: chosen, notes: [] },
			Bun.randomUUIDv7(),
		) as unknown as Promise<{ readonly job: ReviewJob }>,
		says("Paloma", "Say which team moves next", "teams"),
	]);
	expect(applied.job.changes.map(({ by, text }) => [by, text])).toEqual([
		["Meher", "Show the finish day"],
	]);
	expect((await view()).comments.map(({ name, state }) => [name, state]).sort()).toEqual([
		["Meher", "applied"],
		["Paloma", "submitted"],
	]);
	const late = (await view()).comments.find(({ name }) => name === "Paloma");
	await expect(
		owner.call(
			"shared.apply",
			{
				scope,
				review,
				digest: page.digest,
				comments: [{ id: late?.id, revision: late?.revision }],
				notes: [],
			},
			Bun.randomUUIDv7(),
		),
	).rejects.toThrow("still changing this version");
	expect((await view()).comments.find(({ name }) => name === "Paloma")?.state).toBe("submitted");

	await writeFile(join(owner.home, "invites-paused"), "");
	await owner.crash();
	await owner.restart();
	making.resolve();
	await expect(
		owner.call("shared.people", { scope, review, add: [keys.Ruben], remove: [] }),
	).rejects.toThrow("turned off");
	await expect(
		owner.call("shared.start", {
			scope,
			digest: page.digest,
			question: "Another?",
			options: [],
			people: [keys.Ruben],
		}),
	).rejects.toThrow("paused");
	await until(async () => ((await follow(guests.Paloma, review)).view ? true : undefined), 30_000);
	expect(await says("Paloma", "And one more thing", "marketing")).toEqual({ state: "sent" });
	await owner.call("shared.people", { scope, review, add: [], remove: [keys.Meher] });
	await until(async () =>
		(await follow(guests.Meher, review)).state === "gone" ? true : undefined,
	);
	await owner.call("shared.close", { scope, review });
	const closed = await until(async () => {
		const { view: seen } = await follow(guests.Paloma, review);
		return seen && !seen.open ? seen : undefined;
	});
	expect(closed.comments).toHaveLength(3);
	await until(async () => (briefs.length === 1 ? true : undefined));
}, 150_000);

const photo = (tag: number) => {
	const tiff = Buffer.alloc(26);
	tiff.write("II*\0", 0, "latin1");
	tiff.writeUInt32LE(8, 4);
	tiff.writeUInt16LE(1, 8);
	tiff.writeUInt16LE(tag, 10);
	tiff.writeUInt16LE(4, 12);
	tiff.writeUInt32LE(1, 14);
	const exif = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
	const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, exif.byteLength + 2]);
	return `data:image/jpeg;base64,${Buffer.concat([head, exif, Buffer.from([0xff, 0xd9])]).toString("base64")}`;
};
const GPS = 0x8825;
const ORIENTATION = 0x0112;

test("MC14 A18 a page with a photo that says where it was taken goes to nobody until there is a copy without that", async () => {
	await using clean = new AsyncDisposableStack();
	const { reply } = studio({
		before: { ...FIRST, picture: photo(GPS) },
		revised: { ...FIRST, picture: photo(ORIENTATION) },
		results: DONE,
	});
	const room = await startShared(clean, reply, ["Meher"]);
	const { guests, joined, owner, relay, start } = room;
	const page = await buildDashboard(room);
	const carried = relay.carried.length;
	await expect(start(page, ["Meher"])).rejects.toThrow("such as where it was taken");
	expect(relay.carried.length).toBe(carried);

	await owner.call("review.note", {
		source: page.source,
		digest: page.digest,
		noteId: "photo",
		expectedRevision: 0,
		state: "staged",
		text: "Use a copy of the photo without the place",
		anchor: null,
	});
	await owner.call(
		"review.apply",
		{ source: page.source, digest: page.digest, notes: [{ noteId: "photo", revision: 1 }] },
		Bun.randomUUIDv7(),
	);
	const digest = await until(async () => {
		const { jobs } = (await owner.call("review.get", {
			source: page.source,
			digest: page.digest,
		})) as { jobs: readonly ReviewJob[] };
		return jobs[0]?.state === "returned" ? (jobs[0].output ?? undefined) : undefined;
	}, 60_000);
	const review = await start({ ...page, digest }, ["Meher"]);
	expect((await joined(guests.Meher, review)).digest).toBe(digest);
}, 120_000);

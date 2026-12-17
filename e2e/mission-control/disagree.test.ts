import { expect, test } from "bun:test";
import { until } from "../executive/driver/host.ts";
import { startShared } from "./shared.ts";
import { buildDashboard, studio } from "./studio.ts";

test("J70 people who disagree keep their own words, nobody’s silence counts, and a new version asks everybody again", async () => {
	await using clean = new AsyncDisposableStack();
	const room = await startShared(
		clean,
		studio({ revised: { time: "THU", note: "" }, results: [] }).reply,
	);
	const { act, follow, guests, joined, list, owner, start } = room;
	const page = await buildDashboard(room);
	const scope = page.source;
	const review = await start(page, ["Meher", "Paloma", "Ruben"], {
		question: "What should an import do with a duplicate?",
		options: [
			{ name: "Stop the import", digest: page.digest },
			{ name: "Import the rest", digest: null },
		],
	});
	const { terms } = await joined(guests.Meher, review);
	await joined(guests.Paloma, review);
	await joined(guests.Ruben, review);
	const picks = (name: "Meher" | "Paloma" | "Ruben", option: number | null, words: string) =>
		act(guests[name], { op: "position", review, terms, option, words });
	await picks("Meher", 1, "Nobody should overwrite a correction");
	expect((await room.list(owner)).filter((item) => item.itemId.startsWith("shared:"))).toEqual([]);
	await picks("Meher", 0, "I meant stop it. A silent skip loses the correction");
	await picks("Paloma", 1, "A thousand rows shouldn’t wait for one");
	const item = async () => (await list(owner)).find(({ itemId }) => itemId.startsWith("shared:"));
	expect(await until(item)).toMatchObject({
		ask: "Meher and Paloma see this differently.",
		status: "2 of 3 replied",
	});
	const view = async () => (await follow(owner, review, scope)).view;
	expect((await view())?.positions.map(({ name, option, words }) => [name, option, words])).toEqual(
		[
			["Meher", 0, "I meant stop it. A silent skip loses the correction"],
			["Paloma", 1, "A thousand rows shouldn’t wait for one"],
		],
	);
	await owner.call("shared.choose", {
		scope,
		review,
		option: 1,
		why: "Hold only the conflicts, and show each one.",
		terms,
	});
	const decided = await view();
	expect(decided?.choice).toMatchObject({ option: 1, current: true });
	expect(decided?.positions).toHaveLength(2);
	expect(decided?.people.find(({ name }) => name === "Ruben")?.state).toBe("opened");
	const told = await until(async () => {
		const { view: seen } = await follow(guests.Meher, review);
		return seen?.choice ? seen : undefined;
	});
	expect(told.choice?.why).toBe("Hold only the conflicts, and show each one.");
	expect(await list(owner, "in_progress")).toEqual([
		expect.objectContaining({ ask: "You chose “Import the rest”." }),
	]);
	const { jobs } = (await owner.call("review.get", { source: scope, digest: page.digest })) as {
		jobs: readonly unknown[];
	};
	expect(jobs).toEqual([]);

	await owner.call("shared.move", {
		scope,
		review,
		digest: page.digest,
		options: [
			{ name: "Stop the import", digest: page.digest },
			{ name: "Import the rest and show conflicts", digest: null },
		],
	});
	const moved = await view();
	expect(moved?.choice?.current).toBe(false);
	expect(moved?.positions.map(({ current }) => current)).toEqual([false, false]);
	await expect(picks("Ruben", 1, "Yes")).rejects.toThrow("newer version");
	await expect(
		owner.call("shared.choose", { scope, review, option: 0, why: "", terms }),
	).rejects.toThrow("newer version");
}, 120_000);

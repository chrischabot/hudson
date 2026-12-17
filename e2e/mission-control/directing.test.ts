import { expect, test } from "bun:test";
import type { Development } from "@hudson/protocol/ssp/inbox";
import { until } from "../executive/driver/host.ts";
import {
	ANSWER,
	directedStudio,
	messagesTo,
	NEW_GOAL,
	news,
	placeAt,
	QUESTION,
	TERRAIN,
} from "./directing.ts";
import { GOAL, studioScope } from "./village.ts";

test("MC51 J76 the owner changes what one cottage is for and takes a question to terrain: one admitted change, one forwarded answer, and nobody else is disturbed", async () => {
	await using clean = new AsyncDisposableStack();
	const { goOn, host, houses, made, placeId, terrain } = await directedStudio(clean);

	const before = await placeAt(host, placeId);
	expect(before.others.map(({ title }) => title)).toEqual(["Fit the terrain budget"]);
	const direction = {
		scope: studioScope,
		placeId,
		goal: NEW_GOAL,
		evidence: "The same walk from the gate.",
	};
	const requestId = Bun.randomUUIDv7();
	await host.call("studio.direct", direction, requestId);
	await host.call("studio.direct", direction, requestId);
	await expect(
		host.call("studio.direct", { ...direction, goal: "Make it bigger." }),
	).rejects.toThrow("still taking on your last change");
	await until(
		async () =>
			(await placeAt(host, placeId)).directions[0]?.state === "delivered" ? true : undefined,
		60_000,
	);
	expect(await placeAt(host, placeId)).toMatchObject({
		goal: GOAL,
		directions: [{ before: GOAL, goal: NEW_GOAL }],
	});

	const due = Date.now() + 1_500;
	const ask = {
		scope: studioScope,
		placeId,
		missionId: made.missions["Fit the terrain budget"],
		question: QUESTION,
		dueMs: due,
	};
	await expect(
		host.call("studio.follow", { ...ask, missionId: made.missions["Walk the village"] }),
	).rejects.toThrow("already finished");
	await host.call("studio.follow", ask);
	await host.crash();
	await host.restart();
	await until(
		async () => (await placeAt(host, placeId)).follows[0]?.state === "overdue" || undefined,
		60_000,
	);
	const listed = (await host.call("inbox.list", {})) as unknown as {
		readonly leading: Development | null;
		readonly counts: { readonly needsYou: number };
	};
	expect(listed.counts.needsYou).toBe(0);
	expect((await news(host)).map(({ text }) => text)).toContain(
		`You are still waiting for “Fit the terrain budget”: ${QUESTION}`,
	);

	await goOn();
	const after = await until(async () => {
		const now = await placeAt(host, placeId);
		return now.directions[0]?.state === "taken" && now.follows[0]?.state === "passed"
			? now
			: undefined;
	}, 60_000);
	expect(after).toMatchObject({
		goal: NEW_GOAL,
		limits: before.limits,
		setAside: before.setAside,
		pictures: before.pictures,
		follows: [{ answer: expect.stringContaining(ANSWER) }],
	});
	const texts = (await news(host)).map(({ text }) => text);
	expect(texts).toContain(`The team took on your change: ${NEW_GOAL}`);
	expect(texts.some((text) => text.includes(ANSWER) && text.includes("has it"))).toBe(true);
	expect(texts.some((text) => text.includes("still waiting"))).toBe(false);

	await until(async () => (await messagesTo(host, houses, ANSWER))[0], 60_000);
	expect(await messagesTo(host, houses, ANSWER)).toHaveLength(1);
	expect(await messagesTo(host, houses, "The owner changed what")).toHaveLength(1);
	expect(await messagesTo(host, terrain, QUESTION)).toHaveLength(1);
	expect(await messagesTo(host, terrain, NEW_GOAL)).toHaveLength(0);
	for (const thread of [
		made.people.get("Design the healer’s cottage"),
		made.people.get("Measure the hills"),
		`thr_${made.missions["Walk the village"]}`,
	])
		expect(await messagesTo(host, thread ?? "", NEW_GOAL)).toHaveLength(0);
}, 240_000);

test("MC51 J76 a team that cannot take a change on says why and the goal stands, and a question whose team finishes first is never shown as answered", async () => {
	await using clean = new AsyncDisposableStack();
	const { goOn, host, houses, made, placeId } = await directedStudio(clean, { willing: false });
	const at = { scope: studioScope, placeId };
	const follow = {
		...at,
		missionId: made.missions[TERRAIN],
		question: QUESTION,
		dueMs: null,
	};
	await host.call("studio.direct", { ...at, goal: NEW_GOAL, evidence: "" });
	await host.call("studio.follow", follow);
	await until(async () => {
		const { directions } = await placeAt(host, placeId);
		return directions[0]?.state === "delivered" || undefined;
	}, 60_000);
	await goOn();
	const after = await until(async () => {
		const now = await placeAt(host, placeId);
		return now.directions[0]?.state === "refused" && now.follows[0]?.state === "unanswered"
			? now
			: undefined;
	}, 60_000);
	expect(after.goal).toBe(GOAL);
	const told = (await news(host)).filter(({ kind }) => kind === "gap").map(({ text }) => text);
	expect(told).toHaveLength(2);
	expect(told.join(" ")).toContain("The roof is frozen until the release.");
	expect(told.join(" ")).toContain("finished without answering");
	await until(
		async () => (await messagesTo(host, houses, "finished without answering"))[0],
		60_000,
	);
	await expect(host.call("studio.follow", follow)).rejects.toThrow("already finished");
}, 240_000);

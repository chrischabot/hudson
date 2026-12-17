import { expect, test } from "bun:test";
import { startResponses } from "../executive/fixtures/responses.ts";
import { chiefThreadId, createChief, startChannelHost } from "./driver.ts";

type CardOutcome = {
	readonly accepted: boolean;
	readonly reason?: string;
	readonly answerId: string;
	readonly state: { readonly winnerAnswerId: string | null; readonly resolved: boolean } | null;
};

test("concurrent answers to one card produce exactly one winner, and the winner survives a host crash", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses(() => "Noted.");
	clean.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);

	const answer = (answerId: string, choice: string) =>
		host.call("channel.card.answer", {
			interactionId: "int_quarterly_filing",
			threadId: chiefThreadId,
			bindingId: "bnd_owner_phone",
			expectedRevision: 1,
			answerId,
			actor: "owner",
			choice,
		}) as Promise<CardOutcome>;

	const contenders = Array.from({ length: 12 }, (_, i) => ({
		answerId: `ans_contender_${i}`,
		choice: i % 2 === 0 ? "approve" : "decline",
	}));
	const outcomes = await Promise.all(contenders.map((c) => answer(c.answerId, c.choice)));
	const winners = outcomes.filter((o) => o.accepted);
	expect(winners).toHaveLength(1);
	const [winner] = winners;
	if (!winner) throw new Error("Expected one winning card answer");
	for (const lost of outcomes.filter((o) => !o.accepted)) {
		expect(lost.reason).toBe("already_resolved");
		expect(lost.state?.winnerAnswerId).toBe(winner.answerId);
	}

	await host.crash();
	await host.restart();

	const retried = await answer(winner.answerId, "approve");
	expect(retried.accepted).toBe(true);
	expect(retried.state?.winnerAnswerId).toBe(winner.answerId);
	const late = await Promise.all(
		contenders
			.filter((c) => c.answerId !== winner.answerId)
			.map((c) => answer(`${c.answerId}_after_restart`, c.choice)),
	);
	expect(late.every((o) => !o.accepted && o.reason === "already_resolved")).toBe(true);
	expect(new Set(late.map((o) => o.state?.winnerAnswerId))).toEqual(new Set([winner.answerId]));
}, 90000);

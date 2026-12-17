import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Following, SharedMe } from "@hudson/protocol/ssp/shared";
import { until } from "../executive/driver/host.ts";
import { startMachines } from "./machines.ts";
import { startRelay } from "./relay.ts";
import { anchorOn, startGuest } from "./shared.ts";
import { buildDashboard, type Result, studio } from "./studio.ts";

const DONE: readonly Result[] = [{ number: 1, outcome: "applied", detail: "Done." }];

test("MC35 the owner shares and applies from the laptop while the project lives on the studio computer", async () => {
	await using clean = new AsyncDisposableStack();
	const relay = startRelay(clean);
	const { reply } = studio({ revised: { time: "THU", note: "Done Thursday" }, results: DONE });
	const pair = await startMachines(clean, reply, { relay: relay.url });
	const { laptop } = pair;
	const { origin } = pair.model.endpoint.url;
	const meher = await startGuest(clean, origin, relay.url, "Meher", 0);
	const page = await buildDashboard({ host: pair.studio, homes: pair.homes });
	const scope = page.source;
	const { card } = (await meher.call("shared.introduce", {
		name: "Meher",
		address: "meher@example.test",
	})) as unknown as SharedMe;
	await until(async () =>
		(await pair.inbox(laptop, "closed")).items.length > 0 ? true : undefined,
	);
	await laptop.call("shared.introduce", {
		scope,
		name: "Alex",
		address: "alex@example.test",
	});
	const { people } = (await laptop.call("shared.meet", { scope, card })) as unknown as SharedMe;
	const { review } = (await laptop.call("shared.start", {
		scope,
		digest: page.digest,
		question: "Anything off?",
		options: [],
		people: people.map(({ key }) => key),
	})) as { review: string };
	await pair.shows(meher, `shared-in:${review}`);
	const follow = async (host: typeof meher, at?: string, after?: number) =>
		(await host.call("shared.follow", {
			review,
			...(at ? { scope: at } : {}),
			...(after === undefined ? {} : { after }),
		})) as unknown as Following;
	await until(async () => ((await follow(meher)).view ? true : undefined));
	const watching = follow(laptop, scope, (await follow(laptop, scope)).tick);
	await meher.call("shared.act", {
		review,
		request: {
			op: "submit",
			review,
			requestId: randomUUID(),
			digest: page.digest,
			words: "",
			comments: [
				{
					id: randomUUID(),
					body: "Show the finish day",
					anchor: anchorOn("Time left", "#time-left"),
					answers: null,
				},
			],
		},
	});
	await watching;
	const [comment] = (await follow(laptop, scope)).view?.comments ?? [];
	expect(comment).toMatchObject({ name: "Meher", body: "Show the finish day" });
	await pair.shows(laptop, `shared:${scope}/${review}`);
	await laptop.call(
		"shared.apply",
		{
			scope,
			review,
			digest: page.digest,
			comments: [{ id: comment?.id, revision: comment?.revision }],
			notes: [],
		},
		Bun.randomUUIDv7(),
	);
	await until(
		async () =>
			(await pair.inbox(laptop)).items.find(({ ask }) => ask.startsWith("Your change is in")),
		60_000,
	);
}, 150_000);

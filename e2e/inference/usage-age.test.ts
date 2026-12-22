import { expect, test } from "bun:test";
import { until } from "../executive/driver/host.ts";
import { startEngine } from "../mission-control/engine.ts";
import { PROFILE } from "../mission-control/morning.ts";

const HOUR = 3_600_000;
const SPARE = `prof_${"b".repeat(26)}`;

const full = () =>
	new Response(
		JSON.stringify({
			error: {
				code: "subscription_sharing_usage_limit_exceeded",
				message: "You have reached your plan's usage limit.",
			},
		}),
		{ status: 429, headers: { "content-type": "application/json", "retry-after": "7200" } },
	);

test("MC23 A19 an account last seen at its limit is asked again once, is not called ready before it answers, and its work never moves to the spare account", async () => {
	await using clean = new AsyncDisposableStack();
	let held: { readonly answer: PromiseWithResolvers<Response | undefined> } | undefined;
	clean.defer(() => held?.answer.resolve(undefined));
	const engine = await startEngine(clean, {
		script: () => (held ? held.answer.promise : full()),
	});
	const { host } = engine;
	await host.call("inference.profile.update", { profileId: SPARE, label: "work@example.com" });
	const hold = () => {
		const answer = Promise.withResolvers<Response | undefined>();
		held = { answer };
		return answer;
	};
	const account = async () => (await engine.policy()).account;
	const becomes = (tag: "Ready" | "Limited" | "Reconnect" | "NotEligible") =>
		until(async () => ((await account())?._tag === tag ? true : undefined), 30_000);
	const ask = async (text: string) => {
		const { threadId } = await engine.chat(text);
		await host.call("thread.submit", { thread: threadId, text });
		return threadId;
	};
	const paused = (threadId: string) =>
		until(async () => {
			const { threads } = (await host.call("thread.list", {})) as {
				threads: { threadId: string; activity: { kind: string; reason?: string } }[];
			};
			const activity = threads.find((row) => row.threadId === threadId)?.activity;
			return activity?.reason === "usage_limit" ? activity : undefined;
		}, 30_000);
	const reaches = (count: number) =>
		until(async () => (engine.sent().length === count ? true : undefined), 30_000);

	const first = await ask("Which day works?");
	await becomes("Limited");
	await paused(first);
	const sent = engine.sent().length;
	await host.crash();
	await host.restart();
	expect(await account()).toMatchObject({ _tag: "Limited", profileId: PROFILE });
	await paused(await ask("And which room?"));
	expect(engine.sent()).toHaveLength(sent);

	const stillFull = hold();
	await host.advance(3 * HOUR);
	const second = await ask("Is Friday free?");
	await reaches(sent + 1);
	expect(await account()).toMatchObject({ _tag: "Limited", profileId: PROFILE });
	await paused(await ask("Is Monday free?"));
	expect(engine.sent()).toHaveLength(sent + 1);
	stillFull.resolve(full());
	await paused(second);
	expect(await account()).toMatchObject({ _tag: "Limited" });

	const free = hold();
	await host.advance(3 * HOUR);
	const third = await ask("Is Tuesday free?");
	await reaches(sent + 2);
	expect(await account()).toMatchObject({ _tag: "Limited", profileId: PROFILE });
	free.resolve(undefined);
	await becomes("Ready");
	await until(async () =>
		(await engine.entries(third)).some((entry) => entry.payload.text === "All set.")
			? true
			: undefined,
	);
	const spent = async (id: string) =>
		(
			(await host.call("inference.usage.query", {
				scope: { kind: "profile", id },
				range: { from: 0, to: Date.now() + 24 * HOUR },
				bucket: "raw",
			})) as { rows: readonly unknown[] }
		).rows.length;
	await until(async () => ((await spent(PROFILE)) > 0 ? true : undefined));
	expect(await spent(SPARE)).toBe(0);
}, 180_000);

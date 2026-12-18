import { expect, test } from "bun:test";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import type { Machine } from "../mission-control/machines.ts";

const thread = `thr_${"A61".padStart(26, "0")}`;
const HOUR = 3_600_000;
const DONE = "The last batch is checked.";

async function audit(clean: AsyncDisposableStack, allowance: number) {
	const account = { left: allowance, asked: 0, served: 0 };
	const answer = Promise.withResolvers<void>();
	const { endpoint } = startResponses(async () => {
		account.asked += 1;
		if (account.left === 0)
			return new Response(
				JSON.stringify({
					error: {
						code: "subscription_sharing_usage_limit_exceeded",
						message: "You have reached your plan's usage limit.",
					},
				}),
				{ status: 429, headers: { "content-type": "application/json", "retry-after": "7200" } },
			);
		account.left -= 1;
		account.served += 1;
		await answer.promise;
		return DONE;
	});
	clean.defer(() => endpoint.stop(true));
	const { hosts } = await startMissionProject(clean, endpoint.url.origin, 2);
	clean.defer(() => answer.resolve());
	const [laptop, studio] = hosts;
	if (!laptop || !studio) throw new Error("Expected two computers.");
	await laptop.call("thread.create", {
		threadId: thread,
		projectId,
		title: "Import audit",
		inferenceProfileId: profileId,
	});
	await laptop.call("thread.submit", { threadId: thread, text: "Check the last batch." });
	const migrationId = Bun.randomUUIDv7();
	return {
		account,
		answer,
		laptop,
		studio,
		asked: (count: number) =>
			until(async () => (account.asked === count ? true : undefined), 30_000),
		leave: async () => {
			await laptop.call("project.move", {
				projectId,
				destination: studio.hostId,
				expectEpoch: 1,
			});
			await until(() =>
				laptop
					.call("thread.move", { threadId: thread, toHostId: studio.hostId, migrationId })
					.catch(() => undefined),
			);
		},
		arrived: () =>
			until(async () => {
				const { migrations } = (await laptop.call("move.status", { migrationId })) as {
					migrations: { phase: string }[];
				};
				return migrations[0]?.phase === "complete" ? true : undefined;
			}, 60_000),
		resume: (host: Machine, requestId: string) =>
			host.call("thread.continue", { thread }, requestId),
		held: (host: Machine) =>
			until(async () => {
				const { threads } = (await host.call("thread.list", {})) as {
					threads: { threadId: string; activity: { kind: string; reason?: string } }[];
				};
				const activity = threads.find((row) => row.threadId === thread)?.activity;
				return activity?.reason === "usage_limit" ? activity : undefined;
			}, 30_000),
		said: async (host: Machine) =>
			(
				(await host.call("thread.entries", {
					thread,
					conversation: "active",
					bodies: "full",
				})) as { entries: { kind: string; payload: { text?: string } }[] }
			).entries.flatMap(({ kind, payload }) => (kind === "assistant" ? [payload.text] : [])),
		spent: async (host: Machine) => {
			const { rows } = (await host.call("inference.usage.query", {
				scope: { kind: "thread", id: thread },
				range: { from: 0, to: Date.now() + 24 * HOUR },
				bucket: "raw",
			})) as { rows: readonly { readonly state: string }[] };
			return rows;
		},
	};
}

test("MC29 MC46 A61 when the last batch starts before the move, a repeated resume adds nothing and the next one is held in sight", async () => {
	await using clean = new AsyncDisposableStack();
	const job = await audit(clean, 1);
	const { account, answer, laptop, studio } = job;
	await job.asked(1);
	await job.leave();
	const again = Bun.randomUUIDv7();
	for (const host of [laptop, studio, laptop, studio])
		await expect(job.resume(host, again)).rejects.toThrow("unavailable here");
	expect(account).toEqual({ left: 0, asked: 1, served: 1 });
	answer.resolve();
	await job.arrived();
	expect(await job.said(studio)).toEqual([DONE]);
	expect((await job.spent(studio)).filter(({ state }) => state === "completed")).toHaveLength(1);
	const { submission } = await job.resume(studio, again);
	expect(await job.resume(studio, again)).toEqual({ status: "duplicate", submission });
	await expect(job.resume(laptop, again)).rejects.toThrow();
	expect(await job.held(studio)).toMatchObject({ kind: "suspended" });
	expect(account).toEqual({ left: 0, asked: 2, served: 1 });
}, 120_000);

test("MC29 MC46 A61 when the move comes first, two resumes racing for the last batch wait in sight and then start it once, on the new computer", async () => {
	await using clean = new AsyncDisposableStack();
	const job = await audit(clean, 0);
	const { account, answer, laptop, studio } = job;
	await job.held(laptop);
	const refused = account.asked;
	account.left = 1;
	await job.leave();
	await job.arrived();
	const once = Bun.randomUUIDv7();
	const [first, second, old] = await Promise.allSettled([
		job.resume(studio, once),
		job.resume(studio, once),
		job.resume(laptop, once),
	]);
	const replies = [first, second].flatMap((reply) =>
		reply.status === "fulfilled" ? [reply.value] : [],
	);
	expect(replies).toHaveLength(2);
	expect(replies.filter(({ status }) => status === "duplicate")).toHaveLength(1);
	expect(new Set(replies.map(({ submission }) => submission)).size).toBe(1);
	expect(old.status).toBe("rejected");
	expect(await job.held(studio)).toMatchObject({ kind: "suspended" });
	expect(account).toEqual({ left: 1, asked: refused, served: 0 });

	await studio.advance(3 * HOUR);
	await studio.advanceRunners(3 * HOUR);
	await job.asked(refused + 1);
	expect(account).toMatchObject({ left: 0, served: 1 });
	await expect(job.resume(laptop, once)).rejects.toThrow();
	expect(await job.resume(studio, once)).toMatchObject({ status: "duplicate" });
	answer.resolve();
	await until(async () => ((await job.said(studio)).length > 0 ? true : undefined));
	expect(await job.held(studio)).toMatchObject({ kind: "suspended" });
	expect(await job.said(studio)).toEqual([DONE]);
	expect(account).toEqual({ left: 0, asked: refused + 2, served: 1 });
	await until(async () =>
		(await job.spent(studio)).filter(({ state }) => state === "completed").length === 1
			? true
			: undefined,
	);
}, 120_000);

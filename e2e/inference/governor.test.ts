import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const isTitleRequest = (request: Record<string, unknown>) =>
	JSON.stringify(request.text ?? {}).includes("thread_title");

const limitState = async (host: Awaited<ReturnType<typeof startHost>>) => {
	const { profiles } = (await host.call("inference.profiles.list")) as {
		profiles: { profileId: string; limit: { state: string; nextProbeAt?: number } }[];
	};
	return profiles.find((p) => p.profileId === profileId)?.limit;
};

test("interactive work is served before queued principal work when plan capacity frees up", async () => {
	await using resources = new AsyncDisposableStack();
	const gate = Promise.withResolvers<void>();
	const order: string[] = [];
	const { endpoint } = startResponses(async (request) => {
		if (isTitleRequest(request)) return JSON.stringify({ title: "Untitled" });
		const input = JSON.stringify(request.input);
		if (input.includes("Hold the plan.")) {
			order.push("holder");
			await gate.promise;
			return "Released.";
		}
		if (input.includes("Run the errand.")) {
			order.push("principal");
			return "Errand done.";
		}
		order.push("interactive");
		return "Urgent answer.";
	});
	resources.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	resources.defer(host.stop);
	await host.call("inference.profile.update", { profileId, maxConcurrentRuns: 1 });
	const holder = "thr_01J9MANT000000000000000311";
	const urgent = "thr_01J9MANT000000000000000312";
	const errand = "thr_01J9MANT000000000000000314";
	await host.call("thread.create", {
		threadId: holder,
		title: "Holder",
		inferenceProfileId: profileId,
	});
	await host.call("thread.create", {
		threadId: urgent,
		title: "Urgent",
		inferenceProfileId: profileId,
	});
	await host.call("thread.create", {
		threadId: errand,
		kind: "errand",
		title: "Errand",
		inferenceProfileId: profileId,
	});
	await host.call("thread.submit", { threadId: holder, text: "Hold the plan." });
	await until(async () => (order.length === 1 ? true : undefined), 30000);

	const waitQueued = async (threadId: string) => {
		await until(async () => {
			const row = (await host.call("thread.get", { threadId })) as {
				activeRunner?: { state?: string } | null;
				pendingCount?: number;
			};
			return row.activeRunner?.state === "connected" && row.pendingCount === 0 ? true : undefined;
		}, 30000);
	};

	await host.call("thread.submit", { threadId: errand, text: "Run the errand." });
	await waitQueued(errand);
	await Bun.sleep(250);
	await host.call("thread.submit", { threadId: urgent, text: "Answer me first." });
	await waitQueued(urgent);
	await Bun.sleep(400);
	expect(order).toEqual(["holder"]);

	gate.resolve();
	await until(async () => (order.length === 3 ? true : undefined), 30000);
	expect(order).toEqual(["holder", "interactive", "principal"]);
}, 90000);

test("a plan usage limit persists across a daemon restart and holds turns off the provider", async () => {
	await using resources = new AsyncDisposableStack();
	let calls = 0;
	const { requests, endpoint } = startResponses(() => {
		calls += 1;
		return new Response(
			JSON.stringify({
				error: {
					code: "subscription_sharing_usage_limit_exceeded",
					message: "You have reached your plan's usage limit.",
				},
			}),
			{ status: 429, headers: { "content-type": "application/json", "retry-after": "7200" } },
		);
	});
	resources.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	resources.defer(host.stop);
	await host.call("inference.profile.update", { profileId, label: "Fixture plan" });
	const threadId = "thr_01J9MANT000000000000000313";
	await host.call("thread.create", { threadId, title: "Limited", inferenceProfileId: profileId });
	await host.call("thread.submit", { threadId, text: "Use the plan." });
	const limited = await until(async () => {
		const limit = await limitState(host);
		return limit?.state === "limited" ? limit : undefined;
	}, 30000);
	expect(limited.nextProbeAt).toBeGreaterThan(Date.now());
	const seen = calls;
	expect(seen).toBeGreaterThanOrEqual(1);
	const confirmHold = async () => {
		const activity = await until(async () => {
			const { threads } = (await host.call("thread.list", {})) as {
				threads: { threadId: string; activity: { kind: string; reason?: string } }[];
			};
			const state = threads.find((row) => row.threadId === threadId)?.activity;
			return state?.kind === "suspended" ? state : undefined;
		}, 10000);
		expect(activity).toMatchObject({ kind: "suspended", reason: "usage_limit" });
	};
	await confirmHold();

	await host.crash();
	await host.restart();
	expect((await limitState(host))?.state).toBe("limited");
	await host.call("thread.submit", { threadId, text: "Try once more." });
	await Bun.sleep(400);
	await confirmHold();
	expect(calls).toBe(seen);
	expect(requests).toHaveLength(seen);
}, 90000);

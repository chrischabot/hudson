import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const isTitleRequest = (request: Record<string, unknown>) =>
	JSON.stringify(request.text ?? {}).includes("thread_title");

const answered = async (
	host: Awaited<ReturnType<typeof startHost>>,
	threadId: string,
	text: string,
) =>
	until(async () => {
		const page = await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		});
		return JSON.stringify(page).includes(text) ? true : undefined;
	}, 30000);

const usageRows = (host: Awaited<ReturnType<typeof startHost>>, threadId: string) =>
	host.call("inference.usage.query", {
		scope: { kind: "thread", id: threadId },
		range: { from: 0, to: Date.now() + 60000 },
		bucket: "raw",
	}) as Promise<{ rows: Record<string, unknown>[] }>;

test("usage rows reach the host ledger exactly once across a daemon crash mid-turn", async () => {
	await using resources = new AsyncDisposableStack();
	const gate = Promise.withResolvers<void>();
	let turns = 0;
	const { requests, endpoint } = startResponses(async () => {
		turns += 1;
		if (turns === 2) await gate.promise;
		return `Usage answer ${turns}.`;
	});
	resources.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	resources.defer(host.stop);
	const threadId = "thr_01J9MANT000000000000000301";
	await host.call("thread.create", { threadId, title: "Usage", inferenceProfileId: profileId });
	await host.call("thread.submit", { threadId, text: "First." });
	await answered(host, threadId, "Usage answer 1.");
	await until(async () => ((await usageRows(host, threadId)).rows.length === 1 ? true : undefined));

	await host.call("thread.submit", { threadId, text: "Second." });
	await until(async () => (requests.length === 2 ? true : undefined));
	await host.crash();
	gate.resolve();
	await host.restart();
	await host.call("thread.submit", { threadId, text: "Third." });
	await answered(host, threadId, "Usage answer 3.");

	const rows = await until(async () => {
		const { rows } = await usageRows(host, threadId);
		return rows.length >= 3 ? rows : undefined;
	}, 30000);
	await Bun.sleep(150);
	const settled = (await usageRows(host, threadId)).rows.filter((row) => row.trigger === "turn");
	expect(settled.length).toBe(rows.filter((row) => row.trigger === "turn").length);
	expect(new Set(settled.map((row) => row.settlementKey)).size).toBe(settled.length);
	const completed = settled.filter((row) => row.state === "completed");
	expect(completed.length).toBe(requests.length);
	for (const row of completed) {
		expect(row.inputTokens).toBe(100);
		expect(row.outputTokens).toBe(8);
		expect(row.threadId).toBe(threadId);
	}
	const totals = (await host.call("inference.usage.query", {
		scope: { kind: "thread", id: threadId },
		range: { from: 0, to: Date.now() + 60000 },
		bucket: "day",
		groupBy: "thread",
	})) as { rows: { attempts: number; inputTokens: number; outputTokens: number }[] };
	expect(totals.rows).toHaveLength(1);
	expect(totals.rows[0]?.attempts).toBe(settled.length);
	expect(totals.rows[0]?.inputTokens).toBe(100 * completed.length);
}, 90000);

test("a first message that cannot be read as a name gets a generated title when the owner turned that on", async () => {
	await using resources = new AsyncDisposableStack();
	const { requests, endpoint } = startResponses((request) =>
		isTitleRequest(request)
			? JSON.stringify({ title: "Quarterly budget review" })
			: "Here is the budget summary.",
	);
	resources.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	resources.defer(host.stop);
	const threadId = "thr_01J9MANT000000000000000302";
	await host.call("thread.create", { threadId, inferenceProfileId: profileId });
	await host.call("inference.policy.set", { revision: 0, titles: "mini" });
	await host.call("thread.submit", { threadId, text: "```\ntotal = 42\n```" });
	const titled = await until(async () => {
		const { thread } = (await host.call("thread.get", { threadId })) as {
			thread: { title: string; title_source: string };
		};
		return thread.title === "Quarterly budget review" ? thread : undefined;
	}, 30000);
	expect(titled.title_source).toBe("generated");
	const titleRequest = requests.map((raw) => JSON.parse(raw)).find(isTitleRequest);
	expect(JSON.stringify(titleRequest.input)).toContain("total = 42");
	expect(titleRequest.tools ?? []).toHaveLength(0);
	const utility = await until(async () => {
		const { rows } = (await usageRows(host, threadId)) as {
			rows: { trigger: string; state: string; modelSlug: string }[];
		};
		return rows.some((row) => row.trigger === "utility") ? rows : undefined;
	});
	expect(utility.map((row) => [row.trigger, row.state])).toEqual([
		["turn", "completed"],
		["utility", "completed"],
	]);
}, 60000);

test("signing out fences a live stream and refuses later turns on that profile", async () => {
	await using resources = new AsyncDisposableStack();
	const cut = Promise.withResolvers<number>();
	const streamed = Promise.withResolvers<void>();
	let pings: ReturnType<typeof setInterval> | undefined;
	const { requests, endpoint } = startResponses(
		() =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_live", model: "gpt-5.2-codex" } })}\n\n`,
							),
						);
						let sent = 0;
						pings = setInterval(() => {
							controller.enqueue(new TextEncoder().encode(": ping\n\n"));
							if (++sent >= 2) streamed.resolve();
						}, 150);
					},
					cancel() {
						clearInterval(pings);
						cut.resolve(performance.now());
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			),
	);
	resources.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	resources.defer(host.stop);
	const threadId = "thr_01J9MANT000000000000000303";
	await host.call("thread.create", { threadId, title: "Live", inferenceProfileId: profileId });
	await host.call("inference.profile.update", { profileId, label: "Fixture plan" });
	await host.call("thread.submit", { threadId, text: "Keep streaming." });
	await until(async () => (requests.length === 1 ? true : undefined));
	await streamed.promise;

	const record = JSON.parse(await readFile(join(host.home, "daemon.json"), "utf8"));
	const owner = openOwnerSocket(record, 90000);
	const before = performance.now();
	const signedOut = await owner(
		"inference.signout",
		{ profileId, scope: "host" },
		Bun.randomUUIDv7(),
	);
	expect(signedOut.revocation).toBe("nothing_to_revoke");
	expect(await cut.promise).toBeGreaterThan(before);

	const { profiles } = (await host.call("inference.profiles.list")) as {
		profiles: { profileId: string; connection: string; lastRevocation?: string }[];
	};
	expect(profiles.find((p) => p.profileId === profileId)).toMatchObject({
		connection: "disconnected",
		lastRevocation: "nothing_to_revoke",
	});

	await host.call("thread.submit", { threadId, text: "Try again." });
	await until(async () => {
		const entries = JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
		return entries.includes("Try again.") ? true : undefined;
	}, 10000);
	await Bun.sleep(250);
	expect(requests).toHaveLength(1);
}, 90000);

test("sign-out shows the blocked chat in the directory while the first reply finishes", async () => {
	await using resources = new AsyncDisposableStack();
	const allowReply = Promise.withResolvers<void>();
	const { requests, endpoint } = startResponses(async () => {
		await allowReply.promise;
		return "Completed before sign-out.";
	});
	resources.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	resources.defer(host.stop);
	resources.defer(() => allowReply.resolve());
	const first = "thr_01J9MANT000000000000000304";
	const late = "thr_01J9MANT000000000000000305";
	for (const threadId of [first, late])
		await host.call("thread.create", {
			threadId,
			title: "Sign-out",
			inferenceProfileId: profileId,
		});
	await host.call("inference.profile.update", { profileId, label: "Fixture plan" });
	const activity = async (threadId: string, method = "thread.list") => {
		const page = (await host.call(
			method,
			method === "directory.page" ? { hostId: host.hostId } : {},
		)) as {
			threads: { threadId: string; activity: { kind: string; reason?: string } }[];
		};
		return page.threads.find((t) => t.threadId === threadId)?.activity;
	};
	await host.call("thread.submit", { threadId: first, text: "Finish this reply." });
	await until(async () => (requests.length === 1 ? true : undefined));
	const before = performance.now();
	const [result, releasedAt] = await Promise.all([
		host.call("inference.signout", { profileId, scope: "host" }),
		(async () => {
			await until(async () => {
				const { profiles } = (await host.call("inference.profiles.list")) as {
					profiles: { profileId: string; connection: string }[];
				};
				return (
					profiles.some((p) => p.profileId === profileId && p.connection === "disconnected") ||
					undefined
				);
			}, 5000);
			expect(performance.now() - before).toBeLessThan(5000);
			await host.call("thread.submit", { threadId: late, text: "Do not send this." });
			await answered(host, late, "Do not send this.");
			await until(async () => (await activity(late))?.kind === "suspended" || undefined, 5000);
			for (const method of ["thread.list", "directory.page"]) {
				expect(await activity(late, method)).toMatchObject({
					kind: "suspended",
					reason: "auth_required",
				});
				expect(await activity(first, method)).toMatchObject({ kind: "running" });
			}
			allowReply.resolve();
			return performance.now();
		})(),
	]);
	expect(performance.now() - releasedAt).toBeLessThan(5000);
	expect(result.revocation).toBe("nothing_to_revoke");
	await answered(host, first, "Completed before sign-out.");
	await until(async () => (await activity(first))?.kind === "idle" || undefined, 5000);
	expect(requests).toHaveLength(1);
}, 30000);

test.each([
	[401, "authentication_error", "auth_required"],
	[400, "invalid_request_error", "model_error"],
] as const)(
	"the chat directory keeps a terminal HTTP %i failure visible until a later reply succeeds",
	async (status, code, errorClass) => {
		await using resources = new AsyncDisposableStack();
		let rejected = true;
		const { requests, endpoint } = startResponses(() =>
			rejected
				? new Response(
						JSON.stringify({ error: { code, message: "Private provider diagnostic" } }),
						{ status, headers: { "content-type": "application/json" } },
					)
				: "The later request worked.",
		);
		resources.defer(() => endpoint.stop(true));
		const host = await startHost(endpoint.url.origin);
		resources.defer(host.stop);
		const threadId = "thr_01J9MANT000000000000000306";
		await host.call("thread.create", {
			threadId,
			title: "Failure recovery",
			inferenceProfileId: profileId,
		});
		await host.call("inference.profile.update", { profileId, label: "Fixture plan" });
		const directory = async (outcome: string) =>
			until(async () => {
				const { threads } = (await host.call("thread.list", {})) as {
					threads: { threadId: string; latestRun: { outcome: string } | null }[];
				};
				const item = threads.find((t) => t.threadId === threadId);
				return item?.latestRun?.outcome === outcome ? item : undefined;
			}, 8000);
		await host.call("thread.submit", { threadId, text: "The request will be denied." });
		await answered(host, threadId, "model_error");
		const failed = await directory("failed");
		expect(failed).toMatchObject({ activity: { kind: "failed", errorClass } });
		expect(JSON.stringify(failed)).not.toContain("Private provider diagnostic");
		const room = await chromeRoom(resources, host, threadId);
		const row = room.page
			.locator('[data-slot="directory-row-button"]', {
				hasText: "Failure recovery",
			})
			.first();
		const statusLabel = async (label: string) =>
			until(
				async () => (await row.getAttribute("aria-label"))?.includes(label) || undefined,
				10000,
			);
		await statusLabel(status === 401 ? "Sign-in needed" : "Failed");
		rejected = false;
		await room.send("Ask the provider again.");
		await room.page
			.getByText("The later request worked.", { exact: true })
			.first()
			.waitFor({ timeout: 10000 });
		await answered(host, threadId, "The later request worked.");
		expect(await directory("answered")).toMatchObject({ activity: { kind: "idle" } });
		await statusLabel("Done");
		expect(requests).toHaveLength(2);
	},
	60000,
);

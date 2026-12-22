import { expect, test } from "bun:test";
import {
	buildBatchedPrQuery,
	makePrPoller,
	PR_BATCH_SIZE,
	type PrPollerTransport,
	type PrReviewRecord,
} from "@hudson/host/pr-poller";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

test("PrPoller batches 6 PRs into one GraphQL call, derives merge-queue states, and dedups reviews by ID", async () => {
	const graphqlQueries: string[] = [];
	const prNumbers = [101, 102, 103, 104, 105, 106];
	const prUrls = prNumbers.map((n) => `https://github.com/acme/widget/pull/${n}`);

	const transport: PrPollerTransport = {
		graphql: (_apiBase, query) => {
			graphqlQueries.push(query);
			const repo: Record<string, unknown> = {};
			for (let idx = 0; idx < prNumbers.length; idx += 1) {
				const num = prNumbers[idx] ?? 0;
				const aliasMatch = new RegExp(`(\\w+):\\s*pullRequest\\(number:\\s*${num}\\)`, "u").exec(
					query,
				);
				const alias = aliasMatch?.[1] ?? `p${idx}`;
				const reviews: PrReviewRecord[] =
					num === 101
						? [
								{
									id: "rev_dup_1",
									author: "reviewer-a",
									state: "CHANGES_REQUESTED",
									body: "Fix bounds",
								},
								{
									id: "rev_dup_1",
									author: "reviewer-a",
									state: "CHANGES_REQUESTED",
									body: "Fix bounds",
								},
							]
						: [];
				repo[alias] = {
					number: num,
					url: `https://github.com/acme/widget/pull/${num}`,
					state: "OPEN",
					isDraft: false,
					mergeable: num === 102 ? "CONFLICTING" : "MERGEABLE",
					mergeStateStatus: num === 102 ? "DIRTY" : "CLEAN",
					headRefName: `feat/${num}`,
					headRefOid: `sha_${num}`,
					baseRefName: "main",
					reviewDecision: num === 101 ? "CHANGES_REQUESTED" : "APPROVED",
					autoMergeRequest: num === 103 ? { enabledAt: "2026-12-20T00:00:00Z" } : null,
					mergeQueueEntry:
						num === 103
							? { position: 2, state: "AWAITING_CHECKS", enqueuedAt: "2026-12-20T00:01:00Z" }
							: null,
					timelineItems: {
						nodes:
							num === 104 ? [{ reason: "CHECKS_FAILED", createdAt: "2026-12-20T00:02:00Z" }] : [],
					},
					reviews: {
						nodes: reviews.map((r) => ({
							id: r.id,
							state: r.state,
							body: r.body,
							author: { login: r.author },
							commit: { oid: `sha_${num}` },
						})),
					},
					commits: {
						nodes: [
							{
								commit: {
									oid: `sha_${num}`,
									statusCheckRollup: {
										contexts: {
											pageInfo: { hasNextPage: false, endCursor: null },
											nodes: [
												{
													__typename: "CheckRun",
													name: "ci/build",
													status: "COMPLETED",
													conclusion: "SUCCESS",
												},
											],
										},
									},
								},
							},
						],
					},
					reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
				};
			}
			return Effect.promise(() =>
				Promise.resolve({
					rateLimit: { limit: 5000, remaining: 4000, resetAt: "2026-12-20T01:00:00Z" },
					repository: repo,
				}),
			);
		},
		restJson: () => Effect.succeed(undefined),
	};

	const built = buildBatchedPrQuery(
		prNumbers.map((n) => ({
			url: `https://github.com/acme/widget/pull/${n}`,
			apiBase: "https://api.github.com",
			owner: "acme",
			name: "widget",
			repo: "acme/widget",
			number: n,
		})),
	);
	expect(built.query).toContain("p0: pullRequest(number: 101)");
	expect(built.query).toContain("p5: pullRequest(number: 106)");

	const poller = makePrPoller({ transport, basePollMs: 50 });
	const snapshots = await Effect.runPromise(
		Effect.all(
			prUrls.map((u) => poller.snapshot(u, { force: true })),
			{ concurrency: PR_BATCH_SIZE },
		),
	);
	expect(snapshots.length).toBe(PR_BATCH_SIZE);
	expect(graphqlQueries.length).toBeLessThanOrEqual(2);
	expect(snapshots[0]?.reviews[0]?.id).toBe("rev_dup_1");
	expect(snapshots[1]?.conflict).toBe(true);
	expect(snapshots[2]?.mergeQueue).toEqual({
		status: "queued",
		position: 2,
		entryState: "AWAITING_CHECKS",
		enqueuedAt: "2026-12-20T00:01:00Z",
	});
	expect(snapshots[3]?.mergeQueue).toEqual({
		status: "ejected",
		reason: "CHECKS_FAILED",
		at: "2026-12-20T00:02:00Z",
	});
});

test("PrPoller accelerates on webhooks, throttles 2x/4x/<20% quota, and deduplicates watched review IDs", async () => {
	let pollStep = 0;
	let remainingQuota = 2200;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.endsWith("/graphql")) {
				pollStep += 1;
				const isMerged = pollStep >= 2;
				return new Response(
					JSON.stringify({
						data: {
							rateLimit: {
								limit: 5000,
								remaining: remainingQuota,
								resetAt: new Date(Date.now() + 60_000).toISOString(),
							},
							repository: {
								p0: {
									number: 77,
									url: "https://github.com/acme/widget/pull/77",
									state: isMerged ? "MERGED" : "OPEN",
									isDraft: false,
									mergeable: "MERGEABLE",
									mergeStateStatus: "CLEAN",
									headRefName: "feat/77",
									headRefOid: "sha_77",
									baseRefName: "main",
									reviewDecision: "APPROVED",
									autoMergeRequest: null,
									mergeQueueEntry: null,
									timelineItems: { nodes: [] },
									reviews: {
										nodes: [
											{
												id: "rev_watch_1",
												state: "COMMENTED",
												body: "First note",
												author: { login: "alice" },
												commit: { oid: "sha_77" },
											},
										],
									},
									commits: {
										nodes: [
											{
												commit: {
													oid: "sha_77",
													statusCheckRollup: {
														contexts: {
															pageInfo: { hasNextPage: false, endCursor: null },
															nodes: [
																{
																	__typename: "CheckRun",
																	name: "ci/test",
																	status: "COMPLETED",
																	conclusion: "SUCCESS",
																},
															],
														},
													},
												},
											},
										],
									},
									reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
								},
							},
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ contexts: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
	});

	try {
		const prUrl = `${server.url.origin}/acme/widget/pull/77`;
		const poller = makePrPoller({ basePollMs: 400 });

		const snap2x = await Effect.runPromise(poller.snapshot(prUrl, { force: true }));
		expect(snap2x.throttleNote).toContain("2x");

		remainingQuota = 1400;
		const snap4x = await Effect.runPromise(poller.snapshot(prUrl, { force: true }));
		expect(snap4x.throttleNote).toContain("4x");

		remainingQuota = 500;
		const snapPaused = await Effect.runPromise(poller.snapshot(prUrl, { force: true }));
		expect(snapPaused.throttleNote).toContain("below 20%");

		remainingQuota = 4500;
		pollStep = 0;
		const watchPoller = makePrPoller({ basePollMs: 50 });
		const firstWatch = await Effect.runPromise(
			watchPoller.watch("thr_watch_1", prUrl, ["review_changed"], 15_000),
		);
		expect(firstWatch.unacknowledgedReviewIds).toEqual(["rev_watch_1"]);

		const watchRes = await Effect.runPromise(
			Effect.gen(function* () {
				const watchFiber = yield* Effect.forkChild(
					watchPoller.watch("thr_watch_1", prUrl, ["merged"], 15_000),
				);
				yield* watchPoller.notifyWebhook("acme/widget", 77);
				return yield* Fiber.join(watchFiber);
			}),
		);
		expect(watchRes.triggeredBy).toBe("merged");
		expect(watchRes.timedOut).toBe(false);
		expect(watchRes.unacknowledgedReviewIds).toEqual([]);
	} finally {
		server.stop(true);
	}
});

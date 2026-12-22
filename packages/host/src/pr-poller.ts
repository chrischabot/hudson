import { extractGithubPrWebhookHint } from "@hudson/events/sources/github";
import type { SourceEvent } from "@hudson/events/sources/types";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
	buildBatchedPrQuery,
	computeThrottle,
	deriveMergeQueue,
	ForgeError,
	type GraphNode,
	loadTrackedPrUrls,
	type ParsedPrUrl,
	type PrCheckRecord,
	type PrPollerTransport,
	type PrReviewRecord,
	type PrSnapshot,
	type PrThreadRecord,
	type PrWatchEvent,
	type PrWatchOutcome,
	parseCheckNodes,
	parsePrUrl,
	persistPrSnapshots,
	type QuotaState,
} from "./pr-poller-graphql.ts";
import type { HostStoreWorkerService } from "./store.ts";

export { buildBatchedPrQuery, type PrPollerTransport, type PrReviewRecord };

export const PR_BATCH_SIZE = 6;
const BASE_POLL_MS = 20_000;
const IDLE_MAX_MS = 160_000;
const ERROR_MAX_MS = 300_000;
const CACHE_CAP = 512;
const CALLER_STATE_CAP = 1024;
const REQUIRED_CHECKS_TTL_MS = 300_000;

interface PrPollerStoreOptions {
	readonly store: HostStoreWorkerService;
	readonly hostId?: string;
	readonly projectId?: string;
	readonly tokenProvider?: () => Effect.Effect<string | undefined>;
}

export class PrPoller extends Context.Service<
	PrPoller,
	{
		readonly snapshot: (
			prUrl: string,
			opts?: { readonly force?: boolean },
		) => Effect.Effect<PrSnapshot, ForgeError>;
		readonly watch: (
			threadId: string,
			prUrl: string,
			until: readonly PrWatchEvent[],
			timeoutMs: number,
		) => Effect.Effect<PrWatchOutcome, ForgeError>;
		readonly notifyWebhook: (repo: string, number: number) => Effect.Effect<void>;
		readonly accelerateFromEvent: (event: SourceEvent) => Effect.Effect<void>;
		readonly attachStore: (opts: PrPollerStoreOptions) => Effect.Effect<void>;
		readonly pollTrackedOnce: () => Effect.Effect<number, ForgeError>;
		readonly startPollLoop: (opts?: {
			readonly intervalMs?: number;
			readonly isShutdown?: () => boolean;
		}) => Effect.Effect<Fiber.Fiber<void, never>, never, Scope.Scope>;
	}
>()("@hudson/host/PrPoller") {}

const FAILED_CHECK_STATES = new Set([
	"FAILURE",
	"TIMED_OUT",
	"CANCELLED",
	"ACTION_REQUIRED",
	"ERROR",
]);

function makeDefaultHttpTransport(
	getTokenProvider: () => (() => Effect.Effect<string | undefined>) | undefined,
): PrPollerTransport {
	return {
		graphql: (apiBase, query, variables) =>
			Effect.gen(function* () {
				const tokenProvider = getTokenProvider();
				const token = tokenProvider ? yield* tokenProvider() : undefined;
				const url = apiBase.endsWith("/api/v3")
					? `${apiBase.slice(0, -2)}graphql`
					: `${apiBase}/graphql`;
				const res = yield* Effect.tryPromise({
					try: async (signal) => {
						const r = await fetch(url, {
							method: "POST",
							headers: {
								Accept: "application/vnd.github+json",
								"Content-Type": "application/json",
								"User-Agent": "hudson",
								...(token ? { Authorization: `Bearer ${token}` } : {}),
							},
							body: JSON.stringify({ query, variables }),
							signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
							redirect: "error",
						});
						const body = await r.json().catch(() => null);
						if (!r.ok) {
							throw new ForgeError({
								code: r.status === 429 ? "rate_limited" : "unavailable",
								message: `GraphQL HTTP ${r.status}`,
							});
						}
						return body as {
							readonly data?: unknown;
							readonly errors?: readonly { message: string }[];
						};
					},
					catch: (e) =>
						e instanceof ForgeError
							? e
							: new ForgeError({
									code: "unavailable",
									message: e instanceof Error ? e.message : String(e),
								}),
				});
				if (res?.errors && res.errors.length > 0) {
					return yield* new ForgeError({
						code: "rejected",
						message: res.errors.map((e) => e.message).join("; "),
					});
				}
				return res?.data;
			}),
		restJson: (apiBase, path) =>
			Effect.gen(function* () {
				const tokenProvider = getTokenProvider();
				const token = tokenProvider ? yield* tokenProvider() : undefined;
				return yield* Effect.tryPromise({
					try: async (signal) => {
						const r = await fetch(`${apiBase}${path}`, {
							headers: {
								Accept: "application/vnd.github+json",
								"User-Agent": "hudson",
								...(token ? { Authorization: `Bearer ${token}` } : {}),
							},
							signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
							redirect: "error",
						});
						if (r.status === 404 || r.status === 403) return undefined;
						if (!r.ok)
							throw new ForgeError({ code: "unavailable", message: `REST HTTP ${r.status}` });
						return (await r.json()) as unknown;
					},
					catch: (e) =>
						e instanceof ForgeError
							? e
							: new ForgeError({
									code: "unavailable",
									message: e instanceof Error ? e.message : String(e),
								}),
				});
			}),
	};
}

export function makePrPoller(options?: {
	readonly transport?: PrPollerTransport;
	readonly tokenProvider?: () => Effect.Effect<string | undefined>;
	readonly basePollMs?: number;
	readonly store?: HostStoreWorkerService;
	readonly hostId?: string;
	readonly projectId?: string;
}) {
	let currentTokenProvider = options?.tokenProvider;
	let currentStore = options?.store;
	let currentHostId = options?.hostId;
	let currentProjectId = options?.projectId;
	const transport = options?.transport ?? makeDefaultHttpTransport(() => currentTokenProvider);
	const basePollMs = options?.basePollMs ?? BASE_POLL_MS;
	const gatherMs = Math.max(50, Math.floor(basePollMs / 4));
	const fetchLock = Semaphore.makeUnsafe(1);

	const cache = new Map<string, PrSnapshot>();
	const requiredCache = new Map<
		string,
		{ readonly checks: readonly string[]; readonly atMs: number }
	>();
	const callerSeenReviews = new Map<string, Set<string>>();
	const threadHints = new Map<string, string>();
	const dirtyKeys = new Set<string>();
	const pendingQueue = new Map<string, ParsedPrUrl>();
	let pendingWake: Deferred.Deferred<void> | undefined;
	let quota: QuotaState | undefined;

	const putCache = (key: string, snap: PrSnapshot) => {
		if (cache.has(key)) cache.delete(key);
		cache.set(key, snap);
		while (cache.size > CACHE_CAP) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
			else break;
		}
	};

	const cacheKeyOf = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

	const loadRequiredChecks = (item: ParsedPrUrl, baseRefName: string, nowMs: number) =>
		Effect.gen(function* () {
			const rKey = `${item.repo}:${baseRefName}`;
			const cached = requiredCache.get(rKey);
			if (cached && nowMs - cached.atMs < REQUIRED_CHECKS_TTL_MS) return cached.checks;
			const names = new Set<string>();
			const classic = (yield* transport
				.restJson(
					item.apiBase,
					`/repos/${encodeURIComponent(item.owner)}/${encodeURIComponent(item.name)}/branches/${encodeURIComponent(baseRefName)}/protection/required_status_checks`,
				)
				.pipe(Effect.catch(() => Effect.succeed(undefined)))) as
				| { readonly contexts?: readonly string[] }
				| undefined;
			for (const ctx of classic?.contexts ?? []) names.add(ctx);
			const rules = (yield* transport
				.restJson(
					item.apiBase,
					`/repos/${encodeURIComponent(item.owner)}/${encodeURIComponent(item.name)}/rules/branches/${encodeURIComponent(baseRefName)}`,
				)
				.pipe(Effect.catch(() => Effect.succeed(undefined)))) as
				| readonly {
						readonly type?: string;
						readonly parameters?: {
							readonly required_status_checks?: readonly { readonly context?: string }[];
						};
				  }[]
				| undefined;
			if (Array.isArray(rules)) {
				for (const rule of rules) {
					if (rule?.type === "required_status_checks") {
						for (const chk of rule.parameters?.required_status_checks ?? []) {
							if (chk?.context) names.add(chk.context);
						}
					}
				}
			}
			const result = [...names];
			requiredCache.set(rKey, { checks: result, atMs: nowMs });
			return result;
		});

	const paginateRollupAndThreads = (
		item: ParsedPrUrl,
		node: GraphNode,
		initialHead: string,
	): Effect.Effect<
		{ readonly checks: readonly PrCheckRecord[]; readonly threads: readonly PrThreadRecord[] },
		ForgeError
	> =>
		Effect.gen(function* () {
			const commit = node.commits?.nodes?.[0]?.commit;
			const checks = parseCheckNodes(commit?.statusCheckRollup?.contexts?.nodes);
			let rollupPage = commit?.statusCheckRollup?.contexts?.pageInfo;
			const seenCheckCursors = new Set<string>();
			while (rollupPage?.hasNextPage) {
				const cursor = rollupPage.endCursor;
				if (!cursor || seenCheckCursors.has(cursor)) break;
				seenCheckCursors.add(cursor);
				const nextData = (yield* transport.graphql(
					item.apiBase,
					`query($owner:String!,$name:String!,$n:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$n){headRefOid commits(last:1){nodes{commit{statusCheckRollup{contexts(first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}}}}`,
					{ owner: item.owner, name: item.name, n: item.number, after: cursor },
				)) as { readonly repository?: { readonly pullRequest?: GraphNode } } | undefined;
				const pr = nextData?.repository?.pullRequest;
				if (pr?.headRefOid && pr.headRefOid !== initialHead) {
					return yield* new ForgeError({
						code: "head_changed",
						message: "headRefOid changed during check rollup pagination",
					});
				}
				const ctx = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
				checks.push(...parseCheckNodes(ctx?.nodes));
				rollupPage = ctx?.pageInfo;
			}

			const threads: PrThreadRecord[] = [];
			const absorbThreads = (nodes: NonNullable<GraphNode["reviewThreads"]>["nodes"]) =>
				Effect.gen(function* () {
					for (const t of nodes ?? []) {
						if (!t?.id) continue;
						const comments = (t.comments?.nodes ?? [])
							.filter((c): c is NonNullable<typeof c> => Boolean(c?.id))
							.map((c) => ({
								id: String(c.id),
								author: c.author?.login ?? "ghost",
								body: c.body ?? "",
							}));
						let cPage = t.comments?.pageInfo;
						const seenCCursors = new Set<string>();
						while (cPage?.hasNextPage) {
							const cc = cPage.endCursor;
							if (!cc || seenCCursors.has(cc)) break;
							seenCCursors.add(cc);
							const cData = (yield* transport.graphql(
								item.apiBase,
								`query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:10,after:$after){pageInfo{hasNextPage endCursor} nodes{id body author{login}}}}}}`,
								{ id: t.id, after: cc },
							)) as
								| {
										readonly node?: {
											readonly comments?: NonNullable<
												NonNullable<GraphNode["reviewThreads"]>["nodes"]
											>[number] extends infer T
												? T extends { comments?: infer C }
													? C
													: never
												: never;
										};
								  }
								| undefined;
							const extra = cData?.node?.comments;
							for (const c of extra?.nodes ?? []) {
								if (c?.id)
									comments.push({
										id: String(c.id),
										author: c.author?.login ?? "ghost",
										body: c.body ?? "",
									});
							}
							cPage = extra?.pageInfo;
						}
						threads.push({
							id: t.id,
							resolved: t.isResolved === true,
							...(t.path ? { path: t.path } : {}),
							comments,
						});
					}
				});

			yield* absorbThreads(node.reviewThreads?.nodes);
			let tPage = node.reviewThreads?.pageInfo;
			const seenTCursors = new Set<string>();
			while (tPage?.hasNextPage) {
				const tc = tPage.endCursor;
				if (!tc || seenTCursors.has(tc)) break;
				seenTCursors.add(tc);
				const nextData = (yield* transport.graphql(
					item.apiBase,
					`query($owner:String!,$name:String!,$n:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$n){headRefOid reviewThreads(first:10,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved path comments(first:10){pageInfo{hasNextPage endCursor} nodes{id body author{login}}}}}}}}`,
					{ owner: item.owner, name: item.name, n: item.number, after: tc },
				)) as { readonly repository?: { readonly pullRequest?: GraphNode } } | undefined;
				const pr = nextData?.repository?.pullRequest;
				if (pr?.headRefOid && pr.headRefOid !== initialHead) {
					return yield* new ForgeError({
						code: "head_changed",
						message: "headRefOid changed during reviewThread pagination",
					});
				}
				yield* absorbThreads(pr?.reviewThreads?.nodes);
				tPage = pr?.reviewThreads?.pageInfo;
			}
			return { checks, threads };
		});

	const fetchGroupBatch = (group: readonly ParsedPrUrl[], nowMs: number) =>
		Effect.gen(function* () {
			const { query, variables } = buildBatchedPrQuery(group);
			const data = (yield* transport.graphql(group[0]?.apiBase ?? "", query, variables)) as {
				readonly rateLimit?: {
					readonly limit?: number;
					readonly remaining?: number;
					readonly resetAt?: string;
				};
				readonly repository?: Readonly<Record<string, GraphNode | null | undefined>>;
			} | null;
			if (
				data?.rateLimit &&
				typeof data.rateLimit.limit === "number" &&
				typeof data.rateLimit.remaining === "number"
			) {
				const resetAtMs = data.rateLimit.resetAt
					? Date.parse(data.rateLimit.resetAt)
					: nowMs + 60_000;
				quota = {
					limit: data.rateLimit.limit,
					remaining: data.rateLimit.remaining,
					resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : nowMs + 60_000,
				};
			}
			const throttle = computeThrottle(quota, nowMs);
			const results = new Map<string, PrSnapshot>();
			for (let idx = 0; idx < group.length; idx++) {
				const item = group[idx];
				const node = item ? data?.repository?.[`p${idx}`] : undefined;
				if (!item || !node) continue;
				const initialHead = node.headRefOid ?? "";
				const { checks, threads } = yield* paginateRollupAndThreads(item, node, initialHead);
				const rawState = String(node.state ?? "OPEN").toUpperCase();
				const state: PrSnapshot["state"] =
					rawState === "MERGED" ? "merged" : rawState === "CLOSED" ? "closed" : "open";
				const baseRefName = node.baseRefName ?? "main";
				const requiredChecks = yield* loadRequiredChecks(item, baseRefName, nowMs);
				const reviews: PrReviewRecord[] = [];
				for (const r of node.reviews?.nodes ?? []) {
					if (!r?.id) continue;
					reviews.push({
						id: String(r.id),
						author: r.author?.login ?? "ghost",
						state: String(r.state ?? "COMMENTED"),
						...(r.commit?.oid ? { commitOid: r.commit.oid } : {}),
						...(r.body ? { body: r.body } : {}),
					});
				}
				const snap: PrSnapshot = {
					url: node.url ?? item.url,
					repo: item.repo,
					number: item.number,
					...(typeof node.title === "string" ? { title: node.title } : {}),
					...(node.author?.login ? { author: node.author.login } : {}),
					state,
					draft: node.isDraft === true,
					conflict: node.mergeable === "CONFLICTING" || node.mergeStateStatus === "DIRTY",
					headRefName: node.headRefName ?? "",
					headRefOid: initialHead,
					baseRefName,
					reviewDecision: node.reviewDecision ?? null,
					autoMerge: node.autoMergeRequest !== null && node.autoMergeRequest !== undefined,
					mergeQueue: deriveMergeQueue(node, state),
					requiredChecks,
					checks,
					reviews,
					reviewThreads: threads,
					fetchedAtMs: nowMs,
					...(throttle.note ? { throttleNote: throttle.note } : {}),
				};
				const cKey = cacheKeyOf(item.repo, item.number);
				putCache(cKey, snap);
				dirtyKeys.delete(cKey);
				results.set(cKey, snap);
			}
			return results;
		});

	const persistSnapshots = (snaps: Iterable<PrSnapshot>) =>
		persistPrSnapshots(currentStore, snaps, {
			threadHints,
			...(currentHostId !== undefined ? { hostId: currentHostId } : {}),
			...(currentProjectId !== undefined ? { projectId: currentProjectId } : {}),
		});

	const flushQueue = () =>
		fetchLock.withPermits(1)(
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const throttle = computeThrottle(quota, nowMs);
				const items = [...pendingQueue.values()];
				pendingQueue.clear();
				const resolved = new Map<string, PrSnapshot>();
				if (throttle.pausedUntilMs > nowMs) {
					for (const item of items) {
						const cKey = cacheKeyOf(item.repo, item.number);
						const cached = cache.get(cKey);
						if (cached) {
							resolved.set(cKey, {
								...cached,
								...(throttle.note ? { throttleNote: throttle.note } : {}),
							});
						}
					}
					return resolved;
				}
				const byRepo = new Map<string, ParsedPrUrl[]>();
				for (const item of items) {
					const gKey = `${item.apiBase}|${item.repo}`;
					const list = byRepo.get(gKey) ?? [];
					list.push(item);
					byRepo.set(gKey, list);
				}
				for (const list of byRepo.values()) {
					for (let i = 0; i < list.length; i += PR_BATCH_SIZE) {
						const chunk = list.slice(i, i + PR_BATCH_SIZE);
						const batchRes = yield* fetchGroupBatch(chunk, nowMs).pipe(
							Effect.catchTag("ForgeError", (err) =>
								err.code === "head_changed" ? fetchGroupBatch(chunk, nowMs) : Effect.fail(err),
							),
						);
						for (const [k, v] of batchRes) resolved.set(k, v);
					}
				}
				yield* persistSnapshots(resolved.values());
				return resolved;
			}),
		);

	const snapshot = (prUrl: string, opts?: { readonly force?: boolean }) =>
		Effect.gen(function* () {
			const parsed = parsePrUrl(prUrl);
			if (!parsed) {
				return yield* new ForgeError({ code: "invalid_url", message: `Invalid PR URL: ${prUrl}` });
			}
			const cKey = cacheKeyOf(parsed.repo, parsed.number);
			const nowMs = yield* Clock.currentTimeMillis;
			const throttle = computeThrottle(quota, nowMs);
			const existing = cache.get(cKey);
			if (throttle.pausedUntilMs > nowMs && existing) {
				return { ...existing, ...(throttle.note ? { throttleNote: throttle.note } : {}) };
			}
			if (
				opts?.force !== true &&
				!dirtyKeys.has(cKey) &&
				existing &&
				nowMs - existing.fetchedAtMs < basePollMs * throttle.multiplier
			) {
				return existing;
			}
			pendingQueue.set(cKey, parsed);
			if (!pendingWake) pendingWake = yield* Deferred.make<void>();
			const res = yield* flushQueue();
			const snap = res.get(cKey) ?? cache.get(cKey);
			if (!snap) {
				return yield* new ForgeError({
					code: "unavailable",
					message: `Pull request ${prUrl} not returned`,
				});
			}
			return snap;
		});

	const notifyWebhook = (repo: string, number: number) =>
		Effect.gen(function* () {
			const cKey = cacheKeyOf(repo, number);
			dirtyKeys.add(cKey);
			if (pendingWake) {
				yield* Deferred.succeed(pendingWake, undefined);
				pendingWake = undefined;
			}
		});

	const accelerateFromEvent = (event: SourceEvent) => {
		const hint = extractGithubPrWebhookHint(event);
		return hint ? notifyWebhook(hint.repo, hint.number) : Effect.void;
	};

	const watch = (
		threadId: string,
		prUrl: string,
		until: readonly PrWatchEvent[],
		timeoutMs: number,
	) =>
		Effect.gen(function* () {
			const parsed = parsePrUrl(prUrl);
			if (!parsed) {
				return yield* new ForgeError({ code: "invalid_url", message: `Invalid PR URL: ${prUrl}` });
			}
			const cKey = cacheKeyOf(parsed.repo, parsed.number);
			threadHints.set(cKey, threadId);
			const callerKey = `${threadId}:${cKey}`;
			if (!callerSeenReviews.has(callerKey)) {
				while (callerSeenReviews.size >= CALLER_STATE_CAP) {
					const oldest = callerSeenReviews.keys().next().value;
					if (oldest !== undefined) callerSeenReviews.delete(oldest);
					else break;
				}
				callerSeenReviews.set(callerKey, new Set());
			}
			const seenReviews = callerSeenReviews.get(callerKey) ?? new Set<string>();
			const wanted = new Set<PrWatchEvent>([...until, "conflict"]);
			const startMs = yield* Clock.currentTimeMillis;
			const deadlineMs = startMs + Math.max(0, timeoutMs);
			let idleDelayMs = basePollMs;
			let errorDelayMs = basePollMs;
			let lastSnap: PrSnapshot | undefined = cache.get(cKey);

			for (;;) {
				const nowMs = yield* Clock.currentTimeMillis;
				const throttle = computeThrottle(quota, nowMs);
				if (throttle.pausedUntilMs > nowMs && lastSnap) {
					return {
						triggeredBy: "checks_failed" as const,
						snapshot: { ...lastSnap, ...(throttle.note ? { throttleNote: throttle.note } : {}) },
						timedOut: false,
						throttled: true,
						unacknowledgedReviewIds: [],
					};
				}
				const fetched = yield* snapshot(prUrl, { force: dirtyKeys.has(cKey) }).pipe(
					Effect.map((snap) => ({ ok: true as const, snap })),
					Effect.catch((err) => Effect.succeed({ ok: false as const, err })),
				);
				if (!fetched.ok) {
					if (nowMs >= deadlineMs) return yield* fetched.err;
					const waitMs = Math.min(
						errorDelayMs * throttle.multiplier,
						Math.max(10, deadlineMs - nowMs),
					);
					errorDelayMs = Math.min(ERROR_MAX_MS, errorDelayMs * 2);
					yield* Effect.sleep(waitMs);
					continue;
				}
				errorDelayMs = basePollMs;
				const snap = fetched.snap;
				const prevConflict = lastSnap?.conflict === true;
				lastSnap = snap;
				const unackBlocking = snap.reviews
					.filter(
						(r) =>
							!seenReviews.has(r.id) &&
							(r.commitOid === undefined || r.commitOid === snap.headRefOid) &&
							(r.state === "CHANGES_REQUESTED" || r.state === "COMMENTED"),
					)
					.map((r) => r.id);
				for (const r of snap.reviews) seenReviews.add(r.id);

				const checkHit = (ev: PrWatchEvent): boolean => {
					if (ev === "conflict")
						return snap.conflict && (!prevConflict || until.includes("conflict"));
					if (ev === "merged") return snap.state === "merged";
					if (ev === "closed") return snap.state === "closed";
					if (ev === "merge_queue_ejected") return snap.mergeQueue.status === "ejected";
					if (ev === "review_changed") {
						return (
							unackBlocking.length > 0 ||
							(snap.autoMerge &&
								(snap.reviewDecision === "CHANGES_REQUESTED" ||
									snap.reviewDecision === "REVIEW_REQUIRED") &&
								unackBlocking.length > 0)
						);
					}
					if (ev === "checks_failed") {
						return snap.checks.some((c) =>
							FAILED_CHECK_STATES.has((c.conclusion ?? c.status).toUpperCase()),
						);
					}
					if (ev === "checks_passed") {
						const names =
							snap.requiredChecks.length > 0 ? snap.requiredChecks : snap.checks.map((c) => c.name);
						return (
							names.length > 0 &&
							names.every((req) => {
								const found = snap.checks.find((c) => c.name === req);
								const c = (found?.conclusion ?? found?.status ?? "").toUpperCase();
								return c === "SUCCESS" || c === "NEUTRAL" || c === "SKIPPED";
							})
						);
					}
					return false;
				};

				if (
					snap.autoMerge &&
					(snap.reviewDecision === "CHANGES_REQUESTED" ||
						snap.reviewDecision === "REVIEW_REQUIRED") &&
					unackBlocking.length > 0
				) {
					return {
						triggeredBy: "review_changed" as const,
						snapshot: snap,
						timedOut: false,
						throttled: throttle.multiplier > 1,
						unacknowledgedReviewIds: unackBlocking,
					};
				}
				for (const ev of wanted) {
					if (checkHit(ev)) {
						return {
							triggeredBy: ev,
							snapshot: snap,
							timedOut: false,
							throttled: throttle.multiplier > 1,
							unacknowledgedReviewIds: unackBlocking,
						};
					}
				}
				if (nowMs >= deadlineMs) {
					return {
						triggeredBy: until[0] ?? "checks_passed",
						snapshot: snap,
						timedOut: true,
						throttled: throttle.multiplier > 1,
						unacknowledgedReviewIds: unackBlocking,
					};
				}
				const wake = yield* Deferred.make<void>();
				pendingWake = wake;
				const nextWait = Math.min(
					Math.max(gatherMs, idleDelayMs * throttle.multiplier),
					Math.max(10, deadlineMs - nowMs),
				);
				idleDelayMs = Math.min(IDLE_MAX_MS, Math.floor(idleDelayMs * 1.5));
				yield* Effect.raceFirst(Deferred.await(wake), Effect.sleep(nextWait));
			}
		});

	const attachStore = (opts: PrPollerStoreOptions) =>
		Effect.sync(() => {
			currentStore = opts.store;
			if (opts.hostId !== undefined) currentHostId = opts.hostId;
			if (opts.projectId !== undefined) currentProjectId = opts.projectId;
			if (opts.tokenProvider !== undefined) currentTokenProvider = opts.tokenProvider;
		});

	const pollTrackedOnce = () =>
		Effect.gen(function* () {
			const store = currentStore;
			if (!store) return 0;
			const discovered = yield* loadTrackedPrUrls(store);
			if (discovered.length === 0) return 0;
			for (const entry of discovered) {
				const cKey = cacheKeyOf(entry.parsed.repo, entry.parsed.number);
				if (entry.threadId) threadHints.set(cKey, entry.threadId);
				pendingQueue.set(cKey, entry.parsed);
			}
			const resolved = yield* flushQueue();
			return resolved.size;
		});

	const startPollLoop = (loopOpts?: {
		readonly intervalMs?: number;
		readonly isShutdown?: () => boolean;
	}) =>
		Effect.forkScoped(
			Effect.gen(function* () {
				const intervalMs = Math.max(100, loopOpts?.intervalMs ?? basePollMs);
				for (;;) {
					if (loopOpts?.isShutdown?.()) return;
					yield* pollTrackedOnce().pipe(Effect.ignore);
					if (loopOpts?.isShutdown?.()) return;
					const nowMs = yield* Clock.currentTimeMillis;
					const throttle = computeThrottle(quota, nowMs);
					const waitMs = Math.max(intervalMs, intervalMs * throttle.multiplier);
					yield* Effect.sleep(Duration.millis(waitMs));
				}
			}),
		);

	return {
		snapshot,
		watch,
		notifyWebhook,
		accelerateFromEvent,
		attachStore,
		pollTrackedOnce,
		startPollLoop,
	};
}

export const PrPollerLive: Layer.Layer<PrPoller> = Layer.sync(PrPoller, () => makePrPoller());

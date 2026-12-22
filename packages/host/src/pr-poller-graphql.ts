import { canonicalJson } from "@hudson/protocol/canonical";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { HostStoreWorkerService } from "./store.ts";

export class ForgeError extends Data.TaggedError("ForgeError")<{
	readonly code: "invalid_url" | "rate_limited" | "head_changed" | "unavailable" | "rejected";
	readonly message: string;
}> {}

export type PrWatchEvent =
	| "conflict"
	| "review_changed"
	| "checks_failed"
	| "checks_passed"
	| "merge_queue_ejected"
	| "merged"
	| "closed";

type MergeQueueState =
	| { readonly status: "none" }
	| {
			readonly status: "queued";
			readonly position: number | null;
			readonly entryState: string;
			readonly enqueuedAt: string;
	  }
	| { readonly status: "ejected"; readonly reason: string; readonly at: string };

export interface PrReviewRecord {
	readonly id: string;
	readonly author: string;
	readonly state: string;
	readonly commitOid?: string;
	readonly body?: string;
}

export interface PrCheckRecord {
	readonly name: string;
	readonly status: string;
	readonly conclusion?: string;
	readonly checkRunId?: string;
}

export interface PrThreadRecord {
	readonly id: string;
	readonly resolved: boolean;
	readonly path?: string;
	readonly comments: readonly {
		readonly id: string;
		readonly author: string;
		readonly body: string;
	}[];
}

export interface PrSnapshot {
	readonly url: string;
	readonly repo: string;
	readonly number: number;
	readonly title?: string;
	readonly author?: string;
	readonly state: "open" | "merged" | "closed";
	readonly draft: boolean;
	readonly conflict: boolean;
	readonly headRefName: string;
	readonly headRefOid: string;
	readonly baseRefName: string;
	readonly reviewDecision: string | null;
	readonly autoMerge: boolean;
	readonly mergeQueue: MergeQueueState;
	readonly requiredChecks: readonly string[];
	readonly checks: readonly PrCheckRecord[];
	readonly reviews: readonly PrReviewRecord[];
	readonly reviewThreads: readonly PrThreadRecord[];
	readonly fetchedAtMs: number;
	readonly throttleNote?: string;
}

export interface PrWatchOutcome {
	readonly triggeredBy: PrWatchEvent;
	readonly snapshot: PrSnapshot;
	readonly timedOut: boolean;
	readonly throttled: boolean;
	readonly unacknowledgedReviewIds: readonly string[];
}

export interface PrPollerTransport {
	readonly graphql: (
		apiBase: string,
		query: string,
		variables: Readonly<Record<string, unknown>>,
	) => Effect.Effect<unknown, ForgeError>;
	readonly restJson: (
		apiBase: string,
		path: string,
	) => Effect.Effect<unknown | undefined, ForgeError>;
}

export interface QuotaState {
	readonly limit: number;
	readonly remaining: number;
	readonly resetAtMs: number;
}

export interface ParsedPrUrl {
	readonly url: string;
	readonly apiBase: string;
	readonly owner: string;
	readonly name: string;
	readonly repo: string;
	readonly number: number;
}

export interface GraphNode {
	readonly number?: number;
	readonly url?: string;
	readonly title?: string;
	readonly author?: { readonly login?: string } | null;
	readonly state?: string;
	readonly isDraft?: boolean;
	readonly mergeable?: string;
	readonly mergeStateStatus?: string;
	readonly headRefName?: string;
	readonly headRefOid?: string;
	readonly baseRefName?: string;
	readonly reviewDecision?: string | null;
	readonly autoMergeRequest?: { readonly enabledAt?: string } | null;
	readonly mergeQueueEntry?: {
		readonly position?: number | null;
		readonly state?: string;
		readonly enqueuedAt?: string;
	} | null;
	readonly timelineItems?: {
		readonly nodes?: readonly ({
			readonly reason?: string | null;
			readonly createdAt?: string;
		} | null)[];
	};
	readonly reviews?: {
		readonly nodes?: readonly ({
			readonly id?: string;
			readonly state?: string;
			readonly body?: string;
			readonly author?: { readonly login?: string } | null;
			readonly commit?: { readonly oid?: string } | null;
		} | null)[];
	};
	readonly commits?: {
		readonly nodes?: readonly ({
			readonly commit?: {
				readonly oid?: string;
				readonly statusCheckRollup?: {
					readonly contexts?: {
						readonly pageInfo?: {
							readonly hasNextPage?: boolean;
							readonly endCursor?: string | null;
						};
						readonly nodes?: readonly Record<string, unknown>[];
					} | null;
				} | null;
			};
		} | null)[];
	};
	readonly reviewThreads?: {
		readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
		readonly nodes?: readonly ({
			readonly id?: string;
			readonly isResolved?: boolean;
			readonly path?: string | null;
			readonly comments?: {
				readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
				readonly nodes?: readonly ({
					readonly id?: string;
					readonly body?: string;
					readonly author?: { readonly login?: string } | null;
				} | null)[];
			};
		} | null)[];
	};
}

const PR_URL_RE = /^(https?:)\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/iu;

export function parsePrUrl(raw: string): ParsedPrUrl | undefined {
	const match = PR_URL_RE.exec(raw.trim());
	if (!match) return undefined;
	const [, scheme, host, owner, name, numRaw] = match;
	if (!scheme || !host || !owner || !name || !numRaw) return undefined;
	const number = Number(numRaw);
	if (!Number.isSafeInteger(number) || number <= 0) return undefined;
	const lowerHost = host.toLowerCase();
	const apiBase =
		lowerHost === "github.com" ? "https://api.github.com" : `${scheme}//${lowerHost}/api/v3`;
	return {
		url: `${scheme}//${lowerHost}/${owner}/${name}/pull/${number}`,
		apiBase,
		owner,
		name,
		repo: `${owner}/${name}`.toLowerCase(),
		number,
	};
}

function prFieldSelection(alias: string, num: number): string {
	return `${alias}: pullRequest(number: ${num}) {
		number url title author { login } state isDraft mergeable mergeStateStatus headRefName headRefOid baseRefName reviewDecision
		autoMergeRequest { enabledAt }
		mergeQueueEntry { position state enqueuedAt }
		timelineItems(last: 5, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
			nodes { ... on RemovedFromMergeQueueEvent { reason createdAt } }
		}
		reviews(first: 50) {
			nodes { id state body author { login } commit { oid } }
		}
		commits(last: 1) {
			nodes {
				commit {
					oid
					statusCheckRollup {
						contexts(first: 50) {
							pageInfo { hasNextPage endCursor }
							nodes {
								__typename
								... on CheckRun { id name status conclusion }
								... on StatusContext { context state }
							}
						}
					}
				}
			}
		}
		reviewThreads(first: 10) {
			pageInfo { hasNextPage endCursor }
			nodes {
				id isResolved path
				comments(first: 10) {
					pageInfo { hasNextPage endCursor }
					nodes { id body author { login } }
				}
			}
		}
	}`;
}

export function buildBatchedPrQuery(batch: readonly ParsedPrUrl[]): {
	readonly query: string;
	readonly variables: Readonly<Record<string, unknown>>;
} {
	const first = batch[0];
	const selections = batch.map((item, idx) => prFieldSelection(`p${idx}`, item.number)).join("\n");
	return {
		query: `query($owner:String!,$name:String!){rateLimit{limit remaining resetAt} repository(owner:$owner,name:$name){${selections}}}`,
		variables: { owner: first?.owner ?? "", name: first?.name ?? "" },
	};
}

export function parseCheckNodes(
	nodes: readonly Record<string, unknown>[] | undefined,
): PrCheckRecord[] {
	const out: PrCheckRecord[] = [];
	for (const node of nodes ?? []) {
		if (typeof node.name === "string") {
			out.push({
				name: node.name,
				status: String(node.status ?? "COMPLETED"),
				...(typeof node.conclusion === "string" ? { conclusion: node.conclusion } : {}),
				...(typeof node.id === "string" ? { checkRunId: node.id } : {}),
			});
		} else if (typeof node.context === "string") {
			out.push({
				name: node.context,
				status: String(node.state ?? "PENDING"),
				conclusion: String(node.state ?? "PENDING"),
			});
		}
	}
	return out;
}

export function computeThrottle(
	quota: QuotaState | undefined,
	nowMs: number,
): { readonly multiplier: number; readonly pausedUntilMs: number; readonly note?: string } {
	if (!quota || quota.limit <= 0) return { multiplier: 1, pausedUntilMs: 0 };
	const ratio = quota.remaining / quota.limit;
	if (ratio < 0.2 && quota.resetAtMs + 1_000 > nowMs) {
		return {
			multiplier: 4,
			pausedUntilMs: quota.resetAtMs + 1_000,
			note: `GitHub quota below 20% (${quota.remaining}/${quota.limit}); polling paused until reset.`,
		};
	}
	if (ratio < 0.33) {
		return {
			multiplier: 4,
			pausedUntilMs: 0,
			note: `GitHub quota below 33% (${quota.remaining}/${quota.limit}); throttled 4x.`,
		};
	}
	if (ratio < 0.5) {
		return {
			multiplier: 2,
			pausedUntilMs: 0,
			note: `GitHub quota below 50% (${quota.remaining}/${quota.limit}); throttled 2x.`,
		};
	}
	return { multiplier: 1, pausedUntilMs: 0 };
}

export function deriveMergeQueue(
	node: GraphNode,
	state: "open" | "merged" | "closed",
): MergeQueueState {
	if (node.mergeQueueEntry) {
		return {
			status: "queued",
			position: node.mergeQueueEntry.position ?? null,
			entryState: node.mergeQueueEntry.state ?? "QUEUED",
			enqueuedAt: node.mergeQueueEntry.enqueuedAt ?? "",
		};
	}
	if (state === "open") {
		const ejected = node.timelineItems?.nodes?.findLast(
			(ev) => ev?.reason && !ev.reason.toLowerCase().includes("merged"),
		);
		if (ejected?.reason) {
			return { status: "ejected", reason: ejected.reason, at: ejected.createdAt ?? "" };
		}
	}
	return { status: "none" };
}

function cacheKeyOfPr(repo: string, number: number): string {
	return `${repo.toLowerCase()}#${number}`;
}

export function persistPrSnapshots(
	store: HostStoreWorkerService | undefined,
	snaps: Iterable<PrSnapshot>,
	opts: {
		readonly threadHints: ReadonlyMap<string, string>;
		readonly hostId?: string;
		readonly projectId?: string;
	},
): Effect.Effect<void> {
	if (!store) return Effect.void;
	const list = [...snaps];
	if (list.length === 0) return Effect.void;
	return store
		.write((tx, nowMs) => {
			for (const snap of list) {
				const cKey = cacheKeyOfPr(snap.repo, snap.number);
				const kvKey = `pr_snapshot:${cKey}`;
				const existingRow = tx.get<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key = ?",
					kvKey,
				);
				let prev: Record<string, unknown> = {};
				if (existingRow) {
					try {
						const parsed = JSON.parse(existingRow.value_json);
						if (parsed && typeof parsed === "object") prev = parsed as Record<string, unknown>;
					} catch {}
				}
				const threadId =
					opts.threadHints.get(cKey) ??
					(typeof prev.threadId === "string" ? prev.threadId : undefined);
				const hostId = opts.hostId ?? (typeof prev.hostId === "string" ? prev.hostId : undefined);
				const projectId =
					opts.projectId ?? (typeof prev.projectId === "string" ? prev.projectId : undefined);
				const prevTitle = typeof prev.title === "string" ? prev.title : undefined;
				const prevAuthor = typeof prev.author === "string" ? prev.author : undefined;
				const prevMergedAtMs = typeof prev.mergedAtMs === "number" ? prev.mergedAtMs : undefined;
				const entry = {
					prUrl: snap.url,
					repo: snap.repo,
					number: snap.number,
					title: snap.title ?? prevTitle ?? `${snap.repo}#${snap.number}`,
					...((snap.author ?? prevAuthor) ? { author: snap.author ?? prevAuthor } : {}),
					...(snap.headRefName ? { branch: snap.headRefName } : {}),
					...(snap.baseRefName ? { baseBranch: snap.baseRefName } : {}),
					...(snap.headRefOid ? { headRefOid: snap.headRefOid } : {}),
					state: snap.state,
					draft: snap.draft,
					conflict: snap.conflict,
					reviewDecision: snap.reviewDecision,
					checks: snap.checks.map((c) => ({
						name: c.name,
						status: c.status,
						...(c.conclusion !== undefined ? { conclusion: c.conclusion } : {}),
						...(c.checkRunId !== undefined ? { checkRunId: c.checkRunId } : {}),
					})),
					...(threadId ? { threadId } : {}),
					...(hostId ? { hostId } : {}),
					...(projectId ? { projectId } : {}),
					updatedAtMs: snap.fetchedAtMs,
					checkedAtMs: snap.fetchedAtMs,
					...(snap.state === "merged" ? { mergedAtMs: prevMergedAtMs ?? snap.fetchedAtMs } : {}),
				};
				tx.run(
					`INSERT INTO kv(key, value_json, revision, updated_ms)
					 VALUES(?, ?, 1, ?)
					 ON CONFLICT(key) DO UPDATE SET
					   value_json = excluded.value_json,
					   revision = kv.revision + 1,
					   updated_ms = excluded.updated_ms`,
					kvKey,
					canonicalJson(entry),
					nowMs,
				);
			}
		})
		.pipe(Effect.ignore);
}

export function loadTrackedPrUrls(
	store: HostStoreWorkerService,
): Effect.Effect<
	readonly { readonly parsed: ParsedPrUrl; readonly threadId?: string }[],
	ForgeError
> {
	return store
		.read((tx) => {
			const items: { readonly parsed: ParsedPrUrl; readonly threadId?: string }[] = [];
			const terminalKeys = new Set<string>();
			const kvRows = tx.all<{ readonly key: string; readonly value_json: string }>(
				"SELECT key, value_json FROM kv WHERE key LIKE 'pr_snapshot:%' ORDER BY updated_ms DESC LIMIT 256",
			);
			for (const row of kvRows) {
				try {
					const entry = JSON.parse(row.value_json) as {
						readonly prUrl?: unknown;
						readonly state?: unknown;
						readonly threadId?: unknown;
					};
					if (typeof entry.prUrl !== "string") continue;
					const parsed = parsePrUrl(entry.prUrl);
					if (!parsed) continue;
					const cKey = cacheKeyOfPr(parsed.repo, parsed.number);
					if (entry.state === "merged" || entry.state === "closed") {
						terminalKeys.add(cKey);
						continue;
					}
					items.push({
						parsed,
						...(typeof entry.threadId === "string" ? { threadId: entry.threadId } : {}),
					});
				} catch {}
			}
			const watchRows = tx.all<{
				readonly thread_id: string;
				readonly repository_id: string;
				readonly number: number;
			}>("SELECT thread_id, repository_id, number FROM change_watches WHERE active = 1 LIMIT 256");
			for (const w of watchRows) {
				if (!Number.isSafeInteger(w.number) || w.number <= 0) continue;
				const rawUrl = w.repository_id.includes("://")
					? `${w.repository_id.replace(/\/+$/u, "")}/pull/${w.number}`
					: `https://github.com/${w.repository_id.replace(/^\/+|\/+$/gu, "")}/pull/${w.number}`;
				const parsed = parsePrUrl(rawUrl);
				if (!parsed) continue;
				const cKey = cacheKeyOfPr(parsed.repo, parsed.number);
				if (terminalKeys.has(cKey)) continue;
				items.push({ parsed, threadId: w.thread_id });
			}
			return items;
		})
		.pipe(
			Effect.mapError(
				(e) =>
					new ForgeError({
						code: "unavailable",
						message: e instanceof Error ? e.message : String(e),
					}),
			),
		);
}

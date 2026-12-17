import { canonicalJson } from "@hudson/protocol/canonical";
import { isNewer, type RecordVersion } from "@hudson/protocol/version";
import {
	activityBand,
	activityTime,
	computeUnreadState,
	DISPLAY_STATUS_COLOUR,
	DISPLAY_STATUS_RANK,
	type DirectoryGroup,
	type DirectoryListModel,
	type DisplayStatus,
	type HostReach,
	resolveGroupMark,
	rowAccessibleName,
	type ThreadStatus,
	type ThreadSummary,
} from "@hudson/shared/conversation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { ClientError } from "./errors.ts";
import type { AccountScopeKey, ClientPersistenceService } from "./persistence.ts";
import { scopePartition } from "./persistence.ts";

export const REMOTE_REVEAL_DELAY_MS = 2_000;
export const LIST_HOLD_RELEASE_MS = 300;
export const LIST_REORDER_PACE_MS = 1_000;
const LIST_COMPLETED_GRACE_MS = 2_000;
export const LIST_OPEN_AFTER_MOVE_GATE_MS = 500;
export const STREAMING_VISIT_THROTTLE_MS = 10_000;
const DIRECTORY_PAGE_HEURISTIC_SIZE = 50;

function elapsedTime(since: number | null, now: number, clockSkewMs = 0): string {
	if (since === null || since <= 0 || ![since, now, clockSkewMs].every(Number.isFinite)) return "";
	const seconds = Math.max(0, Math.floor((now + clockSkewMs - since) / 1_000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

function relativeTime(at: number | null, now: number, clockSkewMs = 0): string {
	if (at === null || at <= 0 || ![at, now, clockSkewMs].every(Number.isFinite)) return "";
	const minutes = Math.max(0, Math.floor((now + clockSkewMs - at) / 60_000));
	if (!minutes) return "Just now";
	if (minutes < 60) return `${minutes}m ago`;
	if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
	return `${Math.floor(minutes / 1440)}d ago`;
}

const sleepClockFormatter = new Intl.DateTimeFormat("en-GB", {
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
	timeZone: "UTC",
});

function inputReason(thread: ThreadSummary): string | undefined {
	const { attention, activity } = thread;
	if (attention.approvals > 0) return "approval";
	if (activity.kind === "waiting_user") return activity.wait;
	if (attention.questions > 0) return "question";
	if (attention.planReviews > 0) return "plan_review";
	if (attention.secrets > 0) return "secret";
	if (attention.decisions > 0) return "decision";
	return undefined;
}

export function resolveStatus(
	thread: ThreadSummary,
	host: HostReach,
	now = thread.lastActivityAt,
	skewMs = 0,
): ThreadStatus {
	const { activity, attention, latestRun, lastVisitedAt } = thread;
	const completedAt = latestRun?.completedAt ?? null;
	const offline = host === "unreachable";
	const unread = computeUnreadState(thread).unread;

	const makeResult = (
		status: DisplayStatus,
		detail: string,
		since: number | null,
	): ThreadStatus => {
		let label: string;
		switch (status) {
			case "input":
				label = detail === "approval" ? "Confirm" : "Input";
				break;
			case "unreachable":
				label = "Offline";
				break;
			case "starting":
				label = detail === "moving" ? "Moving" : detail === "queued" ? "Queued" : "Starting";
				break;
			case "running":
				label = "Working";
				break;
			case "waiting":
				label =
					activity.kind === "sleeping" && activity.until > 0
						? `Sleeping until ${sleepClockFormatter.format(activity.until - skewMs)}`
						: "Waiting";
				break;
			case "failed":
				label = "Failed";
				break;
			case "limited":
				label =
					detail === "budget"
						? "Budget reached"
						: detail === "auth_required"
							? "Sign-in needed"
							: "Limit reached";
				break;
			case "suspended":
				label =
					detail === "stored"
						? "Stored"
						: detail === "incompatible"
							? "Update required"
							: detail === "host_paused"
								? "Host paused"
								: "Paused";
				break;
			case "done":
				label = "Done";
				break;
			case "idle":
				label = relativeTime(thread.lastActivityAt, now, skewMs) || "Idle";
				break;
		}
		return {
			status,
			label,
			colour: DISPLAY_STATUS_COLOUR[status],
			rank: DISPLAY_STATUS_RANK[status],
			recede:
				status === "idle" ||
				status === "unreachable" ||
				status === "waiting" ||
				status === "suspended",
			detail,
			since,
			offline,
			unread,
			paused: host === "paused",
			elapsed: activity.kind === "running" ? elapsedTime(activity.since, now, skewMs) : "",
		};
	};

	const input = inputReason(thread);
	if (input) {
		return makeResult(
			"input",
			input,
			attention.oldestPendingAt ?? (activity.kind === "waiting_user" ? activity.since : null),
		);
	}
	if (offline) return makeResult("unreachable", "offline", null);
	if (thread.placement.arbiter === "migrating") return makeResult("starting", "moving", null);
	if (activity.kind === "queued") return makeResult("starting", "queued", activity.since);
	if (
		thread.lifecycle === "creating" ||
		(thread.residency === "loading" && latestRun?.startedAt === null)
	) {
		return makeResult("starting", "starting", latestRun?.requestedAt ?? thread.createdAt);
	}
	switch (activity.kind) {
		case "running":
			return makeResult("running", "working", activity.since);
		case "waiting_external":
			return makeResult("waiting", "waiting_external", activity.since);
		case "sleeping":
			return makeResult("waiting", "sleeping", null);
		case "failed":
		case "suspended": {
			const reason = activity.kind === "failed" ? activity.errorClass : activity.reason;
			const since = activity.kind === "failed" ? activity.at : activity.since;
			if (reason === "usage_limit" || reason === "budget" || reason === "auth_required")
				return makeResult("limited", reason, since);
			if (activity.kind === "failed" && since <= lastVisitedAt) break;
			if (activity.kind === "failed") return makeResult("failed", "failed", since);
			const status = activity.reason === "crash_loop" ? "failed" : "suspended";
			return makeResult(status, activity.reason, since);
		}
	}
	if (thread.placement.arbiter === "stored") return makeResult("suspended", "stored", null);
	if (unread && latestRun?.outcome === "answered") {
		return makeResult("done", "answered", completedAt);
	}
	return makeResult("idle", "idle", thread.lastActivityAt);
}

export function rowName(
	thread: Pick<ThreadSummary, "title" | "kind" | "container">,
	status: Pick<ThreadStatus, "label">,
	hostName: string,
	projectName?: string,
): string {
	return rowAccessibleName(thread, status, hostName, projectName);
}

export interface HostRecord {
	readonly hostId: string;
	readonly rev: number;
	readonly name: string;
	readonly kind: "this-device" | "host" | "mac" | "linux" | "sandbox" | "container";
	readonly version: string;
	readonly hubOnline: boolean;
	readonly lastSeenAt: number;
	readonly sandbox?: {
		readonly provider: string;
		readonly phase: "allocating" | "ready" | "turning_over" | "sleeping" | "expired" | "lost";
		readonly keptBy: "self" | "host";
		readonly lendingHostId?: string;
		readonly generation?: number;
	};
	readonly container?: {
		readonly parentHostId: string;
		readonly state: string;
	};
}

interface ProjectSummaryRecord {
	readonly projectId: string;
	readonly rev: number;
	readonly homeHostId: string;
	readonly name: string;
	readonly order: string;
	readonly managerThreadId: string;
	readonly status: string;
	readonly updatedAt: number;
}

interface StaffMemberRecord {
	readonly staffId: string;
	readonly projectId: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly rev: number;
	readonly roleTitle: string;
	readonly state: string;
	readonly order: string;
}

export interface AttentionItemRecord {
	readonly itemId: string;
	readonly rev: number;
	readonly kind:
		| "question"
		| "plan_review"
		| "elicitation"
		| "decision"
		| "sign_in"
		| "failure"
		| "budget"
		| "approval";
	readonly threadId: string | null;
	readonly hostId: string;
	readonly projectId: string | null;
	readonly title: string;
	readonly createdAt: number;
	readonly deadline: number | null;
	readonly urgency: "normal" | "urgent";
	readonly state: "open" | "answered" | "withdrawn" | "expired" | "snoozed";
	readonly isChief?: boolean;
}

interface ChiefSummaryRecord {
	readonly threadId: string;
	readonly hostId: string;
	readonly rev: number;
	readonly errandsRunning: number;
	readonly nextRoutineAt: number | null;
}

interface PublishedDirectoryRecord extends RecordVersion {
	readonly id: string;
	readonly kind: "project" | "member" | "chief" | "attention" | "host" | "profile" | "sandbox";
	readonly hostId: string;
	readonly record: Readonly<Record<string, unknown>>;
	readonly keeperLoss?: true;
}

export function acceptsPublication(
	previous: PublishedDirectoryRecord | undefined,
	next: PublishedDirectoryRecord,
): boolean {
	if (!previous) return true;
	if (isNewer(previous, next)) return true;
	return (
		previous.kind === "sandbox" &&
		next.kind === "sandbox" &&
		previous.hostId === next.hostId &&
		previous.id === next.id &&
		previous.epoch === next.epoch &&
		previous.rev === next.rev &&
		!previous.keeperLoss &&
		next.keeperLoss === true &&
		canonicalJson(previous.record) === canonicalJson(next.record)
	);
}

type Freshness = "empty" | "cached" | "synchronizing" | "live";

interface OptimisticThreadOverlay {
	readonly threadId: string;
	readonly state: "sending" | "uncertain";
	readonly title?: string;
	readonly lastVisitedAt?: number;
	readonly pinOrderKey?: string | null;
	readonly pinnedAt?: number | null;
}

interface DirectoryRemoval {
	readonly kind: "thread" | "host" | "project" | "member" | "attention" | "published";
	readonly id: string;
	readonly departure?: { readonly reason: "archived" | "deleted"; readonly deviceName: string };
}

export interface DirectoryPatch {
	readonly seq: number;
	readonly full?: true;
	readonly source?: "local" | "remote";
	readonly hostId?: string;
	readonly threads?: readonly ThreadSummary[];
	readonly hosts?: readonly HostRecord[];
	readonly projects?: readonly ProjectSummaryRecord[];
	readonly members?: readonly StaffMemberRecord[];
	readonly attention?: readonly AttentionItemRecord[];
	readonly chief?: ChiefSummaryRecord | null;
	readonly published?: readonly PublishedDirectoryRecord[];
	readonly removed?: readonly DirectoryRemoval[];
	readonly freshness?: Readonly<Record<string, Freshness>>;
	readonly more?: Readonly<Record<string, boolean>>;
	readonly revokedHosts?: readonly string[];
}

export interface DirectorySnapshot {
	readonly seq: number;
	readonly threads: ReadonlyMap<string, ThreadSummary>;
	readonly hosts: ReadonlyMap<string, HostRecord>;
	readonly projects: ReadonlyMap<string, ProjectSummaryRecord>;
	readonly members: ReadonlyMap<string, StaffMemberRecord>;
	readonly attention: ReadonlyMap<string, AttentionItemRecord>;
	readonly chief: ChiefSummaryRecord | null;
	readonly published: ReadonlyMap<string, PublishedDirectoryRecord>;
	readonly freshness: ReadonlyMap<string, Freshness>;
	readonly more: ReadonlyMap<string, boolean>;
	readonly staleHosts: ReadonlySet<string>;
	readonly departedThreads: ReadonlyMap<
		string,
		{ readonly reason: "archived" | "deleted"; readonly deviceName: string }
	>;
	readonly quiet: boolean;
}

interface InternalDirectoryState {
	seq: number;
	readonly canonicalThreads: Map<string, ThreadSummary>;
	readonly overlays: Map<string, OptimisticThreadOverlay>;
	readonly hosts: Map<string, HostRecord>;
	readonly projects: Map<string, ProjectSummaryRecord>;
	readonly members: Map<string, StaffMemberRecord>;
	readonly attention: Map<string, AttentionItemRecord>;
	chief: ChiefSummaryRecord | null;
	readonly published: Map<string, PublishedDirectoryRecord>;
	readonly freshness: Map<string, Freshness>;
	readonly more: Map<string, boolean>;
	readonly staleHosts: Set<string>;
	readonly revokedHosts: Set<string>;
	readonly departedThreads: Map<
		string,
		{ readonly reason: "archived" | "deleted"; readonly deviceName: string }
	>;
	readonly pendingRemoteReveals: Map<string, ThreadSummary>;
	quiet: boolean;
}

function acceptsThreadVersion(
	existing: ThreadSummary | undefined,
	incoming: ThreadSummary,
): boolean {
	if (!existing) return true;
	return isNewer(
		{ epoch: existing.placement.epoch, rev: existing.rev },
		{ epoch: incoming.placement.epoch, rev: incoming.rev },
	);
}

function projectThreads(
	canonical: ReadonlyMap<string, ThreadSummary>,
	overlays: ReadonlyMap<string, OptimisticThreadOverlay>,
): Map<string, ThreadSummary> {
	const out = new Map<string, ThreadSummary>();
	for (const [id, thread] of canonical) {
		const overlay = overlays.get(id);
		if (!overlay) {
			out.set(id, thread);
			continue;
		}
		out.set(id, {
			...thread,
			...(overlay.title !== undefined ? { title: overlay.title } : {}),
			...(overlay.lastVisitedAt !== undefined ? { lastVisitedAt: overlay.lastVisitedAt } : {}),
			...(overlay.pinOrderKey !== undefined ? { pinOrderKey: overlay.pinOrderKey } : {}),
			...(overlay.pinnedAt !== undefined ? { pinnedAt: overlay.pinnedAt } : {}),
		});
	}
	return out;
}

function snapshotFromState(state: InternalDirectoryState): DirectorySnapshot {
	return {
		seq: state.seq,
		threads: projectThreads(state.canonicalThreads, state.overlays),
		hosts: new Map(state.hosts),
		projects: new Map(state.projects),
		members: new Map(state.members),
		attention: new Map(state.attention),
		chief: state.chief,
		published: new Map(state.published),
		freshness: new Map(state.freshness),
		more: new Map(state.more),
		staleHosts: new Set(state.staleHosts),
		departedThreads: new Map(state.departedThreads),
		quiet: state.quiet,
	};
}

export interface DirectoryServiceApi {
	readonly snapshot: SubscriptionRef.SubscriptionRef<DirectorySnapshot>;
	readonly applyPatch: (patch: DirectoryPatch) => Effect.Effect<DirectorySnapshot>;
	readonly setOverlay: (overlay: OptimisticThreadOverlay) => Effect.Effect<DirectorySnapshot>;
	readonly clearOverlay: (threadId: string) => Effect.Effect<DirectorySnapshot>;
	readonly fenceRevokedHost: (hostId: string) => Effect.Effect<DirectorySnapshot>;
	readonly markHostStale: (hostId: string) => Effect.Effect<DirectorySnapshot>;
	readonly flushPendingReveals: () => Effect.Effect<DirectorySnapshot>;
}

export class DirectoryService extends Context.Service<DirectoryService, DirectoryServiceApi>()(
	"@hudson/client/DirectoryService",
) {}

export function createDirectoryService(): Effect.Effect<DirectoryServiceApi, never, Scope.Scope> {
	return Effect.gen(function* () {
		const initial: InternalDirectoryState = {
			seq: 0,
			canonicalThreads: new Map(),
			overlays: new Map(),
			hosts: new Map(),
			projects: new Map(),
			members: new Map(),
			attention: new Map(),
			chief: null,
			published: new Map(),
			freshness: new Map(),
			more: new Map(),
			staleHosts: new Set(),
			revokedHosts: new Set(),
			departedThreads: new Map(),
			pendingRemoteReveals: new Map(),
			quiet: false,
		};
		const stateRef = yield* SynchronizedRef.make(initial);
		const snapshotRef = yield* SubscriptionRef.make<DirectorySnapshot>(snapshotFromState(initial));
		const revealFibersRef = yield* Ref.make<Map<string, Fiber.Fiber<void, never>>>(new Map());
		const runScope = yield* Effect.scope;

		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				const fibers = yield* Ref.getAndSet(revealFibersRef, new Map());
				for (const f of fibers.values()) {
					yield* Fiber.interrupt(f);
				}
			}),
		);

		const removeHostEntities = (state: InternalDirectoryState, hostId: string): void => {
			state.hosts.delete(hostId);
			state.freshness.delete(hostId);
			state.more.delete(hostId);
			state.staleHosts.delete(hostId);
			for (const [id, t] of state.canonicalThreads) {
				if (t.hostId === hostId) {
					state.canonicalThreads.delete(id);
					state.overlays.delete(id);
				}
			}
			for (const [id, t] of state.pendingRemoteReveals) {
				if (t.hostId === hostId) state.pendingRemoteReveals.delete(id);
			}
			for (const [id, p] of state.projects) {
				if (p.homeHostId === hostId) state.projects.delete(id);
			}
			for (const [id, m] of state.members) {
				if (m.hostId === hostId) state.members.delete(id);
			}
			for (const [id, a] of state.attention) {
				if (a.hostId === hostId) state.attention.delete(id);
			}
			for (const [id, pub] of state.published) {
				if (pub.hostId === hostId) state.published.delete(id);
			}
			if (state.chief?.hostId === hostId) {
				state.chief = null;
			}
		};

		const commitSnapshot = (state: InternalDirectoryState): Effect.Effect<DirectorySnapshot> => {
			const snap = snapshotFromState(state);
			return SubscriptionRef.set(snapshotRef, snap).pipe(Effect.as(snap));
		};

		const scheduleRemoteReveal = (thread: ThreadSummary): Effect.Effect<void> =>
			Effect.gen(function* () {
				const existing = (yield* Ref.get(revealFibersRef)).get(thread.threadId);
				if (existing) {
					yield* Fiber.interrupt(existing);
				}
				const fiber = yield* Effect.forkIn(
					Effect.sleep(Duration.millis(REMOTE_REVEAL_DELAY_MS)).pipe(
						Effect.flatMap(() =>
							SynchronizedRef.modifyEffect(stateRef, (state) =>
								Effect.gen(function* () {
									const staged = state.pendingRemoteReveals.get(thread.threadId);
									if (!staged) return [undefined, state] as const;
									state.pendingRemoteReveals.delete(thread.threadId);
									if (!state.revokedHosts.has(staged.hostId)) {
										const cur = state.canonicalThreads.get(staged.threadId);
										if (acceptsThreadVersion(cur, staged)) {
											state.canonicalThreads.set(staged.threadId, staged);
										}
									}
									state.quiet = false;
									yield* commitSnapshot(state);
									return [undefined, state] as const;
								}),
							),
						),
					),
					runScope,
				);
				yield* Ref.update(revealFibersRef, (m) => {
					const next = new Map(m);
					next.set(thread.threadId, fiber);
					return next;
				});
			});

		const service: DirectoryServiceApi = {
			snapshot: snapshotRef,
			applyPatch: (patch) =>
				SynchronizedRef.modifyEffect(stateRef, (state) =>
					Effect.gen(function* () {
						state.seq = Math.max(state.seq, patch.seq);
						state.quiet = Boolean(patch.full);

						const cancelledRevealIds: string[] = [];
						if (patch.revokedHosts) {
							for (const hostId of patch.revokedHosts) {
								state.revokedHosts.add(hostId);
								for (const [id, staged] of state.pendingRemoteReveals) {
									if (staged.hostId === hostId) cancelledRevealIds.push(id);
								}
								removeHostEntities(state, hostId);
							}
						}

						if (patch.full) {
							const targetHostId = patch.hostId;
							const incomingThreadIds = new Set((patch.threads ?? []).map((t) => t.threadId));
							for (const [id, existing] of state.canonicalThreads) {
								if (targetHostId !== undefined && existing.hostId !== targetHostId) continue;
								if (!incomingThreadIds.has(id)) {
									state.canonicalThreads.delete(id);
									state.overlays.delete(id);
								}
							}
							for (const [id, staged] of state.pendingRemoteReveals) {
								if (targetHostId !== undefined && staged.hostId !== targetHostId) continue;
								if (!incomingThreadIds.has(id)) {
									state.pendingRemoteReveals.delete(id);
									cancelledRevealIds.push(id);
								}
							}
							if (targetHostId !== undefined) {
								state.staleHosts.delete(targetHostId);
								state.freshness.set(targetHostId, "live");
								state.more.set(targetHostId, false);
							} else {
								state.staleHosts.clear();
								for (const hostId of state.hosts.keys()) {
									state.freshness.set(hostId, "live");
									state.more.set(hostId, false);
								}
							}
						}

						if (patch.hosts) {
							for (const host of patch.hosts) {
								if (state.revokedHosts.has(host.hostId)) continue;
								const prev = state.hosts.get(host.hostId);
								if (!prev || host.rev >= prev.rev) {
									state.hosts.set(host.hostId, host);
								}
							}
						}

						if (patch.projects) {
							for (const proj of patch.projects) {
								if (state.revokedHosts.has(proj.homeHostId)) continue;
								const prev = state.projects.get(proj.projectId);
								if (!prev || proj.rev >= prev.rev) {
									state.projects.set(proj.projectId, proj);
								}
							}
						}

						if (patch.members) {
							for (const mem of patch.members) {
								if (state.revokedHosts.has(mem.hostId)) continue;
								const prev = state.members.get(mem.staffId);
								if (!prev || mem.rev >= prev.rev) {
									state.members.set(mem.staffId, mem);
								}
							}
						}

						if (patch.attention) {
							for (const item of patch.attention) {
								if (state.revokedHosts.has(item.hostId)) continue;
								const prev = state.attention.get(item.itemId);
								if (!prev || item.rev >= prev.rev) {
									state.attention.set(item.itemId, item);
								}
							}
						}

						if (patch.chief !== undefined) {
							if (patch.chief === null) {
								state.chief = null;
							} else if (!state.revokedHosts.has(patch.chief.hostId)) {
								if (!state.chief || patch.chief.rev >= state.chief.rev) {
									state.chief = patch.chief;
								}
							}
						}

						if (patch.published) {
							for (const pub of patch.published) {
								if (state.revokedHosts.has(pub.hostId)) continue;
								const key = `${pub.kind}:${pub.hostId}:${pub.id}`;
								const prev = state.published.get(key);
								if (acceptsPublication(prev, pub)) {
									state.published.set(key, pub);
								}
							}
						}

						const toStage: ThreadSummary[] = [];
						if (patch.threads) {
							for (const incoming of patch.threads) {
								if (state.revokedHosts.has(incoming.hostId)) continue;
								const existing = state.canonicalThreads.get(incoming.threadId);
								if (!existing && patch.source === "remote" && !patch.full) {
									const staged = state.pendingRemoteReveals.get(incoming.threadId);
									if (acceptsThreadVersion(staged, incoming)) {
										state.pendingRemoteReveals.set(incoming.threadId, incoming);
										toStage.push(incoming);
									}
									continue;
								}
								if (acceptsThreadVersion(existing, incoming)) {
									state.pendingRemoteReveals.delete(incoming.threadId);
									state.canonicalThreads.set(incoming.threadId, incoming);
								}
							}
						}

						if (patch.removed) {
							for (const rem of patch.removed) {
								switch (rem.kind) {
									case "thread":
										state.canonicalThreads.delete(rem.id);
										state.overlays.delete(rem.id);
										state.pendingRemoteReveals.delete(rem.id);
										if (rem.departure) {
											state.departedThreads.set(rem.id, rem.departure);
										}
										break;
									case "host":
										removeHostEntities(state, rem.id);
										break;
									case "project":
										state.projects.delete(rem.id);
										break;
									case "member":
										state.members.delete(rem.id);
										break;
									case "attention":
										state.attention.delete(rem.id);
										break;
									case "published":
										state.published.delete(rem.id);
										break;
								}
							}
						}

						if (patch.freshness) {
							for (const [hostId, fresh] of Object.entries(patch.freshness)) {
								if (!state.revokedHosts.has(hostId)) {
									state.freshness.set(hostId, fresh);
								}
							}
						}

						if (patch.more) {
							for (const [hostId, hasMore] of Object.entries(patch.more)) {
								if (!state.revokedHosts.has(hostId)) {
									state.more.set(hostId, hasMore);
								}
							}
						}

						const snap = yield* commitSnapshot(state);
						if (cancelledRevealIds.length > 0) {
							const fibers = yield* Ref.get(revealFibersRef);
							const nextFibers = new Map(fibers);
							for (const id of cancelledRevealIds) {
								const f = nextFibers.get(id);
								if (f) {
									yield* Fiber.interrupt(f);
									nextFibers.delete(id);
								}
							}
							yield* Ref.set(revealFibersRef, nextFibers);
						}
						for (const thread of toStage) {
							yield* scheduleRemoteReveal(thread);
						}
						return [snap, state] as const;
					}),
				),
			setOverlay: (overlay) =>
				SynchronizedRef.modifyEffect(stateRef, (state) =>
					Effect.gen(function* () {
						state.overlays.set(overlay.threadId, overlay);
						state.quiet = true;
						const snap = yield* commitSnapshot(state);
						return [snap, state] as const;
					}),
				),
			clearOverlay: (threadId) =>
				SynchronizedRef.modifyEffect(stateRef, (state) =>
					Effect.gen(function* () {
						state.overlays.delete(threadId);
						const snap = yield* commitSnapshot(state);
						return [snap, state] as const;
					}),
				),
			fenceRevokedHost: (hostId) =>
				SynchronizedRef.modifyEffect(stateRef, (state) =>
					Effect.gen(function* () {
						state.revokedHosts.add(hostId);
						removeHostEntities(state, hostId);
						const snap = yield* commitSnapshot(state);
						return [snap, state] as const;
					}),
				),
			markHostStale: (hostId) =>
				SynchronizedRef.modifyEffect(stateRef, (state) =>
					Effect.gen(function* () {
						state.staleHosts.add(hostId);
						const snap = yield* commitSnapshot(state);
						return [snap, state] as const;
					}),
				),
			flushPendingReveals: () =>
				SynchronizedRef.modifyEffect(stateRef, (state) =>
					Effect.gen(function* () {
						for (const [id, staged] of state.pendingRemoteReveals) {
							if (!state.revokedHosts.has(staged.hostId)) {
								const cur = state.canonicalThreads.get(id);
								if (acceptsThreadVersion(cur, staged)) {
									state.canonicalThreads.set(id, staged);
								}
							}
						}
						state.pendingRemoteReveals.clear();
						const snap = yield* commitSnapshot(state);
						return [snap, state] as const;
					}),
				),
		};
		return service;
	});
}

interface DirectoryCursor {
	readonly sortMinute: number;
	readonly threadId: string;
}

interface DirectoryPageResponse {
	readonly hostId: string;
	readonly threads: readonly ThreadSummary[];
	readonly remaining?: number;
	readonly before: DirectoryCursor | null;
}

interface DirectoryPagerService {
	readonly loadNext: (
		hostId: string,
		fetchPage: (
			cursor: DirectoryCursor | null,
		) => Effect.Effect<DirectoryPageResponse, ClientError>,
	) => Effect.Effect<
		{ readonly threads: readonly ThreadSummary[]; readonly hasMore: boolean },
		ClientError
	>;
	readonly reset: (hostId: string) => Effect.Effect<void>;
	readonly cursorFor: (hostId: string) => Effect.Effect<DirectoryCursor | null>;
}

const DIRECTORY_OWNER_ACTION_REASONS = new Set([
	"auth_required",
	"usage_limit",
	"budget",
	"sandbox_unavailable",
]);

function directoryClass(summary: Pick<ThreadSummary, "activity" | "attention">): 0 | 1 | 2 {
	const { activity, attention } = summary;
	if (
		attention.approvals +
			attention.questions +
			attention.planReviews +
			attention.secrets +
			attention.decisions >
		0
	) {
		return 2;
	}
	switch (activity.kind) {
		case "waiting_user":
		case "failed":
			return 2;
		case "suspended":
			return typeof activity.reason === "string" &&
				DIRECTORY_OWNER_ACTION_REASONS.has(activity.reason)
				? 2
				: 0;
		case "queued":
		case "running":
			return 1;
		default:
			return 0;
	}
}

function sameCursor(a: DirectoryCursor | null, b: DirectoryCursor | null): boolean {
	if (a === null || b === null) return false;
	return a.sortMinute === b.sortMinute && a.threadId === b.threadId;
}

export function createDirectoryPager(): Effect.Effect<DirectoryPagerService> {
	return Ref.make<Map<string, DirectoryCursor | null>>(new Map()).pipe(
		Effect.map((cursorsRef) => ({
			cursorFor: (hostId) => Ref.get(cursorsRef).pipe(Effect.map((m) => m.get(hostId) ?? null)),
			reset: (hostId) =>
				Ref.update(cursorsRef, (m) => {
					const next = new Map(m);
					next.delete(hostId);
					return next;
				}),
			loadNext: (hostId, fetchPage) =>
				Effect.gen(function* () {
					const prevCursor = (yield* Ref.get(cursorsRef)).get(hostId) ?? null;
					const page = yield* fetchPage(prevCursor);
					if (page.hostId !== hostId) {
						return yield* Effect.fail(
							new ClientError({
								code: "foreign_host_page",
								message: `Directory page host ${page.hostId} does not match expected ${hostId}`,
							}),
						);
					}
					for (const thread of page.threads) {
						if (thread.hostId !== hostId) {
							return yield* Effect.fail(
								new ClientError({
									code: "foreign_host_thread",
									message: `Thread ${thread.threadId} belongs to ${thread.hostId}, expected ${hostId}`,
								}),
							);
						}
					}
					if (prevCursor !== null && page.before !== null && sameCursor(prevCursor, page.before)) {
						return yield* Effect.fail(
							new ClientError({
								code: "unchanged_cursor",
								message: `Directory pager cursor did not advance for host ${hostId}`,
							}),
						);
					}
					const settledCount = page.threads.filter((thread) => directoryClass(thread) === 0).length;
					const hasMore =
						page.remaining !== undefined
							? page.remaining > 0
							: settledCount >= DIRECTORY_PAGE_HEURISTIC_SIZE && page.before !== null;
					yield* Ref.update(cursorsRef, (m) => {
						const next = new Map(m);
						next.set(hostId, page.before);
						return next;
					});
					return { threads: page.threads, hasMore };
				}),
		})),
	);
}

const FIRST_PIN_CODE = "a".charCodeAt(0);

function toPinFraction(key: string, width: number): bigint {
	let number = 0n;
	for (let i = 0; i < width; i++) {
		number = number * 26n + BigInt(i < key.length ? key.charCodeAt(i) - FIRST_PIN_CODE : 0);
	}
	return number;
}

function toPinKey(value: bigint, width: number): string {
	let current = value;
	const chars = Array<string>(width);
	for (let i = width - 1; i >= 0; i--) {
		chars[i] = String.fromCharCode(FIRST_PIN_CODE + Number(current % 26n));
		current /= 26n;
	}
	return chars.join("").replace(/a+$/u, "");
}

export function pinOrderKeyBetween(before: string | null, after: string | null): string | null {
	const valid = (s: string | null) => s === null || /^[a-z]*[b-z]$/u.test(s);
	if (!valid(before) || !valid(after) || (before !== null && after !== null && before >= after)) {
		return null;
	}
	const width = 1 + Math.max(before?.length ?? 0, after?.length ?? 0);
	const low = before === null ? 0n : toPinFraction(before, width);
	const high = after === null ? 26n ** BigInt(width) : toPinFraction(after, width);
	return toPinKey((low + high) / 2n, width);
}

export function spreadPinOrderKeys(count: number): string[] {
	if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid pin count");
	let width = 1;
	let space = 26n;
	while (space <= BigInt(count + 1) * 2n) {
		space *= 26n;
		width += 1;
	}
	return Array.from({ length: count }, (_, i) =>
		toPinKey((BigInt(i + 1) * space) / BigInt(count + 1), width),
	);
}

export function movePin<Id extends string>(
	pinned: readonly Id[],
	moved: Id,
	before: Id | undefined,
	keyOf: (id: Id) => string | null,
): Map<Id, string> {
	const writes = new Map<Id, string>();
	if (!pinned.includes(moved) || before === moved) return writes;
	const ordered = pinned.filter((id) => id !== moved);
	const index = before === undefined ? ordered.length : ordered.indexOf(before);
	if (index < 0) return writes;
	ordered.splice(index, 0, moved);
	if (ordered.every((id, i) => id === pinned[i])) return writes;
	const lower = ordered[index - 1];
	const upper = ordered[index + 1];
	const left = lower ? keyOf(lower) : null;
	const right = upper ? keyOf(upper) : null;
	const middle = (!lower || left) && (!upper || right) ? pinOrderKeyBetween(left, right) : null;
	if (middle) {
		writes.set(moved, middle);
		return writes;
	}
	const reset = spreadPinOrderKeys(ordered.length);
	ordered.forEach((id, i) => {
		const key = reset[i];
		if (key && keyOf(id) !== key) writes.set(id, key);
	});
	return writes;
}

function compareByActivity(
	a: ThreadSummary,
	b: ThreadSummary,
	ra: ThreadStatus,
	rb: ThreadStatus,
): number {
	const first = activityBand(ra.status);
	const second = activityBand(rb.status);
	if (first !== second) return first - second;
	if (first === 0) {
		const oldestA = a.attention.oldestPendingAt ?? Number.POSITIVE_INFINITY;
		const oldestB = b.attention.oldestPendingAt ?? Number.POSITIVE_INFINITY;
		if (oldestA !== oldestB) return oldestA - oldestB;
	}
	const time = activityTime(b) - activityTime(a);
	if (time !== 0) return time;
	if (a.threadId !== b.threadId) return a.threadId < b.threadId ? -1 : 1;
	return a.hostId === b.hostId ? 0 : a.hostId < b.hostId ? -1 : 1;
}

interface DirectoryListOptions {
	readonly order: "activity" | "host";
	readonly workspace: string | null;
	readonly archived: boolean;
	readonly reachByHost: ReadonlyMap<string, HostReach>;
	readonly nowMs: number;
}

function orderHostsParentBeforeContainer(hosts: readonly HostRecord[]): readonly HostRecord[] {
	const byId = new Map(hosts.map((h) => [h.hostId, h]));
	const containersByParent = new Map<string, HostRecord[]>();
	const roots: HostRecord[] = [];
	for (const host of hosts) {
		const parentId = host.container?.parentHostId;
		if (parentId && byId.has(parentId)) {
			const list = containersByParent.get(parentId) ?? [];
			list.push(host);
			containersByParent.set(parentId, list);
		} else {
			roots.push(host);
		}
	}
	const sortHost = (a: HostRecord, b: HostRecord) =>
		(a.kind === "this-device" ? 0 : 1) - (b.kind === "this-device" ? 0 : 1) ||
		a.name.localeCompare(b.name) ||
		a.hostId.localeCompare(b.hostId);
	roots.sort(sortHost);
	const ordered: HostRecord[] = [];
	for (const root of roots) {
		ordered.push(root);
		const children = containersByParent.get(root.hostId) ?? [];
		children.sort(sortHost);
		ordered.push(...children);
	}
	return ordered;
}

export function buildDirectoryList(
	snapshot: DirectorySnapshot,
	options: DirectoryListOptions,
): {
	readonly model: DirectoryListModel;
	readonly statusByThread: ReadonlyMap<string, ThreadStatus>;
} {
	const statusByThread = new Map<string, ThreadStatus>();
	const eligible: ThreadSummary[] = [];
	for (const thread of snapshot.threads.values()) {
		const isArchived = thread.lifecycle === "archived";
		if (thread.lifecycle === "deleted") continue;
		if (options.archived !== isArchived) continue;
		const reach = options.reachByHost.get(thread.hostId) ?? "reachable";
		const status = resolveStatus(thread, reach, options.nowMs);
		statusByThread.set(thread.threadId, status);
		eligible.push(thread);
	}

	// invariant(BP05-2.2): pins are evaluated before workspace filter so pinned threads remain reachable
	const pinnedThreads = eligible
		.filter((t) => t.pinnedAt !== null)
		.sort((a, b) => {
			if (a.pinOrderKey !== null && b.pinOrderKey !== null && a.pinOrderKey !== b.pinOrderKey) {
				return a.pinOrderKey < b.pinOrderKey ? -1 : 1;
			}
			if (a.pinOrderKey !== null && b.pinOrderKey === null) return -1;
			if (a.pinOrderKey === null && b.pinOrderKey !== null) return 1;
			return (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0) || a.threadId.localeCompare(b.threadId);
		});
	const pinnedIds = new Set(pinnedThreads.map((t) => t.threadId));

	const remaining = eligible.filter((t) => {
		if (pinnedIds.has(t.threadId)) return false;
		if (options.workspace !== null && t.workspace?.path !== options.workspace) return false;
		return true;
	});

	const groups: DirectoryGroup[] = [];
	if (options.order === "activity") {
		const sorted = [...remaining].sort((a, b) =>
			compareByActivity(
				a,
				b,
				statusByThread.get(a.threadId) as ThreadStatus,
				statusByThread.get(b.threadId) as ThreadStatus,
			),
		);
		groups.push({
			id: "activity",
			kind: "activity",
			hostId: null,
			label: "Activity",
			rows: sorted.map((t) => t.threadId),
			hiddenProjectThreads: 0,
			mark: resolveGroupMark(sorted.map((t) => statusByThread.get(t.threadId) as ThreadStatus)),
			hasMore: Array.from(snapshot.more.values()).some(Boolean),
		});
	} else {
		const orderedHosts = orderHostsParentBeforeContainer(Array.from(snapshot.hosts.values()));
		const threadsByHost = new Map<string, ThreadSummary[]>();
		for (const thread of remaining) {
			const bucket = threadsByHost.get(thread.hostId) ?? [];
			bucket.push(thread);
			threadsByHost.set(thread.hostId, bucket);
		}
		for (const host of orderedHosts) {
			const bucket = threadsByHost.get(host.hostId) ?? [];
			bucket.sort((a, b) =>
				compareByActivity(
					a,
					b,
					statusByThread.get(a.threadId) as ThreadStatus,
					statusByThread.get(b.threadId) as ThreadStatus,
				),
			);
			groups.push({
				id: `host:${host.hostId}`,
				kind: "host",
				hostId: host.hostId,
				label: host.name,
				rows: bucket.map((t) => t.threadId),
				hiddenProjectThreads: 0,
				mark: resolveGroupMark(bucket.map((t) => statusByThread.get(t.threadId) as ThreadStatus)),
				hasMore: snapshot.more.get(host.hostId) ?? false,
			});
		}
	}

	return {
		model: {
			pinned: pinnedThreads.map((t) => t.threadId),
			groups,
		},
		statusByThread,
	};
}

interface ListMotionFacts {
	readonly thread: ThreadSummary;
	readonly status: ThreadStatus;
	readonly clockSkewMs?: number;
}

function holdOrder<T>(previous: readonly T[], desired: readonly T[]): T[] {
	const membership = new Set(desired);
	const old = previous.filter((id) => membership.has(id));
	const existing = new Set(old);
	let next = 0;
	return desired.map((id) => (existing.has(id) ? (old[next++] ?? id) : id));
}

interface ListMotionService {
	readonly snapshot: SubscriptionRef.SubscriptionRef<DirectoryListModel>;
	readonly point: (over: boolean) => Effect.Effect<void>;
	readonly focus: (inside: boolean) => Effect.Effect<void>;
	readonly acceptPinOrder: () => Effect.Effect<void>;
	readonly byStartedAt: (enabled: boolean) => Effect.Effect<void>;
	readonly canOpen: (threadId: string) => Effect.Effect<boolean>;
	readonly apply: (
		model: DirectoryListModel,
		lookup: (id: string) => ListMotionFacts | undefined,
	) => Effect.Effect<DirectoryListModel>;
}

export function createListMotion(): Effect.Effect<ListMotionService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const emptyModel: DirectoryListModel = { pinned: [], groups: [] };
		const snapshotRef = yield* SubscriptionRef.make<DirectoryListModel>(emptyModel);
		const timerRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
		const runScope = yield* Effect.scope;

		const state = {
			input: emptyModel as DirectoryListModel,
			lookup: (() => undefined) as (id: string) => ListMotionFacts | undefined,
			previousBands: new Map<string, number>(),
			graceUntil: new Map<string, number>(),
			movedAt: new Map<string, number>(),
			pointer: false,
			focus: false,
			releaseAt: 0,
			started: false,
			acceptPins: false,
			reorderedAt: Number.NEGATIVE_INFINITY,
		};

		const cancelTimer = Effect.gen(function* () {
			const f = yield* Ref.getAndSet(timerRef, null);
			if (f) yield* Fiber.interrupt(f);
		});
		yield* Effect.addFinalizer(() => cancelTimer);

		const render = (paced: boolean): Effect.Effect<DirectoryListModel> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				let nextWake = Number.POSITIVE_INFINITY;
				const pacing = paced && now - state.reorderedAt < LIST_REORDER_PACE_MS;
				const held = state.focus || state.pointer || state.releaseAt > now || pacing;
				if (!state.focus && !state.pointer && state.releaseAt > now) {
					nextWake = state.releaseAt;
				}
				if (pacing) {
					nextWake = Math.min(nextWake, state.reorderedAt + LIST_REORDER_PACE_MS);
				}
				for (const [id, at] of state.graceUntil) {
					if (at <= now) state.graceUntil.delete(id);
					else nextWake = Math.min(nextWake, at);
				}
				const prev = yield* SubscriptionRef.get(snapshotRef);
				const byId = new Map(state.input.groups.map((g) => [g.id, g]));
				const desiredIds = Array.from(byId.keys());
				const orderedIds = held
					? holdOrder(
							prev.groups.map((g) => g.id),
							desiredIds,
						)
					: desiredIds;
				const groups: DirectoryGroup[] = [];
				for (const groupId of orderedIds) {
					const group = byId.get(groupId);
					if (!group) continue;
					let rows = [...group.rows];
					if (state.graceUntil.size > 0 || state.started) {
						const ranks = new Map(rows.map((id, i) => [id, i]));
						rows.sort((a, b) => {
							const fa = state.lookup(a);
							const fb = state.lookup(b);
							if (!fa || !fb) return (ranks.get(a) ?? 0) - (ranks.get(b) ?? 0);
							const ra = state.graceUntil.has(a) ? 1 : activityBand(fa.status.status);
							const rb = state.graceUntil.has(b) ? 1 : activityBand(fb.status.status);
							if (ra !== rb) return ra - rb;
							if (ra === 1) {
								const t = (f: ListMotionFacts) =>
									state.started
										? (f.thread.latestRun?.startedAt ?? activityTime(f.thread))
										: activityTime(f.thread);
								const delta = t(fb) - t(fa);
								if (delta !== 0) return delta;
								return a === b ? 0 : a < b ? -1 : 1;
							}
							return (ranks.get(a) ?? 0) - (ranks.get(b) ?? 0);
						});
					}
					if (held) {
						const prevGroup = prev.groups.find((g) => g.id === group.id);
						rows = holdOrder(prevGroup?.rows ?? [], rows);
					}
					groups.push({ ...group, rows });
				}

				const pinned =
					held && !state.acceptPins
						? holdOrder(prev.pinned, state.input.pinned)
						: [...state.input.pinned];
				state.acceptPins = false;
				const nextModel: DirectoryListModel = { pinned, groups };

				const flatten = (m: DirectoryListModel) => [
					...m.pinned,
					...m.groups.flatMap((g) => g.rows),
				];
				const oldIndex = new Map(flatten(prev).map((id, i) => [id, i]));
				flatten(nextModel).forEach((id, i) => {
					if (oldIndex.has(id) && oldIndex.get(id) !== i) {
						state.movedAt.set(id, now);
					}
				});

				const placeMap = (m: DirectoryListModel) =>
					new Map(
						[{ id: "__pinned__", rows: m.pinned }, ...m.groups].flatMap((g) =>
							g.rows.map((id, i) => [id, { group: g.id, i }] as const),
						),
					);
				const before = placeMap(prev);
				const reordered = Array.from(placeMap(nextModel)).some(([id, { group, i }]) => {
					const old = before.get(id);
					return old !== undefined && old.group === group && old.i !== i;
				});
				if (paced && reordered) {
					state.reorderedAt = now;
				}
				yield* SubscriptionRef.set(snapshotRef, nextModel);
				yield* cancelTimer;
				if (Number.isFinite(nextWake)) {
					const delayMs = Math.max(0, nextWake - now);
					const fiber = yield* Effect.forkIn(
						Effect.sleep(Duration.millis(delayMs)).pipe(
							Effect.flatMap(() => Ref.set(timerRef, null)),
							Effect.flatMap(() => render(true)),
							Effect.asVoid,
						),
						runScope,
					);
					yield* Ref.set(timerRef, fiber);
				}
				return nextModel;
			});

		const holdEnds = Effect.gen(function* () {
			if (!state.pointer && !state.focus) {
				state.releaseAt = (yield* Clock.currentTimeMillis) + LIST_HOLD_RELEASE_MS;
				yield* render(false);
			}
		});

		return {
			snapshot: snapshotRef,
			point: (over) =>
				Effect.gen(function* () {
					if (state.pointer !== over) {
						state.pointer = over;
						yield* holdEnds;
					}
				}),
			focus: (inside) =>
				Effect.gen(function* () {
					if (state.focus !== inside) {
						state.focus = inside;
						yield* holdEnds;
					}
				}),
			acceptPinOrder: () =>
				Effect.sync(() => {
					state.acceptPins = true;
				}),
			byStartedAt: (enabled) =>
				Effect.gen(function* () {
					state.started = enabled;
					yield* render(false);
				}),
			canOpen: (threadId) =>
				Clock.currentTimeMillis.pipe(
					Effect.map(
						(now) =>
							now - (state.movedAt.get(threadId) ?? Number.NEGATIVE_INFINITY) >=
							LIST_OPEN_AFTER_MOVE_GATE_MS,
					),
				),
			apply: (model, lookup) =>
				Effect.gen(function* () {
					state.input = model;
					state.lookup = lookup;
					const now = yield* Clock.currentTimeMillis;
					const ids = new Set(model.groups.flatMap((g) => g.rows));
					for (const id of ids) {
						const facts = lookup(id);
						if (!facts) continue;
						const band = activityBand(facts.status.status);
						const last = state.previousBands.get(id);
						state.previousBands.set(id, band);
						const end = facts.thread.latestRun?.completedAt;
						if (band !== 2) {
							state.graceUntil.delete(id);
						} else if (
							last === 1 &&
							(end === null || end === undefined || now + (facts.clockSkewMs ?? 0) - end <= 60_000)
						) {
							state.graceUntil.set(id, now + LIST_COMPLETED_GRACE_MS);
						}
					}
					for (const id of Array.from(state.previousBands.keys())) {
						if (!ids.has(id)) {
							state.previousBands.delete(id);
							state.graceUntil.delete(id);
							state.movedAt.delete(id);
						}
					}
					return yield* render(true);
				}),
		};
	});
}

export interface NeedsYouGroup {
	readonly key: string;
	readonly kind: "chief" | "project" | "unknown_project" | "other";
	readonly label: string;
	readonly projectId: string | null;
	readonly items: readonly AttentionItemRecord[];
}

export function sortAndGroupNeedsYou(
	items: readonly AttentionItemRecord[],
	projects: ReadonlyMap<string, ProjectSummaryRecord>,
	hiddenIds: ReadonlySet<string> = new Set(),
): readonly NeedsYouGroup[] {
	const openItems = items.filter((item) => item.state === "open" && !hiddenIds.has(item.itemId));
	const compareItem = (a: AttentionItemRecord, b: AttentionItemRecord): number => {
		const da = a.deadline ?? Number.POSITIVE_INFINITY;
		const db = b.deadline ?? Number.POSITIVE_INFINITY;
		if (da !== db) return da - db;
		if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
		return a.itemId.localeCompare(b.itemId);
	};

	const chiefItems: AttentionItemRecord[] = [];
	const knownProjectBuckets = new Map<string, AttentionItemRecord[]>();
	const unknownProjectBuckets = new Map<string, AttentionItemRecord[]>();
	const otherItems: AttentionItemRecord[] = [];

	for (const item of openItems) {
		if (item.isChief) {
			chiefItems.push(item);
		} else if (item.projectId !== null) {
			if (projects.has(item.projectId)) {
				const list = knownProjectBuckets.get(item.projectId) ?? [];
				list.push(item);
				knownProjectBuckets.set(item.projectId, list);
			} else {
				const list = unknownProjectBuckets.get(item.projectId) ?? [];
				list.push(item);
				unknownProjectBuckets.set(item.projectId, list);
			}
		} else {
			otherItems.push(item);
		}
	}

	const groups: NeedsYouGroup[] = [];
	if (chiefItems.length > 0) {
		chiefItems.sort(compareItem);
		groups.push({
			key: "chief",
			kind: "chief",
			label: "Chief",
			projectId: null,
			items: chiefItems,
		});
	}

	const orderedProjects = Array.from(knownProjectBuckets.keys())
		.map((id) => projects.get(id) as ProjectSummaryRecord)
		.sort((a, b) => a.order.localeCompare(b.order) || a.projectId.localeCompare(b.projectId));

	for (const project of orderedProjects) {
		const list = knownProjectBuckets.get(project.projectId) ?? [];
		list.sort(compareItem);
		groups.push({
			key: `project:${project.projectId}`,
			kind: "project",
			label: project.name,
			projectId: project.projectId,
			items: list,
		});
	}

	const unknownIds = Array.from(unknownProjectBuckets.keys()).sort();
	for (const projectId of unknownIds) {
		const list = unknownProjectBuckets.get(projectId) ?? [];
		list.sort(compareItem);
		groups.push({
			key: `unknown:${projectId}`,
			kind: "unknown_project",
			label: "Project",
			projectId,
			items: list,
		});
	}

	if (otherItems.length > 0) {
		otherItems.sort(compareItem);
		groups.push({
			key: "other",
			kind: "other",
			label: "Threads",
			projectId: null,
			items: otherItems,
		});
	}

	return groups;
}

type VisitTrigger = "open" | "mark_unread" | "completed" | "streaming";

interface VisitRequest {
	readonly hostId: string;
	readonly threadId: string;
	readonly visitedAt: number;
	readonly trigger: VisitTrigger;
}

interface VisitSenderService {
	readonly setVisibility: (visible: boolean, focused: boolean) => Effect.Effect<void>;
	readonly recordVisit: (
		hostId: string,
		threadId: string,
		trigger: VisitTrigger,
	) => Effect.Effect<{ readonly accepted: boolean; readonly optimisticVisitedAt: number | null }>;
	readonly drain: (
		ownerId: string,
		sendVisit: (req: VisitRequest) => Effect.Effect<void, ClientError>,
	) => Effect.Effect<number, ClientError>;
	readonly pendingCount: () => Effect.Effect<number>;
}

export function createVisitSender(
	scope: AccountScopeKey,
	persistence: ClientPersistenceService,
): Effect.Effect<VisitSenderService> {
	return Effect.gen(function* () {
		const visibleRef = yield* Ref.make(true);
		const focusedRef = yield* Ref.make(true);
		const lastStreamSentRef = yield* Ref.make<Map<string, number>>(new Map());
		const pendingRef = yield* Ref.make<Map<string, VisitRequest>>(new Map());

		return {
			setVisibility: (visible, focused) =>
				Effect.gen(function* () {
					yield* Ref.set(visibleRef, visible);
					yield* Ref.set(focusedRef, focused);
				}),
			recordVisit: (hostId, threadId, trigger) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const visible = yield* Ref.get(visibleRef);
					const focused = yield* Ref.get(focusedRef);

					if (!visible) {
						return { accepted: false, optimisticVisitedAt: null };
					}

					if (trigger === "mark_unread") {
						const req: VisitRequest = { hostId, threadId, visitedAt: 0, trigger };
						yield* Ref.update(pendingRef, (m) => {
							const next = new Map(m);
							next.set(`${hostId}:${threadId}`, req);
							return next;
						});
						// invariant(BP05-2.2): explicit unread uses optimistic zero sentinel so completedAt > 0 evaluates unread
						return { accepted: true, optimisticVisitedAt: 0 };
					}

					if ((trigger === "completed" || trigger === "streaming") && !focused) {
						return { accepted: false, optimisticVisitedAt: null };
					}

					if (trigger === "streaming") {
						const key = `${hostId}:${threadId}`;
						const last = (yield* Ref.get(lastStreamSentRef)).get(key);
						if (last !== undefined && now - last < STREAMING_VISIT_THROTTLE_MS) {
							return { accepted: false, optimisticVisitedAt: null };
						}
						yield* Ref.update(lastStreamSentRef, (m) => {
							const next = new Map(m);
							next.set(key, now);
							return next;
						});
					}

					const req: VisitRequest = { hostId, threadId, visitedAt: now, trigger };
					yield* Ref.update(pendingRef, (m) => {
						const next = new Map(m);
						next.set(`${hostId}:${threadId}`, req);
						return next;
					});
					return { accepted: true, optimisticVisitedAt: now };
				}),
			drain: (ownerId, sendVisit) =>
				Effect.gen(function* () {
					const lockName = `hudson:visits:${scopePartition(scope)}`;
					const token = yield* persistence
						.acquireLease(lockName, ownerId, 15_000)
						.pipe(
							Effect.mapError(
								(e) => new ClientError({ code: "visit_lock_failed", message: e.message }),
							),
						);
					if (!token) return 0;
					return yield* Effect.ensuring(
						Effect.gen(function* () {
							const batch = Array.from((yield* Ref.get(pendingRef)).entries());
							let sent = 0;
							for (const [key, req] of batch) {
								yield* sendVisit(req);
								yield* Ref.update(pendingRef, (m) => {
									if (m.get(key) !== req) return m;
									const next = new Map(m);
									next.delete(key);
									return next;
								});
								sent += 1;
							}
							return sent;
						}),
						persistence.releaseLease(token).pipe(Effect.ignore),
					);
				}),
			pendingCount: () => Ref.get(pendingRef).pipe(Effect.map((m) => m.size)),
		};
	});
}

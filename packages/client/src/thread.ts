import type {
	AttachmentView,
	Block,
	InteractionView,
	QueuedInput,
	Step,
	TranscriptRow,
} from "@hudson/shared/conversation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ClientError } from "./errors.ts";

type LeaseTier = "focused" | "visible" | "warm" | "cold";

const LEASE_TIER_RANK: Readonly<Record<LeaseTier, number>> = {
	focused: 3,
	visible: 2,
	warm: 1,
	cold: 0,
};

export const DESKTOP_MAX_WARM_LEASES = 32;
const DESKTOP_MAX_WARM_BYTES = 64 * 1024 * 1024;
const WEB_MAX_WARM_LEASES = 8;
const WEB_MAX_WARM_BYTES = 16 * 1024 * 1024;
export const DESKTOP_MAX_COLD_SLOTS = 4;
const WARM_RETENTION_MS = 5 * 60 * 1_000;
const HIDDEN_DEMOTION_MS = 30 * 1_000;
const WEB_HUB_RELEASE_MS = 5 * 60 * 1_000;
const RUNNER_DISCONNECT_MAX_RETRIES = 8;

function runnerRetryDelayMs(attempt: number): number {
	return Math.min(1_000, 100 * 2 ** Math.max(0, attempt - 1));
}

type LeaseShellKind = "desktop" | "web" | "mobile";

export interface ThreadLeasePolicy {
	readonly shell: LeaseShellKind;
	readonly metered: boolean;
	readonly direct: boolean;
	readonly maxWarmLeases?: number;
	readonly maxWarmBytes?: number;
}

type LeaseDeliveryClass = "interactive" | "visible" | "warm" | "metered" | "none";

function resolveLeaseDelivery(tier: LeaseTier, policy: ThreadLeasePolicy): LeaseDeliveryClass {
	if (tier === "cold") return "none";
	if (policy.metered) return "metered";
	if (tier === "focused") return "interactive";
	if (tier === "visible") return "visible";
	return "warm";
}

interface ThreadLeaseEntry {
	readonly threadId: string;
	readonly hostId: string;
	readonly tier: LeaseTier;
	readonly delivery: LeaseDeliveryClass;
	readonly updatedAt: number;
	readonly warmExpiresAt: number | null;
	readonly hubNeeded: boolean;
	readonly payloadBytes: number;
}

interface ThreadLeaseCachePort {
	readonly saveBeforeEvict: (threadId: string) => Effect.Effect<void>;
	readonly loadOnRead: (threadId: string) => Effect.Effect<void>;
}

export interface ThreadLeaseManagerService {
	readonly leases: SubscriptionRef.SubscriptionRef<ReadonlyMap<string, ThreadLeaseEntry>>;
	readonly acquire: (
		hostId: string,
		threadId: string,
		holderId: string,
		tier: LeaseTier,
	) => Effect.Effect<ThreadLeaseEntry>;
	readonly release: (threadId: string, holderId: string) => Effect.Effect<void>;
	readonly setVisibility: (visible: boolean) => Effect.Effect<void>;
	readonly setPolicy: (policy: Partial<ThreadLeasePolicy>) => Effect.Effect<void>;
	readonly setPayloadBytes: (threadId: string, bytes: number) => Effect.Effect<void>;
	readonly readWithCacheBarrier: <A>(
		threadId: string,
		read: () => Effect.Effect<A>,
	) => Effect.Effect<A>;
	readonly hubNeededThreads: () => Effect.Effect<readonly string[]>;
}

export class ThreadLeaseManager extends Context.Service<
	ThreadLeaseManager,
	ThreadLeaseManagerService
>()("@hudson/client/ThreadLeaseManager") {}

export function createThreadLeaseManager(
	initialPolicy: ThreadLeasePolicy,
	cachePort?: ThreadLeaseCachePort,
): Effect.Effect<ThreadLeaseManagerService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const policyRef = yield* Ref.make<ThreadLeasePolicy>(initialPolicy);
		const holdersRef = yield* Ref.make<Map<string, Map<string, LeaseTier>>>(new Map());
		const hostsRef = yield* Ref.make<Map<string, string>>(new Map());
		const bytesRef = yield* Ref.make<Map<string, number>>(new Map());
		const leases = yield* SubscriptionRef.make<ReadonlyMap<string, ThreadLeaseEntry>>(new Map());
		const warmTimersRef = yield* Ref.make<Map<string, Fiber.Fiber<void, never>>>(new Map());
		const hiddenTimerRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
		const hubReleaseTimerRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
		const threadLocks = new Map<string, Semaphore.Semaphore>();
		const runScope = yield* Effect.scope;

		const lockFor = (threadId: string): Semaphore.Semaphore => {
			let sem = threadLocks.get(threadId);
			if (!sem) {
				sem = Semaphore.makeUnsafe(1);
				threadLocks.set(threadId, sem);
			}
			return sem;
		};

		const cancelTimerMap = Effect.gen(function* () {
			const timers = yield* Ref.getAndSet(warmTimersRef, new Map());
			for (const f of timers.values()) yield* Fiber.interrupt(f);
			const hf = yield* Ref.getAndSet(hiddenTimerRef, null);
			if (hf) yield* Fiber.interrupt(hf);
			const hrf = yield* Ref.getAndSet(hubReleaseTimerRef, null);
			if (hrf) yield* Fiber.interrupt(hrf);
		});
		yield* Effect.addFinalizer(() => cancelTimerMap);

		const highestTierFor = (
			holders: ReadonlyMap<string, LeaseTier> | undefined,
		): LeaseTier | null => {
			if (!holders || holders.size === 0) return null;
			let best: LeaseTier = "cold";
			for (const t of holders.values()) {
				if (LEASE_TIER_RANK[t] > LEASE_TIER_RANK[best]) best = t;
			}
			return best;
		};

		const evictIfNeeded = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				const policy = yield* Ref.get(policyRef);
				const current = yield* SubscriptionRef.get(leases);
				const keepWarm = !policy.metered && policy.direct && policy.shell !== "mobile";
				const maxWarm = keepWarm
					? (policy.maxWarmLeases ??
						(policy.shell === "desktop" ? DESKTOP_MAX_WARM_LEASES : WEB_MAX_WARM_LEASES))
					: 0;
				const maxWarmBytes = keepWarm
					? (policy.maxWarmBytes ??
						(policy.shell === "desktop" ? DESKTOP_MAX_WARM_BYTES : WEB_MAX_WARM_BYTES))
					: 0;
				const maxCold = keepWarm && policy.shell === "desktop" ? DESKTOP_MAX_COLD_SLOTS : 0;
				const warmEntries = Array.from(current.values())
					.filter((e) => e.tier === "warm")
					.sort((a, b) => a.updatedAt - b.updatedAt);
				const coldEntries = Array.from(current.values())
					.filter((e) => e.tier === "cold")
					.sort((a, b) => a.updatedAt - b.updatedAt);
				let warmBytes = warmEntries.reduce((sum, e) => sum + e.payloadBytes, 0);
				let warmCount = warmEntries.length;
				const nextMap = new Map(current);
				for (const item of warmEntries) {
					if (warmCount <= maxWarm && warmBytes <= maxWarmBytes) break;
					warmCount -= 1;
					warmBytes -= item.payloadBytes;
					const demoted: ThreadLeaseEntry = {
						...item,
						tier: "cold",
						delivery: "none",
						warmExpiresAt: null,
						hubNeeded: false,
					};
					nextMap.set(item.threadId, demoted);
					coldEntries.push(demoted);
				}
				coldEntries.sort((a, b) => a.updatedAt - b.updatedAt);
				const toEvict = coldEntries.slice(0, Math.max(0, coldEntries.length - maxCold));
				for (const item of toEvict) {
					// invariant(BP05-2.2): serialize cache-save-before-eviction ahead of any subsequent read
					yield* lockFor(item.threadId).withPermits(1)(
						Effect.gen(function* () {
							if (cachePort) yield* cachePort.saveBeforeEvict(item.threadId);
							nextMap.delete(item.threadId);
						}),
					);
				}
				yield* SubscriptionRef.set(leases, nextMap);
			});

		const recomputeThread = (threadId: string): Effect.Effect<ThreadLeaseEntry | null> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const policy = yield* Ref.get(policyRef);
				const holders = (yield* Ref.get(holdersRef)).get(threadId);
				const hostId = (yield* Ref.get(hostsRef)).get(threadId) ?? "";
				const payloadBytes = (yield* Ref.get(bytesRef)).get(threadId) ?? 0;
				const explicitTier = highestTierFor(holders);
				const canKeepWarm = !policy.metered && policy.direct && policy.shell !== "mobile";

				let tier: LeaseTier;
				let warmExpiresAt: number | null = null;
				if (explicitTier !== null) {
					tier = explicitTier;
				} else if (canKeepWarm) {
					tier = "warm";
					warmExpiresAt = now + WARM_RETENTION_MS;
				} else {
					tier = "cold";
				}

				const entry: ThreadLeaseEntry = {
					threadId,
					hostId,
					tier,
					delivery: resolveLeaseDelivery(tier, policy),
					updatedAt: now,
					warmExpiresAt,
					hubNeeded: tier === "focused" || tier === "visible",
					payloadBytes,
				};

				yield* SubscriptionRef.update(leases, (map) => {
					const next = new Map(map);
					next.set(threadId, entry);
					return next;
				});

				const existingTimer = (yield* Ref.get(warmTimersRef)).get(threadId);
				if (existingTimer) {
					yield* Fiber.interrupt(existingTimer);
					yield* Ref.update(warmTimersRef, (m) => {
						const next = new Map(m);
						next.delete(threadId);
						return next;
					});
				}
				if (tier === "warm" && warmExpiresAt !== null) {
					const fiber = yield* Effect.forkIn(
						Effect.sleep(Duration.millis(WARM_RETENTION_MS)).pipe(
							Effect.flatMap(() =>
								SubscriptionRef.update(leases, (map) => {
									const cur = map.get(threadId);
									if (cur?.tier !== "warm") return map;
									const next = new Map(map);
									next.set(threadId, {
										...cur,
										tier: "cold",
										delivery: "none",
										warmExpiresAt: null,
										hubNeeded: false,
									});
									return next;
								}),
							),
							Effect.flatMap(() => evictIfNeeded()),
						),
						runScope,
					);
					yield* Ref.update(warmTimersRef, (m) => {
						const next = new Map(m);
						next.set(threadId, fiber);
						return next;
					});
				}

				yield* evictIfNeeded();
				return (yield* SubscriptionRef.get(leases)).get(threadId) ?? null;
			});

		const service: ThreadLeaseManagerService = {
			leases,
			acquire: (hostId, threadId, holderId, tier) =>
				Effect.gen(function* () {
					yield* Ref.update(hostsRef, (m) => {
						const next = new Map(m);
						next.set(threadId, hostId);
						return next;
					});
					yield* Ref.update(holdersRef, (m) => {
						const next = new Map(m);
						const threadMap = new Map(next.get(threadId) ?? []);
						threadMap.set(holderId, tier);
						next.set(threadId, threadMap);
						return next;
					});
					const entry = yield* recomputeThread(threadId);
					if (entry) return entry;
					const now = yield* Clock.currentTimeMillis;
					const policy = yield* Ref.get(policyRef);
					const payloadBytes = (yield* Ref.get(bytesRef)).get(threadId) ?? 0;
					return {
						threadId,
						hostId,
						tier,
						delivery: resolveLeaseDelivery(tier, policy),
						updatedAt: now,
						warmExpiresAt: null,
						hubNeeded: tier === "focused" || tier === "visible",
						payloadBytes,
					};
				}),
			release: (threadId, holderId) =>
				Effect.gen(function* () {
					yield* Ref.update(holdersRef, (m) => {
						const threadMap = m.get(threadId);
						if (!threadMap) return m;
						const nextThread = new Map(threadMap);
						nextThread.delete(holderId);
						const next = new Map(m);
						if (nextThread.size === 0) next.delete(threadId);
						else next.set(threadId, nextThread);
						return next;
					});
					yield* recomputeThread(threadId);
				}),
			setVisibility: (visible) =>
				Effect.gen(function* () {
					const existingHidden = yield* Ref.getAndSet(hiddenTimerRef, null);
					if (existingHidden) yield* Fiber.interrupt(existingHidden);
					const existingHubRelease = yield* Ref.getAndSet(hubReleaseTimerRef, null);
					if (existingHubRelease) yield* Fiber.interrupt(existingHubRelease);

					const policy = yield* Ref.get(policyRef);
					if (visible) {
						const allIds = new Set<string>([
							...(yield* SubscriptionRef.get(leases)).keys(),
							...(yield* Ref.get(holdersRef)).keys(),
						]);
						for (const id of allIds) yield* recomputeThread(id);
						return;
					}

					const demote = SubscriptionRef.update(leases, (map) => {
						const next = new Map(map);
						for (const [id, entry] of map) {
							if (entry.tier === "focused" || entry.tier === "visible") {
								const nextTier: LeaseTier =
									policy.shell === "desktop" && !policy.metered && policy.direct ? "warm" : "cold";
								next.set(id, {
									...entry,
									tier: nextTier,
									delivery: resolveLeaseDelivery(nextTier, policy),
									hubNeeded: policy.shell === "web" ? entry.hubNeeded : false,
								});
							}
						}
						return next;
					});

					if (policy.shell === "mobile") {
						yield* SubscriptionRef.update(leases, (map) => {
							const next = new Map(map);
							for (const [id, entry] of map) {
								next.set(id, { ...entry, hubNeeded: false });
							}
							return next;
						});
					} else if (policy.shell === "web") {
						const releaseFiber = yield* Effect.forkIn(
							Effect.sleep(Duration.millis(WEB_HUB_RELEASE_MS)).pipe(
								Effect.flatMap(() =>
									SubscriptionRef.update(leases, (map) => {
										const next = new Map(map);
										for (const [id, entry] of map) {
											next.set(id, { ...entry, hubNeeded: false });
										}
										return next;
									}),
								),
							),
							runScope,
						);
						yield* Ref.set(hubReleaseTimerRef, releaseFiber);
					}

					const hiddenFiber = yield* Effect.forkIn(
						Effect.sleep(Duration.millis(HIDDEN_DEMOTION_MS)).pipe(
							Effect.flatMap(() => demote),
							Effect.flatMap(() => evictIfNeeded()),
						),
						runScope,
					);
					yield* Ref.set(hiddenTimerRef, hiddenFiber);
				}),
			setPolicy: (patch) =>
				Effect.gen(function* () {
					yield* Ref.update(policyRef, (p) => ({ ...p, ...patch }));
					const ids = Array.from((yield* SubscriptionRef.get(leases)).keys());
					for (const id of ids) yield* recomputeThread(id);
				}),
			setPayloadBytes: (threadId, bytes) =>
				Effect.gen(function* () {
					const safe = Number.isFinite(bytes) ? Math.max(0, Math.trunc(bytes)) : 0;
					yield* Ref.update(bytesRef, (m) => {
						const next = new Map(m);
						next.set(threadId, safe);
						return next;
					});
					yield* SubscriptionRef.update(leases, (map) => {
						const cur = map.get(threadId);
						if (!cur || cur.payloadBytes === safe) return map;
						const next = new Map(map);
						next.set(threadId, { ...cur, payloadBytes: safe });
						return next;
					});
					yield* evictIfNeeded();
				}),
			readWithCacheBarrier: (threadId, read) =>
				lockFor(threadId).withPermits(1)(
					Effect.gen(function* () {
						if (cachePort) yield* cachePort.loadOnRead(threadId);
						return yield* read();
					}),
				),
			hubNeededThreads: () =>
				SubscriptionRef.get(leases).pipe(
					Effect.map((m) =>
						Array.from(m.values())
							.filter((e) => e.hubNeeded)
							.map((e) => e.threadId),
					),
				),
		};
		return service;
	});
}

interface ThreadChannelPort {
	readonly subscribeTopic: (topic: string) => Effect.Effect<void, ClientError>;
	readonly unsubscribeTopic: (topic: string) => Effect.Effect<void>;
}

interface ThreadReplicaRecord {
	readonly threadId: string;
	readonly conversationId: string;
	readonly metaTopic: string;
	readonly conversationTopic: string;
	readonly retryAttempts: number;
	readonly connected: boolean;
}

interface ThreadReplicaRegistryService {
	readonly open: (
		threadId: string,
		conversationId: string,
	) => Effect.Effect<ThreadReplicaRecord, ClientError>;
	readonly get: (threadId: string) => Effect.Effect<ThreadReplicaRecord | undefined>;
	readonly close: (threadId: string) => Effect.Effect<void>;
}

export function createThreadReplicaRegistry(
	channel: ThreadChannelPort,
): Effect.Effect<ThreadReplicaRegistryService> {
	return Ref.make<Map<string, ThreadReplicaRecord>>(new Map()).pipe(
		Effect.map((registryRef) => ({
			open: (threadId, conversationId) =>
				Effect.gen(function* () {
					const metaTopic = `thread/${threadId}`;
					const conversationTopic = `thread/${threadId}/conversation/${conversationId}`;
					yield* channel.subscribeTopic(metaTopic);

					let attempts = 0;
					let connected = false;
					while (attempts <= RUNNER_DISCONNECT_MAX_RETRIES) {
						const exit = yield* Effect.exit(channel.subscribeTopic(conversationTopic));
						if (Exit.isSuccess(exit)) {
							connected = true;
							break;
						}
						attempts += 1;
						if (attempts > RUNNER_DISCONNECT_MAX_RETRIES) {
							return yield* Effect.fail(
								new ClientError({
									code: "runner_disconnect_exhausted",
									message: `Conversation subscription ${conversationTopic} failed after ${RUNNER_DISCONNECT_MAX_RETRIES} retries`,
								}),
							);
						}
						yield* Effect.sleep(Duration.millis(runnerRetryDelayMs(attempts)));
					}

					const record: ThreadReplicaRecord = {
						threadId,
						conversationId,
						metaTopic,
						conversationTopic,
						retryAttempts: attempts,
						connected,
					};
					yield* Ref.update(registryRef, (m) => new Map(m).set(threadId, record));
					return record;
				}),
			get: (threadId) => Ref.get(registryRef).pipe(Effect.map((m) => m.get(threadId))),
			close: (threadId) =>
				Effect.gen(function* () {
					const rec = (yield* Ref.get(registryRef)).get(threadId);
					if (!rec) return;
					yield* channel.unsubscribeTopic(rec.conversationTopic);
					yield* channel.unsubscribeTopic(rec.metaTopic);
					yield* Ref.update(registryRef, (m) => {
						const next = new Map(m);
						next.delete(threadId);
						return next;
					});
				}),
		})),
	);
}

interface ContextUsageView {
	readonly contextTokens: number;
	readonly windowTokens: number;
	readonly ratio: number;
	readonly softLine: number;
	readonly nearLimit: boolean;
}

const DEFAULT_SOFT_LINE_RATIO = 0.85;

export function projectContextUsage(input: {
	readonly contextTokens: number | null | undefined;
	readonly contextWindow: number | null | undefined;
	readonly softLineRatio?: number;
}): ContextUsageView | null {
	const { contextTokens, contextWindow } = input;
	if (contextTokens == null || contextWindow == null || contextWindow <= 0) return null;
	const softRatio = input.softLineRatio ?? DEFAULT_SOFT_LINE_RATIO;
	const ratio = Math.min(1, Math.max(0, contextTokens / contextWindow));
	const softLine = Math.floor(contextWindow * softRatio);
	return {
		contextTokens,
		windowTokens: contextWindow,
		ratio,
		softLine,
		nearLimit: contextTokens >= softLine,
	};
}

interface ProjectedInteraction {
	readonly view: InteractionView;
	readonly displayTitle: string;
	readonly credentialWait: boolean;
}

interface InteractionStoreService {
	readonly interactions: SubscriptionRef.SubscriptionRef<ReadonlyMap<string, ProjectedInteraction>>;
	readonly upsert: (view: InteractionView) => Effect.Effect<boolean>;
	readonly remove: (interactionId: string) => Effect.Effect<void>;
	readonly openForThread: () => Effect.Effect<readonly ProjectedInteraction[]>;
}

export function createInteractionStore(threadId: string): Effect.Effect<InteractionStoreService> {
	return SubscriptionRef.make<ReadonlyMap<string, ProjectedInteraction>>(new Map()).pipe(
		Effect.map((interactions) => ({
			interactions,
			upsert: (view) =>
				SubscriptionRef.modify(interactions, (map) => {
					if (view.threadId !== threadId) return [false, map] as const;
					const prev = map.get(view.id);
					if (prev && view.revision < prev.view.revision) {
						return [false, map] as const;
					}
					const credentialWait =
						view.kind === "elicitation" &&
						(view.elicitation?.mode === "url" ||
							view.title.toLowerCase().includes("secret") ||
							view.title.toLowerCase().includes("credential"));
					const displayTitle = credentialWait ? `Credential required: ${view.title}` : view.title;
					const next = new Map(map);
					next.set(view.id, { view, displayTitle, credentialWait });
					return [true, next] as const;
				}),
			remove: (interactionId) =>
				SubscriptionRef.update(interactions, (map) => {
					if (!map.has(interactionId)) return map;
					const next = new Map(map);
					next.delete(interactionId);
					return next;
				}),
			openForThread: () =>
				SubscriptionRef.get(interactions).pipe(
					Effect.map((map) =>
						Array.from(map.values())
							.filter((item) => item.view.status === "open")
							.sort((a, b) => a.view.createdAt - b.view.createdAt),
					),
				),
		})),
	);
}

export function projectQueue(
	serverQueued: readonly QueuedInput[],
	localPending: readonly QueuedInput[],
): readonly QueuedInput[] {
	const confirmedRequestIds = new Set(serverQueued.map((item) => item.requestId));
	const merged: QueuedInput[] = [...serverQueued];
	for (const pending of localPending) {
		if (!confirmedRequestIds.has(pending.requestId)) {
			merged.push({ ...pending, status: "pending" });
		}
	}
	merged.sort((a, b) => a.at - b.at || a.requestId.localeCompare(b.requestId));
	return merged;
}

type UIMessagePart =
	| { readonly type: "text"; readonly text: string; readonly state?: "streaming" | "done" }
	| { readonly type: "reasoning"; readonly text: string; readonly state?: "streaming" | "done" }
	| {
			readonly type: "file";
			readonly filename?: string;
			readonly mediaType: string;
			readonly url: string;
	  }
	| {
			readonly type: "source-url";
			readonly sourceId: string;
			readonly url: string;
			readonly title?: string;
	  }
	| {
			readonly type: "dynamic-tool";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly title?: string;
			readonly state: "input-streaming" | "input-available";
			readonly input: unknown;
	  }
	| {
			readonly type: "dynamic-tool";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly title?: string;
			readonly state: "output-available";
			readonly input: unknown;
			readonly output: unknown;
	  }
	| {
			readonly type: "dynamic-tool";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly title?: string;
			readonly state: "output-error";
			readonly input: unknown;
			readonly errorText: string;
	  }
	| {
			readonly type: "dynamic-tool";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly title?: string;
			readonly state: "approval-requested";
			readonly input: unknown;
			readonly approval: { readonly id: string };
	  }
	| { readonly type: `data-${string}`; readonly id?: string; readonly data: unknown };

interface UIMessage {
	readonly id: string;
	readonly role: "system" | "user" | "assistant";
	readonly metadata?: unknown;
	readonly parts: readonly UIMessagePart[];
}

function toAttachmentPart(attachment: AttachmentView): UIMessagePart {
	return attachment.previewUrl
		? {
				type: "file",
				filename: attachment.name,
				mediaType: attachment.mediaType,
				url: attachment.previewUrl,
			}
		: { type: "data-hudson-attachment", id: attachment.id, data: attachment };
}

function toStepPart(step: Step): UIMessagePart {
	if (step.kind === "reasoning") {
		return step.redacted
			? { type: "data-hudson-reasoning", id: step.key, data: { redacted: true, state: step.state } }
			: { type: "reasoning", text: step.text, state: step.state };
	}
	const base = {
		type: "dynamic-tool" as const,
		toolCallId: step.callId,
		toolName: step.name,
		...(step.title !== undefined ? { title: step.title } : {}),
	};
	const input = step.latestInput ?? step.input;
	switch (step.state) {
		case "input-streaming":
		case "input-available":
			return { ...base, state: step.state, input };
		case "output-available":
			return { ...base, state: "output-available", input, output: step.result };
		case "output-error":
			return {
				...base,
				state: "output-error",
				input,
				errorText: step.inputError ?? step.result?.text ?? "Tool failed",
			};
		case "held":
			return step.interaction
				? { ...base, state: "approval-requested", input, approval: { id: step.interaction.id } }
				: { type: "data-hudson-tool", id: step.callId, data: step };
		default:
			return { type: "data-hudson-tool", id: step.callId, data: step };
	}
}

function toBlockParts(block: Block): UIMessagePart[] {
	if (block.kind === "text") return [{ type: "text", text: block.markdown, state: block.state }];
	if (block.kind === "steps") return block.steps.map(toStepPart);
	if (block.kind === "files") return block.attachments.map(toAttachmentPart);
	const tag =
		block.kind === "app"
			? "data-hudson-app"
			: block.kind === "html-render"
				? "data-hudson-html"
				: block.kind === "ui-spec"
					? "data-hudson-ui"
					: "data-hudson-plan";
	return [{ type: tag, id: block.key, data: block }];
}

export function toUIMessages(rows: readonly TranscriptRow[]): readonly UIMessage[] {
	const messages: UIMessage[] = [];
	for (const row of rows) {
		const id = row.key;
		const metadata = {
			turn: row.turn,
			at: row.at,
			kind: row.kind,
			...("entryId" in row && row.entryId !== undefined ? { entryId: row.entryId } : {}),
		};
		// invariant(BP05-2.2): alternate toUIMessages adapter excludes chrome-only markers/dividers
		switch (row.kind) {
			case "user": {
				const parts: UIMessagePart[] =
					row.text.length > 0 ? [{ type: "text", text: row.text, state: "done" }] : [];
				for (const att of row.attachments) parts.push(toAttachmentPart(att));
				messages.push({
					id,
					role: "user",
					metadata: { ...metadata, author: row.author, status: row.status },
					parts,
				});
				break;
			}
			case "response": {
				const parts = row.blocks.flatMap(toBlockParts);
				for (const src of row.footer?.sources ?? []) {
					parts.push({
						type: "source-url",
						sourceId: src.id,
						url: src.url,
						...(src.title ? { title: src.title } : {}),
					});
				}
				if (row.suggestedReplies?.length) {
					parts.push({
						type: "data-hudson-suggested-replies",
						data: {
							options: row.suggestedReplies,
							...(row.suggestedRepliesPrompt ? { prompt: row.suggestedRepliesPrompt } : {}),
						},
					});
				}
				if (row.stop) parts.push({ type: "data-hudson-stop", data: row.stop });
				messages.push({
					id,
					role: "assistant",
					metadata: {
						...metadata,
						model: row.model,
						...(row.usage !== undefined ? { usage: row.usage } : {}),
					},
					parts,
				});
				break;
			}
			case "tool-group":
				if (row.orphan)
					messages.push({ id, role: "assistant", metadata, parts: row.steps.map(toStepPart) });
				break;
			case "notice": {
				if (row.noticeKind === "project-presentation" && row.presentation) {
					messages.push({
						id,
						role: "system",
						metadata,
						parts: [{ type: "text", text: row.presentation.fallback }],
					});
				} else if (row.noticeKind === "agent-message") {
					messages.push({
						id,
						role: "user",
						metadata: {
							...metadata,
							...(row.from !== undefined ? { from: row.from } : {}),
							...(row.authority !== undefined ? { authority: row.authority } : {}),
						},
						parts: [{ type: "text", text: row.text }],
					});
				} else if (row.noticeKind === "failure" || row.noticeKind === "unsupported") {
					messages.push({
						id,
						role: "system",
						metadata,
						parts: [{ type: "data-hudson-event", data: row }],
					});
				}
				break;
			}
			case "wake": {
				const groupSummary = row.groups.map((g) => g.title).join("\n");
				const text = groupSummary.length > 0 ? `${row.title}\n${groupSummary}` : row.title;
				messages.push({
					id,
					role: "system",
					metadata,
					parts: [{ type: "text", text, state: "done" }],
				});
				break;
			}
		}
	}
	return messages;
}

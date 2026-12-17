import { deriveEffectKey } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { NotificationKindPolicy } from "./prefs.ts";

const NOTIFICATION_DEDUP_LIMIT = 500;
const MAX_VISIBLE_TOASTS = 2;
const DEFAULT_TOAST_TIMEOUT_MS = 6_000;

type NotificationSource = "host" | "hub" | "push";
type NotificationDeviceKind = "desktop" | "web" | "phone";

type NotificationKind = "needs_you" | "finished" | "failed" | "limit" | "info" | "host_offline";

export interface NotificationRecord {
	readonly id: string;
	readonly kind: NotificationKind;
	readonly title: string;
	readonly body: string;
	readonly threadId?: string;
	readonly hostId?: string;
	readonly resolves?: string;
	readonly expiresAt?: number;
	readonly createdAt: number;
	readonly actionId?: string;
}

export interface NotificationPresentation {
	readonly id: string;
	readonly kind: NotificationKind;
	readonly title: string;
	readonly body: string;
	readonly sound: boolean;
	readonly timeoutMs: number;
	readonly sticky: boolean;
	readonly tag: string;
}

export interface NotificationDevicePolicy {
	readonly deviceKind: NotificationDeviceKind;
	readonly appFocused: boolean;
	readonly focusedThreadId: string | null;
	readonly enabled: boolean;
	readonly sound: boolean;
	readonly perKind: Readonly<Record<string, NotificationKindPolicy>>;
}

export interface NotificationSink {
	readonly policyFor: (record: NotificationRecord) => NotificationDevicePolicy;
	readonly showToast: (notice: NotificationPresentation) => Effect.Effect<void>;
	readonly withdrawToast: (id: string) => Effect.Effect<void>;
	readonly showSystem: (
		notice: NotificationPresentation,
		replaceTag?: string,
	) => Effect.Effect<void>;
	readonly withdrawSystem: (tag: string) => Effect.Effect<void>;
	readonly setBadge: (count: number) => Effect.Effect<void>;
}

export function effectiveNotificationPolicy(
	kind: NotificationKind,
	policy: NotificationDevicePolicy,
): NotificationKindPolicy {
	const explicit = policy.perKind[kind];
	if (explicit !== undefined) return explicit;
	if (policy.deviceKind === "phone" && kind === "finished") return "never";
	if (kind === "needs_you") return "always";
	return "background";
}

export function notificationAnswerPressId(
	noticeId: string,
	actionId: string,
): Effect.Effect<string> {
	return deriveEffectKey("hudson/notify-answer-press/v1", noticeId, actionId).pipe(Effect.orDie);
}

interface VisibleToastState {
	readonly notice: NotificationPresentation;
	remainingMs: number;
	startedAt: number;
	timerFiber: Fiber.Fiber<void, never> | null;
}

export interface NotificationRouterService {
	readonly seenIds: () => Effect.Effect<readonly string[]>;
	readonly visibleToasts: () => Effect.Effect<readonly NotificationPresentation[]>;
	readonly queuedToasts: () => Effect.Effect<readonly NotificationPresentation[]>;
	readonly hostSnapshot: (records: readonly NotificationRecord[]) => Effect.Effect<void>;
	readonly receive: (source: NotificationSource, record: NotificationRecord) => Effect.Effect<void>;
	readonly pauseToasts: (paused: boolean) => Effect.Effect<void>;
	readonly dismissToast: (id: string) => Effect.Effect<void>;
	readonly updateBadgeCount: (count: number) => Effect.Effect<void>;
}

export class NotificationRouter extends Context.Service<
	NotificationRouter,
	NotificationRouterService
>()("@hudson/client/NotificationRouter") {}

export function createNotificationRouter(
	sink: NotificationSink,
	initialSeen: readonly string[] = [],
): Effect.Effect<NotificationRouterService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const seen = new Set<string>();
		const visible = new Map<string, VisibleToastState>();
		const queue: NotificationPresentation[] = [];
		const systemByRecord = new Map<
			string,
			{ readonly tag: string; readonly kind: NotificationKind }
		>();
		const tagLocks = new Map<string, Semaphore.Semaphore>();
		const pausedRef = yield* Ref.make(false);
		const badgeRef = yield* Ref.make<number | null>(null);
		const runScope = yield* Effect.scope;

		const remember = (id: string): boolean => {
			if (seen.has(id)) return false;
			seen.add(id);
			if (seen.size > NOTIFICATION_DEDUP_LIMIT) {
				const first = seen.values().next();
				if (!first.done) seen.delete(first.value);
			}
			return true;
		};
		for (const id of initialSeen) remember(id);

		const withTagLock = (tag: string, eff: Effect.Effect<void>): Effect.Effect<void> => {
			let sem = tagLocks.get(tag);
			if (!sem) {
				sem = Semaphore.makeUnsafe(1);
				tagLocks.set(tag, sem);
			}
			return sem.withPermits(1)(eff);
		};

		const cancelToastTimer = (toast: VisibleToastState): Effect.Effect<void> =>
			Effect.gen(function* () {
				const fiber = toast.timerFiber;
				toast.timerFiber = null;
				if (fiber) yield* Fiber.interrupt(fiber);
			});

		const dismissToast = (id: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				const qIndex = queue.findIndex((n) => n.id === id);
				if (qIndex >= 0) queue.splice(qIndex, 1);
				const active = visible.get(id);
				if (!active) return;
				visible.delete(id);
				yield* cancelToastTimer(active);
				yield* sink.withdrawToast(id);
				yield* drainQueue;
			});

		const armToastTimer = (toast: VisibleToastState): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (toast.notice.sticky || toast.notice.timeoutMs <= 0) return;
				if (yield* Ref.get(pausedRef)) return;
				toast.startedAt = yield* Clock.currentTimeMillis;
				const waitMs = Math.max(0, toast.remainingMs);
				toast.timerFiber = yield* Effect.forkIn(
					Effect.sleep(Duration.millis(waitMs)).pipe(
						Effect.flatMap(() => {
							toast.timerFiber = null;
							return dismissToast(toast.notice.id);
						}),
					),
					runScope,
				);
			});

		const drainQueue: Effect.Effect<void> = Effect.gen(function* () {
			while (visible.size < MAX_VISIBLE_TOASTS && queue.length > 0) {
				const next = queue.shift();
				if (!next) return;
				const now = yield* Clock.currentTimeMillis;
				const toast: VisibleToastState = {
					notice: next,
					remainingMs: next.timeoutMs,
					startedAt: now,
					timerFiber: null,
				};
				visible.set(next.id, toast);
				yield* sink.showToast(next);
				yield* armToastTimer(toast);
			}
		});

		const withdrawRecord = (id: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				yield* dismissToast(id);
				const sys = systemByRecord.get(id);
				if (sys) {
					systemByRecord.delete(id);
					yield* withTagLock(sys.tag, sink.withdrawSystem(sys.tag));
				}
			});

		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				for (const toast of visible.values()) {
					yield* cancelToastTimer(toast);
				}
				visible.clear();
				queue.length = 0;
			}),
		);

		const service: NotificationRouterService = {
			seenIds: () => Effect.sync(() => Array.from(seen)),
			visibleToasts: () => Effect.sync(() => Array.from(visible.values()).map((t) => t.notice)),
			queuedToasts: () => Effect.sync(() => [...queue]),
			hostSnapshot: (records) =>
				Effect.gen(function* () {
					// invariant(BP05-2.2): initial host snapshot quietly seeds seen IDs and applies withdrawals without announcing
					for (const record of records) {
						if (!remember(record.id)) continue;
						if (record.resolves) {
							remember(record.resolves);
							yield* withdrawRecord(record.resolves);
						}
					}
				}),
			receive: (_source, record) =>
				Effect.gen(function* () {
					if (!remember(record.id)) return;
					const previous = record.resolves;
					const existingSys =
						previous && record.kind === "limit" ? systemByRecord.get(previous) : undefined;
					const systemLimit = existingSys?.kind === "limit" ? existingSys : undefined;
					const replaceToast = Boolean(
						previous &&
							record.kind === "limit" &&
							(visible.get(previous)?.notice.kind === "limit" ||
								queue.some((t) => t.id === previous && t.kind === "limit")),
					);

					if (previous) {
						remember(previous);
						if (systemLimit) {
							systemByRecord.delete(previous);
							yield* dismissToast(previous);
						} else {
							yield* withdrawRecord(previous);
						}
						if (!systemLimit && !replaceToast) return;
					}

					const now = yield* Clock.currentTimeMillis;
					if (record.expiresAt !== undefined && record.expiresAt <= now) {
						if (systemLimit) {
							yield* withTagLock(systemLimit.tag, sink.withdrawSystem(systemLimit.tag));
						}
						return;
					}

					const policy = sink.policyFor(record);
					if (!policy.enabled) return;
					if (
						policy.appFocused &&
						record.threadId !== undefined &&
						policy.focusedThreadId === record.threadId
					) {
						return;
					}
					const kindPolicy = effectiveNotificationPolicy(record.kind, policy);
					if (kindPolicy === "never") return;

					const sticky = record.kind === "needs_you";
					const isLimitReplacement = Boolean(systemLimit || replaceToast);
					const tag = systemLimit?.tag ?? record.id;
					const presentation: NotificationPresentation = {
						id: record.id,
						kind: record.kind,
						title: record.title,
						body: record.body,
						sound: isLimitReplacement ? false : policy.sound,
						timeoutMs: sticky ? 0 : DEFAULT_TOAST_TIMEOUT_MS,
						sticky,
						tag,
					};

					const showOs = !policy.appFocused || kindPolicy === "always";
					const showToast = policy.appFocused || sticky;

					if (showOs) {
						systemByRecord.set(record.id, { tag, kind: record.kind });
						yield* withTagLock(tag, sink.showSystem(presentation, systemLimit?.tag));
					} else if (systemLimit) {
						yield* withTagLock(systemLimit.tag, sink.withdrawSystem(systemLimit.tag));
					}

					if (showToast) {
						queue.push(presentation);
						yield* drainQueue;
					}
				}),
			pauseToasts: (paused) =>
				Effect.gen(function* () {
					const prev = yield* Ref.getAndSet(pausedRef, paused);
					if (prev === paused) return;
					const now = yield* Clock.currentTimeMillis;
					for (const toast of visible.values()) {
						if (toast.notice.sticky || toast.notice.timeoutMs <= 0) continue;
						if (paused) {
							yield* cancelToastTimer(toast);
							toast.remainingMs = Math.max(0, toast.remainingMs - (now - toast.startedAt));
						} else {
							yield* armToastTimer(toast);
						}
					}
				}),
			dismissToast,
			updateBadgeCount: (count) =>
				Effect.gen(function* () {
					const prev = yield* Ref.get(badgeRef);
					if (prev === count) return;
					yield* Ref.set(badgeRef, count);
					yield* sink.setBadge(count);
				}),
		};
		return service;
	});
}

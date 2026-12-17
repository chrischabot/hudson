import type {
	AccountScopeKey,
	ClientPersistenceService,
	DurableOutboxService,
	LeaseFence,
	LeaseToken,
	OutboxConflictError,
	OutboxWirePort,
	PersistenceError,
} from "@hudson/client";
import { scopePartition } from "@hudson/client";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";

export const DEFAULT_TUI_LEASE_TTL_MS = 15_000;

export type TuiLeaseRole = "leader" | "follower" | "released";

export interface TuiLeaseState {
	readonly role: TuiLeaseRole;
	readonly ownerId: string;
	readonly lockName: string;
	readonly electionGeneration: number;
	readonly token: LeaseToken | null;
	readonly readOnly: boolean;
	readonly lastAttemptAt: number | null;
	readonly lastRenewedAt: number | null;
	readonly fencedCount: number;
}

export interface TuiOutboxDispatchResult {
	readonly executed: boolean;
	readonly role: TuiLeaseRole;
	readonly electionGeneration: number;
	readonly dispatched: number;
	readonly applied: number;
	readonly uncertain: number;
	readonly blockedByHead: number;
	readonly restoredDrafts: number;
}

export type TuiFencedOperationResult<A> =
	| {
			readonly executed: true;
			readonly value: A;
			readonly fence: LeaseFence;
	  }
	| {
			readonly executed: false;
			readonly role: TuiLeaseRole;
			readonly electionGeneration: number;
	  };

export interface TuiLeaseCoordinatorOptions {
	readonly scope: AccountScopeKey;
	readonly persistence: ClientPersistenceService;
	readonly ownerId: string;
	readonly ttlMs?: number | undefined;
	readonly lockName?: string | undefined;
	readonly autoAcquire?: boolean | undefined;
	readonly heartbeatIntervalMs?: number | null | undefined;
}

export interface TuiLeaseCoordinatorService {
	readonly state: SubscriptionRef.SubscriptionRef<TuiLeaseState>;
	readonly current: () => Effect.Effect<TuiLeaseState>;
	readonly tryAcquire: () => Effect.Effect<TuiLeaseState, PersistenceError>;
	readonly renew: () => Effect.Effect<boolean, PersistenceError>;
	readonly verify: () => Effect.Effect<boolean, PersistenceError>;
	readonly release: () => Effect.Effect<void, PersistenceError>;
	readonly activeFence: () => Effect.Effect<LeaseFence | null>;
	readonly withFencedOperation: <A, E>(
		fn: (fence: LeaseFence) => Effect.Effect<A, E>,
	) => Effect.Effect<TuiFencedOperationResult<A>, E | PersistenceError>;
	readonly dispatchOutboxOnce: (
		outbox: DurableOutboxService,
		wire: OutboxWirePort,
		options?: { readonly allowMailboxFallback?: boolean | undefined },
	) => Effect.Effect<TuiOutboxDispatchResult, OutboxConflictError | PersistenceError>;
}

export class TuiLeaseCoordinator extends Context.Service<
	TuiLeaseCoordinator,
	TuiLeaseCoordinatorService
>()("@hudson/ui-tui/TuiLeaseCoordinator") {}

export function tuiOutboxLockName(scope: AccountScopeKey): string {
	return `hudson:outbox:${scopePartition(scope)}`;
}

function tokenToFence(token: LeaseToken): LeaseFence {
	return {
		lockName: token.lockName,
		ownerId: token.ownerId,
		electionGeneration: token.electionGeneration,
	};
}

export function createTuiLeaseCoordinator(
	options: TuiLeaseCoordinatorOptions,
): Effect.Effect<TuiLeaseCoordinatorService, PersistenceError, Scope.Scope> {
	return Effect.gen(function* () {
		const { persistence, ownerId } = options;
		const ttlMs = Math.max(100, options.ttlMs ?? DEFAULT_TUI_LEASE_TTL_MS);
		const lockName = options.lockName ?? tuiOutboxLockName(options.scope);

		const initialState: TuiLeaseState = {
			role: "follower",
			ownerId,
			lockName,
			electionGeneration: 0,
			token: null,
			readOnly: true,
			lastAttemptAt: null,
			lastRenewedAt: null,
			fencedCount: 0,
		};

		const mutexState = yield* SynchronizedRef.make<TuiLeaseState>(initialState);
		const stateRef = yield* SubscriptionRef.make<TuiLeaseState>(initialState);

		const publish = (next: TuiLeaseState): Effect.Effect<TuiLeaseState> =>
			SubscriptionRef.set(stateRef, next).pipe(Effect.as(next));

		const tryAcquire = (): Effect.Effect<TuiLeaseState, PersistenceError> =>
			SynchronizedRef.modifyEffect(mutexState, (prev) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					if (prev.token !== null) {
						const renewed = yield* persistence.renewLease(prev.token, ttlMs);
						if (renewed !== null) {
							const next: TuiLeaseState = {
								...prev,
								role: "leader",
								token: renewed,
								electionGeneration: Math.max(prev.electionGeneration, renewed.electionGeneration),
								readOnly: false,
								lastAttemptAt: now,
								lastRenewedAt: now,
							};
							yield* publish(next);
							return [next, next] as const;
						}
					}

					const acquired = yield* persistence.acquireLease(lockName, ownerId, ttlMs);
					if (acquired !== null) {
						const next: TuiLeaseState = {
							...prev,
							role: "leader",
							token: acquired,
							electionGeneration: Math.max(prev.electionGeneration, acquired.electionGeneration),
							readOnly: false,
							lastAttemptAt: now,
							lastRenewedAt: now,
						};
						yield* publish(next);
						return [next, next] as const;
					}

					const wasLeader = prev.role === "leader" || prev.token !== null;
					const next: TuiLeaseState = {
						...prev,
						role: "follower",
						token: null,
						readOnly: true,
						lastAttemptAt: now,
						fencedCount: wasLeader ? prev.fencedCount + 1 : prev.fencedCount,
					};
					yield* publish(next);
					return [next, next] as const;
				}),
			);

		const renew = (): Effect.Effect<boolean, PersistenceError> =>
			SynchronizedRef.modifyEffect(mutexState, (prev) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					if (prev.token === null) {
						return [false, prev] as const;
					}
					const renewed = yield* persistence.renewLease(prev.token, ttlMs);
					if (renewed !== null) {
						const next: TuiLeaseState = {
							...prev,
							role: "leader",
							token: renewed,
							electionGeneration: Math.max(prev.electionGeneration, renewed.electionGeneration),
							readOnly: false,
							lastRenewedAt: now,
						};
						yield* publish(next);
						return [true, next] as const;
					}
					const next: TuiLeaseState = {
						...prev,
						role: "follower",
						token: null,
						readOnly: true,
						lastAttemptAt: now,
						fencedCount: prev.fencedCount + 1,
					};
					yield* publish(next);
					return [false, next] as const;
				}),
			);

		const verify = (): Effect.Effect<boolean, PersistenceError> =>
			SynchronizedRef.modifyEffect(mutexState, (prev) =>
				Effect.gen(function* () {
					if (prev.token === null) {
						return [false, prev] as const;
					}
					const valid = yield* persistence.verifyLease(tokenToFence(prev.token));
					if (valid) {
						return [true, prev] as const;
					}
					const now = yield* Clock.currentTimeMillis;
					const next: TuiLeaseState = {
						...prev,
						role: "follower",
						token: null,
						readOnly: true,
						lastAttemptAt: now,
						fencedCount: prev.fencedCount + 1,
					};
					yield* publish(next);
					return [false, next] as const;
				}),
			);

		const release = (): Effect.Effect<void, PersistenceError> =>
			SynchronizedRef.modifyEffect(mutexState, (prev) =>
				Effect.gen(function* () {
					if (prev.token !== null) {
						yield* persistence.releaseLease(prev.token);
					}
					const next: TuiLeaseState = {
						...prev,
						role: "released",
						token: null,
						readOnly: true,
					};
					yield* publish(next);
					return [undefined, next] as const;
				}),
			);

		const withFencedOperation = <A, E>(
			fn: (fence: LeaseFence) => Effect.Effect<A, E>,
		): Effect.Effect<TuiFencedOperationResult<A>, E | PersistenceError> =>
			Effect.gen(function* () {
				const valid = yield* verify();
				const cur = yield* SubscriptionRef.get(stateRef);
				if (!valid || cur.token === null) {
					return {
						executed: false,
						role: cur.role,
						electionGeneration: cur.electionGeneration,
					};
				}
				const fence = tokenToFence(cur.token);
				const value = yield* fn(fence);
				return {
					executed: true,
					value,
					fence,
				};
			});

		const dispatchOutboxOnce = (
			outbox: DurableOutboxService,
			wire: OutboxWirePort,
			dispatchOptions?: { readonly allowMailboxFallback?: boolean | undefined },
		): Effect.Effect<TuiOutboxDispatchResult, OutboxConflictError | PersistenceError> =>
			SynchronizedRef.modifyEffect(mutexState, (prev) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					if (prev.token === null) {
						const skipped: TuiOutboxDispatchResult = {
							executed: false,
							role: prev.role,
							electionGeneration: prev.electionGeneration,
							dispatched: 0,
							applied: 0,
							uncertain: 0,
							blockedByHead: 0,
							restoredDrafts: 0,
						};
						return [skipped, prev] as const;
					}

					// invariant(BP05-1.1): verify SQLite election_generation fence before dispatching so a paused/stale TUI process never double-dispatches outbox rows
					const stillValid = yield* persistence.verifyLease(tokenToFence(prev.token));
					if (!stillValid) {
						const demoted: TuiLeaseState = {
							...prev,
							role: "follower",
							token: null,
							readOnly: true,
							lastAttemptAt: now,
							fencedCount: prev.fencedCount + 1,
						};
						yield* publish(demoted);
						const fenced: TuiOutboxDispatchResult = {
							executed: false,
							role: demoted.role,
							electionGeneration: demoted.electionGeneration,
							dispatched: 0,
							applied: 0,
							uncertain: 0,
							blockedByHead: 0,
							restoredDrafts: 0,
						};
						return [fenced, demoted] as const;
					}

					const stats = yield* outbox.dispatchOnce(ownerId, wire, {
						leaseTtlMs: ttlMs,
						...(dispatchOptions?.allowMailboxFallback !== undefined
							? { allowMailboxFallback: dispatchOptions.allowMailboxFallback }
							: {}),
					});

					const reacquired = yield* persistence.acquireLease(lockName, ownerId, ttlMs);
					const afterNow = yield* Clock.currentTimeMillis;
					const next: TuiLeaseState =
						reacquired !== null
							? {
									...prev,
									role: "leader",
									token: reacquired,
									electionGeneration: Math.max(
										prev.electionGeneration,
										reacquired.electionGeneration,
									),
									readOnly: false,
									lastAttemptAt: afterNow,
									lastRenewedAt: afterNow,
								}
							: {
									...prev,
									role: "follower",
									token: null,
									readOnly: true,
									lastAttemptAt: afterNow,
									fencedCount: prev.fencedCount + 1,
								};
					yield* publish(next);
					const completed: TuiOutboxDispatchResult = {
						executed: true,
						role: next.role,
						electionGeneration: next.electionGeneration,
						dispatched: stats.dispatched,
						applied: stats.applied,
						uncertain: stats.uncertain,
						blockedByHead: stats.blockedByHead,
						restoredDrafts: stats.restoredDrafts,
					};
					return [completed, next] as const;
				}),
			);

		if (options.autoAcquire ?? true) {
			yield* tryAcquire();
		}

		let heartbeatFiber: Fiber.Fiber<void, never> | null = null;
		const heartbeatMs = options.heartbeatIntervalMs;
		if (heartbeatMs !== undefined && heartbeatMs !== null && heartbeatMs > 0) {
			heartbeatFiber = yield* Effect.forkScoped(
				Effect.forever(
					Effect.sleep(Duration.millis(heartbeatMs)).pipe(
						Effect.andThen(
							Effect.gen(function* () {
								const cur = yield* SubscriptionRef.get(stateRef);
								if (cur.role === "released") return;
								if (cur.role === "leader") {
									yield* renew().pipe(Effect.ignore);
								} else {
									yield* tryAcquire().pipe(Effect.ignore);
								}
							}),
						),
					),
				),
			);
		}

		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				if (heartbeatFiber !== null) {
					yield* Fiber.interrupt(heartbeatFiber);
				}
				yield* release().pipe(Effect.ignore);
			}),
		);

		return {
			state: stateRef,
			current: () => SubscriptionRef.get(stateRef),
			tryAcquire,
			renew,
			verify,
			release,
			activeFence: () =>
				SubscriptionRef.get(stateRef).pipe(
					Effect.map((s) => (s.token !== null ? tokenToFence(s.token) : null)),
				),
			withFencedOperation,
			dispatchOutboxOnce,
		};
	});
}

export const TuiLeaseCoordinatorLive = (options: TuiLeaseCoordinatorOptions) =>
	Layer.effect(TuiLeaseCoordinator, createTuiLeaseCoordinator(options));

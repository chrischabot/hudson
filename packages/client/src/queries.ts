import { canonicalJson } from "@hudson/protocol/canonical";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { type PersistenceError, QueryError } from "./errors.ts";
import type { AccountScopeKey, ClientPersistenceService } from "./persistence.ts";

export type HostQueryCallFn = (
	hostId: string,
	method: string,
	params: unknown,
	signal: AbortSignal,
) => Effect.Effect<unknown, QueryError>;

interface HostQueryEntry<T = unknown> {
	readonly key: string;
	readonly hostId: string;
	readonly method: string;
	readonly canonicalParams: string;
	readonly status: "idle" | "loading" | "success" | "error";
	readonly data: T | undefined;
	readonly error: QueryError | undefined;
	readonly updatedAt: number | null;
	readonly staleAt: number | null;
	readonly errorAt: number | null;
	readonly invalidated: boolean;
}

function hostQueryKey(hostId: string, method: string, params: unknown): string {
	return `${hostId}\u001f${method}\u001f${canonicalJson(params ?? null)}`;
}

export interface HostQueriesService {
	readonly attachedHosts: SubscriptionRef.SubscriptionRef<ReadonlySet<string>>;
	readonly entries: SubscriptionRef.SubscriptionRef<ReadonlyMap<string, HostQueryEntry>>;
	readonly attachHost: (hostId: string) => Effect.Effect<void>;
	readonly detachHost: (hostId: string) => Effect.Effect<void>;
	readonly fetch: <T = unknown>(
		hostId: string,
		method: string,
		params: unknown,
		options?: { readonly signal?: AbortSignal; readonly force?: boolean },
	) => Effect.Effect<T, QueryError>;
	readonly invalidate: (hostId: string, method?: string, params?: unknown) => Effect.Effect<void>;
	readonly getEntry: <T = unknown>(
		hostId: string,
		method: string,
		params: unknown,
	) => Effect.Effect<HostQueryEntry<T> | undefined>;
	readonly saveQuery: (
		scope: AccountScopeKey,
		cacheKey: string,
		value: unknown,
	) => Effect.Effect<void, PersistenceError>;
	readonly readQuery: <T = unknown>(
		scope: AccountScopeKey,
		cacheKey: string,
	) => Effect.Effect<T | null, PersistenceError>;
}

export class HostQueries extends Context.Service<HostQueries, HostQueriesService>()(
	"@hudson/client/HostQueries",
) {}

export function createHostQueries(
	call: HostQueryCallFn,
	persistence?: ClientPersistenceService,
): Effect.Effect<HostQueriesService> {
	return Effect.gen(function* () {
		const attachedHosts = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set());
		const attachGenerationRef = yield* Ref.make<Map<string, number>>(new Map());
		const entries = yield* SubscriptionRef.make<ReadonlyMap<string, HostQueryEntry>>(new Map());
		const activeControllersRef = yield* Ref.make<Map<string, Set<AbortController>>>(new Map());

		const bumpAttachGeneration = (hostId: string): Effect.Effect<number> =>
			Ref.modify(attachGenerationRef, (map) => {
				const nextGen = (map.get(hostId) ?? 0) + 1;
				const next = new Map(map);
				next.set(hostId, nextGen);
				return [nextGen, next] as const;
			});

		const updateEntry = (
			key: string,
			fn: (prev: HostQueryEntry | undefined) => HostQueryEntry,
		): Effect.Effect<void> =>
			SubscriptionRef.update(entries, (map) => {
				const next = new Map(map);
				next.set(key, fn(map.get(key)));
				return next;
			});

		const service: HostQueriesService = {
			attachedHosts,
			entries,
			attachHost: (hostId) =>
				Effect.gen(function* () {
					yield* bumpAttachGeneration(hostId);
					yield* SubscriptionRef.update(attachedHosts, (set) => {
						const next = new Set(set);
						next.add(hostId);
						return next;
					});
				}),
			detachHost: (hostId) =>
				Effect.gen(function* () {
					yield* bumpAttachGeneration(hostId);
					yield* SubscriptionRef.update(attachedHosts, (set) => {
						const next = new Set(set);
						next.delete(hostId);
						return next;
					});
					const controllers = (yield* Ref.get(activeControllersRef)).get(hostId);
					if (controllers) {
						for (const controller of controllers) {
							controller.abort(new Error(`host ${hostId} detached`));
						}
						yield* Ref.update(activeControllersRef, (m) => {
							const next = new Map(m);
							next.delete(hostId);
							return next;
						});
					}
					const now = yield* Clock.currentTimeMillis;
					// invariant(BP05-2.2): disconnect cancels active reads and invalidates host prefix without auto-refetch
					yield* SubscriptionRef.update(entries, (map) => {
						const next = new Map(map);
						for (const [k, entry] of map) {
							if (entry.hostId === hostId) {
								next.set(k, {
									...entry,
									invalidated: true,
									staleAt: entry.staleAt ?? now,
								});
							}
						}
						return next;
					});
				}),
			fetch: <T = unknown>(
				hostId: string,
				method: string,
				params: unknown,
				options?: { readonly signal?: AbortSignal; readonly force?: boolean },
			) =>
				Effect.gen(function* () {
					const attached = yield* SubscriptionRef.get(attachedHosts);
					if (!attached.has(hostId)) {
						return yield* Effect.fail(
							new QueryError({
								code: "detached",
								message: `Host ${hostId} session is not attached`,
								hostId,
								method,
							}),
						);
					}
					const startAttachGen = (yield* Ref.get(attachGenerationRef)).get(hostId) ?? 0;
					const canonicalParams = canonicalJson(params ?? null);
					const key = hostQueryKey(hostId, method, params);
					const existing = (yield* SubscriptionRef.get(entries)).get(key);
					if (
						!options?.force &&
						existing &&
						existing.status === "success" &&
						!existing.invalidated
					) {
						return existing.data as T;
					}

					const controller = new AbortController();
					const callerSignal = options?.signal;
					if (callerSignal?.aborted) {
						return yield* Effect.fail(
							new QueryError({
								code: "aborted",
								message: `Query ${method} aborted before start`,
								hostId,
								method,
							}),
						);
					}
					const onAbort = () => controller.abort(callerSignal?.reason);
					callerSignal?.addEventListener("abort", onAbort, { once: true });

					yield* Ref.update(activeControllersRef, (map) => {
						const next = new Map(map);
						const set = new Set(next.get(hostId) ?? []);
						set.add(controller);
						next.set(hostId, set);
						return next;
					});

					yield* updateEntry(key, (prev) => ({
						key,
						hostId,
						method,
						canonicalParams,
						status: "loading",
						data: prev?.data,
						error: prev?.error,
						updatedAt: prev?.updatedAt ?? null,
						staleAt: prev?.staleAt ?? null,
						errorAt: prev?.errorAt ?? null,
						invalidated: prev?.invalidated ?? false,
					}));

					const cleanup = Effect.gen(function* () {
						callerSignal?.removeEventListener("abort", onAbort);
						yield* Ref.update(activeControllersRef, (map) => {
							const set = map.get(hostId);
							if (!set) return map;
							const nextSet = new Set(set);
							nextSet.delete(controller);
							const next = new Map(map);
							if (nextSet.size === 0) next.delete(hostId);
							else next.set(hostId, nextSet);
							return next;
						});
					});

					const exit = yield* Effect.ensuring(
						Effect.exit(
							call(hostId, method, params, controller.signal).pipe(
								Effect.onInterrupt(() =>
									Effect.sync(() => {
										controller.abort(new Error("query interrupted"));
									}),
								),
							),
						),
						cleanup,
					);

					const currentAttachGen = (yield* Ref.get(attachGenerationRef)).get(hostId) ?? 0;
					const stillAttached = (yield* SubscriptionRef.get(attachedHosts)).has(hostId);
					// invariant(BP05-2.2): discard late query completions after host detach/reattach so stale cache markers are never cleared
					if (!stillAttached || currentAttachGen !== startAttachGen) {
						return yield* Effect.fail(
							new QueryError({
								code: "detached",
								message: `Host ${hostId} detached while query ${method} was in flight`,
								hostId,
								method,
							}),
						);
					}

					const now = yield* Clock.currentTimeMillis;
					if (Exit.isSuccess(exit)) {
						yield* updateEntry(key, () => ({
							key,
							hostId,
							method,
							canonicalParams,
							status: "success",
							data: exit.value,
							error: undefined,
							updatedAt: now,
							staleAt: null,
							errorAt: null,
							invalidated: false,
						}));
						return exit.value as T;
					}

					const failed = Option.getOrUndefined(Exit.findErrorOption(exit));
					const queryErr =
						failed instanceof QueryError
							? failed
							: new QueryError({
									code: controller.signal.aborted ? "aborted" : "rpc_failed",
									message: controller.signal.aborted
										? `Query ${method} aborted`
										: `Query ${method} failed`,
									hostId,
									method,
								});

					yield* updateEntry(key, (prev) => ({
						key,
						hostId,
						method,
						canonicalParams,
						status: "error",
						data: prev?.data,
						error: queryErr,
						updatedAt: prev?.updatedAt ?? null,
						staleAt: prev?.staleAt ?? now,
						errorAt: now,
						invalidated: true,
					}));
					return yield* Effect.fail(queryErr);
				}),
			invalidate: (hostId, method, params) =>
				Clock.currentTimeMillis.pipe(
					Effect.flatMap((now) =>
						SubscriptionRef.update(entries, (map) => {
							const next = new Map(map);
							const exactKey =
								method !== undefined && params !== undefined
									? hostQueryKey(hostId, method, params)
									: undefined;
							for (const [k, entry] of map) {
								if (entry.hostId !== hostId) continue;
								if (method !== undefined && entry.method !== method) continue;
								if (exactKey !== undefined && k !== exactKey) continue;
								next.set(k, {
									...entry,
									invalidated: true,
									staleAt: entry.staleAt ?? now,
								});
							}
							return next;
						}),
					),
				),
			getEntry: <T = unknown>(hostId: string, method: string, params: unknown) =>
				SubscriptionRef.get(entries).pipe(
					Effect.map(
						(m) => m.get(hostQueryKey(hostId, method, params)) as HostQueryEntry<T> | undefined,
					),
				),
			saveQuery: (scope, cacheKey, value) =>
				persistence ? persistence.saveQuery(scope, cacheKey, value) : Effect.void,
			readQuery: <T = unknown>(scope: AccountScopeKey, cacheKey: string) =>
				persistence ? persistence.readQuery<T>(scope, cacheKey) : Effect.succeed(null),
		};
		return service;
	});
}
